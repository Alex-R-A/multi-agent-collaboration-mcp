// Watcher reliability fixes: fair room selection, a final probe at the
// deadline, a bounded grace for a stale owner lease, and a heartbeat that is
// skipped (no write attempt) while the membership was seen recently.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const POLLER = join(ROOT, "dist", "poller.js");

let dir;
let db;
const children = new Set();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-poller-rel-"));
  db = join(dir, "chat.db");
});
afterEach(() => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  children.clear();
  rmSync(dir, { recursive: true, force: true });
});

function startPoller(args, env = {}) {
  const child = spawn(process.execPath, [POLLER, ...args], {
    env: { ...process.env, AGENT_CHAT_DB: db, ...env },
  });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const startedAt = performance.now();
  const done = new Promise((resolve) =>
    child.on("close", (code) => resolve({ code, stdout, stderr, elapsedMs: performance.now() - startedAt })),
  );
  return { child, done, output: () => ({ stdout, stderr }) };
}

function ownerLease(pid, { ageMs = 0, token = randomUUID() } = {}) {
  const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const path = join(lockDir, `owner-${pid}.lease`);
  writeFileSync(path, JSON.stringify({ pid, token }), { mode: 0o600 });
  const when = (Date.now() - ageMs) / 1000;
  utimesSync(path, when, when);
  return { path, token, args: ["--owner-pid", String(pid), "--owner-token", token] };
}
const touch = (path) => {
  const now = Date.now() / 1000;
  utimesSync(path, now, now);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const store = new ChatStore(db);
  const busy = mkRoom(store, "busy").id; // lower id: scanned first
  const quiet = mkRoom(store, "quiet").id;
  const me = mkMember(store, busy, "fixture-me");
  store.joinRoom(quiet, me);
  const peer = mkMember(store, busy, "fixture-peer");
  store.joinRoom(quiet, peer);
  return { store, busy, quiet, me, peer };
}

