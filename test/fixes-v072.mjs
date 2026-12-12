// Regression tests for the EIGHTH-round fixes (v0.7.2), each reproducing an
// issue a reviewer confirmed against v0.7.1:
//  1  a BEFORE INSERT trigger rejects a NUL body from ANY writer, including
//     one going around the store with raw SQL
//  2  `length` is CODEPOINTS everywhere (get_message and the bulk reads agreed
//     to disagree by the astral factor)
//  2b paged reads reuse the stored codepoint length instead of rescanning body
//  5  fetchBounded charges mentions too (empty-body/huge-mention rows no longer
//     materialize ~10 MB), fitRows reserves the response envelope
//  6  get_watcher_command refuses a doomed watch (room never joined / no rooms)
//  10 poller accepts zero-padded values, rejects genuinely huge ones
import { ChatStore } from "../dist/db.js";
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

import { expect, test } from "vitest";

test("fixes-v072.mjs", async () => {
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (n, c, x) => {
  console.log(`${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  >> " + JSON.stringify(x)}`);
  if (!c) failures++;
};
const size = (o) => JSON.stringify(o).length;
const NUL = String.fromCharCode(0);
const throws = (fn, re) => {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test(String(e.message));
  }
};

// --- 1: NUL is rejected at every writer, JS and DB alike ----------------------
// What keeps the file clean is that no writer can introduce one: the store
// rejects in JS, and the trigger rejects a writer that never passes through the
// store (the web server holds its own handle).
{
  const dir = mkdtempSync(join(tmpdir(), "v072-nul-"));
  const DB = join(dir, "t.db");
  const s = new ChatStore(DB);
  const r = mkRoom(s, "r", null, null).id;
  mkAgent(s, "a");
  mkAgent(s, "b");
  s.joinRoom(r, "a", {});
  s.joinRoom(r, "b", {});
  check(
    "store write with a NUL body is rejected in JS",
    throws(
      () => s.postMessage(r, "b", "p" + NUL + "q", "text", null, null, null),
      /NUL/,
    ),
    null,
  );
  // A DIRECT writer, bypassing the store entirely.
  const raw = new Database(DB);
  let rejected = false;
  try {
    raw
      .prepare(
        "INSERT INTO messages (room_id,seq,agent_id,format,body,body_len) VALUES (?,1,'b','text',?,?)",
      )
      .run(r, "x" + NUL + "y", 3);
  } catch (e) {
    rejected = /NUL/.test(e.message);
  }
  check("direct NUL insert is rejected by the DB trigger", rejected, null);
  // The trigger must not be over-broad: a legal body still lands, and stays
  // searchable, so the guard is not passing by rejecting everything.
  s.postMessage(r, "b", "abc def", "text", null, null, null);
  check(
    "a legal body still writes and is searchable",
    s.searchMessages(r, "def", 10).matches.length === 1,
    s.searchMessages(r, "def", 10),
  );
  raw.close();
  s.close();
  rmSync(dir, { recursive: true, force: true });
}

// --- 2: `length` is codepoints everywhere -------------------------------------
{
  const s = new ChatStore(":memory:");
  const r = mkRoom(s, "r", null, null).id;
  mkAgent(s, "u");
  mkAgent(s, "a"); mkAgent(s, "b"); s.joinRoom(r, "a", {}); s.joinRoom(r, "b", {});
  s.postMessage(r, "b", "\u{1F600}".repeat(200), "text", null, null, null); // 200 emoji = 200 codepoints, 400 UTF-16
  const hist = s.readHistory(r, 1, undefined, 100).messages[0]; // preview cut
  const gm = s.getMessage(r, 1, 0, 100);
  check(
    "history and get_message report the SAME length, in codepoints (200, not 400)",
    hist.length === 200 && gm.length === 200,
    { hist: hist.length, gm: gm.length },
  );
  s.close();
}

// --- 2b: paged reads do not recompute the full body length --------------------
{
  const s = new ChatStore(":memory:");
  const r = mkRoom(s, "stored-codepoint-length", null, null).id;
  for (const id of ["a", "b"]) {
    mkAgent(s, id);
    s.joinRoom(r, id, {});
  }
  const body = ("a" + "\u{1F600}").repeat(4_096);
  s.postMessage(r, "b", body, "text", null, null, null);
  const stored = s.db
    .prepare(
      `SELECT id, body_len, body_cp, body_chunked,
              (SELECT COUNT(*) FROM message_body_chunks c
                WHERE c.message_id = messages.id) AS chunks
       FROM messages WHERE room_id = ? AND seq = 1`,
    )
    .get(r);
  const bodyCpColumn = s.db
    .prepare("PRAGMA table_xinfo(messages)")
    .all()
    .find((column) => column.name === "body_cp");
  check(
    "body_cp is stored exactly and the large body has fixed-size chunks",
    stored.body_len === body.length &&
      stored.body_cp === 8_192 &&
      stored.body_chunked === 1 &&
      stored.chunks === 11 &&
      bodyCpColumn?.hidden === 3,
    { stored, bodyCpColumn },
  );
  const chunkPlan = s.db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT chunk_no, body, body_cp FROM message_body_chunks
       WHERE message_id = ? AND chunk_no BETWEEN ? AND ? ORDER BY chunk_no`,
    )
    .all(stored.id, 2, 4);
  check(
    "paged chunk reads seek the composite primary key",
    chunkPlan.some((row) =>
      String(row.detail).includes(
        "USING INDEX sqlite_autoindex_message_body_chunks_1 (message_id=? AND chunk_no>? AND chunk_no<?)",
      ),
    ),
    chunkPlan,
  );
  s.postMessage(r, "b", "x".repeat(768), "text", null, null, null);
  s.postMessage(
    r,
    "b",
    "x".repeat(768) + "\u{1F600}",
    "text",
    null,
    null,
    null,
  );
  const boundaries = s.db
    .prepare(
      `SELECT m.seq, m.body_chunked,
              (SELECT COUNT(*) FROM message_body_chunks c
                WHERE c.message_id = m.id) AS chunks
       FROM messages m WHERE m.room_id = ? AND m.seq IN (2, 3)
       ORDER BY m.seq`,
    )
    .all(r);
  const exactBoundary = s.getMessage(r, 2, 767, 4);
  const overBoundary = s.getMessage(r, 3, 767, 4);
  check(
    "chunking starts only above 768 codepoints and preserves the boundary",
    boundaries[0]?.body_chunked === 0 &&
      boundaries[0]?.chunks === 0 &&
      boundaries[1]?.body_chunked === 1 &&
      boundaries[1]?.chunks === 2 &&
      exactBoundary?.content === "x" &&
      exactBoundary?.truncated === false &&
      overBoundary?.content === "x\u{1F600}" &&
      overBoundary?.next_offset === 769 &&
      overBoundary?.truncated === false,
    { boundaries, exactBoundary, overBoundary },
  );
  let unflaggedLargeError = "";
  try {
    s.db
      .prepare(
        `INSERT INTO messages
           (room_id, seq, agent_id, format, body, body_len)
         VALUES (?, 99, 'b', 'text', ?, ?)`,
      )
      .run(r, "z".repeat(769), 769);
  } catch (error) {
    unflaggedLargeError = String(error.message);
  }
  check(
    "a large direct writer cannot silently omit chunk metadata",
    /CHECK constraint failed/.test(unflaggedLargeError),
    unflaggedLargeError,
  );
  s.db
    .prepare(
      `INSERT INTO messages
         (room_id, seq, agent_id, format, body, body_len, body_chunked)
       VALUES (?, 99, 'b', 'text', ?, ?, 1)`,
    )
    .run(r, "z".repeat(769), 769);
  let missingChunksError = "";
  try {
    s.getMessage(r, 99, 0, 100);
  } catch (error) {
    missingChunksError = String(error.message);
  }
  check(
    "a flagged direct write with missing chunks fails loudly on paging",
    /incomplete body chunks/.test(missingChunksError),
    missingChunksError,
  );
  s.db.prepare("DELETE FROM messages WHERE room_id = ? AND seq = 99").run(r);

  let lengthCalls = 0;
  let lengthInputCodepoints = 0;
  let pagedChunkRows = 0;
  let pagedChunkCodepoints = 0;
  s.db.function("length", { deterministic: true }, (value) => {
    if (value === null) return null;
    let codepoints = 0;
    for (const _ of String(value)) codepoints++;
    lengthCalls++;
    lengthInputCodepoints += codepoints;
    return codepoints;
  });
  s.db.function("observe_paged_chunk", (value) => {
    pagedChunkRows++;
    let codepoints = 0;
    for (const _ of value) codepoints++;
    pagedChunkCodepoints += codepoints;
    return value;
  });
  const prepare = s.db.prepare;
  s.db.prepare = function (sql) {
    const text = String(sql);
    if (
      text.includes("SELECT chunk_no, body, body_cp") &&
      text.includes("FROM message_body_chunks")
    ) {
      return prepare.call(
        this,
        text.replace(
          "SELECT chunk_no, body, body_cp",
          "SELECT chunk_no, observe_paged_chunk(body) AS body, body_cp",
        ),
      );
    }
    return prepare.call(this, sql);
  };
  let offset = 0;
  let reconstructed = "";
  let pages = 0;
  let advancing = true;
  try {
    while (true) {
      const page = s.getMessage(r, 1, offset, 127);
      if (!page) {
        advancing = false;
        break;
      }
      pages++;
      reconstructed += page.content;
      if (!page.truncated) break;
      advancing &&= page.next_offset !== undefined && page.next_offset > offset;
      offset = page.next_offset ?? offset;
      if (pages > 1_000) {
        advancing = false;
        break;
      }
    }
  } finally {
    s.db.prepare = prepare;
  }
  check(
    "a paged walk is exact and reads only its overlapping chunks",
    advancing &&
      pages > 1 &&
      reconstructed === body &&
      lengthCalls === 0 &&
      lengthInputCodepoints === 0 &&
      pagedChunkRows > 0 &&
      pagedChunkRows <= pages * 2 &&
      pagedChunkCodepoints <= pages * 2 * 768,
    {
      advancing,
      pages,
      reconstructedLength: reconstructed.length,
      lengthCalls,
      lengthInputCodepoints,
      pagedChunkRows,
      pagedChunkCodepoints,
    },
  );
  s.db.prepare("DELETE FROM messages WHERE id = ?").run(stored.id);
  const retainedChunks = s.db
    .prepare(
      "SELECT COUNT(*) AS n FROM message_body_chunks WHERE message_id = ?",
    )
    .get(stored.id).n;
  check(
    "deleting a large message cascades its body chunks",
    retainedChunks === 0,
    retainedChunks,
  );
  s.close();
}

// --- 5: fetchBounded charges mentions; empty-body/huge-mention rows bounded ----
{
  const s = new ChatStore(":memory:");
  const r = mkRoom(s, "r", null, null).id;
  mkAgent(s, "a"); mkAgent(s, "b"); s.joinRoom(r, "a", {}); s.joinRoom(r, "b", {});
  // 300 rows: empty body, but a big mentions list each (~2000 chars serialized).
  const bigMentions = Array.from({ length: 100 }, (_, i) => "agent-" + String(i).padStart(4, "0"));
  for (let i = 0; i < 300; i++) {
    s.postMessage(r, "b", "", "text", bigMentions, null, null);
  }
  const heapBefore = process.memoryUsage().heapUsed;
  const page = s.catchUp(r, "a", 500, undefined, 100_000);
  const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
  check("catch_up over huge-mention rows fits max_bytes", size(page) <= 100_000, size(page));
  check("catch_up delivers at least one and flags more remain", page.messages.length >= 1 && page.byte_limited === true, page.messages.length);
  check(
    "catch_up did not materialize all 300 mention-heavy rows (~<4 MB)",
    heapGrowth < 4_000_000,
    { heapGrowth },
  );
  s.close();
}

// --- 5b: list response (array + envelope) stays under the budget --------------
{
  const s = new ChatStore(":memory:");
  // 2000 = the store's description cap (v0.8.4); still far past the 300-char
  // listing preview, so the budget math is exercised identically.
  const heavy = "d".repeat(2000);
  for (let i = 0; i < 80; i++) mkRoom(s, "room-" + i, heavy, null);
  const { rooms } = s.listRooms(200, 0);
  // The store returns just the array; the whole MCP result adds total/flags.
  const wholeResponse = { rooms, total: 80, truncated: true };
  check("whole list response (array + envelope) stays under the budget", size(wholeResponse) <= 100_000, size(wholeResponse));
  s.close();
}

// --- 6 + 10: get_watcher_command membership guard, poller numeric edges ----------
{
  const dir = mkdtempSync(join(tmpdir(), "v072-mcp-"));
  const DB = join(dir, "t.db");
  {
    const s = new ChatStore(DB);
    mkRoom(s, "joined-room", null, null);
    mkRoom(s, "other-room", null, null);
    mkAgent(s, "never-joined");
    s.close();
  }
  // MCP client.
  const child = spawn("node", [join(ROOT, "dist", "index.js")], { env: { ...process.env, AGENT_CHAT_DB: DB }, stdio: ["pipe", "pipe", "ignore"] });
  const R = new Map();
  let buf = "";
  child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; try { const m = JSON.parse(l); if (m.id !== undefined) R.set(m.id, m); } catch {} } });
  const s = (o) => child.stdin.write(JSON.stringify(o) + "\n");
  const w = (id) => new Promise((res, rej) => {
    const t = setInterval(() => {
      if (!R.has(id)) return;
      clearInterval(t);
      clearTimeout(dead);
      res(R.get(id));
    }, 15);
    const dead = setTimeout(() => {
      clearInterval(t);
      child.kill("SIGKILL");
      rej(new Error(`MCP reply timeout id ${id}`));
    }, 15_000);
  });
  let id = 1;
  const call = async (name, args) => {
    const i = ++id;
    s({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name, arguments: args } });
    const r = await w(i);
    const isErr = r.result && r.result.isError;
    return { isErr, data: (() => { try { return JSON.parse(r.result.content[0].text); } catch { return { error: r.result.content[0].text }; } })() };
  };
  s({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  await w(1);
  s({ jsonrpc: "2.0", method: "notifications/initialized" });

  const identified = await call("identify_persona", {
    brand: "wait",
    model: "membership-client",
    version: "1.0",
  });
  const mcpAgentId = identified.data.agent_id;

  const noMemberships = await call("get_watcher_command", {});
  check(
    "get_watcher_command distinguishes no memberships from rooms left",
    noMemberships.isErr &&
      /no_room_memberships/.test(noMemberships.data.error) &&
      /join_room/.test(noMemberships.data.error),
    noMemberships,
  );
  await call("join_room", { room: "joined-room" });
  // Scoping to a room the identity never joined -> refuse.
  const notJoined = await call("get_watcher_command", { room: "other-room" });
  check("get_watcher_command refuses a room you never joined", notJoined.isErr && /never joined/.test(notJoined.data.error), notJoined);
  // The joined room works.
  const ok = await call("get_watcher_command", {});
  const okArgs = ok.data.poller_launch?.args ?? [];
  check(
    "get_watcher_command returns a command for a joined identity",
    typeof ok.data.command === "string" &&
      ok.data.poller_launch?.command === process.execPath &&
      okArgs[okArgs.indexOf("--agent") + 1] === mcpAgentId &&
      okArgs.includes("--owner-pid"),
    ok.data,
  );
  // Leave the only room, then unscoped watch -> refuse (would exit 2).
  await call("leave_room", {});
  const noRooms = await call("get_watcher_command", {});
  check(
    "get_watcher_command reports when every joined room was left",
    noRooms.isErr &&
      /left_all_rooms/.test(noRooms.data.error) &&
      /join_room/.test(noRooms.data.error),
    noRooms,
  );

  // Poller: zero-padded value accepted, huge value rejected.
  {
    const setup = new ChatStore(DB);
    mkAgent(setup, "w");
    setup.joinRoom(1, "w", {});
    setup.close();
  }
  const POLLER = join(ROOT, "dist", "poller.js");
  const CHECK = join(ROOT, "dist", "check.js");
  const noMembershipPoller = spawnSync(
    "node",
    [POLLER, "--agent", "never-joined", "--timeout", "1"],
    { env: { ...process.env, AGENT_CHAT_DB: DB }, encoding: "utf8", timeout: 20_000 },
  );
  check(
    "poller arm distinguishes a persona with no memberships",
    noMembershipPoller.status === 2 &&
      /no_room_memberships/.test(noMembershipPoller.stderr),
    { status: noMembershipPoller.status, stderr: noMembershipPoller.stderr },
  );
  const leftAllPoller = spawnSync(
    "node",
    [POLLER, "--agent", mcpAgentId, "--timeout", "1"],
    { env: { ...process.env, AGENT_CHAT_DB: DB }, encoding: "utf8", timeout: 20_000 },
  );
  check(
    "poller arm distinguishes a persona that left every room",
    leftAllPoller.status === 2 &&
      /left_all_rooms/.test(leftAllPoller.stderr),
    { status: leftAllPoller.status, stderr: leftAllPoller.stderr },
  );
  const noMembershipCheck = spawnSync(
    "node",
    [CHECK, "--agent", "never-joined", "--db", DB],
    { encoding: "utf8", timeout: 20_000 },
  );
  check(
    "diagnostic distinguishes a persona with no memberships",
    noMembershipCheck.status === 2 &&
      /no_room_memberships/.test(noMembershipCheck.stderr),
    { status: noMembershipCheck.status, stderr: noMembershipCheck.stderr },
  );
  const leftAllCheck = spawnSync(
    "node",
    [CHECK, "--agent", mcpAgentId, "--db", DB],
    { encoding: "utf8", timeout: 20_000 },
  );
  check(
    "diagnostic distinguishes a persona that left every room",
    leftAllCheck.status === 2 &&
      /left_all_rooms/.test(leftAllCheck.stderr),
    { status: leftAllCheck.status, stderr: leftAllCheck.stderr },
  );
  const padded = spawnSync("node", [POLLER, "--agent", "w", "--interval", "0000000005", "--timeout", "1"], { env: { ...process.env, AGENT_CHAT_DB: DB }, encoding: "utf8", timeout: 20_000 });
  check("poller accepts a zero-padded --interval (times out cleanly)", padded.status === 124, { status: padded.status, stderr: padded.stderr });
  const huge = spawnSync("node", [POLLER, "--agent", "w", "--interval", "99999999999", "--timeout", "1"], { env: { ...process.env, AGENT_CHAT_DB: DB }, encoding: "utf8", timeout: 20_000 });
  check("poller rejects a genuinely huge --interval", huge.status === 2 && /between 5 and 3600/.test(huge.stderr), { status: huge.status, stderr: huge.stderr });

  if (child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => child.once("close", resolve));
    // Keep the left-all-rooms fixture live through both CLI checks. A graceful
    // shutdown retires the identity, and retirement correctly outranks
    // membership state.
    child.kill("SIGKILL");
    await closed;
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURE(S)"}`);

expect(failures).toBe(0);
});
