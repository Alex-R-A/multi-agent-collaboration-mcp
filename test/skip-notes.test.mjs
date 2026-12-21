// Responses that skip unread messages say so: mark_read reports skipped_unread
// with the exact restore call, and a latest-cursor join lists the messages
// addressed to the joiner that its skipped backlog held.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

test("store: markRead counts others' passed-over messages, target excluded on request", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-skip-store-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "r").id;
    const me = mkMember(store, room, "fixture-me-000001");
    const peer = mkMember(store, room, "fixture-pe-000002");
    const post = (who, body) => store.postMessage(room, who, body, "text", null, null, null).seq;
    post(peer, "p1");
    post(me, "mine"); // own posts never count
    post(peer, "p3");
    const target = post(peer, "p4");
    post(peer, "p5");

    const excl = store.markRead(room, me, target, null, { excludeTarget: true });
    expect(excl).toMatchObject({ previous: 0, new: target, skipped_unread: 2 });
    store.markRead(room, me, 0);
    const incl = store.markRead(room, me, target);
    expect(incl.skipped_unread).toBe(3);
    // Moving backwards, or not at all, skips nothing and omits the field.
    expect(store.markRead(room, me, 0).skipped_unread).toBeUndefined();
    expect(store.markRead(room, me, 0).skipped_unread).toBeUndefined();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("MCP: restore note on mark_read and replay; skipped directed seqs on a latest join", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-skip-mcp-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "skip-notes-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db },
        stderr: "ignore",
      }),
    );
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      return { ...body, isError: result.isError === true };
    };
    const me = (await call("identify_persona", { brand: "fixture", model: "skipper", version: "1" })).agent_id;

    // Seed rooms from a second store handle: a peer, a tag to `me`, chatter.
    const store = new ChatStore(db);
    const pm = mkMember(store, mkRoom(store, "scratch").id, "fixture-pm-000009");
    const review = store.createRoom("review", null, null, pm).id;
    const late = store.createRoom("late", null, null, pm).id;
    const quiet = store.createRoom("quiet", null, null, pm).id;
    for (const r of [review, late, quiet]) store.joinRoom(r, pm);
    store.joinRoom(review, me);
    const post = (r, body, to = null) => store.postMessage(r, pm, body, "text", to, null, null);
    post(review, "draft 1");
    post(review, "draft 2");
    const ask = post(review, "please review", [me]);
    post(review, "draft 3");
    post(late, "old chatter");
    const lateAsk = post(late, "for you before you joined", [me]);
    post(late, "more chatter");
    post(quiet, "nothing for you");
    store.close();

    // mark_read by message_id: two earlier peer messages passed over.
    const mentions = await call("my_mentions");
    const entry = mentions.messages.find((m) => m.seq === ask.seq);
    const op = '"'.repeat(128);
    const marked = await call("mark_read", { operation_id: op, message_id: entry.message_id });
    expect(marked).toMatchObject({ previous: 0, new: ask.seq, skipped_unread: 2 });
    const restore = JSON.parse(marked.restore.match(/mark_read\((\{.*\})\)/)[1]);
    expect(restore).toMatchObject({ room: review, seq: 0, ack_operation_id: op });
    expect(restore.operation_id).not.toBe(op);
    expect(marked.restore).toMatch(/catch_up alone will NOT return them/);
    expect(marked.restore).toMatch(/directed-only.*keep the new position.*repeat wakes/);
    // The exact retry replays the stored count and the note.
    const replay = await call("mark_read", { operation_id: op, message_id: entry.message_id });
    expect(replay).toMatchObject({ skipped_unread: 2, previous: 0 });
    expect(replay.restore).toBe(marked.restore);
    // Following the note restores the skipped drafts to catch_up.
    const back = await call("mark_read", restore);
    expect(back).toMatchObject({ isError: false, new: 0, previous: ask.seq });
    expect(back.skipped_unread).toBeUndefined();
    expect(back.restore).toBeUndefined();
    const read = await call("catch_up", { operation_id: randomUUID(), room: review });
    expect(read.messages.map((m) => m.content)).toEqual(["draft 1", "draft 2", "please review", "draft 3"]);

    // A latest join names the skipped message addressed to the joiner.
    const joined = await call("join_room", { room: "late", cursor_start: "latest" });
    expect(joined.skipped_directed_seqs).toEqual([lateAsk.seq]);
    expect(joined.skipped_directed_note).toContain(`get_message({seq, room: ${late}})`);
    const fetched = await call("get_message", { room: late, seq: lateAsk.seq });
    expect(fetched.content).toBe("for you before you joined");
    // Rejoining is not a new membership: no note.
    const rejoin = await call("join_room", { room: "late", cursor_start: "latest" });
    expect(rejoin.skipped_directed_seqs).toBeUndefined();
    // A latest join with nothing addressed to the joiner: no note.
    const plain = await call("join_room", { room: "quiet", cursor_start: "latest" });
    expect(plain.skipped_directed_seqs).toBeUndefined();
    expect(plain.skipped_directed_note).toBeUndefined();
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
