// Three watcher messages an agent meets after a wrong start. Each must say
// what to do next, and keep the beginning the issue log classifies it by.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const POLLER = join(ROOT, "dist", "poller.js");

let dir, db, lockDir, agent, room, lease;
const children = new Set();
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-chat-next-step-")));
  db = join(dir, "chat.db");
  const store = new ChatStore(db);
  room = mkRoom(store, "quiet").id;
  agent = mkAgent(store, "me");
  store.joinRoom(room, agent, {});
  store.close();
  lockDir = join(dir, ".agent-chat-pollers");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const token = randomUUID(), path = join(lockDir, `owner-${process.pid}.lease`);
  writeFileSync(path, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  const timer = setInterval(() => { const now = Date.now() / 1000; utimesSync(path, now, now); }, 1000);
  lease = { args: ["--owner-pid", String(process.pid), "--owner-token", token], stop: () => clearInterval(timer) };
});
afterEach(() => {
  lease.stop();
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  children.clear();
  rmSync(dir, { recursive: true, force: true });
});

const env = () => ({ ...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_DB: db });
const base = () => ["--agent", agent, "--room", String(room), "--db", db, ...lease.args];
const run = args => spawnSync(process.execPath, [POLLER, ...args], { env: env(), encoding: "utf8", timeout: 15_000 });
const issues = () => existsSync(db + ".issues.jsonl")
  ? readFileSync(db + ".issues.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
async function runningWatcher() {
  const child = spawn(process.execPath, [POLLER, ...base(), "--timeout", "30"], { env: env(), stdio: "ignore" });
  children.add(child);
  const locks = () => readdirSync(lockDir).filter(name => name.endsWith(".lock"));
  await expect.poll(() => locks().length && statSync(join(lockDir, locks()[0])).size, { timeout: 5000 }).toBeGreaterThan(0);
  return child;
}

test("a refused duplicate says to keep the running watcher and when a leftover lock frees itself", async () => {
  const first = await runningWatcher();
  const second = run([...base(), "--timeout", "1"]);
  expect(second.status, second.stderr).toBe(2);
  expect(second.stderr).toContain(`agent-chat-poller: watcher lock references live pid ${first.pid}; refusing a duplicate (lock: `);
  expect(second.stderr).toContain("A watcher for this agent and scope is already running: keep tracking that one and do not start another.");
  expect(second.stderr).toContain("takes this lock over once it has gone untouched for 120 seconds, so retry then.");
  expect(issues().map(entry => entry.event)).toEqual(["duplicate_watcher"]);
});

test("the opt-in answer for a running watcher says not to start another", async () => {
  const first = await runningWatcher();
  const second = run([...base(), "--timeout", "1", "--ok-if-running"]);
  expect(second.status, second.stderr).toBe(0);
  expect(JSON.parse(second.stdout)).toEqual({
    already_watching: true, pid: first.pid, started_unix: expect.any(Number),
    next: "A matching watcher is already running. Keep tracking that process and do not start another.",
  });
  expect(issues()).toEqual([]);
});

test("an unknown flag lists the valid ones and says to copy the command", () => {
  for (const flag of ["--ok-onout", "--ok-on-time-timeout", "--mentions_only"]) {
    const result = run([...base(), flag]);
    expect(result.status, flag).toBe(2);
    expect(result.stderr, flag).toContain(`agent-chat-poller: unknown argument: ${flag}. Valid flags: `);
    expect(result.stderr, flag).toContain(" --ok-on-timeout ");
    expect(result.stderr, flag).toContain("Copy the command from get_watcher_command unchanged instead of retyping it.");
  }
  // One record per start, still classified as before.
  expect(issues().map(entry => [entry.event, entry.phase, entry.field])).toEqual(Array(3).fill(["poller_failed", "arguments", "unknown"]));
});

test("a malformed or half-copied owner pair says to copy the command", () => {
  const scope = ["--agent", agent, "--room", String(room), "--db", db];
  const token = lease.args[3];
  const cases = [
    // A token cut short: seen twice in the real problem log of 2026-12-21 to 12-24.
    [[...scope, "--owner-pid", String(process.pid), "--owner-token", token.slice(0, 30)],
      "agent-chat-poller: --owner-token must be a UUID v4. ", "--owner-token"],
    [[...scope, "--owner-pid", String(process.pid)],
      "agent-chat-poller: --owner-pid and --owner-token must be supplied together. ", "--owner-pid"],
    [[...scope, "--owner-token", token],
      "agent-chat-poller: --owner-pid and --owner-token must be supplied together. ", "--owner-pid"],
  ];
  for (const [args, start] of cases) {
    const result = run([...args, "--timeout", "1"]);
    expect(result.status, start).toBe(2);
    expect(result.stderr, start).toContain(start + "Copy the command from get_watcher_command unchanged instead of retyping it.");
  }
  // One record per start, still classified by the flag the message begins with.
  expect(issues().map(entry => [entry.event, entry.phase, entry.field]))
    .toEqual(cases.map(([, , field]) => ["poller_failed", "arguments", field]));
});

test("the listed flags are exactly the ones the watcher accepts", () => {
  const listed = /Valid flags: (.+?)\. Copy the command/.exec(run(["--agent", "x", "--no-such-flag"]).stderr)[1].split(" ");
  // Read from the argument parser itself, so a flag added there cannot be forgotten here.
  const source = readFileSync(join(ROOT, "src", "poller.ts"), "utf8");
  const parsed = [...source.matchAll(/flag === "(--[a-z-]+)"/g)].map(match => match[1]);
  // --since is recognised only to be refused; --version is answered before parsing.
  const accepted = new Set([...parsed.filter(flag => flag !== "--since"), "--version"]);
  expect([...listed].sort()).toEqual([...accepted].sort());
  for (const flag of listed) {
    const result = run(flag === "--help" || flag === "--version" ? [flag] : ["--agent", "x", flag]);
    expect(result.stderr, flag).not.toContain("unknown argument");
  }
});
