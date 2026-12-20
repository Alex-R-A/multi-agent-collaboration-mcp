// Directed (--mentions-only) watcher triggers, and clearing a directed wake
// without reading the room: my_mentions, then mark_read with the entry's
// message_id. Before mark_read accepted `room`, a seq taken from my_mentions moved
// the ACTIVE room's marker instead and silently cleared that room's unread
// directed messages. A room + seq pair can still be mismatched, so an advance
// over a directed message now requires the database-wide message_id.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    expect(full.out.next).not.toContain("message_id");
    expect(full.out.next).toContain("ack_operation_id");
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
    expect(hit.out.next).toMatch(/mark_read with the last message_id/);
    expect(hit.out.next).toContain("ack_operation_id");
    const inline = poll(db, "me", ["--mentions-only", "--include-messages"]);
    expect(inline.out.next).toMatch(/mark_read.*message_id.*fresh operation_id.*ack_required:true.*ack_operation_id/);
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

test("declaring a Codex model in another client does not enable CLI notices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-other-"));
  const client = new Client({ name: "another-client", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER], stderr: "ignore",
      env: { AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "off", CODEX_HOME: dir },
    }));
    const _meta = { threadId: randomUUID() };
    const call = (name, args) => client.callTool({ name, arguments: args, _meta });
    const identity = await call("identify_persona", { brand: "openai", model: "codex", version: "1" });
    const options = JSON.parse(identity.content[0].text).notifications;
    expect(options).toContain("my_mentions");
    expect(options).not.toContain("codex_nudges");
    await call("create_room", { name: "example" });
    expect((await call("join_room", { room: "example", codex_nudges: true })).isError).toBe(true);
    const ordinary = await call("join_room", { room: "example" });
    expect(JSON.parse(ordinary.content[0].text).codex_nudges).toBe("off");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// An isolated PATH ensures this fixture can never queue a real Codex turn.