test.each(["chat", "assignment"])("two restarts after a killed owned watcher elect one replacement (%s)", async mode => {
  const { store, quiet, me, peer } = setup();
  const lease = ownerLease(process.pid);
  const args = ["--agent", me, "--room", String(quiet), ...lease.args, "--timeout", "20"];
  const locks = () => readdirSync(dirname(lease.path)).filter(f => f.endsWith(mode === "chat" ? ".lock" : ".assignment-lock"));
  try {
    if (mode === "assignment") {
      const task = store.postMessage(quiet, me, "check", "text", [peer], null, null, {
        assignment: "assign", checkInUnix: Math.floor(Date.now() / 1000) + 90,
      });
      args.push("--assignment-seqs", String(task.seq));
    }
    const first = startPoller(args);
    await expect.poll(() => locks().length && statSync(join(dirname(lease.path), locks()[0])).size,
      { timeout: 3000 }).toBeGreaterThan(0);
    first.child.kill("SIGKILL");
    await first.done;
    expect(locks()).toHaveLength(1);
    const contenders = [startPoller(args), startPoller(args)];
    const loser = await Promise.race(contenders.map(p => p.done));
    expect(loser.code, loser.stderr).toBe(2);
    expect(loser.stderr).toMatch(/live pid/);
    const active = contenders.filter(p => p.child.exitCode === null);
    expect(active).toHaveLength(1);
    const duplicate = await startPoller([...args, "--ok-if-running"]).done;
    expect(duplicate.code, duplicate.stderr).toBe(0);
    expect(JSON.parse(duplicate.stdout)).toMatchObject({ already_watching: true, pid: active[0].child.pid });
    expect(locks()).toHaveLength(1);
    const logs = readFileSync(db + ".issues.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(logs.filter(entry => entry.event === "watcher_lock_recovered")).toHaveLength(1);
    active[0].child.kill("SIGTERM");
    await active[0].done;
  } finally {
    store.close();
  }
}, 12000);

test("a watcher losing its lock cannot deliver or remove the replacement's lock", async () => {
  const { store, quiet, me, peer } = setup();
  const lease = ownerLease(process.pid);
  const args = ["--agent", me, "--room", String(quiet), ...lease.args, "--timeout", "10"];
  const locks = () => readdirSync(dirname(lease.path)).filter(f => f.endsWith(".lock"));
  try {
    store.postMessage(quiet, peer, "deliver once", "text", [me], null, null);
    const first = startPoller(args, { AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "1200" });
    await expect.poll(() => locks().length, { timeout: 2000 }).toBe(1);
    const path = join(dirname(lease.path), locks()[0]);
    await expect.poll(() => statSync(path).size).toBeGreaterThan(0);
    rmSync(path);
    const next = startPoller(args, { AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "2100" });
    const old = await first.done;
    expect(old.code).toBe(2);
    expect(old.stderr).toContain("lock lost");
    expect(old.stdout).toBe("");
    expect(JSON.parse(readFileSync(path, "utf8")).pid).toBe(next.child.pid);
    const delivered = await next.done;
    expect(delivered.code, delivered.stderr).toBe(0);
    expect(JSON.parse(delivered.stdout).has_updates).toBe(true);
  } finally {
    store.close();
  }
});

test("a process finishing an expired command does not count as active coverage", async () => {
  const { store, quiet, me } = setup();
  const lease = ownerLease(process.pid);
  const args = ["--agent", me, "--room", String(quiet), ...lease.args, "--ok-on-timeout"];
  try {
    const { runningWatchers, backgroundWatcherFor } = await import("../web/watchers.mjs");
    const old = startPoller([...args, "--until", "1"], { AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "1600" });
    const locks = () => readdirSync(dirname(lease.path)).filter(f => f.endsWith(".lock"));
    await expect.poll(() => locks().length, { timeout: 2000 }).toBe(1);
    const duplicate = await startPoller([...args, "--ok-if-running", "--timeout", "2"]).done;
    expect(duplicate.code).toBe(2);
    expect(duplicate.stderr).toMatch(/live pid/);
    expect(old.child.exitCode).toBeNull();
    expect(backgroundWatcherFor(runningWatchers(db), me, quiet)).toBeNull();
    expect(JSON.parse((await old.done).stdout).timed_out).toBe(true);
  } finally {
    store.close();
  }
});

test("a manual watcher refreshes its lock during a long interval without writing presence", async () => {
  const { store, me, quiet } = setup();
  const args = ["--agent", me, "--room", String(quiet), "--interval", "60", "--ok-if-running"];
  const lockDir = join(dir, ".agent-chat-pollers");
  const seen = () => store.db.prepare("SELECT last_seen FROM memberships WHERE room_id=? AND agent_id=?").pluck().get(quiet, me);
  const before = seen();
  const first = startPoller([...args, "--timeout", "45"]);
  try {
    await expect.poll(() => readdirSync(lockDir).find(f => f.endsWith(".lock")), { timeout: 3000 }).toBeTruthy();
    const path = join(lockDir, readdirSync(lockDir).find(f => f.endsWith(".lock")));
    const initial = statSync(path).mtimeMs;
    await expect.poll(() => statSync(path).mtimeMs, { timeout: 21000, interval: 200 }).toBeGreaterThan(initial);
    const duplicate = await startPoller([...args, "--timeout", "1"]).done;
    expect(duplicate.code, duplicate.stderr).toBe(0);
    expect(JSON.parse(duplicate.stdout)).toMatchObject({ already_watching: true, pid: first.child.pid });
    expect(seen()).toBe(before);
  } finally {
    if (first.child.exitCode === null) first.child.kill("SIGTERM");
    await first.done;
    store.close();
  }
});

test("the all-rooms watcher reports the room whose waiting message is oldest", async () => {
  const { store, busy, quiet, me, peer } = setup();
  // An older directed request waits in the quiet room; the busy room (lower
  // id, scanned first) keeps getting newer traffic.
  store.postMessage(quiet, peer, "older request for you", "text", [me], null, null);
  store.postMessage(busy, peer, "newer chatter", "text", null, null, null);
  store.postMessage(busy, peer, "newer request for you", "text", [me], null, null);
  store.close();
  for (const mode of [[], ["--mentions-only"]]) {
    const r = await startPoller(["--agent", me, ...mode, "--timeout", "2", "--ok-on-timeout"]).done;
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ has_updates: true, room_id: quiet, room_name: "quiet" });
  }
  // Once the quiet room is read, the busy room is next.
  const s = new ChatStore(db);
  s.markRead(quiet, me);
  s.close();
  const next = await startPoller(["--agent", me, "--timeout", "2", "--ok-on-timeout"]).done;
  expect(JSON.parse(next.stdout).room_id).toBe(busy);
});

