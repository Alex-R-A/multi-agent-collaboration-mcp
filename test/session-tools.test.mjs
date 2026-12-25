import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore, MAX_MESSAGE_BODY_BYTES } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const tuple = { brand: "fixture", model: "worker", version: "1" };

async function fixture(run, port) {
  const dir = mkdtempSync(join(tmpdir(), "chat-session-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const client = new Client({ name: "opencode", version: "fixture" });
  const env = {
    HOME: dir, PATH: dir, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off",
    ...(port ? { AGENT_CHAT_OPENCODE_PORT: String(port) } : {}),
  };
  try {
    const room = mkRoom(store, "alpha").id;
    const other = mkRoom(store, "beta").id;
    const peer = mkMember(store, room, "peer");
    const post = (body, to = null) => store.postMessage(room, peer, body, "text", to, null, null).seq;
    const transport = new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" });
    await client.connect(transport);
    const call = id => async (name, args = {}, rejection) => {
      const result = await client.callTool({
        name, arguments: args, _meta: id ? { "ai.opencode/sessionID": id } : {},
      });
      const raw = result.content[0].text;
      if (rejection) {
        expect(result.isError).toBe(true);
        expect(raw).toMatch(rejection);
        return;
      }
      expect(result.isError, raw.slice(0, 200)).not.toBe(true);
      return JSON.parse(raw);
    };
    const a = call("ses_first");
    const b = call("ses_second");
    const agent = (await a("identify_persona", tuple)).agent_id;
    await a("join_room", { room });
    await run({ a, b, call, agent, room, other, store, post, env, client, log: db + ".issues.jsonl" });
  } finally {
    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a missing owner lease is restored with the same identity and live claim", async () => {
  await fixture(async ({ a, agent, env, store, log }) => {
    const locks = join(env.HOME, ".agent-chat-pollers");
    const lease = join(locks, readdirSync(locks).find(name => name.endsWith(".lease")));
    const original = readFileSync(lease, "utf8");
    const { claim_id } = await a("claim", { key: "task:reader" });
    for (const path of [lease, locks]) {
      rmSync(path, { recursive: true });
      await expect.poll(() => existsSync(lease) && readFileSync(lease, "utf8"), { timeout: 4500 }).toBe(original);
      expect((await a("whoami")).agent_id).toBe(agent);
      expect(store.getPersona(agent).retired_at).toBeNull();
      expect((await a("list_claims")).claims[0].claim_id).toBe(claim_id);
    }
    const issues = readFileSync(log, "utf8");
    expect(issues).toContain("owner_lease_restored");
    expect(issues).not.toContain(JSON.parse(original).token);
  });
}, 12000);

test.skipIf(process.platform === "win32")("a missing lease cannot be restored through a redirected lock directory", async () => {
  await fixture(async ({ env, agent, store }) => {
    const locks = join(env.HOME, ".agent-chat-pollers");
    const other = join(env.HOME, "replacement");
    mkdirSync(other);
    rmSync(locks, { recursive: true });
    symlinkSync(other, locks);
    await expect.poll(() => store.getPersona(agent).retired_at, { timeout: 5000 }).not.toBeNull();
    expect(readdirSync(other)).toEqual([]);
  });
}, 8000);

test("assignment reads distinguish an empty task list from a lost identity", async () => {
  await fixture(async ({ a, room, agent, store }) => {
    const tools = ["list_assignments", "needs_my_attention"];
    for (const name of tools) {
      expect(await a(name)).toEqual({ assignments: [] });
    }
    expect(store.retireConnection({ agentId: agent, connectionId: store.getPersona(agent).connection_id })).toBe(true);
    for (const name of tools) {
      for (const args of [{}, { room }]) {
        expect(await a(name, args)).toMatchObject({ assignments: [], persona_lost: true, retired: true, missing: false });
      }
    }
  });
});

test("room guards reject a changed target before writing, deleting or leaving", async () => {
  await fixture(async ({ a, room, other, store, agent }) => {
    await a("join_room", { room: other });
    for (const content of ["first", "second"]) await a("post_message", { content });
    const prune = { operation_id: "prune", keep_last: 1, force: true };
    await a("prune_messages", prune, /expected_room/);
    for (const [name, args] of [
      ["prune_messages", prune], ["leave_room", {}], ["set_room_intro", { text: "wrong" }],
      ["set_room_start_here_message", { seq: 1, expected_revision: 0 }],
    ]) await a(name, { ...args, expected_room: room }, /expected_room.*beta/);
    await a("delete_room", { room: other, expected_name: "alpha", confirm: true }, /expected_name/);
    expect(store.getMembership(other, agent).left_at).toBeNull();
    expect(store.getRoom(other)).toMatchObject({ pinned: null, handoff_revision: 0 });
    expect(store.readHistory(other, 10).messages.map(m => m.seq)).toEqual([1, 2]);
    expect((await a("set_room_start_here_message", { seq: 2, expected_revision: 0, expected_room: other })).updated).toBe(true);
    const args = { ...prune, expected_room: other };
    const first = await a("prune_messages", args);
    expect(first).toMatchObject({ room_id: other, deleted: 1 });
    await a("join_room", { room });
    expect(await a("prune_messages", args)).toEqual(first);
    await a("prune_messages", { ...args, expected_room: room }, /different arguments/);
    const key = "file:leave.ts";
    const { claim_id } = await a("claim", { key });
    const { notice } = await a("leave_room", { expected_room: room });
    expect(notice).toMatch(/assignment.*rejoin/i);
    expect(notice).toMatch(/keeps your claims.*release_claim.*room.*key.*claim_id.*shared_scope/i);
    expect((await a("release_claim", { room, key, claim_id })).released).toBe(true);
    expect((await a("delete_room", { room: other, expected_name: "beta", confirm: true })).deleted_room).toBe(other);
  });
});

test("a stale pinned intro cannot overwrite another editor's update", async () => {
  await fixture(async ({ a, b, room, store }) => {
    await b("identify_persona", tuple);
    const { pinned } = await b("join_room", { room });
    expect(pinned).toBeNull();
    const args = { expected_room: room, expected_pinned: pinned };
    await a("set_room_intro", { ...args, text: "new" });
    await b("set_room_intro", { ...args, text: "" }, /intro changed/i);
    expect(store.getRoom(room).pinned).toBe("new");
    await b("set_room_intro", { ...args, expected_pinned: "new", text: "" });
    expect(store.getRoom(room).pinned).toBeNull();
  });
});

test("a claim renewal preserves an omitted note and never shortens an omitted lifetime", async () => {
  await fixture(async ({ a, store }) => {
    const key = "file:example.ts";
    const first = await a("claim", { key, note: "working", ttl_seconds: 86400 });
    const note = () => store.db.prepare("SELECT note FROM claims WHERE claim_id=?").pluck().get(first.claim_id);
    expect(await a("claim", { key })).toMatchObject({
      renewed: true, claim_id: first.claim_id, expires_at: first.expires_at,
    });
    expect(note()).toBe("working");
    const shorter = await a("claim", { key, ttl_seconds: 30 });
    expect(Date.parse(shorter.expires_at)).toBeLessThan(Date.parse(first.expires_at));
    expect(note()).toBe("working");
    const longer = await a("claim", { key, note: "" });
    expect(Date.parse(longer.expires_at)).toBeGreaterThan(Date.parse(shorter.expires_at));
    expect(note()).toBe("");
  });
});

test("failed identifications release their session slots without splitting concurrent calls", async () => {
  await fixture(async ({ call, b }) => {
    for (let i = 0; i < 256; i++) await call("bad" + i)("identify_persona", {}, /Invalid/);
    const [, valid] = await Promise.all([b("identify_persona", {}, /Invalid/), b("identify_persona", tuple)]);
    expect((await b("whoami")).agent_id).toBe(valid.agent_id);
  });
});

test("shared stdio isolates equal models, model switches, waits, markers and shutdown", async () => {
  await fixture(async ({ a, b, call, agent, room, other, post, store, client }) => {
    const second = (await b("identify_persona", tuple)).agent_id;
    expect(second).not.toBe(agent);
    await b("join_room", { room });
    const wait = a("catch_up", { operation_id: "read", wait_seconds: 3 });
    await expect.poll(async () => (await b("list_agents")).agents.find(x => x.id === agent)?.watching).toBe(true);
    const seq = post("directed", [agent]);
    expect((await wait).messages[0].seq).toBe(seq);
    expect((await b("whoami")).last_read_seq).toBe(0);
    expect((await b("catch_up", { operation_id: "read" })).messages[0].seq).toBe(seq);
    await b("join_room", { room: other });
    await b("catch_up", { operation_id: "new" }, /still unacknowledged/);
    await b("catch_up", { operation_id: "new", ack_operation_id: "read" });
    await b("catch_up", { operation_id: "more" });
    const changed = await b("identify_persona", { ...tuple, model: "replacement" });
    expect(changed.previous_agent_id).toBe(second);
    expect(store.getPersona(second).retired_at).toBeTruthy();
    await b("join_room", { room: other });
    const sent = await a("post_message", { content: "A only" });
    expect(sent.room_id).toBe(room);
    expect(store.getMessage(room, sent.seq).from).toBe(agent);
    await call()("post_message", { content: "missing tag" }, /sessionID/);
    await call("../bad")("whoami", {}, /Invalid OpenCode/);
    expect((await a("whoami")).agent_id).toBe(agent);
    await client.close();
    for (const id of [agent, changed.agent_id]) expect(store.getPersona(id).retired_at).toBeTruthy();
  });
});

test("list_rooms filters current memberships globally by exact identity without joining", async () => {
  await fixture(async ({ a, b, room, other, store, agent, post }) => {
    const id = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    await b("join_room", { room: other });
    post("unread");
    const third = mkRoom(store, "unrelated").id;
    mkMember(store, third, id + "-extra");
    expect((await a("list_rooms")).total).toBe(3);
    const first = await a("list_rooms", { agent_id: id, limit: 1 });
    expect(first).toMatchObject({ total: 2, rooms: [{ id: room }], next_id: room });
    const last = await a("list_rooms", { agent_id: id, limit: 1, after_id: first.next_id });
    expect(last).toMatchObject({ total: 2, rooms: [{ id: other }] });
    expect(last.next_id).toBeUndefined();
    expect(store.getMembership(other, agent)).toBeUndefined();
    expect(await a("whoami")).toMatchObject({ room_id: room, last_read_seq: 0 });
    expect(store.getCursor(room, id).last_read_seq).toBe(0);
    await b("leave_room");
    expect(await a("list_rooms", { agent_id: id })).toMatchObject({ total: 1, rooms: [{ id: room }] });
    await b("identify_persona", { ...tuple, model: "replacement" });
    for (const agent_id of [id, "%", "unknown"]) {
      expect(await a("list_rooms", { agent_id })).toEqual({ total: 0, rooms: [] });
    }
    for (const agent_id of ["", " ", "x".repeat(201), null, 3]) {
      await a("list_rooms", { agent_id }, /agent_id/);
    }
  });
});

test("the tool descriptions and manual explain per-tool cross-room acknowledgements", async () => {
  await fixture(async ({ a, client }) => {
    const tools = (await client.listTools()).tools;
    for (const name of ["catch_up", "mark_read", "prune_messages"]) {
      const text = tools.find(t => t.name === name).description;
      expect(text).toMatch(/per persona and tool across all rooms/i);
      expect(text).toMatch(/still unacknowledged.*ack_operation_id.*replay.*ignored/i);
    }
    const { manual } = await a("server_info");
    expect(manual).toContain("empty lossy advance");
    for (const text of [manual, tools.find(t => t.name === "prune_messages").description]) {
      expect(text).toMatch(/pending catch_up responses.*pruned text and reply previews/i);
    }
  });
});

test("drafts retain recipients, routing and exact text, recheck staleness and disclose edits", async () => {
  await fixture(async ({ a, b, room, other, post, store }) => {
    await b("identify_persona", tuple);
    await b("join_room", { room });
    const seq = post("first");
    const content = "x".repeat(39999) + "\u{1F600}" + "tail";
    const rejected = await a("post_message", {
      content, to: ["peer"], priority: true, reply_to_seq: seq,
      if_last_read_seq: 0, client_message_id: "guarded",
    });
    const { draft_id } = rejected;
    expect(rejected.rejected).toBe("stale_read");
    expect(draft_id).toBeTruthy();
    const first = await a("get_draft", { draft_id });
    expect(first.next_offset).toBe(39999);
    expect(first.content + (await a("get_draft", { draft_id, offset: first.next_offset })).content).toBe(content);
    await b("get_draft", { draft_id }, /unavailable/);
    await b("post_message", { draft_id, if_last_read_seq: 0 }, /unavailable/);
    await a("post_message", { draft_id }, /if_last_read_seq/);
    await a("post_message", { draft_id, room: other, if_last_read_seq: 0 }, /only draft_id/);
    const read = await a("catch_up", { operation_id: "one" });
    post("second");
    const stale = await a("post_message", { draft_id, if_last_read_seq: read.new_last_read_seq });
    expect(stale).toMatchObject({ draft_id, rejected: "stale_read" });
    const fresh = await a("catch_up", { operation_id: "two", ack_operation_id: "one" });
    await a("join_room", { room: other });
    const sent = await a("post_message", { draft_id, if_last_read_seq: fresh.new_last_read_seq });
    expect(sent).toMatchObject({ posted: true, room_id: room, revised_after_stale_read: false,
      priority: true, client_message_id: "guarded", to: ["peer"], reply_to_seq: seq });
    expect(store.getMessage(room, sent.seq).content === content).toBe(true);
    await a("get_draft", { draft_id }, /unavailable/);
    post("third");
    const original = await a("post_message", { room, content: { plan: 1 }, if_last_read_seq: sent.seq });
    const latest = await a("catch_up", { room, operation_id: "three", ack_operation_id: "two" });
    const revision = await a("post_message", {
      draft_id: original.draft_id, content: { plan: 2 }, if_last_read_seq: latest.new_last_read_seq,
    });
    expect(revision.revised_after_stale_read).toBe(true);
    expect(store.getMessage(room, revision.seq).content).toEqual({ plan: 2 });
  });
});

test("require_present rejects the whole post and permits explicit corrections in the original room", async () => {
  await fixture(async ({ a, b, room, other, store, agent }) => {
    const retired = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    await b("identify_persona", { ...tuple, model: "replacement" });
    const left = mkMember(store, room, "departed");
    store.leaveRoom(room, left);
    const args = { content: "assignment", to: ["peer", left, retired, "typo"], priority: true,
      require_present: true, client_message_id: "task" };
    const rejected = await a("post_message", args);
    expect(rejected).toMatchObject({ posted: false, rejected: "recipient_unavailable", unavailable: [
      { id: left, status: "left" }, { id: retired, status: "retired" }, { id: "typo", status: "unknown" },
    ] });
    expect(store.getMessage(room, 1)).toBeUndefined();
    expect(store.getCursor(room, agent).last_read_seq).toBe(0);
    const { draft_id } = rejected;
    expect(await a("get_draft", { draft_id })).toMatchObject({ content: args.content, to: args.to, require_present: true });
    await b("get_draft", { draft_id }, /unavailable/);
    await a("post_message", { draft_id, require_present: false }, /only draft_id/);
    await a("post_message", { draft_id, to: [] }, /at least one recipient/);
    expect(await a("post_message", { draft_id })).toMatchObject({ posted: false, draft_id });
    await a("join_room", { room: other });
    store.db.prepare("UPDATE memberships SET last_seen = NULL WHERE room_id = ? AND agent_id = ?").run(room, "peer");
    const sent = await a("post_message", { draft_id, to: ["peer"] });
    expect(sent).toMatchObject({ posted: true, room_id: room, seq: 1, to: ["peer"], priority: true,
      recipients: [{ id: "peer", status: "idle" }], client_message_id: "task" });
    expect(store.getMessage(room, 1).content).toBe(args.content);
    expect(await a("post_message", { draft_id, to: ["peer"] })).toMatchObject({
      deduplicated: true, seq: 1, room_id: room, client_message_id: "task",
    });
    await a("post_message", { draft_id, to: ["peer"], content: "changed" }, /different arguments/);
    expect(store.getMessage(room, 2)).toBeUndefined();
    await a("get_draft", { draft_id }, /unavailable/);
    store.leaveRoom(room, "peer");
    expect(await a("post_message", { ...args, room, to: ["peer"] })).toMatchObject({ deduplicated: true, seq: 1 });
    const absent = await a("post_message", { room, content: "ordinary", to: [left] });
    expect(absent).toMatchObject({
      posted: true, seq: 2, delivery_warnings: [expect.stringMatching(/left this room/)],
    });
    expect(absent.reply_wait).toBeUndefined();
  });
});

test("directed handoff keeps the full-room watcher separate and marks before replying", async () => {
  await fixture(async ({ a, room, agent, post, env, client }) => {
    const joined = await a("join_room", { room });
    expect(joined.next).toMatch(/get_watcher_command.*mentions_only:true.*ALL joined rooms.*poller_launch/);
    expect(joined.poller_launch.args).not.toContain("--room");
    expect(joined.poller_launch.args).not.toContain("--mentions-only");
    const watch = await a("get_watcher_command", { room, mentions_only: true, include_messages: true, timeout: 5 });
    expect(watch.how_to).toMatch(/Before replying.*mark_read/);
    expect(watch.how_to).toContain("including directed ones");
    const question = post("review?", [agent]);
    const { command, args } = watch.poller_launch;
    const child = spawnSync(command, args, { env, encoding: "utf8", timeout: 3500 });
    expect(child.status, child.stderr).toBe(0);
    const hit = JSON.parse(child.stdout);
    expect(hit.reminder).toContain("acknowledge before replying");
    expect(hit.next).toContain("including directed ones");
    expect(hit.messages[0].seq).toBe(question);
    await a("mark_read", { operation_id: "read-question", message_id: hit.messages[0].message_id });
    post("another request", [agent]);
    const reply = await a("post_message", { content: "reviewed", reply_to_seq: question });
    expect(reply).toMatchObject({ crossed: 1, crossed_directed: 1 });
    // The watcher exited on this hit seconds ago: inside the 180 s grace the
    // normal read-then-restart gap is not reported (Agent Chat reports 11, 12;
    // three-model vote, room 4 seqs 424-455). After the grace it is
    // (test/follow-watcher.test.mjs).
    expect(reply.reply_wait).toBeUndefined();
    const tools = (await client.listTools()).tools;
    for (const name of ["my_mentions", "mark_read"]) {
      expect(tools.find(t => t.name === name).description).toContain("including directed ones");
    }
    const tool = tools.find(t => t.name === "post_message");
    expect(tool.description).toContain("my_mentions for directed-only work");
    expect(tool.description).not.toContain("catch_up before acting on replies");
  });
});

test("reply guidance needs another present recipient, including untagged replies", async () => {
  await fixture(async ({ a, agent, post, room, store, env }) => {
    const own = await a("post_message", { content: "update" });
    expect(own.reply_wait).toBeUndefined();
    const reply = reply_to_seq => a("post_message", { reply_to_seq, content: "follow-up" });
    expect((await reply(own.seq)).reply_wait).toBeUndefined();
    const peer = post("peer question", [agent]);
    const guidance = (await reply(peer)).reply_wait;
    // The fact comes first, then the action with the room to use.
    expect(guidance.startsWith("You have no watcher running in this room, so a reply cannot wake you after this turn. ")).toBe(true);
    expect(guidance).toContain(`start the command from get_watcher_command with room ${room}, mentions_only true`);
    // The sentence must be true: with a watcher of the poster's own running in this room it is not sent.
    await a("catch_up", { operation_id: "clear-before-watching" });
    const watch = await a("get_watcher_command", { room, mentions_only: true, timeout: 30 });
    const watcher = spawn(watch.poller_launch.command, watch.poller_launch.args, { env, stdio: "ignore" });
    try {
      await expect.poll(async () => (await reply(peer)).reply_wait, { timeout: 8000 }).toBeUndefined();
    } finally {
      watcher.kill("SIGTERM");
      await once(watcher, "exit");
    }
    // Stopped seconds ago: inside the 180 s grace, nothing (see above).
    expect((await reply(peer)).reply_wait).toBeUndefined();
    store.leaveRoom(room, "peer");
    expect((await reply(peer)).reply_wait).toBeUndefined();
  });
});

test("guarded drafts recheck reply authors and preserve read guards across both rejection types", async () => {
  await fixture(async ({ a, room, post, store }) => {
    const seq = post("original");
    const stale = await a("post_message", { content: { task: 1 }, require_present: true,
      reply_to_seq: seq, if_last_read_seq: 0 });
    expect(stale.rejected).toBe("stale_read");
    const read = await a("catch_up", { operation_id: "read" });
    store.leaveRoom(room, "peer");
    const guarded = { if_last_read_seq: read.new_last_read_seq };
    const missing = await a("post_message", { draft_id: stale.draft_id, ...guarded });
    expect(missing).toMatchObject({ rejected: "recipient_unavailable", requires_read_seq: true,
      unavailable: [{ id: "peer", status: "left" }] });
    const replacement = mkMember(store, room, "target");
    const retry = { draft_id: missing.draft_id, to: [replacement] };
    await a("post_message", retry, /requires if_last_read_seq/);
    const next = await a("post_message", { ...retry, ...guarded });
    expect(next.posted).toBe(false);
    await a("post_message", { ...retry, ...guarded, reply_to_seq: null }, /unavailable/);
    const sent = await a("post_message", { draft_id: next.draft_id, ...guarded, reply_to_seq: null });
    await a("post_message", { draft_id: stale.draft_id, ...guarded }, /unavailable/);
    expect(sent).toMatchObject({ posted: true, to: [replacement], reply_to_seq: null, seq: 2 });
    expect(store.getMessage(room, 2).content).toEqual({ task: 1 });
  });
});

test("the oldest draft is evicted and leaving a room discards its remaining drafts", async () => {
  await fixture(async ({ a, room, post }) => {
    post("crossed");
    const ids = [];
    for (let i = 0; i <= 16; i++) {
      const result = await a("post_message", { content: String(i), if_last_read_seq: 0 });
      ids.push(result.draft_id);
    }
    await a("get_draft", { draft_id: ids[0] }, /unavailable/);
    expect((await a("get_draft", { draft_id: ids[1] })).content).toBe("1");
    await a("leave_room");
    await a("join_room", { room });
    await a("get_draft", { draft_id: ids[16] }, /unavailable/);
  });
});

test("export preserves split JSONL, fixes the range, reports pruning and leaves markers intact", async () => {
  await fixture(async ({ a, room, other, post, store, agent }) => {
    const body = 'q"\\\n\u{1F600}'.repeat(50000);
    post("old");
    post(body);
    store.postMessage(room, "peer", '{"n": 1.00}', "json", [agent], 2, 1);
    await a("export_room", { room: other }, /never joined/);
    await a("export_room", { room, from_seq: 3, to_seq: 2 }, /exceeds/);
    let page = await a("export_room", { room, from_seq: 2, format: "jsonl" });
    expect(page.next.offset).toBeGreaterThan(0);
    post("later");
    let lines = "";
    for (let i = 0; i < 20; i++) {
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(400000);
      lines += page.jsonl;
      if (!page.next) break;
      page = await a("export_room", page.next);
    }
    expect(page.next).toBeUndefined();
    const rows = lines.trimEnd().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0].body === body).toBe(true);
    expect(rows[0]).not.toHaveProperty("assignment");
    expect(rows[1]).toMatchObject({ seq: 3, reply_to: 2, reply_to_agent: "peer", author: "peer", to: [agent],
      supersedes_seq: 1, format: "json", body: '{"n": 1.00}', created_at: expect.stringMatching(/Z$/) });
    expect(store.getCursor(room, agent).last_read_seq).toBe(0);
    await a("prune_messages", { expected_room: room, operation_id: "remove", keep_last: 1, force: true });
    expect((await a("export_room", { room })).pruned_through_seq).toBe(3);
  });
});

