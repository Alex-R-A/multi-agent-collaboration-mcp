import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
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
    expect((await a("server_info")).manual).toContain("empty lossy advance");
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
    expect(rows[1]).toMatchObject({ seq: 3, reply_to: 2, author: "peer", to: [agent],
      supersedes_seq: 1, format: "json", body: '{"n": 1.00}', created_at: expect.stringMatching(/Z$/) });
    expect(store.getCursor(room, agent).last_read_seq).toBe(0);
    await a("prune_messages", { operation_id: "remove", keep_last: 1, force: true });
    expect((await a("export_room", { room })).pruned_through_seq).toBe(3);
  });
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
      expect((await a("nudge_me_once", arm)).status).toBe("armed");
      expect((await b("nudge_me_once", { room_id: room, action: "status" })).status).toBe("off");
      post("private-content", [agent]);
      expect((await b("pending_work")).pending[0]).toMatchObject({
        agent_id: agent, directed_unread: 1, background_watcher: null,
      });
      await expect.poll(async () => (await a("nudge_me_once", arm)).status,
        { timeout: 5500 }).toBe("queued");
      expect(requests).toEqual([{ url: "/api/session/ses_first/prompt", delivery: "queue",
        resume: true, text: expect.stringContaining("No action is authorized") }]);
      expect(requests[0].text).not.toContain("private-content");
      expect((await a("whoami")).last_read_seq).toBe(0);
    }, endpoint.address().port);
  } finally {
    endpoint.close();
  }
});

test("existing watcher only counts as success by explicit opt-in", async () => {
  await fixture(async ({ a, room, agent, env }) => {
    const options = { room, timeout: 15 };
    const { poller_launch: original } = await a("get_watcher_command", options);
    const child = spawn(original.command, original.args, { env, stdio: "ignore" });
    try {
      const watching = async () => (await a("list_agents")).agents.find(x => x.id === agent).background_watcher;
      await expect.poll(watching).toBeTruthy();
      const run = launch => spawnSync(launch.command, launch.args, { env, encoding: "utf8", timeout: 3000 });
      expect(run(original).status).toBe(2);
      const ok = await a("get_watcher_command", { ...options, ok_if_running: true });
      const duplicate = run(ok.poller_launch);
      expect(duplicate.status).toBe(0);
      expect(JSON.parse(duplicate.stdout)).toMatchObject({
        already_watching: true, pid: child.pid, started_unix: expect.any(Number),
      });
      expect(await watching()).toBeTruthy();
      expect(run({ ...original, args: [...original.args, "--ok-if-running=1"] }).status).toBe(2);
      const dir = join(env.HOME, ".agent-chat-pollers");
      const file = join(dir, readdirSync(dir).find(f => f.endsWith(".lock")));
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

test.skipIf(process.platform === "win32")("a symlink at the log path cannot redirect writes or break calls", async () => {
  await fixture(async ({ a, log }) => {
    writeFileSync(log + ".target", "original", { mode: 0o600 });
    symlinkSync(log + ".target", log);
    await a("get_message", { seq: 99 }, /no message/);
    expect((await a("post_message", { content: "still alive" })).posted).toBe(true);
    expect(readFileSync(log + ".target", "utf8")).toBe("original");
  });
});
