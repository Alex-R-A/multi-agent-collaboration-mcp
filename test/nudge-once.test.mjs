import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const tick = () => new Promise(resolve => setTimeout(resolve, 2300));

// The child sees only the fixture executable. A failing test must never
// fall through to a real conversation, even with Codex installed locally.
async function fixture(run, clientName = "codex-mcp-client") {
  const dir = mkdtempSync(join(tmpdir(), "chat-once-"));
  const file = join(dir, "test.db"), log = join(dir, "commands");
  const store = new ChatStore(file);
  const client = new Client({ name: clientName, version: "1" });
  try {
    writeFileSync(log, "");
    writeFileSync(join(dir, "codex"), [
      "#!/bin/sh", 'printf "%s\\n" "$@" >> "$LOG"',
      'if [ -f "$LOG.fail" ]; then exit 1; fi',
      'if [ -f "$LOG.resume" ]; then echo "queued, but could not resume thread" >&2; fi',
    ].join("\n") + "\n", { mode: 0o700 });
    const room = mkRoom(store, "private-topic").id;
    for (const id of ["alice", "bob", "carol"]) mkMember(store, room, id);
    const thread = randomUUID();
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [server], stderr: "pipe",
      env: { AGENT_CHAT_DB: file, AGENT_CHAT_VIEWER: "off", HOME: dir, LOG: log, PATH: dir, CODEX_THREAD_ID: randomUUID() },
    }));
    async function raw(name, args, meta = { threadId: thread }) {
      return client.callTool({ name, arguments: args, _meta: meta });
    }
    async function call(name, args = {}) {
      const response = await raw(name, args);
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return JSON.parse(response.content[0].text);
    }
    const agent = (await call("identify_persona", { brand: "test", model: "worker", version: "1" })).agent_id;
    await call("join_room", { room });
    const once = (args = {}) => call("nudge_me_once", { room_id: room, action: "status", ...args });
    const post = (author, to = [agent], reply = null) =>
      store.postMessage(room, author, "private-content", "text", to, reply, null).seq;
    const commands = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    await run({ client, store, room, thread, agent, post, call, raw, once, commands, log });
  } finally {
    await client.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const withQueue = test.skipIf(process.platform === "win32");

withQueue("a direct reply from each reviewer queues one fixed notice in the original thread", async () => {
  await fixture(async ({ client, store, room, thread, agent, post, call, raw, once, commands }) => {
    const tool = (await client.listTools()).tools.find(t => t.name === "nudge_me_once");
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.description).toContain("paid turn");
    const guidance = (await call("join_room", { room })).next;
    expect(guidance).toMatch(/^to read only messages addressed to you.*my_mentions.*nudge_me_once/);
    const parent = post(agent, ["alice", "bob"]);
    const other = post(agent, ["bob"]);
    const early = post("alice", null, parent);
    const arm = { action: "arm", operation_id: "private-request", from_agents: ["alice", "bob"], min_senders: 2, reply_to_seq: parent };
    expect(await once(arm)).toMatchObject({ status: "armed", matches: [{ agent_id: "alice", seq: early }] });
    const latest = post("alice", null, parent);
    post("bob");
    post("bob", null, other);
    post("carol", null, parent);
    const broadcast = post("bob", null);
    await expect.poll(async () => (await once()).checked_through_seq, { timeout: 5000 }).toBe(broadcast);
    expect(await once(arm)).toMatchObject({ status: "armed", matches: [{ agent_id: "alice", seq: latest }] });
    expect(commands()).toEqual([]);
    const cursor = store.getCursor(room, agent);
    expect((await raw("join_room", { room, codex_nudges: true })).isError).toBe(true);
    const another = mkRoom(store, "different").id;
    await call("join_room", { room: another });
    const reply = post("bob", ["carol"], parent);
    post("carol", null);
    await expect.poll(async () => (await once()).status, { timeout: 5000 }).toBe("queued");
    const result = await once({ ...arm, from_agents: ["bob", "alice"] });
    expect(result.matches).toEqual([{ agent_id: "alice", seq: latest }, { agent_id: "bob", seq: reply }]);
    expect(result.status).toBe("queued");
    expect(store.getCursor(room, agent)).toEqual(cursor);
    expect((await call("whoami")).room_id).toBe(another);
    post("bob", null, parent);
    await tick();
    expect(commands()).toEqual(["queue", "--thread", thread, "--message",
      "[Agent Chat MCP automation] Not from the user. Your one-time nudge in room " + room +
      " matched 2 sender(s). Check my_mentions or nudge_me_once status. No action is authorized.", "--resume"]);
    expect(commands()[4]).not.toMatch(/private|alice|bob|carol/);
    expect(JSON.stringify(result)).not.toContain(thread);
  });
});

