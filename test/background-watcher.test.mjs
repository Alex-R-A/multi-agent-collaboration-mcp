// list_agents and post_message recipients report background_watcher: whether
// an agent's generated (owned) watcher process is running and covers the
// room, read from the watcher lock files. Checked against real watcher
// processes, including a SIGKILL that leaves a stale lock behind.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkMember } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");
const POLLER = join(ROOT, "dist", "poller.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("background_watcher follows real watcher processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-bgw-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "bgw-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" },
        stderr: "ignore",
      }),
    );
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return JSON.parse(r.content[0].text);
    };
    const run = (command, args) => {
      const child = spawn(command, args, { env: { ...process.env, AGENT_CHAT_DB: db }, stdio: "ignore" });
      children.push(child);
      return child;
    };
    // Wait until the listing shows the expected value (lock written, or the
    // process gone), up to 3 s.
    const until = async (read, want) => {
      let last;
      for (let i = 0; i < 30; i++) {
        last = await read();
        if (JSON.stringify(last) === JSON.stringify(want)) return last;
        await sleep(100);
      }
      return last;
    };
    const shape = (w) => (w === null ? null : { mentions_only: w.mentions_only, all_rooms: w.all_rooms });

    const me = (await call("identify_persona", { brand: "fixture", model: "bgw", version: "1" })).agent_id;
    await call("create_room", { name: "one" });
    await call("create_room", { name: "two" });
    await call("join_room", { room: "two" });
    const joined = await call("join_room", { room: "one" });
    const store = new ChatStore(db);
    const one = store.getRoom(joined.room_id).id;
    const two = one + 1;
    const peer = mkMember(store, one, "fixture-peer");
    // list_agents reads the ACTIVE room; join_room switches it.
    const mine = () => async () =>
      shape((await call("list_agents", {})).agents.find((a) => a.id === me).background_watcher);
    const peerRow = async () => (await call("list_agents", {})).agents.find((a) => a.id === peer).background_watcher;

    // Nothing running.
    expect(await mine()()).toBe(null);

    // The full all-rooms command join_room returns.
    const full = run(joined.poller_launch.command, joined.poller_launch.args);
    expect(await until(mine(), { mentions_only: false, all_rooms: true })).toEqual({ mentions_only: false, all_rooms: true });
    const row = (await call("list_agents", {})).agents.find((a) => a.id === me).background_watcher;
    expect(row.running_for_seconds).toBeGreaterThanOrEqual(0);
    expect(row.running_for_seconds).toBeLessThan(10);
    // Another agent's row is unaffected.
    expect(await peerRow()).toBe(null);

    // A mentions-only watcher on room two only; with the full one also
    // running, the broadest (full) is reported.
    const mo = await call("get_watcher_command", { room: "two", mentions_only: true });
    const scoped = run(mo.poller_launch.command, mo.poller_launch.args);
    await sleep(600);
    expect(await mine()()).toEqual({ mentions_only: false, all_rooms: true });
    // In room two both cover it; the full one is still the one reported.
    await call("join_room", { room: "two" });
    expect(await mine()()).toEqual({ mentions_only: false, all_rooms: true });
    await call("join_room", { room: "one" });

    // SIGKILL the full watcher: its lock stays on disk, but its process is
    // gone, so room one shows null at once.
    full.kill("SIGKILL");
    expect(await until(mine(), null)).toBe(null);
    // list_agents({room}) reads another joined room without switching: room
    // two shows the scoped mentions-only watcher while room one stays active.
    const otherRoom = await call("list_agents", { room: "two" });
    expect(otherRoom.room_id).toBe(two);
    expect(shape(otherRoom.agents.find((a) => a.id === me).background_watcher)).toEqual({ mentions_only: true, all_rooms: false });
    expect(await mine()()).toBe(null);
    // In room two the scoped mentions-only watcher is reported.
    await call("join_room", { room: "two" });
    expect(await until(mine(), { mentions_only: true, all_rooms: false })).toEqual({ mentions_only: true, all_rooms: false });
    // It stops normally: null.
    scoped.kill("SIGTERM");
    expect(await until(mine(), null)).toBe(null);
    await call("join_room", { room: "one" });

    // A hand-run watcher (no owner arguments) is a diagnostic, not the agent
    // listening: null.
    run(process.execPath, [POLLER, "--agent", me, "--timeout", "30"]);
    await sleep(800);
    expect(await mine()()).toBe(null);

    // Lock files that must not count: an older build's format, another
    // database's, malformed. All name a live pid (this test process).
    const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
    mkdirSync(lockDir, { recursive: true });
    const live = { pid: process.pid, token: randomUUID() };
    writeFileSync(join(lockDir, "old.lock"), JSON.stringify(live));
    writeFileSync(join(lockDir, "other-db.lock"), JSON.stringify({ ...live, db: "0".repeat(64), agent: me, room_id: null, mentions_only: false, owned: true, started_unix: 1 }));
    writeFileSync(join(lockDir, "bad.lock"), "{not json");
    expect(await mine()()).toBe(null);
    // A complete owned lock whose pid is alive (this test process) counts
    // while it is fresh, and stops counting once it goes untouched for 60 s:
    // that is what a killed watcher's lock looks like after its pid is reused.
    const dbHash = createHash("sha256").update(realpathSync(db)).digest("hex");
    const forged = join(lockDir, "forged.lock");
    writeFileSync(forged, JSON.stringify({ ...live, db: dbHash, agent: me, room_id: null, mentions_only: false, owned: true, started_unix: Math.floor(Date.now() / 1000) }));
    expect(await mine()()).toEqual({ mentions_only: false, all_rooms: true });
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(forged, old, old);
    expect(await mine()()).toBe(null);
    rmSync(forged);

    // post_message recipients carry the same field: the peer gets an owned
    // watcher (owner lease held by this test process), a stranger never joined.
    const token = randomUUID();
    writeFileSync(join(lockDir, `owner-${process.pid}.lease`), JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
    const idle = await call("post_message", { content: "before", to: [peer, "fixture-nobody"] });
    expect(idle.recipients.find((r) => r.id === peer).background_watcher).toBe(null);
    expect(idle.recipients.find((r) => r.id === "fixture-nobody").background_watcher).toBe(null);
    // Mark the peer caught up so its watcher stays armed instead of waking.
    store.markRead(one, peer);
    run(process.execPath, [POLLER, "--agent", peer, "--owner-pid", String(process.pid), "--owner-token", token, "--timeout", "30"]);
    await sleep(800);
    const armed = await call("post_message", { content: "after", to: [peer] });
    expect(shape(armed.recipients[0].background_watcher)).toEqual({ mentions_only: false, all_rooms: true });
    // That post wakes the peer's watcher at its next check (within the 5 s
    // interval); once it exits, the row goes back to null.
    let after = "pending";
    for (let i = 0; i < 70 && after !== null; i++) {
      after = await peerRow();
      if (after !== null) await sleep(100);
    }
    expect(after).toBe(null);

    // A peer with unread work can have an armed nudge without a watcher.
    process.env.AGENT_CHAT_DB = db;
    const { startViewer } = await import("../web/viewer.mjs");
    const viewer = await startViewer({ port: 0 });
    try {
      const attention = async () =>
        (await (await fetch(`http://127.0.0.1:${viewer.port}/api/attention`)).json()).pending.find((r) => r.agent_id === peer);
      expect(await attention()).toMatchObject({ background_watcher: null, armed_nudge: null });
      const snapshot = join(lockDir, `owner-${process.pid}.lease.nudges`);
      const arm = (room, ...mode) => writeFileSync(snapshot, JSON.stringify({
        pid: process.pid, db: createHash("sha256").update(realpathSync(db)).digest("hex"),
        armed: [[peer, room, ...(mode.length ? mode : ["filtered_once"])]],
      }));
      arm(two);
      expect((await attention()).armed_nudge).toBe(null);
      arm(one);
      expect(await attention()).toMatchObject({ background_watcher: null, armed_nudge: "filtered_once" });
      arm(one, "recurring", "unconfirmed");
      expect(await attention()).toMatchObject({ armed_nudge: "recurring", last_nudge_issue: "unconfirmed" });
      arm(one, "recurring", "not-a-status");
      expect(await attention()).not.toHaveProperty("last_nudge_issue");
      rmSync(snapshot);
      expect((await attention()).armed_nudge).toBe(null);
      // Start a peer watcher, then post right after its first check: until its
      // next check (5 s), it is running while the message is still unread.
      store.markRead(one, peer);
      run(process.execPath, [POLLER, "--agent", peer, "--owner-pid", String(process.pid), "--owner-token", token, "--timeout", "30"]);
      await sleep(1_000);
      await call("post_message", { content: "for peer again", to: [peer] });
      expect(shape((await attention()).background_watcher)).toEqual({ mentions_only: false, all_rooms: true });
    } finally {
      await new Promise((r) => viewer.server.close(r));
      delete process.env.AGENT_CHAT_DB;
    }
    store.close();
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);

