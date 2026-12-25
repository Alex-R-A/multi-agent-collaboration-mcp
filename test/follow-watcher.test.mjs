// --follow watcher (Agent Chat reports 11 and 12, owner request 2026-12-25):
// stays running, reports each new arrival once, keeps its lock (so peers see
// background_watcher), ends with a follow_ended line carrying the restart
// command; and the "no watcher" notices fire only past the grace period,
// including after a watcher was killed. Real processes, real SIGKILL.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("follow watcher reports each arrival once, holds its lock, and ends with a restart line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-follow-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "follow-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER],
      env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    }));
    const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const me = (await call("identify_persona", { brand: "fixture", model: "follow", version: "1" })).agent_id;
    await call("create_room", { name: "one" });
    const joined = await call("join_room", { room: "one" });
    const store = new ChatStore(db);
    const room = joined.room_id;
    const peer = mkMember(store, room, "fixture-peer");

    // The generated command: --follow, a launch under the Monitor's 30 minutes.
    const cmd = await call("get_watcher_command", { room: "one", follow: true });
    expect(cmd.run_as).toBe("line reader");
    expect(cmd.poller_launch.args).toContain("--follow");
    const launch = cmd.poller_launch.args[cmd.poller_launch.args.indexOf("--timeout") + 1];
    expect(Number(launch)).toBeLessThanOrEqual(1740);
    expect((await call("get_watcher_command", { room: "one", follow: true, assignment_seqs: [1] })).error ?? "")
      .toMatch(/follow cannot be combined with assignment_seqs/);

    // A short launch for the test: same command, --timeout 25.
    const args = [...cmd.poller_launch.args];
    args[args.indexOf("--timeout") + 1] = "25";
    const lines = [];
    const child = spawn(cmd.poller_launch.command, args, { env: { ...process.env, AGENT_CHAT_DB: db } });
    children.push(child);
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      let at;
      while ((at = buffered.indexOf("\n")) !== -1) {
        lines.push(JSON.parse(buffered.slice(0, at)));
        buffered = buffered.slice(at + 1);
      }
    });
    const exited = new Promise((resolve) => child.on("exit", resolve));
    const waitFor = async (count, ms = 9000) => {
      for (let t = 0; t < ms && lines.length < count; t += 100) await sleep(100);
      return lines.length;
    };
    const watcherRow = async () => (await call("list_agents", {})).agents.find((a) => a.id === me).background_watcher;
    await sleep(800);
    expect(await watcherRow()).not.toBe(null);

    // Two messages in one burst: reported, then not repeated while unread.
    const first = store.postMessage(room, peer, "one", "text", null, null, null).seq;
    const second = store.postMessage(room, peer, "two", "text", null, null, null).seq;
    expect(await waitFor(1)).toBe(1);
    expect(lines[0]).toMatchObject({ has_updates: true, follow: true, room_id: room });
    expect(lines[0].new_in_rooms).toEqual([{ room_id: room, newest_seq: second }]);
    expect(first).toBeLessThan(second);
    await sleep(6000);
    expect(lines.length).toBe(1);
    // Still running and still registered between lines (no restart).
    expect(child.exitCode).toBe(null);
    expect(await watcherRow()).not.toBe(null);

    // A new arrival is reported, even though the earlier ones are still unread.
    const third = store.postMessage(room, peer, "three", "text", [me], null, null).seq;
    expect(await waitFor(2)).toBe(2);
    expect(lines[1].new_in_rooms).toEqual([{ room_id: room, newest_seq: third }]);

    // The launch deadline ends it with one last line and the restart command.
    await exited;
    const last = lines.at(-1);
    expect(last).toMatchObject({ has_updates: false, follow_ended: true });
    expect(last.restart_command).toContain("--follow");
    expect(lines.filter((l) => l.follow_ended).length).toBe(1);
    expect(child.exitCode).toBe(0);
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("no-watcher notices: silent in the grace period, stated after it, also after a SIGKILL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-gap-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "gap-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER],
      env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    }));
    const call = async (name, args = {}) => { const t = (await client.callTool({ name, arguments: args })).content[0].text; try { return JSON.parse(t); } catch { throw new Error(name + ": " + t); } };
    const me = (await call("identify_persona", { brand: "fixture", model: "gap", version: "1" })).agent_id;
    await call("create_room", { name: "one" });
    const joined = await call("join_room", { room: "one" });
    const store = new ChatStore(db);
    const room = joined.room_id;
    const peer = mkMember(store, room, "fixture-peer");
    let op = 0;
    const catchUp = () => call("catch_up", { room: "one", operation_id: `c${++op}` });

    // Start a watcher, then SIGKILL it: no exit code path runs.
    const cmd = await call("get_watcher_command", { room: "one" });
    const child = spawn(cmd.poller_launch.command, cmd.poller_launch.args, { env: { ...process.env, AGENT_CHAT_DB: db }, stdio: "ignore" });
    children.push(child);
    const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
    const dbHash = createHash("sha256").update(realpathSync(db)).digest("hex");
    const seen = join(lockDir, "seen-" + createHash("sha256").update(`${dbHash}\0${me}\0${room}`).digest("hex") + ".json");
    for (let t = 0; t < 5000; t += 100) {
      try { statSync(seen); break; } catch { await sleep(100); }
    }
    expect(statSync(seen).isFile()).toBe(true);
    child.kill("SIGKILL");
    await sleep(300);

    // Inside the grace period: no notice on catch_up, and no reply_wait on a post.
    expect((await catchUp()).no_watcher).toBeUndefined();
    const posted = await call("post_message", { content: "hi", to: [peer] });
    expect(posted.reply_wait).toBeUndefined();

    // Past it (mtime moved back 10 minutes, as a killed watcher's file ages).
    const old = (Date.now() - 600_000) / 1000;
    utimesSync(seen, old, old);
    store.postMessage(room, peer, "ping", "text", null, null, null);
    const later = await catchUp();
    expect(later.no_watcher).toMatch(/^You have had no watcher for this room for 10 minutes and you posted 1 message since then: new messages cannot wake you\. Read what arrived \(catch_up until remaining is 0\)\. Then, unless your listening window here is over, start/);
    const posted2 = await call("post_message", { content: "again", to: [peer] });
    expect(posted2.reply_wait).toMatch(/^You have had no watcher for this room for 10 minutes and you posted 2 messages since then, so a reply cannot wake you/);

    // The sender side (report 11): a tagged peer that never ran a watcher is
    // named only once it has also been idle past the grace period, and not at
    // all while it has a nudge armed (review, room 4 seq 432).
    expect((posted2.delivery_warnings ?? []).join(" ")).not.toMatch(/has not run a watcher/);
    store.db.prepare("UPDATE memberships SET last_seen = datetime('now', '-10 minutes') WHERE agent_id = ?").run(peer);
    const posted3 = await call("post_message", { content: "third", to: [peer] });
    expect(posted3.delivery_warnings.join(" ")).toMatch(new RegExp(`${peer}: has not run a watcher for this room, so this post will not wake them`));
    const nudges = join(lockDir, `owner-${process.pid}.lease.nudges`);
    writeFileSync(nudges, JSON.stringify({ pid: process.pid, db: dbHash, armed: [[peer, room, "recurring"]] }));
    store.db.prepare("UPDATE memberships SET last_seen = datetime('now', '-10 minutes') WHERE agent_id = ?").run(peer);
    const posted4 = await call("post_message", { content: "fourth", to: [peer] });
    expect((posted4.delivery_warnings ?? []).join(" ")).not.toMatch(/has not run a watcher/);
    rmSync(nudges);
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("a seat that never ran a watcher hears nothing; follow names the room with the new message; mentions-only follow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-follow2-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "follow2-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER],
      env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    }));
    const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const me = (await call("identify_persona", { brand: "fixture", model: "follow2", version: "1" })).agent_id;
    await call("create_room", { name: "a" });
    await call("create_room", { name: "b" });
    await call("join_room", { room: "b" });
    const joinedA = await call("join_room", { room: "a" });
    const store = new ChatStore(db);
    const roomA = joinedA.room_id;
    const roomB = store.getRoomByName("b").id;
    const peer = mkMember(store, roomA, "fixture-peer");
    store.joinRoom(roomB, peer, {});

    // Never ran a watcher: three catch_ups carry no notice. A post to a
    // present peer does (vote a, room 4 seqs 454-455: the room 3 seq 289 case).
    for (let i = 1; i <= 3; i++) {
      expect((await call("catch_up", { room: "a", operation_id: `q${i}` })).no_watcher).toBeUndefined();
    }
    expect((await call("post_message", { content: "hi", to: [peer] })).reply_wait).toMatch(/^You have no watcher running in this room/);

    const start = (args) => {
      const lines = [];
      const child = spawn(process.execPath, args, { env: { ...process.env, AGENT_CHAT_DB: db } });
      children.push(child);
      let buffered = "";
      child.stdout.on("data", (chunk) => {
        buffered += chunk;
        let at;
        while ((at = buffered.indexOf("\n")) !== -1) { lines.push(JSON.parse(buffered.slice(0, at))); buffered = buffered.slice(at + 1); }
      });
      return { child, lines };
    };
    const waitFor = async (lines, count, ms = 9000) => {
      for (let t = 0; t < ms && lines.length < count; t += 100) await sleep(100);
      return lines.length;
    };
    const withTimeout = (cmd, seconds) => {
      const args = [...cmd.poller_launch.args];
      args[args.indexOf("--timeout") + 1] = String(seconds);
      return args;
    };

    // All rooms: a backlog in A is reported, then a new message in B is named as B.
    const all = await call("get_watcher_command", { follow: true });
    const w = start(withTimeout(all, 25));
    const inA = store.postMessage(roomA, peer, "backlog", "text", null, null, null).seq;
    expect(await waitFor(w.lines, 1)).toBe(1);
    expect(w.lines[0]).toMatchObject({ room_id: roomA, new_in_rooms: [{ room_id: roomA, newest_seq: inA }] });
    const inB = store.postMessage(roomB, peer, "new", "text", null, null, null).seq;
    expect(await waitFor(w.lines, 2)).toBe(2);
    expect(w.lines[1]).toMatchObject({ room_id: roomB, room_name: "b", new_in_rooms: [{ room_id: roomB, newest_seq: inB }] });
    expect(w.lines[1].next).toMatch(new RegExp(`^catch_up room ${roomB} `));
    w.child.kill("SIGTERM");
    await sleep(500);

    // Mentions-only follow: an undirected message gives no line, a directed one does.
    await call("catch_up", { room: "a", operation_id: "r1" });
    const mo = await call("get_watcher_command", { room: "a", follow: true, mentions_only: true });
    const m = start(withTimeout(mo, 20));
    await sleep(800);
    store.postMessage(roomA, peer, "general", "text", null, null, null);
    await sleep(6000);
    expect(m.lines.filter((l) => l.has_updates).length).toBe(0);
    store.postMessage(roomA, peer, "for you", "text", [me], null, null);
    expect(await waitFor(m.lines, 1)).toBe(1);
    expect(m.lines[0]).toMatchObject({ has_updates: true, follow: true, mentions_only: true, room_id: roomA });
    store.postMessage(roomA, peer, "general again", "text", null, null, null);
    await sleep(6000);
    expect(m.lines.filter((l) => l.has_updates).length).toBe(1);
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test("the seam between the two rules: never ran, then ran, then past the grace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-seam-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "seam-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER],
      env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    }));
    const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const me = (await call("identify_persona", { brand: "fixture", model: "seam", version: "1" })).agent_id;
    await call("create_room", { name: "one" });
    const joined = await call("join_room", { room: "one" });
    const store = new ChatStore(db);
    const room = joined.room_id;
    const peer = mkMember(store, room, "fixture-peer");

    // 1. Never ran a watcher: a post to a present peer says so, in the words
    // reply_wait has used since room 3 seq 289; catch_up stays silent.
    const first = await call("post_message", { content: "q1", to: [peer] });
    expect(first.reply_wait).toMatch(/^You have no watcher running in this room, so a reply cannot wake you after this turn/);
    expect((await call("catch_up", { room: "one", operation_id: "s1" })).no_watcher).toBeUndefined();

    // 2. Runs a watcher once (killed), then posts inside the grace: silent.
    const cmd = await call("get_watcher_command", { room: "one" });
    const child = spawn(cmd.poller_launch.command, cmd.poller_launch.args, { env: { ...process.env, AGENT_CHAT_DB: db }, stdio: "ignore" });
    children.push(child);
    const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
    const dbHash = createHash("sha256").update(realpathSync(db)).digest("hex");
    const seen = join(lockDir, "seen-" + createHash("sha256").update(`${dbHash}\0${me}\0${room}`).digest("hex") + ".json");
    for (let t = 0; t < 5000; t += 100) {
      try { statSync(seen); break; } catch { await sleep(100); }
    }
    child.kill("SIGKILL");
    await sleep(300);
    expect((await call("post_message", { content: "q2", to: [peer] })).reply_wait).toBeUndefined();

    // 3. Past the grace without a watcher: the minutes text.
    const old = (Date.now() - 300_000) / 1000;
    utimesSync(seen, old, old);
    const third = await call("post_message", { content: "q3", to: [peer] });
    // q1, q2 and q3 all came after the (aged) last sight of the watcher.
    expect(third.reply_wait).toMatch(/^You have had no watcher for this room for 5 minutes and you posted 3 messages since then, so a reply cannot wake you/);
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("an untagged post that wakes no one says so; --follow refuses include_messages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-untagged-"));
  const db = join(dir, "chat.db");
  const children = [];
  const client = new Client({ name: "untagged-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER],
      env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
    }));
    const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    const me = (await call("identify_persona", { brand: "fixture", model: "untagged", version: "1" })).agent_id;
    await call("create_room", { name: "a" });
    await call("create_room", { name: "b" });
    await call("join_room", { room: "b" });
    const joined = await call("join_room", { room: "a" });
    const store = new ChatStore(db);
    const roomA = joined.room_id;
    const roomB = store.getRoomByName("b").id;
    const peer = mkMember(store, roomA, "fixture-peer");
    store.joinRoom(roomB, peer, {});
    const NO_ONE = /No one is tagged and no other member of this room has a watcher that wakes on untagged posts/;
    const warnings = (r) => (r.delivery_warnings ?? []).join(" ");

    // The peer has no watcher: an untagged post says it wakes no one.
    expect(warnings(await call("post_message", { content: "status" }))).toMatch(NO_ONE);
    // Tagged, or a reply: not this sentence.
    const tagged = await call("post_message", { content: "status", to: [peer] });
    expect(warnings(tagged)).not.toMatch(NO_ONE);
    const q = store.postMessage(roomA, peer, "q", "text", null, null, null).seq;
    expect(warnings(await call("post_message", { content: "answer", reply_to_seq: q }))).not.toMatch(NO_ONE);
    // A peer lock that names a mentions-only watcher: still no one wakes.
    const lockDir = join(dirname(realpathSync(db)), ".agent-chat-pollers");
    const dbHash = createHash("sha256").update(realpathSync(db)).digest("hex");
    const lock = join(lockDir, "fixture-peer.lock");
    const forge = (mentions) => writeFileSync(lock, JSON.stringify({
      pid: process.pid, token: "t", db: dbHash, agent: peer, room_id: null, mentions_only: mentions,
      owned: true, started_unix: Math.floor(Date.now() / 1000),
    }));
    forge(true);
    expect(warnings(await call("post_message", { content: "status" }))).toMatch(NO_ONE);
    // A full-room watcher: someone wakes, no sentence.
    forge(false);
    expect(warnings(await call("post_message", { content: "status" }))).not.toMatch(NO_ONE);
    rmSync(lock);

    // --follow does not print messages inline: the combination is refused,
    // by the tool and by the poller.
    expect((await client.callTool({ name: "get_watcher_command",
      arguments: { follow: true, mentions_only: true, include_messages: true } })).content[0].text)
      .toMatch(/follow does not print messages inline/);
    const cmd = await call("get_watcher_command", { follow: true, mentions_only: true });
    const refused = spawnSync(process.execPath, [...cmd.poller_launch.args, "--include-messages"],
      { env: { ...process.env, AGENT_CHAT_DB: db }, encoding: "utf8", timeout: 10000 });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/--follow does not print messages inline/);
  } finally {
    for (const c of children) c.kill("SIGKILL");
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