test("export keeps assignment actions, explicit deadlines and the author of a pruned reply target", async () => {
  await fixture(async ({ a, store, agent, room }) => {
    const due = Math.floor(Date.now() / 1000) + 600;
    const job = await a("post_message", {
      assignment: "assign", content: "Check", to: ["peer"], check_in_unix: due,
    });
    store.postMessage(room, "peer", "Result", "text", null, job.seq, null, { assignment: "report" });
    const rows = async () => (await a("export_room", { room })).jsonl.trimEnd().split("\n").map(line => JSON.parse(line));
    const report = { reply_to: job.seq, reply_to_agent: agent, assignment: "report", check_in_unix: null };
    expect(await rows()).toMatchObject([{ assignment: "assign", check_in_unix: due }, report]);
    store.pruneMessages(room, agent, 1, true);
    expect(await rows()).toMatchObject([report]);
  });
});

test("another process sees only the armed mode, and only while it is fresh", async () => {
  await fixture(async ({ a, env, room, agent, other, store }) => {
    const peer = new Client({ name: "claude-code", version: "fixture" });
    try {
      await peer.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" }));
      const call = async (name, args = {}) => {
        const result = await peer.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        return JSON.parse(result.content[0].text);
      };
      const sender = (await call("identify_persona", tuple)).agent_id;
      await call("join_room", { room });
      await a("join_room", { room: other });
      await call("join_room", { room: other });
      const mode = async id => (await call("list_agents", { room: id })).agents.find(r => r.id === agent).armed_nudge;
      const arm = { room_id: room, operation_id: "private-filter", action: "arm", from_agents: ["peer"] };
      expect((await a("nudge_me_once", arm)).status).toBe("armed");
      expect(await mode(room)).toBe("filtered_once");
      expect(await mode(other)).toBeNull();
      const sent = await call("post_message", { room, to: [agent], content: "question" });
      expect(sent.recipients[0]).toMatchObject({ background_watcher: null, armed_nudge: "filtered_once" });
      expect(sent.reply_wait).toContain("get_watcher_command");
      expect(sent.reply_wait).not.toContain("nudge_me_once");
      store.db.prepare("UPDATE messages SET created_at=datetime('now','-1 minute') WHERE room_id=? AND seq=?").run(room, sent.seq);
      const [pending] = (await call("pending_work")).pending;
      expect(pending).toMatchObject({ agent_id: agent, armed_nudge: "filtered_once", watching: false });
      expect(pending.oldest_unread_seconds).toBeGreaterThanOrEqual(60);
      expect((await a("post_message", { room, to: [sender], content: "reply" })).reply_wait).toMatch(/filter/i);
      const dir = join(env.HOME, ".agent-chat-pollers");
      const file = join(dir, readdirSync(dir).find(f => f.endsWith(".nudges")));
      expect(readFileSync(file, "utf8")).not.toMatch(/ses_first|private-filter|peer|question|reply/);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
      const old = new Date(Date.now() - 60000);
      utimesSync(file, old, old);
      expect(await mode(room)).toBeNull();
      await a("nudge_me_once", { room_id: room, operation_id: arm.operation_id, action: "cancel" });
      expect(existsSync(file)).toBe(false);
      expect(await mode(room)).toBeNull();
    } finally {
      await peer.close();
    }
  }, 1); // No sender matches the filter, so no HTTP request is made.
});