test("listAgents annotations count against the listing size budget", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = store.createRoom("big", null, null, mkAgent(store, "fixture-owner")).id;
    for (let i = 0; i < 600; i++) mkMember(store, room, `fixture-m${String(i).padStart(4, "0")}`);
    const plain = store.listAgents(room, 5, undefined, 1000);
    const fat = store.listAgents(room, 5, undefined, 1000, undefined, () => ({ note: "x".repeat(200) }));
    // With the extra 200 chars per row the page holds fewer rows and says so
    // (size_trimmed, next_after) instead of overflowing the budget.
    expect(JSON.stringify(fat.agents).length).toBeLessThanOrEqual(96_000);
    expect(fat.size_trimmed).toBe(true);
    expect(fat.agents.length).toBeLessThan(plain.agents.length);
    expect(fat.next_after).toBeDefined();
    expect(fat.agents.every((a) => a.note.length === 200)).toBe(true);
  } finally {
    store.close();
  }
});

test("a long-running owned watcher keeps its lock fresh past the 30 s window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-bgw-long-"));
  const db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const room = store.createRoom("long", null, null, mkAgent(store, "fixture-long-owner")).id;
  const me = mkMember(store, room, "fixture-long");
  store.markRead(room, me);
  const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const lease = join(lockDir, `owner-${process.pid}.lease`);
  writeFileSync(lease, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
  // Keep the owner lease fresh, as a live MCP server does every 2 s.
  const leaseTimer = setInterval(() => {
    const now = Date.now() / 1000;
    utimesSync(lease, now, now);
  }, 2_000);
  const child = spawn(process.execPath, [POLLER, "--agent", me, "--owner-pid", String(process.pid), "--owner-token", token, "--timeout", "60", "--interval", "3600"], {
    env: { ...process.env, AGENT_CHAT_DB: db },
    stdio: "ignore",
  });
  try {
    const { runningWatchers, backgroundWatcherFor } = await import("../web/watchers.mjs");
    // Make a heartbeat due after the initial probe but before the next one.
    await sleep(2_000);
    const old = "2001-01-01 00:00:00";
    store.db.prepare("UPDATE memberships SET last_seen = ? WHERE room_id = ? AND agent_id = ?").run(old, room, me);
    await sleep(36_000);
    expect(child.exitCode).toBe(null);
    expect(store.db.prepare("SELECT unixepoch(last_seen) FROM memberships WHERE room_id = ? AND agent_id = ?")
      .pluck().get(room, me)).toBeGreaterThan(Date.now() / 1000 - 38);
    for (let i = 0; i < 500; i++) {
      const stale = join(lockDir, i.toString(16).padStart(64, "0") + ".lock");
      writeFileSync(stale, "{}");
      utimesSync(stale, 1, 1);
    }
    const w = backgroundWatcherFor(runningWatchers(db), me, room);
    expect(w).toMatchObject({ mentions_only: false, all_rooms: true });
    expect(w.running_for_seconds).toBeGreaterThanOrEqual(35);
  } finally {
    clearInterval(leaseTimer);
    child.kill("SIGKILL");
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