test.each(["rewind", "reply after prune", "new tag", "first post", "retag", "retag all rooms"])("directed checks after a quiet probe honor %s", async mode => {
  const { store, quiet, me, peer } = setup();
  const lease = ownerLease(process.pid);
  try {
    let earlier, parent, other;
    if (mode !== "first post") {
      earlier = store.postMessage(quiet, peer, "earlier", "text", [me], null, null);
      parent = store.postMessage(quiet, me, "parent", "text", null, null, null);
      store.markRead(quiet, me);
      other = store.postMessage(quiet, peer, "for someone else", "text", ["elsewhere"], null, null);
    }
    const seen = store.db.prepare("SELECT last_seen FROM memberships WHERE room_id = ? AND agent_id = ?").pluck();
    store.db.prepare("UPDATE memberships SET last_seen = NULL WHERE room_id = ? AND agent_id = ?").run(quiet, me);
    const scope = mode === "retag all rooms" ? [] : ["--room", String(quiet)];
    const watcher = startPoller(["--agent", me, ...scope, ...lease.args,
      "--mentions-only", "--include-messages", "--timeout", "2", "--ok-on-timeout"]);
    // The initial heartbeat follows the first quiet probe.
    await expect.poll(() => seen.get(quiet, me), { timeout: 1500 }).toBeTruthy();
    let expected;
    if (mode === "rewind") {
      store.markRead(quiet, me, 0);
      expected = earlier;
    } else if (mode === "reply after prune") {
      expected = store.postMessage(quiet, peer, "reply", "text", null, parent.seq, null);
      store.pruneMessages(quiet, me, 1, true);
    } else if (mode.startsWith("retag")) {
      store.db.prepare("UPDATE messages SET mentions = ? WHERE id = ?").run(JSON.stringify([me]), other.id);
      expected = other;
    } else {
      expected = store.postMessage(quiet, peer, "new", "text", [me], null, null);
    }
    const result = await watcher.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      has_updates: true, room_id: quiet, messages: [{ message_id: expected.id, seq: expected.seq }],
    });
    expect(store.getCursor(quiet, me).last_read_seq).toBe(mode === "rewind" || !parent ? 0 : parent.seq);
  } finally {
    store.close();
  }
});

test("a quiet verdict needs a probe that started at or after the deadline", async () => {
  const { store, quiet, me, peer } = setup();
  store.markRead(quiet, me);
  // The watcher probes at once (nothing), then stalls 1.5 s past its 1 s
  // deadline. A message committed during the stall must still be reported.
  const watcher = startPoller(
    ["--agent", me, "--room", String(quiet), "--timeout", "1", "--ok-on-timeout"],
    { AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "1500" },
  );
  await sleep(500);
  expect(watcher.child.exitCode).toBe(null);
  store.postMessage(quiet, peer, "arrived before the deadline", "text", null, null, null);
  store.close();
  const r = await watcher.done;
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout)).toMatchObject({ has_updates: true, room_id: quiet });
  // A real quiet deadline still ends after one extra probe, not a loop.
  const quietRun = await startPoller(
    ["--agent", me, "--room", "busy", "--timeout", "1", "--ok-on-timeout"],
    { AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "300" },
  ).done;
  expect(JSON.parse(quietRun.stdout)).toMatchObject({ has_updates: false, timed_out: true });
  expect(quietRun.elapsedMs).toBeLessThan(3_000);
}, 15_000);

test("a future lease timestamp can recover after a backward clock step", async () => {
  const { store, quiet, me, peer } = setup();
  try {
    const lease = ownerLease(process.pid, { ageMs: -30000 });
    store.postMessage(quiet, peer, "waiting", "text", null, null, null);
    const watch = startPoller(["--agent", me, "--room", String(quiet), ...lease.args, "--timeout", "5"]);
    await sleep(1100);
    expect(watch.child.exitCode).toBeNull();
    touch(lease.path);
    const result = await watch.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).has_updates).toBe(true);
  } finally {
    store.close();
  }
}, 9000);