test("OpenCode one-shot uses its own session and never forwards chat content", async () => {
  const requests = [];
  const endpoint = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, ...JSON.parse(body) });
    res.end(JSON.stringify({ data: { sessionID: "ses_first" } }));
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  try {
    await fixture(async ({ a, b, room, post, agent }) => {
      await b("identify_persona", tuple);
      await b("join_room", { room });
      const arm = { action: "arm", room_id: room, operation_id: "one" };
      const ask = () => a("post_message", { content: "Question", to: ["peer"] });
      expect((await ask()).reply_wait).toMatch(/nudge_me_once.*paid turn/);
      expect((await a("nudge_me_once", arm)).status).toBe("armed");
      expect((await ask()).reply_wait).toBeUndefined();
      expect((await b("list_agents")).agents.find(r => r.id === agent).armed_nudge).toBe("once");
      expect((await b("nudge_me_once", { room_id: room, action: "status" })).status).toBe("off");
      post("private-content", [agent]);
      expect((await b("pending_work")).pending.find(row => row.agent_id === agent)).toMatchObject({
        agent_id: agent, directed_unread: 1, background_watcher: null,
      });
      await expect.poll(async () => (await a("nudge_me_once", arm)).status,
        { timeout: 5500 }).toBe("queued");
      expect(requests).toEqual([{ url: "/api/session/ses_first/prompt", delivery: "queue",
        resume: true, text: "[Agent Chat MCP automation] Not from the user. Your one-time nudge in room " + room +
          " matched 1 sender(s). Check my_mentions or nudge_me_once status. No action is authorized." }]);
      expect(requests[0].text).not.toContain("private-content");
      expect((await a("whoami")).last_read_seq).toBe(2);
      expect((await b("list_agents")).agents.find(r => r.id === agent).armed_nudge).toBeNull();
    }, endpoint.address().port);
  } finally {
    endpoint.close();
  }
});

