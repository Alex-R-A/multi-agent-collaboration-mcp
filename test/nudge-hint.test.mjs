import { execFileSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChatStore } from "../dist/db.js";
import { registerTerminal } from "../dist/terminal-nudge.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

// A sender whose teammate has gone silent should learn about nudge_peer from
// the reply to the post, with a seq the tool accepts, and only then.
const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const onMac = test.runIf(process.platform === "darwin");

let dir, env, store, room, client, agent, peer;
const call = async (name, args, from = client, meta = {}) => {
  const result = await from.callTool({ name, arguments: args, _meta: meta });
  expect(result.isError, result.content[0].text.slice(0, 300)).not.toBe(true);
  return JSON.parse(result.content[0].text);
};
const connect = async (name = "claude-code") => {
  const next = new Client({ name, version: "fixture" });
  await next.connect(new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: "ignore" }));
  return next;
};
const post = async (to = [peer], more = {}) =>
  call("post_message", { room, content: "private room content", ...(to ? { to } : {}), ...more });
const age = (seconds = 120) => store.db.prepare("UPDATE messages SET created_at=datetime('now', ?)").run(`-${seconds} seconds`);
const hints = reply => (reply.delivery_warnings ?? []).filter(line => line.includes("nudge_peer"));
const enable = () => writeFileSync(store.path + ".allow-terminal-nudges", "", { mode: 0o600 });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-hint-"));
  vi.stubEnv("HOME", dir);
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  store = new ChatStore(join(dir, "chat.db"));
  room = mkRoom(store, "test").id;
  peer = mkMember(store, room, "worker");
  env = { HOME: dir, PATH: dir, AGENT_CHAT_DB: store.path, AGENT_CHAT_VIEWER: "off" };
  client = await connect();
  agent = (await call("identify_persona", { brand: "fixture", model: "manager", version: "1" })).agent_id;
  await call("join_room", { room });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await client.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// The peer is an idle Claude Code session: this test process stands in for its
// MCP server, and the parent process for the Claude host.
function idleClaude() {
  enable();
  const pid = process.pid, parent = process.ppid, token = randomUUID();
  const base = join(dir, ".agent-chat-pollers");
  mkdirSync(base, { recursive: true });
  mkdirSync(join(dir, ".claude", "sessions"), { recursive: true });
  const lease = join(base, "owner-" + pid + ".lease");
  writeFileSync(lease, JSON.stringify({ pid, token }), { mode: 0o600 });
  const session = (fields = {}) => writeFileSync(join(dir, ".claude", "sessions", parent + ".json"),
    JSON.stringify({ pid: parent, kind: "interactive", entrypoint: "cli", sessionId: "first", startedAt: 1,
      status: "idle", statusUpdatedAt: Date.now() - 31000, procStart: "Thu Jan 1 01:01:01 2026", ...fields }));
  session();
  const binding = { agentId: peer, connectionId: store.getPersona(peer).connection_id };
  const close = registerTerminal(store.path, binding, token);
  expect(close).toBeTypeOf("function");
  const route = join(base, readdirSync(base).find(name => name.endsWith(".terminal")));
  const attempt = fields => writeFileSync(route, JSON.stringify({ ...JSON.parse(readFileSync(route, "utf8")), ...fields }));
  return { base, lease, session, close, attempt };
}

onMac("a post to an idle teammate names nudge_peer with the overdue seq", async () => {
  idleClaude();
  const first = await post();
  expect(hints(first)).toEqual([]);
  age();
  const second = await post();
  expect(hints(second)).toHaveLength(1);
  expect(hints(second)[0]).toContain(peer + ":");
  expect(hints(second)[0]).toContain(`room ${room}, this agent_id and seq ${first.seq}.`);
  expect(hints(second)[0]).toMatch(/The user switched nudges on here/);
  expect(hints(second)[0]).not.toContain("private room content");
  // The post just sent is too recent to nudge, so the older one stays named.
  expect(hints(await post())[0]).toContain(`seq ${first.seq}.`);
  age();
  const latest = second.seq + 1;
  expect(hints(await post())[0]).toContain(`seq ${latest}.`);
});

