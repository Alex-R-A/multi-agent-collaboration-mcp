// A --follow watcher is read through a line reader, and that reader may cut a line.
// Measured on 2026-12-25: Claude Code's Monitor passed on the first 500 characters of
// each line and dropped the rest. That is a property of the reader, not of the poller.
// The closing line had its instruction at character 524: an agent saw restart_command
// after its listening window was over, ran it, and got the same line back at once.
// So every kind of follow line says what to do within its first 300 characters.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const START = 300;
let dir, db, client, room, me, children;
const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
const now = () => Math.floor(Date.now() / 1000);

beforeEach(async () => {
  children = [];
  dir = mkdtempSync(join(tmpdir(), "agent-chat-line-start-"));
  db = join(dir, "chat.db");
  client = new Client({ name: "line-start", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(ROOT, "dist", "index.js")], stderr: "ignore",
    env: { ...process.env, HOME: dir, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" },
  }));
  me = (await call("identify_persona", { brand: "anthropic", model: "claude-opus", version: "5.6" })).agent_id;
  await call("create_room", { name: "tool-polish-ledger-agentchat-graphify" });
  room = (await call("join_room", { room: "tool-polish-ledger-agentchat-graphify" })).room_id;
}, 30_000);
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await client.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

/** Start the command the server returns. `launch` shortens this launch, in seconds. */
async function start(options, launch) {
  const { poller_launch: command } = await call("get_watcher_command", { room, ...options });
  const args = command.args.map((arg, i) => (launch && command.args[i - 1] === "--timeout" ? String(launch) : arg));
  const child = spawn(command.command, args,
    { env: { ...process.env, HOME: dir, AGENT_CHAT_DB: db }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  let out = "";
  child.stdout.on("data", (data) => { out += data; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const lines = () => out.trim().split("\n").filter(Boolean);
  const firstLine = async () => {
    for (let i = 0; i < 150 && !out.includes("\n"); i += 1) await new Promise((r) => setTimeout(r, 100));
    return lines()[0];
  };
  return { exited, lines, firstLine };
}

test("the launch ended, the window is open: start the same command again", async () => {
  const watcher = await start({ follow: true, until_unix: now() + 3600 }, 2);
  expect(await watcher.exited).toBe(0);
  const line = watcher.lines().at(-1);
  expect(JSON.parse(line)).toMatchObject({ has_updates: false, timed_out: true, follow_ended: true });
  expect(JSON.parse(line).restart_command).toContain("--follow");
  expect(line.slice(0, START)).toContain("window open: start the same command again now.");
  // The line asks the agent to act, so it says so first (owner, 2026-12-25).
  expect(JSON.parse(line).next.startsWith("ACTION: ")).toBe(true);
}, 30_000);

test("the window is over: do not restart, and there is no command to run", async () => {
  const watcher = await start({ follow: true, until_unix: now() + 4 });
  expect(await watcher.exited).toBe(0);
  const line = watcher.lines().at(-1);
  expect(JSON.parse(line)).toMatchObject({ has_updates: false, timed_out: true, follow_ended: true });
  expect(line).not.toContain("restart_command");
  expect(line.slice(0, START)).toContain("Window over: do not restart.");
}, 30_000);

test("the server is gone: get a new command", async () => {
  const watcher = await start({ follow: true, until_unix: now() + 3600 });
  await new Promise((r) => setTimeout(r, 1_500));
  await client.close();
  expect(await watcher.exited).toBe(2);
  const line = watcher.lines().at(-1);
  expect(JSON.parse(line)).toMatchObject({ has_updates: false, follow_ended: true });
  expect(line.slice(0, START)).toContain("Do what the error says.");
  expect(line.slice(0, START)).toContain("has ended; regenerate the poller command");
}, 30_000);

test("the agent left the room: stopped for good", async () => {
  const watcher = await start({ follow: true, until_unix: now() + 3600 });
  await new Promise((r) => setTimeout(r, 1_500));
  await call("leave_room");
  expect(await watcher.exited).toBe(2);
  const line = watcher.lines().at(-1);
  expect(JSON.parse(line)).toMatchObject({ has_updates: false, follow_ended: true });
  expect(JSON.parse(line).error).toMatch(/^left_/);
  expect(line.slice(0, START)).toContain("stopped for good: do not restart this command.");
}, 30_000);

test.each([[false, "catch_up room "], [true, "A message directed at you is unread in room "]])(
  "a new message (mentions only: %s): read the room, do not restart", async (mentionsOnly, instruction) => {
    const store = new ChatStore(db);
    store.postMessage(room, mkMember(store, room, "peer"), "hello", "text", [me], null, null);
    const watcher = await start({ follow: true, until_unix: now() + 3600, mentions_only: mentionsOnly });
    const line = await watcher.firstLine();
    expect(JSON.parse(line)).toMatchObject({ has_updates: true, follow: true, room_id: room });
    expect(line.slice(0, START)).toContain(`${instruction}${room}`);
    expect(line.slice(0, START)).toContain("still running, do not restart it.");
  }, 30_000);

test("a watcher of all rooms with many unread rooms still says what to do first", async () => {
  const store = new ChatStore(db);
  for (let i = 0; i < 14; i += 1) {
    const name = `room-number-${i}`;
    await call("create_room", { name });
    const id = (await call("join_room", { room: name })).room_id;
    store.postMessage(id, mkMember(store, id, `peer${i}`), "hello", "text", [me], null, null);
  }
  const { poller_launch: command } = await call("get_watcher_command", { follow: true, until_unix: now() + 3600 });
  const child = spawn(command.command, command.args,
    { env: { ...process.env, HOME: dir, AGENT_CHAT_DB: db }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  let out = "";
  child.stdout.on("data", (data) => { out += data; });
  for (let i = 0; i < 150 && !out.includes("\n"); i += 1) await new Promise((r) => setTimeout(r, 100));
  const line = out.split("\n")[0];
  expect(JSON.parse(line).new_in_rooms.length).toBeGreaterThanOrEqual(14);
  expect(line.length).toBeGreaterThan(500);
  expect(line.slice(0, START)).toContain("still running, do not restart it.");
}, 60_000);