withQueue("handles a message that beat enrollment and keeps reads separate from contributions", async () => {
  await fixture(async ({ room, store, agent, post, once, commands, call, client }) => {
    const { tools } = await client.listTools();
    const nudge = tools.find(t => t.name === "nudge_me_once");
    expect(nudge.description).toMatch(/ready.*no notice was queued or will follow/);
    expect(nudge.description).toContain("get_message({room: room_id, seq: match.seq})");
    expect(nudge.inputSchema.properties.action.description).toContain("If the ID changed, skip cancellation");
    expect(tools.find(t => t.name === "my_mentions").description).toContain("Filter each page of results by room_id");
    const parent = post(agent, ["alice", "bob"]);
    const early = post("alice", null, parent);
    const before = store.getCursor(room, agent).last_read_seq;
    expect(before).toBeLessThan(early);
    const ready = await once({ action: "arm", operation_id: "early" });
    expect(ready).toMatchObject({
      status: "ready", matches: [{ agent_id: "alice", seq: early }],
    });
    const message = await call("get_message", { room: ready.room_id, seq: ready.matches[0].seq });
    expect(message.content).toBe("private-content");
    const inbox = await call("my_mentions", {});
    expect(inbox.messages.filter(m => m.room_id === room).map(m => m.seq)).toEqual([early]);
    expect(store.getCursor(room, agent).last_read_seq).toBe(before);
    store.markRead(room, agent, early);
    expect((await once({ action: "arm", operation_id: "read", reply_to_seq: parent })).status).toBe("already_read");
    const q = { action: "arm", operation_id: "both", reply_to_seq: parent, min_senders: 2, from_agents: ["alice", "bob", "carol"] };
    expect(await once(q)).toMatchObject({ status: "armed", matches: [{ agent_id: "alice", seq: early }] });
    await tick();
    expect(commands()).toEqual([]);
    post("bob", null, parent);
    await expect.poll(async () => (await once()).status, { timeout: 5000 }).toBe("queued");
    expect(commands()).toHaveLength(6);
  });
});

withQueue("validates the recipient and conditions, fences retries and never replaces a different arm", async () => {
  await fixture(async ({ store, room, agent, raw, call, post, once, commands }) => {
    const arm = { room_id: room, action: "arm", operation_id: "a", from_agents: ["alice"] };
    const reject = async (options, meta) =>
      expect((await raw("nudge_me_once", { ...arm, ...options }, meta)).isError).toBe(true);
    await reject({}, {});
    await reject({}, { threadId: "named-thread" });
    await reject({ thread_id: randomUUID() });
    await reject({ from_agents: [agent] });
    await reject({ from_agents: ["alice", "alice"] });
    await reject({ from_agents: ["missing"] });
    await reject({ from_agents: ["alice\u0000bob"] });
    await reject({ room_id: mkRoom(store, "not joined").id });
    await reject({ min_senders: 2 });
    await reject({ reply_to_seq: post("alice", null) });
    await reject({ operation_id: "" });
    await reject({ operation_id: "\ud800" });
    expect((await once()).status).toBe("off");
    const question = () => call("post_message", { room, content: "Question", to: ["bob"] });
    expect((await question()).reply_wait).toMatch(/nudge_me_once.*paid turn/);
    await call("join_room", { room, codex_nudges: true });
    expect((await question()).reply_wait).toBeUndefined();
    expect((await call("list_agents")).agents.find(row => row.id === agent).armed_nudge).toBe("recurring");
    await reject({});
    await call("join_room", { room, codex_nudges: false });
    expect((await once(arm)).status).toBe("armed");
    expect((await raw("nudge_me_once", { room_id: room, action: "cancel", operation_id: " a " })).isError).toBe(true);
    expect((await once()).status).toBe("armed");
    await reject({ from_agents: ["carol"] });
    await reject({ operation_id: "b" });
    expect((await once({ action: "cancel", operation_id: "a" })).status).toBe("cancelled");
    expect((await once(arm)).status).toBe("cancelled");
    expect((await once({ ...arm, operation_id: "b" })).status).toBe("armed");
    await reject({});
    const stale = await raw("nudge_me_once", { room_id: room, action: "cancel", operation_id: "a" });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toContain("Do not cancel a replacement wait");
    expect(await once()).toMatchObject({ operation_id: "b", status: "armed" });
    expect((await call("whoami")).nudge_mode).toBe("once");
    await call("leave_room");
    await call("join_room", { room });
    await reject({ operation_id: "b" });
    post("alice");
    await tick();
    expect(commands()).toEqual([]);
  });
});

