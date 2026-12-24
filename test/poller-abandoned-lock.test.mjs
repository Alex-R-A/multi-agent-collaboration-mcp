// A watcher that is killed cannot remove its lock, and the system reuses
// process ids. A lock is therefore judged by when it was last touched: a
// running watcher touches it every few seconds.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const POLLER = join(ROOT, "dist", "poller.js");
const sleep = ms => new Promise(done => setTimeout(done, ms));

let dir, db, lockDir, agent, room, lease;
const children = new Set();
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-chat-abandoned-lock-")));
  db = join(dir, "chat.db");
  const store = new ChatStore(db);
  room = mkRoom(store, "quiet").id;
  agent = mkAgent(store, "me");
  store.joinRoom(room, agent, {});
  store.close();
  lockDir = join(dir, ".agent-chat-pollers");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  // This test process stands in for the MCP server that owns generated watchers.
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
const base = owned => ["--agent", agent, "--room", String(room), "--db", db, ...(owned ? lease.args : [])];
const locks = () => readdirSync(lockDir).filter(name => name.endsWith(".lock"));
const lockPath = () => join(lockDir, locks()[0]);
const recovered = () => existsSync(db + ".issues.jsonl")
  ? readFileSync(db + ".issues.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.event === "watcher_lock_recovered").length : 0;

function start(args) {
  const child = spawn(process.execPath, [POLLER, ...args], { env: env() });
  children.add(child);
  let stdout = "", stderr = "";
  child.stdout.on("data", data => (stdout += data));
  child.stderr.on("data", data => (stderr += data));
  const done = new Promise(resolve => child.on("close", code => resolve({ code, stdout, stderr })));
  return { child, done };
}
const run = args => spawnSync(process.execPath, [POLLER, ...args], { env: env(), encoding: "utf8", timeout: 15_000 });
// A process that is alive and is not a watcher: what a reused process id points at.
function stranger() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  children.add(child);
  return child.pid;
}
/** Leave the lock of a watcher that was killed without a chance to clean up. */
async function killedWatcherLock(owned) {
  const first = start([...base(owned), "--timeout", "30"]);
  await expect.poll(() => locks().length && statSync(lockPath()).size, { timeout: 5000 }).toBeGreaterThan(0);
  first.child.kill("SIGKILL");
  await first.done;
  expect(locks()).toHaveLength(1);
  return lockPath();
}
function pointAt(path, pid) {
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), pid }), { mode: 0o600 });
}
function touchedSecondsAgo(path, seconds) {
  const when = Date.now() / 1000 - seconds;
  utimesSync(path, when, when);
}

test("a generated watcher recovers a lock left untouched for minutes, even when its pid now belongs to another process", async () => {
  const path = await killedWatcherLock(true);
  pointAt(path, stranger());
  touchedSecondsAgo(path, 600);
  const result = run([...base(true), "--timeout", "1", "--ok-on-timeout"]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ has_updates: false, timed_out: true });
  expect(result.stderr).toBe("");
  expect(recovered()).toBe(1);
  expect(locks()).toHaveLength(0);
});

// The window between "not fresh" (30 s) and "abandoned" (120 s) stays refused:
// a live watcher that is only slow must not lose its lock.
test.each([
  [0, "refused"], [45, "refused"], [100, "refused"], [150, "recovered"],
])("a lock touched %i seconds ago with a live pid is %s", async (seconds, outcome) => {
  const path = await killedWatcherLock(true);
  const before = readFileSync(path, "utf8").length;
  pointAt(path, stranger());
  touchedSecondsAgo(path, seconds);
  const kept = readFileSync(path, "utf8");
  const result = run([...base(true), "--timeout", "1", "--ok-on-timeout"]);
  if (outcome === "refused") {
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("watcher lock references live pid");
    expect(result.stderr).toContain("refusing a duplicate");
    expect(readFileSync(path, "utf8")).toBe(kept);
    expect(recovered()).toBe(0);
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(recovered()).toBe(1);
    expect(locks()).toHaveLength(0);
  }
  expect(before).toBeGreaterThan(0);
});

test("a lock dated in the future is not treated as abandoned", async () => {
  const path = await killedWatcherLock(true);
  pointAt(path, stranger());
  touchedSecondsAgo(path, -600);
  const result = run([...base(true), "--timeout", "1", "--ok-on-timeout"]);
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toContain("refusing a duplicate");
  expect(locks()).toHaveLength(1);
});

