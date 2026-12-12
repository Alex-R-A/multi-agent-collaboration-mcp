// Directed (--mentions-only) watcher triggers, and clearing a directed wake
// without reading the room: my_mentions, then mark_read with the entry's
// message_id. Before mark_read accepted `room`, a seq taken from my_mentions moved
// the ACTIVE room's marker instead and silently cleared that room's unread
// directed messages. A room + seq pair can still be mismatched, so an advance
// over a directed message now requires the database-wide message_id.
import { spawnSync } from "node:child_process";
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
const POLLER = join(ROOT, "dist", "poller.js");
const SERVER = join(ROOT, "dist", "index.js");

/** One quiet poll costs about one second: probe, one-second sleep, probe. */
function poll(db, agent, extra = []) {
  const run = spawnSync(
    process.execPath,
    [POLLER, "--agent", agent, "--db", db, "--timeout", "1", "--ok-on-timeout", ...extra],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (run.status !== 0) return { state: `exit${run.status}`, stderr: run.stderr };
  const out = JSON.parse(run.stdout);
  return { state: out.has_updates ? `hit:${out.room_name}` : "quiet", out };
}

test("mentions-only watcher fires exactly for directed peer messages", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-directed-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  try {
    const r1 = mkRoom(store, "r1").id;
    const r2 = mkRoom(store, "r2").id;
    for (const room of [r1, r2]) {
      for (const who of ["me", "peer", "third"]) mkMember(store, room, who);
    }
    const drain = () => {
      for (const room of [r1, r2]) {
        while (store.catchUp(room, "me", 500).remaining > 0);
      }
    };
    const mine = store.postMessage(r1, "me", "question", "text", null, null, null).seq;
    const theirs = store.postMessage(r1, "third", "other", "text", null, null, null).seq;
    drain();

    // Not directed at me: broadcast, mention of someone else, reply to someone
    // else, my own post mentioning a peer. None may wake a directed watcher.
    store.postMessage(r1, "peer", "broadcast", "text", null, null, null);
    store.postMessage(r1, "peer", "for third", "text", ["third"], null, null);
    store.postMessage(r1, "peer", "reply to third", "text", null, theirs, null);
    store.postMessage(r1, "me", "for peer", "text", ["peer"], null, null);
    expect(poll(db, "me", ["--mentions-only"]).state).toBe("quiet");
    // The same traffic does wake a full watcher, so the quiet above is the
    // filter working, not a dead probe.
    const full = poll(db, "me");
    expect(full.state).toBe("hit:r1");
    // Mode-specific: the full watcher points to the directed-only path for
    // agents that must not see some messages, but does not carry its
    // procedure (that is the mentions-only hint's job).
    expect(full.out.next).not.toMatch(/mark_read\(\{message_id\}\)/);
    expect(full.out.next).toMatch(/^catch_up room \d+/);
    expect(full.out.next).toContain("it returns every unread message in full; if you must not see some messages, use my_mentions and a mentions_only watcher instead");
    drain();

    // A mention in a list, scoped and unscoped.
    store.postMessage(r2, "peer", "for me", "text", ["third", "me"], null, null);
    const hit = poll(db, "me", ["--mentions-only"]);
    expect(hit.state).toBe("hit:r2");
    expect(hit.out.mentions_only).toBe(true);
    expect(hit.out.next).toMatch(/^A message directed at you is unread in room \d+\. Either catch_up room \d+/);
    expect(hit.out.next).toMatch(/EVERY unread message/);
    expect(hit.out.next).toMatch(/mark_read\(\{message_id\}\)/);
    // The consequence of skipping mark_read, which synthetic agents missed.
    expect(hit.out.next).toContain("reading with my_mentions does not clear the wake: until that mark_read, every new watcher exits at once for the same message");
    expect(poll(db, "me", ["--mentions-only", "--room", String(r2)]).state).toBe("hit:r2");
    expect(poll(db, "me", ["--mentions-only", "--room", String(r1)]).state).toBe("quiet");
    drain();

    // A reply to my message is directed at me.
    store.postMessage(r1, "peer", "reply to me", "text", null, mine, null);
    expect(poll(db, "me", ["--mentions-only"]).state).toBe("hit:r1");

    // A peek does not clear the wake; mark_read through the directed seq does,
    // without returning the earlier unrelated row, and the next mention wakes.
    store.postMessage(r2, "peer", "unrelated", "text", ["third"], null, null);
    const directed = store.postMessage(r2, "peer", "ask", "text", ["me"], null, null).seq;
    drain();
    store.postMessage(r2, "peer", "unrelated 2", "text", ["third"], null, null);
    const ask = store.postMessage(r2, "peer", "ask 2", "text", ["me"], null, null).seq;
    expect(store.myMentions("me", 10).messages.map((m) => m.seq)).toEqual([ask]);
    expect(poll(db, "me", ["--mentions-only"]).state).toBe("hit:r2");
    const mark = store.markRead(r2, "me", ask);
    expect(mark.previous).toBe(directed);
    expect(poll(db, "me", ["--mentions-only"]).state).toBe("quiet");
    store.postMessage(r2, "peer", "ask 3", "text", ["me"], null, null);
    expect(poll(db, "me", ["--mentions-only"]).state).toBe("hit:r2");
    // Restoring `previous` re-exposes the skipped row to catch_up.
    store.markRead(r2, "me", mark.previous);
    expect(store.catchUp(r2, "me", 10).messages.map((m) => m.content)).toEqual([
      "unrelated 2",
      "ask 2",
      "ask 3",
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("mark_read by message_id clears one directed message; pairs cannot pass one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-mark-room-"));
  const db = join(dir, "chat.db");
  const seats = [];
  const seat = async (model) => {
    const client = new Client({ name: "directed-wake-test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db },
        stderr: "ignore",
      }),
    );
    seats.push(client);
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
    const me = await call("identify_persona", { brand: "fixture", model, version: "1" });
    return { call, id: me.agent_id };
  };
  try {
    const dirSeat = await seat("director");
    const reviewer = await seat("reviewer");
    await dirSeat.call("create_room", { name: "shared" });
    await dirSeat.call("create_room", { name: "private" });
    await dirSeat.call("join_room", { room: "private" });
    await reviewer.call("join_room", { room: "shared" });
    await reviewer.call("join_room", { room: "private" }); // active: private
    await dirSeat.call("post_message", { room: "private", content: "PRIVATE ASK", to: [reviewer.id] });
    await dirSeat.call("join_room", { room: "shared" });
    await dirSeat.call("post_message", { room: "shared", content: "PEER DRAFT", to: [dirSeat.id] });
    await dirSeat.call("post_message", { room: "shared", content: "SHARED ASK", to: [reviewer.id] });
    const entries = async () =>
      (await reviewer.call("my_mentions", { limit: 10 })).messages;
    const inbox = async () => (await entries()).map((m) => m.content);
    expect(await inbox()).toEqual(["PRIVATE ASK", "SHARED ASK"]);
    const sharedAsk = (await entries())[1];
    expect(sharedAsk.room_name).toBe("shared");
    expect(Number.isSafeInteger(sharedAsk.message_id)).toBe(true);

    // Every new mark_read must acknowledge the previous successful one; a
    // refused call stores nothing, so the pending acknowledgement survives it.
    let pending;
    const mark = async (args) => {
      const result = await reviewer.call("mark_read", {
        operation_id: randomUUID(),
        ...(pending === undefined ? {} : { ack_operation_id: pending }),
        ...args,
      });
      if (!result.isError) pending = result.operation_id;
      return result;
    };

    // A room + seq pair cannot move past an unread directed message, even
    // when correct: the server cannot tell it from a seq copied from another
    // room. Here the mismatched pair (shared seq, private room) and the
    // correct pair are both refused, and nothing moves.
    for (const pair of [
      { room: "private", seq: sharedAsk.seq },
      { room: "shared", seq: sharedAsk.seq },
      { seq: sharedAsk.seq },
      { room: "shared" },
    ]) {
      const refused = await mark(pair);
      expect(refused.isError).toBe(true);
      expect(refused.error).toMatch(/directed at you/);
    }
    expect(await inbox()).toEqual(["PRIVATE ASK", "SHARED ASK"]);

    // message_id names one message: its room and seq come from the message.
    const opArgs = { message_id: sharedAsk.message_id };
    const cleared = await mark(opArgs);
    expect(cleared.isError).toBe(false);
    expect([cleared.previous, cleared.new]).toEqual([0, sharedAsk.seq]);
    expect(await inbox()).toEqual(["PRIVATE ASK"]);
    expect(poll(db, reviewer.id, ["--mentions-only", "--room", "private"]).state).toBe("hit:private");
    expect(poll(db, reviewer.id, ["--mentions-only", "--room", "shared"]).state).toBe("quiet");
    expect((await reviewer.call("whoami")).room_name).toBe("private");

    // Exact retry replays; the same operation_id with another target is refused.
    const retry = await reviewer.call("mark_read", { operation_id: cleared.operation_id, ...opArgs });
    expect([retry.isError, retry.new, retry.room_id]).toEqual([false, sharedAsk.seq, cleared.room_id]);
    const reused = await reviewer.call("mark_read", {
      operation_id: cleared.operation_id,
      message_id: sharedAsk.message_id + 1,
    });
    expect(reused.isError).toBe(true);
    expect(JSON.stringify(reused)).toMatch(/different arguments/);
    const mixed = await mark({ message_id: sharedAsk.message_id, seq: 1 });
    expect(mixed.isError).toBe(true);
    expect(mixed.error).toMatch(/omit seq/);

    // A rewind with room + seq passes nothing and is allowed: it restores the
    // skipped backlog, which makes the directed message unread again.
    const restore = await mark({ room: "shared", seq: cleared.previous });
    expect([restore.isError, restore.new]).toEqual([false, 0]);
    expect(await inbox()).toEqual(["PRIVATE ASK", "SHARED ASK"]);

    // With nothing directed in the way, the argument-free skip still works.
    const privateAsk = (await entries())[0];
    expect((await mark({ message_id: privateAsk.message_id })).isError).toBe(false);
    await dirSeat.call("post_message", { room: "private", content: "chatter" });
    const skip = await mark({});
    expect([skip.isError, skip.new]).toEqual([false, privateAsk.seq + 1]);

    // A reply to one of the reviewer's messages is directed at it too, with
    // no mention involved: the jump below passes nothing else directed.
    const own = await reviewer.call("post_message", { room: "private", content: "my draft" });
    await dirSeat.call("join_room", { room: "private" });
    await dirSeat.call("post_message", { room: "private", content: "re: draft", reply_to_seq: own.seq });
    const pastReply = await mark({});
    expect(pastReply.isError).toBe(true);
    expect(pastReply.error).toMatch(/directed at you/);
    const reply = (await entries()).find((m) => m.content === "re: draft");
    expect((await mark({ message_id: reply.message_id })).isError).toBe(false);

    expect((await mark({ message_id: 999_999 })).error).toMatch(/no message 999999/);
    expect((await mark({ room: "nope", seq: 1 })).isError).toBe(true);
    const stranger = await seat("stranger");
    await stranger.call("join_room", { room: "private" });
    const foreign = await stranger.call("mark_read", {
      operation_id: randomUUID(),
      message_id: sharedAsk.message_id,
    });
    expect(foreign.isError).toBe(true);
    expect(JSON.stringify(foreign)).toMatch(/never joined/);
  } finally {
    await Promise.allSettled(seats.map((client) => client.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