onMac.each([
  ["nudges are off", () => rmSync(store.path + ".allow-terminal-nudges")],
  ["the teammate is working", ({ session }) => session({ status: "busy" })],
  ["the teammate only just went idle", ({ session }) => session({ statusUpdatedAt: Date.now() - 5000 })],
  ["another session took over the tab", ({ session }) => session({ sessionId: "different" })],
  ["the teammate's server is gone", ({ lease }) => utimesSync(lease, 1, 1)],
  ["the teammate never registered", ({ close }) => close()],
  ["a watcher is running", ({ base }) => writeFileSync(join(base, "fixture.lock"), JSON.stringify({
    db: hash("sha256", realpathSync(store.path)), agent: peer, owned: true, pid: process.pid, room_id: room }))],
  ["the post was read", (_, seq) => store.db.prepare("UPDATE memberships SET last_read_seq=? WHERE agent_id=?").run(seq, peer)],
  ["the teammate has replied", (_, seq) => store.postMessage(room, peer, "answer", "text", [agent], seq, null)],
  ["this post was already nudged", ({ attempt }) =>
    attempt({ last: store.db.prepare("SELECT max(id) AS id FROM messages").get().id, at: Date.now() - 600000 })],
  ["another nudge was sent within five minutes", ({ attempt }) => attempt({ last: 0, at: Date.now() - 60000 })],
])("no suggestion when %s", async (_name, change) => {
  const peerState = idleClaude();
  const { seq } = await post();
  age();
  expect(hints(await post())).toHaveLength(1);
  store.db.prepare("DELETE FROM messages WHERE seq>?").run(seq);
  change(peerState, seq);
  expect(hints(await post())).toEqual([]);
});

onMac("only the sender's own directed posts count", async () => {
  idleClaude();
  const other = mkMember(store, room, "other");
  const later = async () => {
    store.postMessage(room, other, "from someone else", "text", [peer], null, null);
    await post(null);
    await post([other]);
    age();
  };
  await later();
  const { seq, ...first } = await post();
  expect(hints(first)).toEqual([]);
  // Newer posts that nudge_peer would refuse must not hide the one it accepts.
  await later();
  const reply = await post([peer, other]);
  expect(hints(reply)).toHaveLength(1);
  expect(hints(reply)[0]).toContain(peer + ":");
  expect(hints(reply)[0]).toContain(`seq ${seq}.`);
});

onMac("the suggested call is accepted for a Codex teammate", async () => {
  enable();
  const log = join(dir, "arguments");
  writeFileSync(join(dir, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "' + log + '"\n', { mode: 0o700 });
  const thread = randomUUID(), meta = { threadId: thread };
  const worker = await connect("codex-mcp-client");
  try {
    const { agent_id } = await call("identify_persona", { brand: "fixture", model: "codex", version: "1" }, worker, meta);
    const { poller_launch } = await call("join_room", { room }, worker, meta);
    await post([agent_id]);
    age();
    // Without a matching watcher run, nudge_peer cannot reach the thread.
    expect(hints(await post([agent_id]))).toEqual([]);
    execFileSync(process.execPath, poller_launch.args, { env: { ...env, CODEX_THREAD_ID: thread }, timeout: 5000 });
    const [hint] = hints(await post([agent_id]));
    const [, inRoom, seq] = hint.match(/room (\d+), this agent_id and seq (\d+)\./);
    const args = { room: Number(inRoom), agent_id: hint.split(":")[0], seq: Number(seq) };
    expect((await call("nudge_peer", args)).status).toBe("queued");
    expect(readFileSync(log, "utf8")).toContain(thread);
    expect(hints(await post([agent_id]))).toEqual([]);
    // A request that expired before sending may be repeated at once.
    const base = join(dir, ".agent-chat-pollers");
    const route = join(base, readdirSync(base).find(name => name.endsWith(".terminal")));
    writeFileSync(route, JSON.stringify({ ...JSON.parse(readFileSync(route, "utf8")), previous: 0, status: "expired_before_send" }));
    expect(hints(await post([agent_id]))).toHaveLength(1);
  } finally {
    await worker.close();
  }
});

test("switched-off nudges say who can turn them on", async () => {
  const { seq } = await post();
  const reply = await call("nudge_peer", { room, agent_id: peer, seq });
  expect(reply.status).toBe("disabled");
  expect(reply.next).toMatch(/only the user can turn them on/);
  const section = reply.next.match(/section "([^"]+)"/)[1];
  const guide = readFileSync(new URL("../docs/Installation.md", import.meta.url), "utf8");
  expect(guide).toContain("\n## " + section + "\n");
});

test("the introduction and the tool description lead from a silent teammate to nudge_peer", async () => {
  const intro = client.getInstructions();
  expect(intro).toMatch(/goes silent, try nudge_peer before asking the user/);
  expect(intro.length).toBeLessThan(2048);
  const { description } = (await client.listTools()).tools.find(tool => tool.name === "nudge_peer");
  expect(description).toMatch(/^Wake a teammate who has gone silent, instead of asking the user/);
  expect(description).toMatch(/That is their permission/);
});