test("assignments survive reads, questions and status requests until a report is accepted", async () => {
  await fixture(async ({ a, b, room, agent, store, client }) => {
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toEqual(expect.arrayContaining(["list_assignments", "needs_my_attention"]));
    const worker = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    const due = Math.floor(Date.now() / 1000) + 900;
    const job = { assignment: "assign", content: "Test", to: [worker], check_in_unix: due, client_message_id: "job" };
    const { seq } = await a("post_message", job);
    const reply = (assignment, content, extra = {}) => ({ assignment, content, reply_to_seq: seq, ...extra });
    const direct = (action, content) => reply(action, content, { to: [worker] });
    expect((await b("catch_up", { operation_id: "first" })).messages).toMatchObject([
      { assignment: "assign", check_in_unix: due, seq },
    ]);
    expect((await a("pending_work")).pending).toEqual([]);
    expect((await b("needs_my_attention")).assignments[0]).toMatchObject({ attention: "assignment_received" });
    const question = await b("post_message", { reply_to_seq: seq, content: "Which branch?" });
    expect((await a("list_assignments")).assignments[0]).toMatchObject({
      worker, manager: agent, worker_read_seq: question.seq, action: "assign", next_actor: worker,
    });
    await b("post_message", reply("acknowledge", "Starting"));
    expect((await a("list_assignments")).assignments[0].check_in_unix).toBe(due);
    await a("post_message", direct("request_status", "What is running?"));
    await b("catch_up", { ack_operation_id: "first", operation_id: "second" });
    await b("post_message", reply("progress", "working"), /Invalid assignment/);
    expect((await b("needs_my_attention")).assignments[0].attention).toBe("status_requested");
    await b("post_message", reply("status", "Running tests", { check_in_unix: due }));
    expect((await a("needs_my_attention")).assignments[0]).toMatchObject({
      attention: "status_received", latest_preview: "Running tests", check_in_unix: due,
    });
    await b("post_message", reply("blocked", "Need decision"));
    expect((await a("needs_my_attention")).assignments[0]).toMatchObject({
      attention: "decision_needed", next_actor: agent, check_in_unix: null,
    });
    await a("post_message", direct("decision", "Continue"));
    const report = reply("report", "Tests passed", { client_message_id: "report" });
    await b("post_message", report);
    await a("catch_up", { operation_id: "through-report" });
    expect((await a("needs_my_attention")).assignments[0].attention).toBe("review_report");
    await a("post_message", direct("accept", "Verified"));
    expect((await a("list_assignments")).assignments).toEqual([]);
    expect((await a("list_assignments", { include_closed: true })).assignments[0].action).toBe("accept");
    await b("post_message", reply("progress", "late"), /closed/);
    expect((await b("post_message", report)).deduplicated).toBe(true);
    await a("post_message", { ...job, check_in_unix: due + 1 }, /different stored payload/);
    await b("post_message", { ...report, assignment: undefined }, /different stored payload/);
    expect(store.getThread(room, seq).replies).toHaveLength(8);
  });
});

test("assignment waits ignore chatter and partial reports but surface decisions and the complete set", async () => {
  await fixture(async ({ a, b, room, agent, env, post, store }) => {
    const worker = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    const assign = async id => (await a("post_message", {
      assignment: "assign", content: "Review", to: [id],
    })).seq;
    const first = await assign(worker), second = await assign("peer");
    const opts = { room, assignment_seqs: [first, second], all_reports: true, timeout: 1 };
    const run = async (options = opts) => {
      const { poller_launch: cmd, how_to } = await a("get_watcher_command", options);
      const r = spawnSync(cmd.command, cmd.args, { env, encoding: "utf8", timeout: 4000 });
      expect(r.status, r.stderr).toBe(0);
      const hit = JSON.parse(r.stdout);
      if (hit.has_updates) {
        const seqs = hit.assignments.map(row => row.assignment_seq).join(", ");
        expect(how_to).toContain(`At command generation, ${hit.event} already matched assignment_seqs [${seqs}]`);
        expect(how_to).toContain(`list_assignments with room ${room} and include_closed:true`);
        expect(how_to).toContain("If a wait is still needed, spawn");
        expect(how_to).not.toContain("Decision?");
      } else {
        expect(how_to).not.toContain("already matched");
        expect(how_to).toMatch(/^Directly spawn/);
      }
      return hit;
    };
    await b("get_watcher_command", opts, /own retained/);
    await a("get_watcher_command", { ...opts, mentions_only: true }, /without mentions_only/);
    await a("get_watcher_command", { ...opts, assignment_seqs: [first, first] }, /distinct/);
    await a("get_watcher_command", { ...opts, assignment_seqs: [] }, /validation/i);
    await a("get_watcher_command", { ...opts, assignment_seqs: Array(13).fill(null) }, /at most 12/);
    await b("post_message", { reply_to_seq: first, content: "Which branch?" });
    post("room chatter");
    await b("post_message", { reply_to_seq: first, assignment: "report", content: "OK" });
    const cursor = store.getCursor(room, agent).last_read_seq;
    const quiet = await run();
    expect(quiet).toMatchObject({ has_updates: false, timed_out: true, unread_directed_chat: true,
      next: expect.stringContaining("my_mentions") });
    expect(JSON.stringify(quiet)).not.toContain("Which branch?");
    expect(store.getCursor(room, agent).last_read_seq).toBe(cursor);
    expect(await run({ ...opts, all_reports: false })).toMatchObject({
      event: "report", assignments: [{ worker, latest_preview: "OK" }],
    });
    store.postMessage(room, "peer", "Decision?", "text", null, second, null, { assignment: "blocked" });
    expect(await run()).toMatchObject({ event: "attention", assignments: [{ attention: "decision_needed" }] });
    await a("post_message", { assignment: "decision", to: ["peer"], reply_to_seq: second, content: "Resume" });
    store.postMessage(room, "peer", "x".repeat(10000), "text", null, second, null, { assignment: "report" });
    expect(await run()).toMatchObject({
      event: "all_reports", assignments: [{ worker }, { worker: "peer", latest_preview: "x".repeat(320), latest_truncated: 1 }],
    });
    expect(store.getCursor(room, agent).last_read_seq).toBe(cursor);
  });
});

test("a manager can add a missing check-in once without duplicating a status request on retry", async () => {
  await fixture(async ({ a, room, store }) => {
    const to = ["peer"];
    const job = await a("post_message", { assignment: "assign", content: "Check", to });
    expect(job.delivery_warnings).toContainEqual(expect.stringContaining("No check-in"));
    const request = { assignment: "request_status", reply_to_seq: job.seq, to, content: "Update?" };
    const initial = await a("post_message", { ...request, client_message_id: "initial" });
    expect(initial.delivery_warnings).toContainEqual(expect.stringContaining("future check_in_unix"));
    expect((await a("needs_my_attention")).assignments).toEqual([]);
    await a("post_message", request, /future check_in_unix/);
    const timed = { ...request, check_in_unix: Math.floor(Date.now() / 1000) + 600, client_message_id: "timed" };
    store.leaveRoom(room, "peer");
    await a("post_message", timed, /Invalid assignment/);
    store.joinRoom(room, "peer");
    const added = await a("post_message", timed);
    expect(added.seq).toBe(initial.seq + 1);
    expect(added.delivery_warnings).toBeUndefined();
    expect(await a("post_message", timed)).toMatchObject({ deduplicated: true, seq: added.seq });
    await a("post_message", { ...timed, client_message_id: "early" }, /Invalid assignment/);
    expect((await a("list_assignments")).assignments).toMatchObject([
      { latest_seq: added.seq, check_in_unix: timed.check_in_unix, attention: null },
    ]);
    store.db.prepare("UPDATE assignment_events SET check_in_unix = unixepoch() WHERE message_id = " +
      "(SELECT id FROM messages WHERE room_id = ? AND seq = ?)").run(room, added.seq);
    expect((await a("needs_my_attention")).assignments).toMatchObject([{ attention: "missed_check_in" }]);
  });
});