test.each([["empty", ""], ["not JSON", "{broken"], ["without a pid", "{\"token\":\"x\"}"]])(
  "an unreadable lock (%s) is refused while fresh and recovered once it has been left untouched", async (_label, content) => {
    const path = await killedWatcherLock(true);
    writeFileSync(path, content, { mode: 0o600 });
    const fresh = run([...base(true), "--timeout", "1", "--ok-on-timeout"]);
    expect(fresh.status, fresh.stderr).toBe(2);
    expect(fresh.stderr).toContain("watcher lock metadata could not be read or validated");
    expect(readFileSync(path, "utf8")).toBe(content);
    touchedSecondsAgo(path, 600);
    const later = run([...base(true), "--timeout", "1", "--ok-on-timeout"]);
    expect(later.status, later.stderr).toBe(0);
    expect(recovered()).toBe(1);
    expect(locks()).toHaveLength(0);
  });

test("a hand-run watcher never removes an abandoned lock and names the file to remove", async () => {
  const path = await killedWatcherLock(false);
  pointAt(path, stranger());
  touchedSecondsAgo(path, 600);
  const kept = readFileSync(path, "utf8");
  const result = run([...base(false), "--timeout", "1"]);
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toContain(`stale watcher lock file: ${path}; remove only this exact file, then retry`);
  expect(result.stderr).not.toContain("refusing a duplicate");
  expect(readFileSync(path, "utf8")).toBe(kept);
});

test("two starts over one abandoned lock elect one watcher", async () => {
  const path = await killedWatcherLock(true);
  pointAt(path, stranger());
  touchedSecondsAgo(path, 600);
  const contenders = [start([...base(true), "--timeout", "4", "--ok-on-timeout"]), start([...base(true), "--timeout", "4", "--ok-on-timeout"])];
  const loser = await Promise.race(contenders.map(contender => contender.done));
  expect(loser.code, loser.stderr).toBe(2);
  expect(loser.stderr).toMatch(/live pid/);
  const active = contenders.filter(contender => contender.child.exitCode === null);
  expect(active).toHaveLength(1);
  expect(locks()).toHaveLength(1);
  expect(JSON.parse(readFileSync(lockPath(), "utf8")).pid).toBe(active[0].child.pid);
  expect((await active[0].done).code).toBe(0);
  expect(recovered()).toBe(1);
  expect(locks()).toHaveLength(0);
});

test("a running watcher whose lock was taken over stops by itself", async () => {
  // Stands for a watcher that was suspended for minutes and then resumed.
  const original = start([...base(true), "--timeout", "30", "--ok-on-timeout"]);
  await expect.poll(() => locks().length && statSync(lockPath()).size, { timeout: 5000 }).toBeGreaterThan(0);
  let successor;
  for (let attempt = 0; attempt < 4 && !successor; attempt++) {
    touchedSecondsAgo(lockPath(), 600);
    const candidate = start([...base(true), "--timeout", "12", "--ok-on-timeout"]);
    // The original touches its lock every five seconds; a touch can land first.
    const early = await Promise.race([candidate.done, sleep(1500).then(() => null)]);
    if (early === null) successor = candidate;
    else expect(early.stderr).toContain("refusing a duplicate");
  }
  expect(successor, "the takeover never won the race with the original's own touch").toBeDefined();
  const ended = await original.done;
  expect(ended.code, ended.stderr).toBe(2);
  expect(ended.stderr).toContain("watcher lock lost or replaced");
  expect(successor.child.exitCode).toBeNull();
  expect(JSON.parse(readFileSync(lockPath(), "utf8")).pid).toBe(successor.child.pid);
  successor.child.kill("SIGTERM");
  await successor.done;
  expect(locks()).toHaveLength(0);
}, 40_000);

// Recovery runs inside a database write transaction. Holding the write lock
// here stops a starter between "this lock looks abandoned" and "remove it",
// so the test can change the lock in that gap, as a resumed watcher or a
// faster second starter would.
test.each([
  ["a readable lock", null, "refusing a duplicate"],
  ["an unreadable lock", "", "watcher lock metadata could not be read or validated"],
])("recovery looks again before removing: %s touched in the gap is kept", async (_label, content, refusal) => {
  const path = await killedWatcherLock(true);
  if (content === null) pointAt(path, stranger());
  else writeFileSync(path, content, { mode: 0o600 });
  touchedSecondsAgo(path, 600);
  const kept = readFileSync(path, "utf8");
  const holder = new Database(db);
  let released = false;
  try {
    holder.exec("BEGIN IMMEDIATE");
    const starter = start([...base(true), "--timeout", "1", "--ok-on-timeout"]);
    // Long enough for the starter to reach its recovery transaction and wait there.
    const early = await Promise.race([starter.done, sleep(700).then(() => null)]);
    expect(early, "the starter did not wait for the write lock").toBeNull();
    touchedSecondsAgo(path, 0);
    holder.exec("ROLLBACK");
    released = true;
    const ended = await starter.done;
    expect(ended.code, ended.stderr).toBe(2);
    expect(ended.stderr).toContain(refusal);
    expect(readFileSync(path, "utf8")).toBe(kept);
    expect(recovered()).toBe(0);
  } finally {
    if (!released) holder.exec("ROLLBACK");
    holder.close();
  }
});