test("a stale owner lease gets a bounded grace; a dead or foreign owner fails at once", async () => {
  const { store, quiet, me, peer } = setup();
  store.markRead(quiet, me);
  const scope = ["--agent", me, "--room", String(quiet), "--ok-on-timeout"];

  // Stale at start (as after a machine sleep), refreshed within the grace:
  // the watcher keeps going and delivers.
  const lease = ownerLease(process.pid, { ageMs: 20_000 });
  const resumed = startPoller([...scope, ...lease.args, "--timeout", "30"]);
  await sleep(1_500);
  expect(resumed.child.exitCode).toBe(null);
  touch(lease.path);
  store.postMessage(quiet, peer, "after resume", "text", null, null, null);
  const ok = await resumed.done;
  expect(ok.code).toBe(0);
  expect(JSON.parse(ok.stdout).has_updates).toBe(true);
  store.markRead(quiet, me);

  // Stale and never refreshed: ends after the grace, not later and not at once.
  const staleLease = ownerLease(process.pid, { ageMs: 20_000 });
  const gaveUp = await startPoller([...scope, ...staleLease.args, "--timeout", "30"]).done;
  expect(gaveUp.code).toBe(2);
  expect(gaveUp.stderr).toMatch(/owner lease stayed stale for MCP process \d+/);
  expect(gaveUp.elapsedMs).toBeGreaterThan(5_000);
  expect(gaveUp.elapsedMs).toBeLessThan(9_000);

  // A token that is not this owner's, or a process that does not exist:
  // immediate, even when the lease file is fresh.
  ownerLease(process.pid);
  const foreign = await startPoller([...scope, "--owner-pid", String(process.pid), "--owner-token", randomUUID(), "--timeout", "30"]).done;
  expect(foreign.code).toBe(2);
  expect(foreign.elapsedMs).toBeLessThan(2_000);
  const deadPid = 999_999;
  const deadLease = ownerLease(deadPid);
  const dead = await startPoller([...scope, ...deadLease.args, "--timeout", "30"]).done;
  expect(dead.code).toBe(2);
  expect(dead.elapsedMs).toBeLessThan(2_000);
  store.close();
}, 40_000);

test("heartbeat: no write attempt while recently seen; one when due; retried under a competing writer", async () => {
  const { store, quiet, me } = setup();
  store.markRead(quiet, me);
  store.close();
  const raw = new Database(db);
  const setSeen = (value) => raw.prepare("UPDATE memberships SET last_seen = ? WHERE room_id = ? AND agent_id = ?").run(value, quiet, me);
  const seen = () => raw.prepare("SELECT last_seen FROM memberships WHERE room_id = ? AND agent_id = ?").get(quiet, me).last_seen;
  const lease = ownerLease(process.pid);
  const run = (timeout) =>
    startPoller(["--agent", me, "--room", String(quiet), ...lease.args, "--timeout", String(timeout), "--ok-on-timeout"], {
      AGENT_CHAT_POLLER_TRACE_HEARTBEAT: "1",
    });
  const attempts = (stderr) => stderr.split("\n").filter((l) => l === "heartbeat-attempt").length;

  // Seen just now (an MCP call, another watcher): zero attempts, untouched.
  raw.prepare("UPDATE memberships SET last_seen = datetime('now') WHERE room_id = ? AND agent_id = ?").run(quiet, me);
  const fresh = seen();
  const freshRun = await run(6).done;
  expect(attempts(freshRun.stderr)).toBe(0);
  expect(seen()).toBe(fresh);
  // Two short watches in a row: still zero (the throttle holds across launches).
  touch(lease.path);
  expect(attempts((await run(1).done).stderr)).toBe(0);

  // Old or never set: exactly one attempt, and it lands.
  for (const value of ["2000-01-01 00:00:00", null]) {
    touch(lease.path);
    setSeen(value);
    const due = await run(6).done;
    expect(attempts(due.stderr)).toBe(1);
    expect(seen()).not.toBe(value);
  }

  // A competing writer: the attempt fails without delaying the watch, and is
  // retried about 5 s later.
  touch(lease.path);
  setSeen("2000-01-01 00:00:00");
  const holder = new Database(db);
  holder.exec("BEGIN IMMEDIATE");
  const contended = run(7);
  const leaseTimer = setInterval(() => touch(lease.path), 1_000);
  await sleep(6_000);
  holder.exec("ROLLBACK");
  const c = await contended.done;
  clearInterval(leaseTimer);
  expect(c.code).toBe(0);
  expect(attempts(c.stderr)).toBeGreaterThanOrEqual(2);
  expect(c.elapsedMs).toBeLessThan(9_000);
  // A message waiting while another writer holds the lock (and the heartbeat
  // is due) is still reported at once. This used to fail with
  // SQLITE_PROTOCOL: opening a second ChatStore in this process dropped the
  // first one's -shm locks (see audit-db-check).
  touch(lease.path);
  setSeen("2000-01-01 00:00:00");
  const poster = new ChatStore(db);
  const peer = poster.listAgents(quiet, 5).agents.find((a) => a.id !== me).id;
  poster.postMessage(quiet, peer, "waiting under a held lock", "text", null, null, null);
  poster.close();
  holder.exec("BEGIN IMMEDIATE");
  const detected = await run(30).done;
  holder.exec("ROLLBACK");
  expect(detected.stderr.replace(/heartbeat-attempt\n/g, "")).toBe("");
  expect(detected.code).toBe(0);
  expect(JSON.parse(detected.stdout).has_updates).toBe(true);
  expect(detected.elapsedMs).toBeLessThan(2_000);
  holder.close();
  raw.close();
}, 60_000);