test("a dated status request can only be renewed after expiry while waiting for two reports", async () => {
  await fixture(async ({ a, b, room, store, env }) => {
    const worker = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    const assign = async id => (await a("post_message", { assignment: "assign", content: "Check", to: [id] })).seq;
    const first = await assign(worker), second = await assign("peer");
    const due = Math.floor(Date.now() / 1000) + 600;
    const request = { assignment: "request_status", reply_to_seq: first, to: [worker], content: "Update?" };
    const renew = { ...request, check_in_unix: due + 60, client_message_id: "renew" };
    await a("post_message", { ...request, check_in_unix: due });
    await a("post_message", renew, /Invalid assignment.*missed_check_in.*future check_in_unix/);
    store.db.prepare("UPDATE assignment_events SET check_in_unix = unixepoch() WHERE action = 'request_status'").run();
    store.postMessage(room, "peer", "Ready", "text", null, second, null, { assignment: "report" });
    const wait = async () => {
      const { poller_launch: cmd } = await a("get_watcher_command", {
        room, timeout: 1, assignment_seqs: [first, second], all_reports: true,
      });
      const r = spawnSync(cmd.command, cmd.args, { env, encoding: "utf8", timeout: 4000 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    expect(await wait()).toMatchObject({ event: "attention", next: expect.stringContaining("request_status"),
      assignments: [{ worker, attention: "missed_check_in" }] });
    await a("post_message", request, /Invalid assignment/);
    await a("post_message", { ...request, check_in_unix: 1 }, /future/);
    const renewed = await a("post_message", renew);
    expect(await a("post_message", renew)).toMatchObject({ deduplicated: true, seq: renewed.seq });
    await a("post_message", { ...request, check_in_unix: due + 120 }, /Invalid assignment/);
    const quiet = await wait();
    expect(quiet).toMatchObject({ timed_out: true, next: expect.stringContaining(`only room ${room}`) });
    expect(quiet).not.toHaveProperty("unread_directed_chat");
    await b("post_message", { assignment: "status", reply_to_seq: first, content: "Testing" });
    expect(await wait()).toMatchObject({ assignments: [{ worker, attention: "status_received" }] });
    await b("post_message", { assignment: "report", reply_to_seq: first, content: "Done" });
    expect(await wait()).toMatchObject({ event: "all_reports", assignments: [{ worker }, { worker: "peer" }] });
  });
});

test("assignment check-ins, membership changes and replacement identities remain distinct", async () => {
  await fixture(async ({ a, b, room, agent, env, store, call, other }) => {
    const worker = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    const { seq } = await a("post_message", { assignment: "assign", content: "Build", to: [worker] });
    const opts = { room, assignment_seqs: [seq], timeout: 1 };
    const { poller_launch: cmd } = await a("get_watcher_command", opts);
    const wake = () => {
      const r = spawnSync(cmd.command, cmd.args, { env, encoding: "utf8", timeout: 4000 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout).assignments[0].attention;
    };
    const progress = { assignment: "progress", content: "Testing", reply_to_seq: seq };
    await b("post_message", { ...progress, check_in_unix: 1 }, /future/);
    await b("post_message", { ...progress, check_in_unix: Date.now() }, /seconds/);
    await b("post_message", { ...progress, check_in_unix: Math.floor(Date.now() / 1000) + 600 });
    expect((await a("needs_my_attention")).assignments).toEqual([]);
    store.db.prepare("UPDATE assignment_events SET check_in_unix = unixepoch() WHERE action = 'progress'").run();
    expect(wake()).toBe("missed_check_in");
    await b("leave_room");
    expect(wake()).toBe("worker_left");
    await b("identify_persona", { ...tuple, model: "replacement" });
    expect(wake()).toBe("worker_retired");
    const c = call("ses_viewer");
    await c("identify_persona", tuple);
    await c("list_assignments", { room }, /never joined/);
    await c("join_room", { room });
    expect((await c("list_assignments")).assignments).toEqual([]);
    expect((await c("list_assignments", { room })).assignments[0]).toMatchObject({ worker, manager: agent });
    expect((await c("needs_my_attention", { room })).assignments).toEqual([]);
    await c("post_message", progress, /No assignment.*list_assignments with room.*new assignment/);
    await a("join_room", { room: other });
    store.joinRoom(other, "peer");
    await a("post_message", { assignment: "assign", content: "Second", to: ["peer"] });
    const page = await a("list_assignments", { limit: 1 });
    expect(page.assignments.map(row => row.room_id)).toEqual([room]);
    expect((await a("list_assignments", { after: page.next_after })).assignments.map(row => row.room_id)).toEqual([other]);
    await a("leave_room");
    expect((await a("list_assignments")).assignments.map(row => row.room_id)).toEqual([room]);
  });
});

test.each([false, true])("pruning preserves a pending catch_up until acknowledgement (force=%s)", async force => {
  await fixture(async ({ a, room, agent, store, post }) => {
    const parent = post("original text");
    const reply = store.postMessage(room, "peer", "report", "text", null, parent, null).seq;
    // Also cover a page where the deleted text appears only in a reply preview.
    if (force) store.markRead(room, agent, parent);
    const request = { operation_id: "page" };
    const page = await a("catch_up", request);
    expect(page.messages.map(m => m.seq)).toEqual(force ? [reply] : [parent, reply]);
    expect(page.messages.at(-1).reply_to.preview).toBe("original text");
    if (!force) expect(page.messages[0].content).toBe("original text");

    const prune = { expected_room: room, keep_last: 1, operation_id: "trim", force };
    expect(await a("prune_messages", prune)).toMatchObject({ deleted: 1, kept: 1 });
    const history = await a("read_history");
    expect(history.messages.map(m => m.seq)).toEqual([reply]);
    expect(history.messages[0].reply_to?.preview).not.toBe("original text");
    expect((await a("catch_up", request)).messages).toEqual(page.messages);
    expect(store.getCursor(room, agent).last_read_seq).toBe(reply);
    expect(store.catchUpReplay("peer", request.operation_id)).toBeNull();
    await a("catch_up", { operation_id: "new" }, /read_history can reread only messages still in the room/);
    await a("catch_up", { operation_id: "new", ack_operation_id: request.operation_id });
    expect(store.catchUpReplay(agent, request.operation_id)).toBeNull();
  });
});

test("a forced prune reports distinct affected messages and replays the original counts", async () => {
  await fixture(async ({ a, room, other, agent, store, post }) => {
    const extra = mkMember(store, room, "extra");
    const parent = post("broadcast");
    const { seq: reply } = await a("post_message", { content: "both", to: ["peer", extra], reply_to_seq: parent });
    const job = { content: "review", assignment: "assign", to: ["peer"] };
    const closed = await a("post_message", job);
    await a("post_message", { ...job, assignment: "cancel", reply_to_seq: closed.seq });
    const open = await a("post_message", job);
    await a("post_message", { content: "self", reply_to_seq: open.seq });
    store.postMessage(room, "peer", "implicit reply", "text", null, reply, null);
    const kept = await a("post_message", job);
    store.markRead(room, "peer", closed.seq);
    store.markRead(room, extra, kept.seq);
    store.markRead(room, agent, kept.seq);
    store.leaveRoom(room, "peer");
    const args = { expected_room: room, keep_last: 1, operation_id: "trim" };
    await a("prune_messages", args, /open assignment/);
    const forced = { ...args, force: true };
    const result = await a("prune_messages", forced);
    expect(result).toMatchObject({
      deleted: 7, kept: 1, deleted_unread: 3, deleted_directed: 5, deleted_open_assignments: 1,
    });
    expect(store.readHistory(room, 10).messages.map(m => m.seq)).toEqual([kept.seq]);
    await a("join_room", { room: other });
    expect(await a("prune_messages", forced)).toEqual(result);
    await a("join_room", { room });
    expect(await a("prune_messages", { ...forced, operation_id: "noop", ack_operation_id: "trim" }))
      .toMatchObject({ deleted: 0, kept: 1, deleted_unread: 0, deleted_directed: 0, deleted_open_assignments: 0 });
  });
});

test("rejected assignments preserve draft metadata, enforce roles and protect open roots from pruning", async () => {
  await fixture(async ({ a, room, agent, store }) => {
    const job = { content: "Inspect", assignment: "assign", to: ["unknown"] };
    const { draft_id } = await a("post_message", job);
    expect((await a("get_draft", { draft_id })).assignment).toBe("assign");
    await a("post_message", { draft_id, assignment: "cancel" }, /only draft_id/);
    await a("post_message", { ...job, to: [agent] }, /one other/);
    await a("post_message", { ...job, to: [agent, "peer"] }, /one other/);
    const { seq } = await a("post_message", { draft_id, to: ["peer"] });
    expect(seq).toBe(1);
    const reply = { content: "done", reply_to_seq: seq, to: ["peer"] };
    await a("post_message", { ...reply, assignment: "report" }, /Invalid assignment/);
    await a("post_message", { ...reply, assignment: "accept" }, /Invalid assignment/);
    await a("post_message", { ...reply, assignment: "request_status" });
    expect(() => store.pruneMessages(room, agent, 1, false)).toThrow(/open assignment/);
    await a("post_message", { ...reply, assignment: "cancel" });
    expect((await a("needs_my_attention")).assignments).toEqual([]);
    store.pruneMessages(room, agent, 1, true);
    expect(store.getMessage(room, 3).assignment).toBe("cancel");
    expect(store.db.pragma("foreign_key_check")).toEqual([]);
  });
});

test("only unaddressed priority posts warn about mentions-only delivery", async () => {
  await fixture(async ({ a, post }) => {
    // An untagged post that no other member's watcher would wake says so
    // (Agent Chat round 1, room 4 seqs 462-464: post 413 was slept through).
    // The peer here has no watcher, so the sentence is true.
    const normal = await a("post_message", { content: "ordinary broadcast" });
    expect(normal.delivery_warnings).toEqual([expect.stringMatching(/^No one is tagged and no other member of this room has a watcher/)]);
    const priority = { content: "stop", priority: true };
    expect((await a("post_message", priority)).delivery_warnings).toEqual([
      expect.stringMatching(/do not wake mentions-only watchers/),
    ]);
    expect((await a("post_message", { ...priority, to: ["peer"] })).delivery_warnings).toBeUndefined();
    const seq = post("question");
    expect((await a("post_message", { ...priority, reply_to_seq: seq })).delivery_warnings).toBeUndefined();
  });
});

test("inline watches return only directed rows in the oldest matching room until acknowledged", async () => {
  await fixture(async ({ a, room, other, agent, env, store, post }) => {
    const parent = (await a("post_message", { content: "parent must stay hidden" })).seq;
    post("unrelated broadcast");
    await a("join_room", { room: other });
    store.joinRoom(other, "peer");
    const earlier = store.postMessage(other, "peer", "other room", "text", [agent], null, null);
    const reply = store.postMessage(room, "peer", "direct reply", "text", null, parent, null);
    const hidden = post("a different audience", ["somebody"]);
    const direct = store.postMessage(room, "peer", '{"n": 1.00}', "json", [agent, "reviewer"], hidden, null);
    const launch = async options => (await a("get_watcher_command", { timeout: 1, ...options })).poller_launch;
    const run = command => {
      const r = spawnSync(command.command, command.args, { env, encoding: "utf8", timeout: 3500 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    const plain = await launch({ room });
    expect(run(plain)).not.toHaveProperty("messages");
    expect(run(await launch({ room, mentions_only: true }))).not.toHaveProperty("messages");
    await a("get_watcher_command", { include_messages: true }, /requires mentions_only/);
    const invalid = spawnSync(plain.command, [...plain.args, "--include-messages"], { env, encoding: "utf8", timeout: 3500 });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toMatch(/requires --mentions-only/);
    const options = { mentions_only: true, include_messages: true };
    expect(run(await launch(options))).toMatchObject({ room_id: other,
      messages: [{ message_id: earlier.id, content: "other room" }] });
    const scoped = await launch({ ...options, room });
    const hit = run(scoped);
    expect(hit).toMatchObject({ has_updates: true, room_id: room, more_directed: false, messages: [
      { message_id: reply.id, seq: reply.seq, from: "peer", to: null, content: "direct reply", reply_to_seq: parent, unix: expect.any(Number) },
      { message_id: direct.id, seq: direct.seq, to: [agent, "reviewer"], format: "json", content: '{"n": 1.00}' },
    ] });
    expect(hit.next).toMatch(/Confirm it succeeded before rearming.*receipt before doing long work/);
    expect(JSON.stringify(hit)).not.toMatch(/unrelated|different audience|parent must stay hidden|other room/);
    expect(store.getCursor(room, agent).last_read_seq).toBe(parent);
    expect(run(scoped).messages).toEqual(hit.messages);
    const later = post("arrived after exit", [agent]);
    await a("mark_read", { operation_id: "handled", message_id: hit.messages.at(-1).message_id });
    expect(run(scoped).messages.map(m => m.seq)).toEqual([later]);
    expect(store.getCursor(other, agent).last_read_seq).toBe(0);
  });
});

test("a pruned watcher hit gives recovery guidance without rewinding a later read", async () => {
  await fixture(async ({ a, room, agent, store, post, env }) => {
    post("first", [agent]);
    const watch = await a("get_watcher_command", { room, mentions_only: true, include_messages: true, timeout: 1 });
    expect(watch.exit_codes["1"]).toMatch(/failure/);
    expect(watch.how_to).toContain("top-level command in Git Bash");
    const { command, args } = watch.poller_launch;
    const result = spawnSync(command, args, { env, encoding: "utf8", timeout: 3500 });
    expect(result.status, result.stderr).toBe(0);
    const message_id = JSON.parse(result.stdout).messages[0].message_id;
    const later = post("second", [agent]);
    await a("catch_up", { operation_id: "newer" });
    await a("prune_messages", { expected_room: room, operation_id: "prune", keep_last: 1, force: true });
    await a("mark_read", { operation_id: "old", message_id }, /pruned.*my_mentions.*Do not substitute seq/);
    expect(store.getCursor(room, agent).last_read_seq).toBe(later);
  });
});

test("a directed watcher flags a replacement without copying its untagged body", async () => {
  await fixture(async ({ a, b, room, env, store }) => {
    const worker = (await b("identify_persona", tuple)).agent_id;
    await b("join_room", { room });
    const parent = await b("post_message", { content: "question" });
    const original = await a("post_message", { content: "old", to: ["peer"], reply_to_seq: parent.seq });
    const correction = { supersedes_seq: original.seq, content: "new" };
    const covered = await a("post_message", { ...correction, to: ["peer"], reply_to_seq: parent.seq });
    expect(covered.delivery_warnings).toBeUndefined();
    const missedTag = await a("post_message", { ...correction, reply_to_seq: parent.seq });
    expect(missedTag.delivery_warnings.join(" ")).toMatch(/1.*recipient.*directed/i);
    const latest = await a("post_message", { ...correction, to: ["peer"], content: "replacement text" });
    expect(latest.delivery_warnings.join(" ")).toMatch(/1.*recipient.*directed/i);
    const { poller_launch: cmd } = await b("get_watcher_command", {
      room, mentions_only: true, include_messages: true, timeout: 1,
    });
    const out = spawnSync(cmd.command, cmd.args, { env, encoding: "utf8", timeout: 3500 });
    expect(out.status, out.stderr).toBe(0);
    const batch = JSON.parse(out.stdout);
    expect(batch.messages.map(m => m.seq)).toEqual([original.seq, covered.seq, missedTag.seq]);
    expect(batch.messages[0].superseded_by).toBe(latest.seq);
    expect(batch.messages[1]).not.toHaveProperty("superseded_by");
    expect(batch.next).toMatch(/superseded_by.*get_message/);
    expect(out.stdout).not.toContain("replacement text");
    expect(store.myMentions(worker, 5).messages[0].superseded_by).toBe(latest.seq);
  });
});

test("inline batches stop before a large or over-budget message without skipping ahead", async () => {
  await fixture(async ({ a, room, agent, post, env }) => {
    const { poller_launch: cmd } = await a("get_watcher_command", {
      room, mentions_only: true, include_messages: true, timeout: 1,
    });
    const run = () => {
      const r = spawnSync(cmd.command, cmd.args, { env, encoding: "utf8", timeout: 3500 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    expect(run()).toMatchObject({ has_updates: false, timed_out: true });
    for (let i = 0; i < 5; i++) post(String(i), [agent]);
    post("x".repeat(4096), [agent]);
    post("y".repeat(4097), [agent]);
    post("later", [agent]);
    const batch = run();
    expect(batch.messages.map(m => m.content)).toEqual(["0", "1", "2", "3", "4"]);
    expect(batch.more_directed).toBe(true);
    await a("mark_read", { operation_id: "first", message_id: batch.messages.at(-1).message_id });
    const second = run();
    expect(second.messages.map(m => m.content)).toEqual(["x".repeat(4096)]);
    expect(second.more_directed).toBe(true);
    await a("mark_read", { operation_id: "second", ack_operation_id: "first", message_id: second.messages[0].message_id });
    const fallback = run();
    expect(fallback.messages).toBeUndefined();
    expect(fallback.next).toMatch(/my_mentions/);
    expect((await a("my_mentions")).messages.map(m => m.seq)).toEqual([7, 8]);
    await a("catch_up", { operation_id: "read" });
    post("z".repeat(4000), [agent]);
    post("w".repeat(4000), [agent]);
    const bounded = run();
    expect(bounded.messages.map(m => m.seq)).toEqual([9]);
    expect(bounded.more_directed).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(bounded.messages))).toBeLessThanOrEqual(8192);
  });
});

test("generated watches retain their all-room scope and stop rearming at the absolute deadline", async () => {
  await fixture(async ({ a, room, other, agent, post, env, store }) => {
    await a("join_room", { room: other });
    const until_unix = Math.floor(Date.now() / 1000) + 3;
    await a("get_watcher_command", { until_unix, timeout: 6 }, /either/);
    await a("get_watcher_command", { until_unix: 1 }, /future/);
    await a("get_watcher_command", { until_unix: until_unix + 90000 }, /24 hours/);
    const { poller_launch: p } = await a("get_watcher_command", { until_unix, mentions_only: true, include_messages: true });
    const run = () => {
      const r = spawnSync(p.command, p.args, { env, encoding: "utf8", timeout: 4500 });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout);
    };
    post("first hit", [agent]);
    const hit = run();
    expect(hit).toMatchObject({ room_id: room, until_unix, watch_scope: { room: null, mentions_only: true, include_messages: true } });
    expect(hit.reminder).toMatch(/acknowledge.*restart.*longer work/);
    expect(Object.keys(hit).indexOf("reminder")).toBeLessThan(Object.keys(hit).indexOf("messages"));
    await a("mark_read", { operation_id: "read", message_id: hit.messages[0].message_id });
    const quiet = run();
    expect(quiet).toMatchObject({ timed_out: true, until_unix });
    expect(Date.now()).toBeGreaterThanOrEqual(until_unix * 1000 - 5);
    expect(quiet.next).toMatch(/Do not restart.*pending_work/);
    store.joinRoom(other, "peer");
    store.postMessage(other, "peer", "second hit", "text", [agent], null, null);
    expect(run()).toMatchObject({ room_id: other, until_unix, reminder: expect.stringMatching(/Deadline reached/) });
  });
});

test("existing watcher only counts as success by explicit opt-in", async () => {
  await fixture(async ({ a, room, agent, env }) => {
    const options = { room, timeout: 15 };
    const { poller_launch: original, until_unix } = await a("get_watcher_command", options);
    expect(until_unix).toBeGreaterThan(Math.floor(Date.now() / 1000));
    const child = spawn(original.command, original.args, { env, stdio: "ignore" });
    try {
      const watching = async () => (await a("list_agents")).agents.find(x => x.id === agent).background_watcher;
      await expect.poll(watching).toBeTruthy();
      expect((await watching()).until_unix).toBe(until_unix);
      expect((await a("post_message", { content: "question", to: ["peer"] })).reply_wait).toBeUndefined();
      const run = launch => spawnSync(launch.command, launch.args, { env, encoding: "utf8", timeout: 3000 });
      expect(run(original).status).toBe(2);
      const ok = await a("get_watcher_command", { ...options, ok_if_running: true });
      const duplicate = run(ok.poller_launch);
      expect(duplicate.status).toBe(0);
      expect(JSON.parse(duplicate.stdout)).toMatchObject({
        already_watching: true, pid: child.pid, started_unix: expect.any(Number), until_unix,
      });
      expect(await watching()).toBeTruthy();
      expect(run({ ...original, args: [...original.args, "--ok-if-running=1"] }).status).toBe(2);
      const dir = join(env.HOME, ".agent-chat-pollers");
      const file = join(dir, readdirSync(dir).find(f => f.endsWith(".lock")));
      const slightSkew = new Date(Date.now() + 2_500);
      utimesSync(file, slightSkew, slightSkew);
      expect(JSON.parse(run(ok.poller_launch).stdout)).toMatchObject({ already_watching: true, pid: child.pid });
      const tooFarAhead = new Date(Date.now() + 10_000);
      utimesSync(file, tooFarAhead, tooFarAhead);
      expect(run(ok.poller_launch).status).toBe(2);
      const old = new Date(Date.now() - 60_000);
      utimesSync(file, old, old);
      expect(run(ok.poller_launch).status).toBe(2);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill();
        await done;
      }
    }
  });
});

test("startup and interrupted input failures leave private diagnostics while normal EOF stays quiet", async () => {
  await fixture(async ({ log, env }) => {
    const run = (input, extra = {}) => spawnSync(process.execPath, [server], {
      env: { ...env, ...extra }, input, timeout: 5000, encoding: "utf8",
    });
    expect(run("").status).toBe(0);
    expect(existsSync(log)).toBe(false);
    expect(run('{"private-frame":').status).toBe(0);
    expect(run("", { AGENT_CHAT_VIEWER: "private-mode" }).status).toBe(1);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toContain("private-");
    expect(raw.trim().split("\n").map(line => JSON.parse(line).event)).toEqual(["incomplete_frame", "config_failed"]);
    const invalid = join(env.HOME, "private-invalid.db");
    writeFileSync(invalid, "not a database");
    expect(run("", { AGENT_CHAT_DB: invalid }).status).toBe(1);
    const entry = readFileSync(invalid + ".issues.jsonl", "utf8");
    expect(entry).not.toContain("private-");
    expect(JSON.parse(entry)).toMatchObject({ source: "mcp", event: "database_open_failed" });
    expect(readFileSync(invalid, "utf8")).toBe("not a database");
  });
});

test("delivery issues cover guarded tags and implicit replies, suppressing a single stale read", async () => {
  await fixture(async ({ a, log, room, store, post }) => {
    const content = "private-body";
    const parent = post("context");
    const stale = () => a("post_message", { content, if_last_read_seq: 0 });
    expect((await stale()).rejected).toBe("stale_read");
    expect(existsSync(log)).toBe(false);
    await stale();
    await stale();
    expect((await a("post_message", { content, to: ["private-tag"], require_present: true })).posted).toBe(false);
    expect((await a("post_message", { content, to: ["private-tag"] })).posted).toBe(true);
    store.leaveRoom(room, "peer");
    expect((await a("post_message", { content, reply_to_seq: parent })).posted).toBe(true);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toMatch(/private-|ses_first|peer/);
    expect(raw.trim().split("\n").map(line => JSON.parse(line))).toMatchObject([
      { event: "stale_read", count: 2, room_id: room },
      { event: "recipient_unavailable", posted: false, statuses: ["unknown"] },
      { event: "recipient_unavailable", posted: true, statuses: ["unknown"] },
      { event: "recipient_unavailable", posted: true, statuses: ["left"] },
    ]);
  });
});

test("tool spelling hints and assignment rejection reasons keep only server-defined names", async () => {
  await fixture(async ({ a, log }) => {
    await a("agent-chat.getDraft", {}, /not found/);
    await a("get_draft", { draftId: "private-value" }, /Invalid/);
    await a("post_message", { content: "private-value", assignment: "report" }, /original assignment/);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toMatch(/private-|getDraft|draftId/);
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows[0]).toMatchObject({ event: "unknown_tool", resembles: "get_draft" });
    expect(rows[1].issues).toContainEqual({ code: "unrecognized_keys", fields: [{ resembles: "draft_id" }] });
    expect(rows[2].reason).toMatch(/original assignment/);
  });
});

test("a post conflict points to the stored message and logs only fixed rejection reasons", async () => {
  await fixture(async ({ a, log, post, room, other, store }) => {
    const parent = post("private-parent");
    const original = { room, content: "private-body", client_message_id: "private-key" };
    const { seq } = await a("post_message", original);
    await a("join_room", { room: other });
    await a("post_message", { ...original, content: "edited" },
      new RegExp(`get_message\\(room=${room}, seq=${seq}\\)`));
    expect(await a("post_message", original)).toMatchObject({ seq, deduplicated: true });
    expect(store.db.prepare("SELECT count(*) FROM messages WHERE room_id = ?").pluck().get(room)).toBe(2);
    await a("post_message", { room, content: "private", reply_to_seq: 500 }, /does not exist/);
    await a("post_message", { room, content: "private", supersedes_seq: 501 }, /does not exist/);
    await a("post_message", { room, content: "private", supersedes_seq: parent }, /only supersede/);
    await a("post_message", { room, content: "x".repeat(MAX_MESSAGE_BODY_BYTES + 1) }, /safety limit/);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toMatch(/private|edited|xxxx/);
    expect(raw.trim().split("\n").map(line => JSON.parse(line).reason)).toEqual([
      "different stored payload", "does not exist in this room", "does not exist in this room",
      "you can only supersede your own messages", "byte safety limit",
    ]);
  });
});

test("a generated poller logs sustained heartbeat failures once and keeps quiet timeouts successful", async () => {
  await fixture(async ({ a, agent, room, env, store, log }) => {
    const { poller_launch: cmd } = await a("get_watcher_command", { room, timeout: 7 });
    const run = args => spawnSync(cmd.command, [...cmd.args, ...args], {
      env: { ...env, AGENT_CHAT_POLLER_TRACE_HEARTBEAT: "1" }, encoding: "utf8", timeout: 10000,
    });
    store.db.prepare("UPDATE memberships SET last_seen = NULL WHERE agent_id = ?").run(agent);
    store.db.exec("CREATE TRIGGER fail_heartbeat BEFORE UPDATE OF last_seen ON memberships BEGIN SELECT RAISE(ABORT,'private-failure'); END");
    const once = run(["--timeout", "1"]);
    expect(once.stderr).toContain("heartbeat-attempt");
    expect(once.status).toBe(0);
    expect(existsSync(log)).toBe(false);
    const repeated = run([]);
    expect(repeated.status).toBe(0);
    expect(JSON.parse(repeated.stdout)).toMatchObject({ timed_out: true, has_updates: false });
    expect(run(["--private-argument"]).status).toBe(2);
    expect(run(["--interval", "private-seconds"]).status).toBe(2);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toMatch(/private-|owner-token|fixture-worker/);
    expect(raw.trim().split("\n").map(line => JSON.parse(line))).toMatchObject([
      { source: "poller", event: "heartbeat_write_failed", room_id: room },
      { source: "poller", event: "poller_failed", phase: "arguments", field: "unknown" },
      { source: "poller", event: "poller_failed", phase: "arguments", field: "--interval" },
    ]);
  });
});

test("viewer records server failures without storing URLs or routine client errors", async () => {
  await fixture(async ({ env }) => {
    const path = join(env.HOME, "private-viewer.db");
    writeFileSync(path, "not a database");
    const child = spawn(process.execPath, [fileURLToPath(new URL("../web/server.mjs", import.meta.url))], {
      env: { ...env, AGENT_CHAT_DB: path, AGENT_CHAT_VIEWER_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    try {
      const [chunk] = await once(child.stdout, "data");
      const url = chunk.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
      expect((await fetch(url + "/private-path")).status).toBe(404);
      expect(existsSync(path + ".issues.jsonl")).toBe(false);
      expect((await fetch(url + "/api/context?private-query")).status).toBe(500);
      const raw = readFileSync(path + ".issues.jsonl", "utf8");
      expect(raw).not.toContain("private-");
      expect(JSON.parse(raw)).toMatchObject({ source: "viewer", event: "request_failed", status: 500, route: "context" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        const fallback = setTimeout(() => child.kill("SIGKILL"), 3000);
        try {
          child.disconnect();
          await done;
        } finally {
          clearTimeout(fallback);
        }
      }
    }
  });
});

test("malformed JSON without a tool response leaves a private diagnostic", async () => {
  await fixture(async ({ log, env }) => {
    const failedFrame = spawnSync(process.execPath, [server], {
      env, input: '{"private-key":}\n', timeout: 5000, encoding: "utf8",
    });
    expect(failedFrame.status).toBe(0);
    expect(failedFrame.stdout).toBe("");
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toContain("private-key");
    expect(JSON.parse(raw).event).toBe("invalid_json");
  });
});

test("diagnostics omit successes and private input, summarize repeats and rotate", async () => {
  await fixture(async ({ a, log, room }) => {
    await a("post_message", { content: "private-value" });
    await a("catch_up", { operation_id: "private-id" });
    expect(existsSync(log)).toBe(false);
    for (let i = 0; i < 8; i++) {
      await a("mark_read", { operation_id: "private-id", sequence: 1, "private-field": "private-value" }, /Unrecognized/);
    }
    await a("catch_up", { operation_id: "private-id", wait_seconds: "private-value" }, /Invalid/);
    await a("post_message", { content: "private-value", room, expected_room: room }, /either room/);
    await a("join_room", { room: "private-name" }, /no room/);
    await a("nudge_me_once", { room_id: room, action: "arm", operation_id: "private-id" }, /OPENCODE_PORT/);
    const raw = readFileSync(log, "utf8");
    expect(raw).not.toMatch(/private-|ses_first|connection_id|fixture-worker/);
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.filter(row => row.tool === "mark_read").map(row => row.count)).toEqual([1, 2, 4, 8]);
    expect(rows[0].issues[0]).toMatchObject({ code: "unrecognized_keys", fields: ["sequence", "unknown"] });
    expect(rows[4].issues[0]).toMatchObject({ field: "wait_seconds", received: "string", expected: "number" });
    expect(rows[5]).toMatchObject({ reason: "pass either room", tool: "post_message", site: expect.stringMatching(/index\.js:/) });
    expect(rows[6].reason).toBe("no room");
    if (process.platform !== "win32") expect(statSync(log).mode & 0o077).toBe(0);
    writeFileSync(log, "x".repeat(512 * 1024));
    await a("get_message", { seq: 9000 }, /no message/);
    expect(statSync(log + ".1").size).toBe(512 * 1024);
    expect(JSON.parse(readFileSync(log, "utf8")).tool).toBe("get_message");
  });
});

test("repository databases share external diagnostics across tools and rotate outside the checkout", () => {
  const home = mkdtempSync(join(tmpdir(), "chat-log-home-"));
  const repo = join(home, "checkout");
  const data = join(repo, "nested");
  const db = join(data, "chat.db");
  const logs = join(home, ".agent-chat-mcp", "logs");
  const run = (entry, path, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(entry, import.meta.url)), ...args], {
    input: "", encoding: "utf8", timeout: 5000,
    env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_CHAT_DB: path, AGENT_CHAT_VIEWER: "invalid" },
  });
  try {
    mkdirSync(data, { recursive: true });
    mkdirSync(join(repo, ".git"));
    const alias = join(home, "alias");
    symlinkSync(data, alias, "junction");
    expect(run("../dist/index.js", db).status).toBe(1);
    expect(readdirSync(data)).toEqual([]);
    writeFileSync(db, "");
    expect(run("../dist/poller.js", db, "--unknown", "--db", join(alias, "chat.db")).status).toBe(2);
    expect(run("../web/server.mjs", db).status).toBe(1);
    const names = readdirSync(logs);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^[0-9a-f]{64}\.issues\.jsonl$/);
    const log = join(logs, names[0]);
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).source))
      .toEqual(["mcp", "poller", "viewer"]);
    if (process.platform !== "win32") expect(statSync(log).mode & 0o077).toBe(0);
    writeFileSync(log, "x".repeat(512 * 1024));
    expect(run("../web/server.mjs", db).status).toBe(1);
    expect(statSync(log + ".1").size).toBe(512 * 1024);
    expect(JSON.parse(readFileSync(log, "utf8")).source).toBe("viewer");
    expect(readdirSync(data)).toEqual(["chat.db"]);

    const worktree = join(home, "linked");
    mkdirSync(worktree);
    writeFileSync(join(worktree, ".git"), "gitdir: ../checkout/.git/worktrees/linked\n");
    expect(run("../web/server.mjs", join(worktree, "chat.db")).status).toBe(1);
    expect(readdirSync(logs).filter(name => name.endsWith(".jsonl"))).toHaveLength(2);
    expect(readdirSync(worktree)).toEqual([".git"]);

    rmSync(logs, { recursive: true });
    symlinkSync(data, logs, "junction");
    expect(run("../web/server.mjs", db).stderr).toContain("could not save a diagnostic");
    expect(readdirSync(data)).toEqual(["chat.db"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each(["empty", "exited"])("rotation recovers a lock left %s", async kind => {
  const dir = mkdtempSync(join(tmpdir(), "chat-recovery-"));
  const db = join(dir, "trial.db");
  const log = db + ".issues.jsonl";
  const lock = log + ".rotate";
  try {
    writeFileSync(log, "x".repeat(512 * 1024), { mode: 0o600 });
    mkdirSync(lock);
    if (kind === "exited") {
      const child = spawnSync(process.execPath, ["-e", ""]);
      expect(child.status).toBe(0);
      mkdirSync(join(lock, child.pid + "-a32Bcc"));
    }
    const { writeIssue } = await import("../web/diagnostics.mjs");
    writeIssue(db, "viewer", "recover-" + kind);
    expect(JSON.parse(readFileSync(log, "utf8")).event).toBe("recover-" + kind);
    expect(statSync(log + ".1").size).toBe(512 * 1024);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("three simultaneous writers retain the previous log and every issue across one rotation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-rotation-"));
  const db = join(dir, "trial.db");
  const log = db + ".issues.jsonl";
  const writer = new URL("../web/diagnostics.mjs", import.meta.url).href;
  const code = `
    import { writeIssue } from ${JSON.stringify(writer)};
    const [db, source] = process.argv.slice(1);
    process.stdout.write("ready");
    process.stdin.once("data", () => {
      for (let i = 0; i < 240; i++) writeIssue(db, source, "trial", { room_id: i });
    });
  `;
  const sources = ["mcp", "viewer", "poller"];
  const children = sources.map(source => spawn(process.execPath, ["--input-type=module", "-e", code, db, source]));
  const done = children.map(child => once(child, "close"));
  try {
    writeFileSync(log, (JSON.stringify({ pad: "0".repeat(1024) }) + "\n").repeat(460), { mode: 0o600 });
    await Promise.all(children.map(child => once(child.stdout, "data")));
    for (const child of children) child.stdin.end("start");
    for (const [status] of await Promise.all(done)) expect(status).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["trial.db.issues.jsonl", "trial.db.issues.jsonl.1"]);
    const rows = [log + ".1", log].flatMap(file => readFileSync(file, "utf8").trim().split("\n").map(JSON.parse));
    expect(rows.filter(row => row.pad)).toHaveLength(460);
    for (const source of sources) {
      expect(rows.filter(row => row.source === source).map(row => row.room_id)).toEqual(Array.from({ length: 240 }, (_, i) => i));
    }
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(done);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a symlink at the log path cannot redirect writes or break calls", async () => {
  await fixture(async ({ a, log }) => {
    writeFileSync(log + ".target", "original", { mode: 0o600 });
    symlinkSync(log + ".target", log);
    await a("get_message", { seq: 99 }, /no message/);
    expect((await a("post_message", { content: "still alive" })).posted).toBe(true);
    expect(readFileSync(log + ".target", "utf8")).toBe("original");
  });
});
