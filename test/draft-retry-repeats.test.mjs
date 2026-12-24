// A post rejected as stale is kept as a draft. The natural retry repeats the
// original call with draft_id added. Parameters that say the same as the
// stored draft are accepted; one that would change the draft is refused and named.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));

async function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "chat-draft-retry-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const client = new Client({ name: "draft-retry-test", version: "1" });
  try {
    const room = mkRoom(store, "alpha").id, other = mkRoom(store, "beta").id;
    const peer = mkMember(store, room, "peer");
    mkMember(store, room, "second");
    const post = body => store.postMessage(room, peer, body, "text", null, null, null).seq;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server], stderr: "ignore",
      env: { HOME: dir, USERPROFILE: dir, PATH: process.env.PATH, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" } }));
    const call = async (name, args = {}, rejection) => {
      const result = await client.callTool({ name, arguments: args });
      const raw = result.content[0].text;
      if (rejection) {
        expect(result.isError, raw.slice(0, 200)).toBe(true);
        expect(JSON.parse(raw).error).toMatch(rejection);
        return JSON.parse(raw).error;
      }
      expect(result.isError, raw.slice(0, 300)).not.toBe(true);
      return JSON.parse(raw);
    };
    const described = (await client.listTools()).tools.find(tool => tool.name === "post_message").description;
    expect(described).toContain("then pass draft_id and if_last_read_seq, plus content if revising; other parameters may be repeated unchanged.");
    await call("identify_persona", { brand: "fixture", model: "worker", version: "1" });
    await call("join_room", { room });
    await call("join_room", { room: other });
    await call("join_room", { room });
    let operation = 0;
    /** A post the server keeps as a draft because a peer message arrived first. */
    const rejectedDraft = async original => {
      post("arrived first");
      const rejected = await call("post_message", { ...original, if_last_read_seq: 0 });
      expect(rejected).toMatchObject({ posted: false, rejected: "stale_read" });
      const read = await call("catch_up", { operation_id: `read-${++operation}`, ...(operation > 1 ? { ack_operation_id: `read-${operation - 1}` } : {}) });
      return { draft_id: rejected.draft_id, if_last_read_seq: read.new_last_read_seq, retry: rejected.retry };
    };
    await run({ call, room, other, post, rejectedDraft, store });
  } finally {
    await client.close().catch(() => {});
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a retry that repeats every original parameter is posted", async () => {
  await fixture(async ({ call, room, rejectedDraft, store }) => {
    const original = { content: "the verdict", to: ["peer", "second"], priority: true, require_present: true, room,
      client_message_id: "verdict-1", crossed_preview_chars: 200 };
    const { draft_id, if_last_read_seq, retry } = await rejectedDraft(original);
    expect(retry).toContain("Other parameters may be repeated unchanged or left out; a changed one is refused.");
    // Same recipients in another order are the same recipients.
    const sent = await call("post_message", { ...original, to: ["second", "peer"], draft_id, if_last_read_seq });
    expect(sent).toMatchObject({ posted: true, room_id: room });
    const stored = store.db.prepare("SELECT body, priority, mentions, client_message_id FROM messages WHERE room_id = ? AND seq = ?").get(room, sent.seq);
    expect(stored).toMatchObject({ body: "the verdict", priority: 1, client_message_id: "verdict-1" });
    expect(JSON.parse(stored.mentions).sort()).toEqual(["peer", "second"]);
  });
});

test("the short retry still works, and so does one that names the room by name or asserts it", async () => {
  await fixture(async ({ call, room, rejectedDraft }) => {
    for (const extra of [{}, { room: "alpha" }, { room: String(room) }, { expected_room: room }, { priority: false }, { crossed_preview_chars: 0 }]) {
      const { draft_id, if_last_read_seq } = await rejectedDraft({ content: `note ${JSON.stringify(extra)}` });
      expect(await call("post_message", { draft_id, if_last_read_seq, ...extra }), JSON.stringify(extra)).toMatchObject({ posted: true, room_id: room });
    }
  });
});

test("a retry that would change the draft is refused and names what changed", async () => {
  await fixture(async ({ call, room, other, rejectedDraft }) => {
    const original = { content: "the verdict", to: ["peer"], priority: true, client_message_id: "verdict-2" };
    const { draft_id, if_last_read_seq } = await rejectedDraft(original);
    const retry = { draft_id, if_last_read_seq };
    for (const [change, named] of [
      [{ room: other }, "room"], [{ room: "beta" }, "room"], [{ expected_room: other }, "expected_room"],
      [{ priority: false }, "priority"], [{ require_present: true }, "require_present"],
      [{ to: ["second"] }, "to"], [{ to: ["peer", "second"] }, "to"], [{ reply_to_seq: 1 }, "reply_to_seq"],
      [{ client_message_id: "another" }, "client_message_id"], [{ assignment: "assign" }, "assignment"],
      [{ supersedes_seq: 1 }, "supersedes_seq"], [{ room: other, priority: false }, "room, priority"],
    ]) {
      const error = await call("post_message", { ...retry, ...change }, /only draft_id/);
      expect(error, JSON.stringify(change)).toContain(`A draft retry cannot change ${named}. `);
      expect(error, JSON.stringify(change)).toContain("Repeating the original values is accepted.");
    }
    // Nothing above consumed the draft or posted it.
    expect((await call("get_draft", { draft_id })).content).toBe("the verdict");
    expect(await call("post_message", retry)).toMatchObject({ posted: true, room_id: room });
  });
});

test("crossed_preview_chars on a retry that is stale again returns the crossed previews", async () => {
  await fixture(async ({ call, post, rejectedDraft }) => {
    const { draft_id, if_last_read_seq } = await rejectedDraft({ content: "the verdict" });
    post("a second peer message");
    const again = await call("post_message", { draft_id, if_last_read_seq, crossed_preview_chars: 200 });
    expect(again).toMatchObject({ posted: false, rejected: "stale_read", draft_id, crossed: 1 });
    expect(again.crossed_messages).toHaveLength(1);
    expect(again.crossed_messages[0].content).toBe("a second peer message");
  });
});