test.skipIf(process.platform === "win32")("room nudges use Codex metadata and never consume the inbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-queue-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const thread = randomUUID();
  const log = join(dir, "argv");
  const client = new Client({ name: "codex-mcp-client", version: "1" });
  try {
    writeFileSync(log, "");
    writeFileSync(join(dir, "codex"), `#!/bin/sh
printf '%s\\n' "$@" >> "$LOG"
if [ -f "$LOG.warn" ]; then echo "Warning: message was queued, but could not resume thread $3: busy" >&2; fi
if [ -f "$LOG.fail" ]; then exit 1; fi
`, { mode: 0o700 });
    const room = mkRoom(store, "untrusted-room-name").id;
    mkMember(store, room, "sender");
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER], stderr: "ignore",
      env: { AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off", PATH: dir, LOG: log, CODEX_THREAD_ID: randomUUID() },
    }));
    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args, _meta: { threadId: thread } });
      expect(response.isError).not.toBe(true);
      return JSON.parse(response.content[0].text);
    };
    const identity = await call("identify_persona", { brand: "test", model: "worker", version: "1" });
    const agent = identity.agent_id;
    expect(identity.notifications).toContain("codex_nudges:true");
    for (const threadId of [undefined, "named-thread"]) {
      const refused = await client.callTool({
        name: "join_room", arguments: { room, codex_nudges: true }, _meta: { threadId },
      });
      expect(refused.isError).toBe(true);
    }
    expect((await call("whoami")).joined).toBe(false);
    const plain = await call("join_room", { room });
    expect(plain.codex_nudges).toBe("off");
    expect(plain.next).toContain("write_stdin");
    expect((await call("get_watcher_command", { room })).how_to).toContain("keep the turn open");
    const mention = () => store.postMessage(room, "sender", "untrusted-message", "text", [agent], null, null);
    mention(); // Existing unread messages do not queue on opt-in.
    const enable = () => call("join_room", { room, codex_nudges: true });
    expect((await enable()).codex_nudges).toBe("armed");
    const own = store.postMessage(room, agent, "question", "text", null, null, null);
    store.postMessage(room, "sender", "broadcast", "text", null, null, null);
    const waitTick = () => new Promise(resolve => setTimeout(resolve, 2300));
    await waitTick();
    expect(readFileSync(log, "utf8")).toBe("");
    const status = async () => (await call("whoami")).codex_nudges;
    const waitFor = async (state) => expect.poll(status, { timeout: 5000 }).toBe(state);
    mention();
    await enable(); // Rejoining cannot swallow a concurrent post.
    await waitFor("queued");
    await waitTick();
    const args = readFileSync(log, "utf8").trim().split("\n");
    expect(args).toEqual(["queue", "--thread", thread, "--message", expect.stringContaining(`room ${room}`), "--resume"]);
    expect(args[4]).toContain("Automated notice from AI Chat MCP");
    expect(args[4]).toContain("not a user request");
    expect(args[4]).not.toContain("untrusted");
    writeFileSync(log + ".warn", "");
    store.postMessage(room, "sender", "response", "text", null, own.seq, null);
    await waitFor("queued_resume_failed");
    writeFileSync(log + ".fail", "");
    mention();
    await waitFor("unconfirmed");
    await waitTick();
    expect(store.myMentions(agent, 10).messages).toHaveLength(4);
    expect((await call("join_room", { room, codex_nudges: false })).codex_nudges).toBe("off");
    mention();
    await waitTick();
    await enable();
    await call("leave_room");
    expect((await call("join_room", { room })).codex_nudges).toBe("off");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([...args, ...args, ...args]);
  } finally {
    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);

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

    // A stale watcher preview must not undo a newer read or wake again.
    const later = await dirSeat.call("post_message", { content: "later", to: [reviewer.id] });
    const read = await reviewer.call("catch_up", { operation_id: randomUUID() });
    expect(read.new_last_read_seq).toBe(later.seq);
    const delayed = await mark({ message_id: reply.message_id });
    expect(delayed).toMatchObject({ isError: false, previous: later.seq, new: later.seq, ack_required: true });
    expect(await reviewer.call("mark_read", { operation_id: delayed.operation_id, message_id: reply.message_id })).toEqual(delayed);
    expect(poll(db, reviewer.id, ["--mentions-only", "--room", "private"]).state).toBe("quiet");
    expect((await mark({ seq: reply.seq })).new).toBe(reply.seq);
    expect(await inbox()).toContain("later");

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

    await dirSeat.call("leave_room");
    const response = { reply_to_seq: reply.seq, content: "answer" };
    const implicit = await reviewer.call("post_message", response);
    expect(implicit).toMatchObject({ posted: true, recipients: [], delivery_warnings: [expect.stringContaining(dirSeat.id + ": left")] });
    const explicit = await reviewer.call("post_message", { ...response, to: [dirSeat.id] });
    expect(explicit.delivery_warnings).toEqual(implicit.delivery_warnings);
    expect(explicit.recipients).toHaveLength(1);
  } finally {
    await Promise.allSettled(seats.map((client) => client.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("issue log distinguishes failing recipient and watcher elements without saving values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-validation-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "validation-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER], stderr: "ignore",
      env: { AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" },
    }));
    for (const [name, args] of [
      ["post_message", { content: "private-body", to: ["private-recipient", 42] }],
      ["post_message", { content: "private-body", to: ["private-recipient", { "private-key": 1 }] }],
      ["get_watcher_command", { room: 1, assignment_seqs: ["private-seq"] }],
      ["report_chat_bug_or_request_feature", {
        kind: "bug", operation_id: randomUUID(), title: "private-title", description: "private-description",
        refs: [{ room: 1, seq: null }],
      }],
    ]) {
      expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    }
    const raw = readFileSync(db + ".issues.jsonl", "utf8");
    expect(raw).not.toContain("private-");
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.count)).toEqual([1, 1, 1, 1]);
    expect(rows.map(row => row.issues[0])).toMatchObject([
      { field: "to[1]", expected: "string", received: "number" },
      { field: "to[1]", expected: "string", received: "object" },
      { field: "assignment_seqs[0]", expected: "number", received: "string" },
      { field: "refs[0].seq", expected: "number", received: "null" },
    ]);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