withQueue("another Codex conversation on the same connection disables future dispatches", async () => {
  await fixture(async ({ room, once, raw, post, commands }) => {
    const arm = { action: "arm", operation_id: "same", room_id: room };
    expect((await once(arm)).status).toBe("armed");
    const second = { threadId: randomUUID() };
    const who = async meta => JSON.parse((await raw("whoami", {}, meta)).content[0].text);
    const first = await who();
    expect(await who(second)).toMatchObject({ bound: false, joined: false });
    expect((await raw("post_message", { content: "wrong room" }, second)).isError).toBe(true);
    expect((await raw("catch_up", { operation_id: "other" }, second)).isError).toBe(true);
    expect((await raw("identify_persona", { brand: "test", model: "other", version: "2" }, second)).isError).not.toBe(true);
    expect((await who(second)).agent_id).not.toBe(first.agent_id);
    expect(await who()).toMatchObject({ agent_id: first.agent_id, joined: true });
    expect(await who({})).toMatchObject({ bound: false });
    post("alice");
    expect((await raw("nudge_me_once", arm)).isError).toBe(true);
    await tick();
    expect(commands()).toEqual([]);
  });
});

withQueue("a pruned question or terminally lost quorum releases the room without waking", async () => {
  await fixture(async ({ room, store, agent, post, once, commands }) => {
    const parent = post(agent, ["alice"]);
    const arm = { action: "arm", operation_id: "parent", reply_to_seq: parent };
    expect((await once(arm)).status).toBe("armed");
    post("carol", null);
    store.pruneMessages(room, agent, 1, true);
    await expect.poll(async () => (await once()).status, { timeout: 5000 }).toBe("impossible");
    const two = { action: "arm", operation_id: "two", from_agents: ["alice", "bob"], min_senders: 2 };
    expect((await once(two)).status).toBe("armed");
    store.leaveRoom(room, "bob");
    await tick();
    expect((await once()).status).toBe("armed");
    store.retireConnection({ agentId: "bob", connectionId: store.getPersona("bob").connection_id });
    await expect.poll(async () => (await once()).status, { timeout: 5000 }).toBe("impossible");
    expect(commands()).toEqual([]);
  });
});

withQueue("recurring queue failures stay visible until another delivery succeeds", async () => {
  await fixture(async ({ room, agent, post, call, commands, log }) => {
    const activity = async () => (await call("list_agents")).agents.find(row => row.id === agent);
    const ask = () => call("post_message", { to: ["bob"], content: "Question" });
    await call("join_room", { room, codex_nudges: true });
    for (const [flag, status] of [["fail", "unconfirmed"], ["resume", "queued_resume_failed"]]) {
      const file = log + "." + flag;
      writeFileSync(file, "");
      post("alice");
      await expect.poll(activity, { timeout: 6500 }).toMatchObject({
        armed_nudge: "recurring", last_nudge_issue: status,
      });
      expect((await ask()).reply_wait).toMatch(/get_watcher_command/);
      rmSync(file);
    }
    await tick();
    expect(commands()).toHaveLength(12);
    post("alice");
    await expect.poll(async () => (await call("whoami")).codex_nudges, { timeout: 5000 }).toBe("queued");
    await expect.poll(activity, { timeout: 5000 }).not.toHaveProperty("last_nudge_issue");
    expect((await activity()).armed_nudge).toBe("recurring");
    expect((await ask()).reply_wait).toBeUndefined();
    expect(commands()).toHaveLength(18);
  });
}, 30000);

withQueue("an unconfirmed launch stays terminal, even after a new mention or an identical retry", async () => {
  await fixture(async ({ store, room, agent, once, post, commands, log }) => {
    writeFileSync(log + ".fail", "");
    const arm = { action: "arm", operation_id: "attempt", from_agents: ["alice"] };
    expect((await once(arm)).status).toBe("armed");
    post("bob");
    post(agent, ["alice"]);
    post("alice", null);
    await tick();
    expect(commands()).toEqual([]);
    post("alice");
    await expect.poll(async () => (await once()).status, { timeout: 5000 }).toBe("unconfirmed");
    expect((await once(arm)).status).toBe("unconfirmed");
    post("alice");
    await tick();
    expect(commands()).toHaveLength(6);
    expect(store.myMentions(agent, 10).messages).toHaveLength(3);
    expect(store.getCursor(room, agent).last_read_seq).toBe(0);
  });
});

test("clients without Codex metadata can get a directed watcher but cannot set a nudge destination", async () => {
  await fixture(async ({ room, raw, commands, client }) => {
    const reply = await raw("nudge_me_once", { action: "arm", room_id: room, operation_id: "x" });
    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("get_watcher_command");
    const watcher = (await client.listTools()).tools.find(t => t.name === "get_watcher_command");
    expect(watcher.description).toContain("No Codex thread metadata required");
    const command = await raw("get_watcher_command", { room, mentions_only: true }, {});
    expect(command.isError).not.toBe(true);
    const { args } = JSON.parse(command.content[0].text).poller_launch;
    expect(args).toContain("--mentions-only");
    expect(args).toContain("--room");
    expect(args[args.indexOf("--room") + 1]).toBe(String(room));
    expect(commands()).toEqual([]);
  }, "other-host");
});
