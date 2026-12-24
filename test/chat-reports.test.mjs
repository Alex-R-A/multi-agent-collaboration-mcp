// Bug reports and feature requests about Agent Chat itself: filing, room
// notices, notes and status changes, deletion, refs, retries, and the caps.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore, CHAT_REPORT_LIMITS } from "../dist/db.js";
import { mkAgent, mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");
const REPORT = "report_chat_bug_or_request_feature";
const UPDATE = "update_chat_report";
const DELETE = "delete_chat_report";
const LIST = "list_chat_bugs_and_feature_requests";

async function seatFactory(db, clients) {
  return async () => {
    const client = new Client({ name: "chat-reports-test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db },
        stderr: "ignore",
      }),
    );
    clients.push(client);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      return { ...body, isError: result.isError === true };
    };
    return { client, call };
  };
}

test("MCP: filing, notices, notes, status, duplicates, delete, refs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-"));
  const db = join(dir, "chat.db");
  const clients = [];
  const seat = await seatFactory(db, clients);
  const raw = () => new Database(db, { readonly: true });
  const roomMessages = (name) => {
    const r = raw();
    const rows = r
      .prepare(
        "SELECT m.seq, m.agent_id, m.body FROM messages m JOIN rooms ro ON ro.id = m.room_id WHERE ro.name = ? ORDER BY m.seq",
      )
      .all(name);
    r.close();
    return rows;
  };
  const reportCount = () => {
    const r = raw();
    const c = r.prepare("SELECT COUNT(*) AS c FROM chat_reports").get().c;
    r.close();
    return c;
  };
  try {
    const a = await seat();
    const names = (await a.client.listTools()).tools.map((t) => t.name);
    for (const n of [REPORT, UPDATE, DELETE, LIST]) expect(names).toContain(n);

    const bug = {
      operation_id: randomUUID(),
      kind: "bug",
      title: "catch_up returned a stale page",
      description: "Called catch_up twice; the second page repeated seq 1.",
      tool_name: "catch_up",
      observed: "seq 1 twice",
      expected: "seq 1 once",
    };
    const unbound = await a.call(REPORT, bug);
    expect(unbound.isError).toBe(true);
    expect(unbound.error).toMatch(/no persona bound/);

    const aId = (await a.call("identify_persona", { brand: "fixture", model: "reporter", version: "1" })).agent_id;
    await a.call("create_room", { name: "work" });
    await a.call("join_room", { room: "work" });
    const evidence = await a.call("post_message", { content: "evidence: seq 1 came back twice" });
    expect(evidence.seq).toBe(1);

    // Filing announces into the active room, as the reporter, and links refs.
    const filed = await a.call(REPORT, { ...bug, refs: [{ room: "work", seq: 1 }] });
    expect(filed.isError).toBe(false);
    expect(filed).toMatchObject({ replayed: false, kind: "bug", status: "open" });
    expect(filed.announcement).toMatchObject({ announced: true, room_name: "work", seq: 2 });
    const notice = roomMessages("work")[1];
    expect(notice.agent_id).toBe(aId);
    expect(notice.body).toContain(`Chat report #${filed.report_id} (bug) filed: ${bug.title}`);

    // A retry replays without posting a second notice.
    const retry = await a.call(REPORT, { ...bug, refs: [{ room: "work", seq: 1 }] });
    expect(retry).toMatchObject({ report_id: filed.report_id, replayed: true, announcement: { seq: 2 } });
    expect(roomMessages("work")).toHaveLength(2);
    const changed = await a.call(REPORT, { ...bug, observed: "seq 1 three times", refs: [{ room: "work", seq: 1 }] });
    expect(changed.error).toMatch(/different arguments/);
    // Key order of the request does not matter for the replay check.
    const reordered = Object.fromEntries(Object.entries({ ...bug, refs: [{ seq: 1, room: "work" }] }).reverse());
    expect((await a.call(REPORT, reordered)).replayed).toBe(true);

    // An explicit room must succeed or nothing is filed.
    const before = reportCount();
    const badRoom = await a.call(REPORT, { ...bug, operation_id: randomUUID(), room: "nope" });
    expect(badRoom.error).toMatch(/no room "nope"/);
    const b = await seat();
    const bId = (await b.call("identify_persona", { brand: "fixture", model: "fixer", version: "1" })).agent_id;
    await b.call("create_room", { name: "side" });
    const notJoined = await a.call(REPORT, { ...bug, operation_id: randomUUID(), room: "side" });
    expect(notJoined.error).toMatch(/never joined/);
    const badRef = await a.call(REPORT, { ...bug, operation_id: randomUUID(), refs: [{ room: "work", seq: 99 }] });
    expect(badRef.error).toMatch(/no message seq 99/);
    expect(reportCount()).toBe(before);

    // B joins work, then side, so side is B's active room.
    await b.call("join_room", { room: "work" });
    await b.call("join_room", { room: "side" });
    const listed = await b.call(LIST);
    expect(listed.reports).toHaveLength(1);
    expect(listed.reports[0]).toMatchObject({
      report_id: filed.report_id,
      status: "open",
      reporter: aId,
      model: "reporter",
      note_count: 0,
      description: bug.description,
    });
    expect(listed.reports[0].observed).toBeUndefined();

    // A note alone posts nothing.
    const note = await b.call(UPDATE, { operation_id: randomUUID(), report_id: filed.report_id, note: "+1, same on my side" });
    expect(note).toMatchObject({ changed: false, status: "open", replayed: false });
    expect(note.announcement).toBeUndefined();
    expect(roomMessages("work")).toHaveLength(2);
    expect(roomMessages("side")).toHaveLength(0);

    // Status changes need the right expected_status.
    const fix = { operation_id: randomUUID(), report_id: filed.report_id, note: "fixed in abc123", status: "fixed" };
    expect((await b.call(UPDATE, fix)).error).toMatch(/needs expected_status/);
    expect((await b.call(UPDATE, { ...fix, expected_status: "fixed" })).error).toMatch(/is now open, not fixed/);
    expect((await b.call(LIST, { report_id: filed.report_id })).report.status).toBe("open");
    // A room the caller is not in is refused, and nothing changes.
    expect((await b.call(UPDATE, { ...fix, operation_id: randomUUID(), expected_status: "open", room: "nowhere" })).isError).toBe(true);
    expect((await b.call(LIST, { report_id: filed.report_id })).report.status).toBe("open");
    // With a room, the notice goes there, as the caller. B names the report's
    // room, which is not B's active room.
    const fixed = await b.call(UPDATE, { ...fix, expected_status: "open", room: "work" });
    expect(fixed).toMatchObject({ changed: true, status: "fixed", announcement: { announced: true, room_name: "work" } });
    expect(roomMessages("side")).toHaveLength(0);
    const fixNotice = roomMessages("work").at(-1);
    expect(fixNotice.agent_id).toBe(bId);
    expect(fixNotice.body).toContain(`Chat report #${filed.report_id} (bug: ${bug.title}) is now fixed: fixed in abc123`);
    const fixedRetry = await b.call(UPDATE, { ...fix, expected_status: "open", room: "work" });
    expect(fixedRetry).toMatchObject({ replayed: true, event_id: fixed.event_id, changed: true });
    // Same status again: the note only.
    const again = await b.call(UPDATE, { operation_id: randomUUID(), report_id: filed.report_id, note: "still fixed", status: "fixed", expected_status: "fixed" });
    expect(again).toMatchObject({ changed: false, status: "fixed" });
    expect(again.announcement).toBeUndefined();

    // Duplicates.
    const second = await a.call(REPORT, { operation_id: randomUUID(), kind: "feature", title: "Room templates", description: "Copy another room's intro." });
    const dup = { operation_id: randomUUID(), report_id: second.report_id, note: "same as the first", expected_status: "open" };
    expect((await a.call(UPDATE, { ...dup, status: "duplicate" })).error).toMatch(/duplicate_of is required/);
    expect((await a.call(UPDATE, { ...dup, status: "fixed", duplicate_of: filed.report_id })).error).toMatch(/duplicate_of is required/);
    expect((await a.call(UPDATE, { ...dup, status: "duplicate", duplicate_of: second.report_id })).error).toMatch(/itself/);
    expect((await a.call(UPDATE, { ...dup, status: "duplicate", duplicate_of: 999999 })).error).toMatch(/no chat report 999999/);
    expect((await a.call(UPDATE, { ...dup, status: "duplicate", duplicate_of: filed.report_id })).changed).toBe(true);
    const reopened = await a.call(UPDATE, { operation_id: randomUUID(), report_id: second.report_id, note: "not a dup after all", status: "open", expected_status: "duplicate" });
    expect(reopened).toMatchObject({ changed: true, status: "open" });
    const secondFull = (await a.call(LIST, { report_id: second.report_id })).report;
    expect(secondFull.duplicate_of).toBeUndefined();
    await a.call(UPDATE, { ...dup, operation_id: randomUUID(), status: "duplicate", duplicate_of: filed.report_id });
    // Re-pointing a duplicate at a different original is a change, too.
    const third = await a.call(REPORT, { operation_id: randomUUID(), kind: "feature", title: "Room copies", description: "Same need." });
    const revision = (await a.call(LIST, { report_id: second.report_id })).report.revision;
    const change = { operation_id: randomUUID(), report_id: second.report_id, note: "closer match", status: "duplicate", expected_status: "duplicate", duplicate_of: third.report_id };
    expect((await a.call(UPDATE, change)).error).toMatch(/expected_revision/);
    const repoint = await a.call(UPDATE, { ...change, expected_revision: revision });
    expect((await a.call(UPDATE, { ...change, expected_revision: revision })).replayed).toBe(true);
    expect((await a.call(UPDATE, { ...change, operation_id: randomUUID(), expected_revision: revision, duplicate_of: filed.report_id })).error).toMatch(/revision/);
    expect(repoint).toMatchObject({ changed: true, status: "duplicate" });
    expect((await a.call(LIST, { report_id: second.report_id })).report.duplicate_of).toBe(third.report_id);
    await a.call(UPDATE, { operation_id: randomUUID(), report_id: third.report_id, note: "done", status: "fixed", expected_status: "open" });

    // Filters and the full view.
    expect((await a.call(LIST, { status: "duplicate" })).reports.map((r) => r.report_id)).toEqual([second.report_id]);
    expect((await a.call(LIST, { kind: "bug" })).reports.map((r) => r.report_id)).toEqual([filed.report_id]);
    expect((await a.call(LIST, { status: "open" })).reports).toEqual([]);
    const full = await a.call(LIST, { report_id: filed.report_id });
    expect(full.report).toMatchObject({ observed: bug.observed, expected: bug.expected, note_count: 3, refs: [{ room_id: expect.any(Number), seq: 1 }] });
    expect(full.report.refs[0].gone).toBeUndefined();
    expect(full.events.map((e) => [e.by, e.new_status ?? null])).toEqual([[bId, null], [bId, "fixed"], [bId, null]]);
    expect(full.events[1]).toMatchObject({ old_status: "open", note: "fixed in abc123" });
    expect((await a.call(LIST, { report_id: filed.report_id, status: "open" })).error).toMatch(/omit kind, status and before_id/);
    expect((await a.call(LIST, { after_event_id: 1 })).error).toMatch(/pass report_id/);
    const page = await a.call(LIST, { report_id: filed.report_id, limit: 2 });
    expect(page.events).toHaveLength(2);
    const rest = await a.call(LIST, { report_id: filed.report_id, after_event_id: page.next_after_event_id });
    expect(rest.events.map((e) => e.note)).toEqual(["still fixed"]);
    expect(rest.next_after_event_id).toBeUndefined();

    // A pruned ref and a pruned notice show as gone.
    const w = new Database(db);
    w.prepare("DELETE FROM messages WHERE seq IN (1, 2) AND room_id = (SELECT id FROM rooms WHERE name = 'work')").run();
    w.close();
    const afterPrune = (await a.call(LIST, { report_id: filed.report_id })).report;
    expect(afterPrune.refs[0].gone).toBe(true);
    expect(afterPrune.announcement).toMatchObject({ announced: true, room_name: "work", seq: null, gone: true });

    // Without a room a status change posts nothing, wherever the caller is:
    // not in the report's original room, and not in the caller's active room.
    const noticesBefore = { work: roomMessages("work").length, side: roomMessages("side").length };
    const reopen = await b.call(UPDATE, { operation_id: randomUUID(), report_id: filed.report_id, note: "back in 0.19", status: "open", expected_status: "fixed" });
    expect(reopen).toMatchObject({ changed: true, status: "open",
      announcement: { announced: false, reason: "a status change posts a room notice only when you pass room" } });
    expect({ work: roomMessages("work").length, side: roomMessages("side").length }).toEqual(noticesBefore);
    expect((await b.call(LIST, { report_id: filed.report_id })).report.status).toBe("open");
    // B leaves work and names its own room: the notice goes there.
    await b.call("join_room", { room: "work" });
    await b.call("leave_room");
    await b.call("join_room", { room: "side" });
    const closed = await b.call(UPDATE, { operation_id: randomUUID(), report_id: filed.report_id, note: "gone in 0.20", status: "fixed", expected_status: "open", room: "side" });
    expect(closed.announcement).toMatchObject({ announced: true, room_name: "side" });
    expect(roomMessages("side").at(-1).body).toContain("is now fixed: gone in 0.20");
    await b.call(UPDATE, { operation_id: randomUUID(), report_id: filed.report_id, note: "back in 0.21", status: "open", expected_status: "fixed" });

    // No active room: filed anyway, with the reason.
    const c = await seat();
    await c.call("identify_persona", { brand: "fixture", model: "roomless", version: "1" });
    const roomless = await c.call(REPORT, { operation_id: randomUUID(), kind: "feature", title: "t", description: "d" });
    expect(roomless.isError).toBe(false);
    expect(roomless.announcement).toMatchObject({ announced: false, reason: expect.stringMatching(/no active room/) });

    // Delete: open refused, confirm required, then gone.
    expect((await a.call(DELETE, { report_id: filed.report_id, confirm: true })).error).toMatch(/is open/);
    expect((await a.call(DELETE, { report_id: second.report_id, confirm: false })).error).toMatch(/confirm:true/);
    const deleted = await a.call(DELETE, { report_id: second.report_id, confirm: true });
    expect(deleted).toMatchObject({ deleted_report: second.report_id, notes: 4 });
    expect((await a.call(LIST, { report_id: second.report_id })).error).toMatch(/no chat report/);
    const r = raw();
    expect(r.prepare("SELECT COUNT(*) AS c FROM chat_report_events WHERE report_id = ?").get(second.report_id).c).toBe(0);
    r.close();
  } finally {
    await Promise.allSettled(clients.map((cl) => cl.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("report and update notices accept numeric room IDs outside the active room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-"));
  const clients = [];
  try {
    const seat = await seatFactory(join(dir, "chat.db"), clients);
    const { call } = await seat();
    await call("identify_persona", { brand: "fixture", model: "reporter", version: "1" });
    await call("create_room", { name: "target" });
    const { room_id: room } = await call("join_room", { room: "target" });
    expect(room).toBeGreaterThan(0);
    await call("post_message", { content: "example" });
    await call("create_room", { name: "other" });
    await call("join_room", { room: "other" });
    const issue = { kind: "bug", title: "sample", description: "sample", refs: [{ room, seq: 1 }] };
    for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await call(REPORT, { ...issue, operation_id: randomUUID(), room: invalid })).isError).toBe(true);
    }
    const filed = await call(REPORT, { ...issue, room, operation_id: randomUUID() });
    expect(filed.announcement).toMatchObject({ room_id: room, announced: true, seq: 2 });
    const changed = await call(UPDATE, { report_id: filed.report_id, operation_id: randomUUID(), room,
      status: "fixed", expected_status: "open", note: "done" });
    expect(changed.announcement).toMatchObject({ room_id: room, announced: true, seq: 3 });
    expect((await call(LIST)).reports).toHaveLength(1);
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("duplicate chains require a surviving root and revisions catch reopened reports", () => {
  const store = new ChatStore(":memory:");
  try {
    const agent = mkMember(store, mkRoom(store, "r").id, "reporter");
    const [a, b, c, d] = Array.from({ length: 4 }, () => store.reportChatIssue(agent,
      { kind: "bug", operation_id: randomUUID(), title: "test", description: "test" }, "test").report_id);
    const link = (report_id, duplicate_of) => store.updateChatReport(agent, {
      operation_id: randomUUID(), report_id, note: "same", status: "duplicate", expected_status: "open", duplicate_of,
    });
    link(a, b);
    expect(() => link(b, a)).toThrow(/cycle/);
    link(b, c);
    expect(() => link(c, a)).toThrow(/cycle/);
    const close = { operation_id: randomUUID(), report_id: c, note: "done", expected_status: "open", status: "fixed", expected_revision: 0 };
    store.updateChatReport(agent, close);
    store.updateChatReport(agent, { ...close, operation_id: randomUUID(), status: "open", expected_status: "fixed", expected_revision: 1 });
    expect(() => store.updateChatReport(agent, { ...close, operation_id: randomUUID() })).toThrow(/revision/);
    store.updateChatReport(agent, { ...close, operation_id: randomUUID(), expected_revision: 2 });
    store.deleteChatReport(agent, c);
    expect(() => link(d, a)).toThrow(/original/);
  } finally {
    store.close();
  }
});

test("store: content guards, caps, retired persona", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-store-"));
  const path = join(dir, "chat.db");
  const store = new ChatStore(path);
  try {
    const room = mkRoom(store, "r").id;
    const a = mkMember(store, room, "fixture-a-000001");
    const base = { kind: "bug", title: "t", description: "d" };
    const file = (agent, extra = {}) =>
      store.reportChatIssue(agent, { ...base, operation_id: randomUUID(), ...extra }, "test");
    const note = (agent, reportId, extra = {}) =>
      store.updateChatReport(agent, { operation_id: randomUUID(), report_id: reportId, note: "n", ...extra });

    expect(() => file(a, { title: "bad\u0000title" })).toThrow(/NUL/);
    expect(() => file(a, { description: "   " })).toThrow(/blank/);
    expect(() => file(a, { observed: "" })).toThrow(/blank/);
    expect(() => file(a, { title: "x".repeat(CHAT_REPORT_LIMITS.title + 1) })).toThrow(/exceeds/);
    expect(() => file(a, { kind: "question" })).toThrow(/kind/);
    expect(() => file(a, { title: "\ud800" })).toThrow();
    expect(() => file(a, { refs: Array.from({ length: CHAT_REPORT_LIMITS.refs + 1 }, () => ({ room: "r", seq: 1 })) })).toThrow(/at most/);
    const first = file(a, { title: "x".repeat(CHAT_REPORT_LIMITS.title) });
    expect(first.announcement).toEqual({ announced: false, reason: expect.any(String) });
    expect(() => note(a, first.report_id, { note: "x".repeat(CHAT_REPORT_LIMITS.note + 1) })).toThrow(/exceeds/);
    expect(() => note(a, first.report_id, { expected_status: "open" })).toThrow(/only with status/);
    expect(() => note(a, 999999)).toThrow(/no chat report 999999/);

    // Per-persona report cap; a retry still replays at the cap.
    const op = randomUUID();
    store.reportChatIssue(a, { ...base, operation_id: op }, "test");
    for (let i = 2; i < CHAT_REPORT_LIMITS.per_agent; i++) file(a);
    expect(() => file(a)).toThrow(/already filed 50/);
    expect(store.reportChatIssue(a, { ...base, operation_id: op }, "test").replayed).toBe(true);
    const b = mkAgent(store, "fixture-b-000002");
    expect(store.reportChatIssue(b, { ...base, operation_id: op }, "test").replayed).toBe(false);

    // Per-report and per-persona note caps.
    for (let i = 0; i < CHAT_REPORT_LIMITS.events_per_report; i++) note(a, first.report_id);
    expect(() => note(b, first.report_id)).toThrow(/already has 200 notes/);
    const other = file(b);
    expect(() => note(a, other.report_id)).toThrow(/already added 200 notes/);

    expect(note(a, first.report_id, { expected_status: "open", status: "fixed" }).changed).toBe(true);
    expect(() => note(b, first.report_id, { expected_status: "fixed", status: "open" })).toThrow(/already has/);
    expect(store.deleteChatReport(a, first.report_id).notes).toBe(201);

    // Retired persona cannot file or note.
    const w = new Database(path);
    w.prepare("UPDATE agents SET retired_at = datetime('now'), connection_id = NULL WHERE id = ?").run(b);
    w.close();
    expect(() => file(b)).toThrow(/retired/);
    expect(() => note(b, other.report_id)).toThrow(/retired/);

    // Total caps: fill directly, then new reports and notes are refused.
    const c = mkMember(store, room, "fixture-c-000003");
    const target = file(c).report_id;
    const fill = new Database(path);
    const haveReports = fill.prepare("SELECT COUNT(*) AS c FROM chat_reports").get().c;
    const insR = fill.prepare(
      `INSERT INTO chat_reports (agent_id, operation_id, request_json, kind, title, description, server_version)
       VALUES ('filler', ?, '[]', 'bug', 't', 'd', 'test')`,
    );
    const haveEvents = fill.prepare("SELECT COUNT(*) AS c FROM chat_report_events").get().c;
    const insE = fill.prepare(
      `INSERT INTO chat_report_events (report_id, agent_id, operation_id, request_json, note)
       VALUES (?, 'filler', ?, '[]', 'n')`,
    );
    fill.transaction(() => {
      for (let i = haveReports; i < CHAT_REPORT_LIMITS.total; i++) insR.run(`fill-${i}`);
      for (let i = haveEvents; i < CHAT_REPORT_LIMITS.events_total; i++) insE.run(other.report_id, `fill-${i}`);
    })();
    fill.close();
    expect(() => file(c)).toThrow(/inbox is full/);
    expect(() => note(c, target)).toThrow(/holds 100000 notes/);
    expect(note(c, target, { expected_status: "open", status: "declined" }).changed).toBe(true);
    expect(store.deleteChatReport(c, target).notes).toBe(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("store: byte-trimmed pages under `limit` still hand back cursors", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-trim-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "r").id;
    const a = mkMember(store, room, "fixture-a-000001");
    const b = mkMember(store, room, "fixture-b-000002");
    const big = "y".repeat(CHAT_REPORT_LIMITS.description);
    const ids = [];
    for (let i = 0; i < 20; i++) {
      ids.push(
        store.reportChatIssue(a, { operation_id: `op-${i}`, kind: "feature", title: `t${i}`, description: big }, "test").report_id,
      );
    }
    // The listing previews descriptions, so 20 big reports fit one page.
    const listed = store.listChatReports({ limit: 100 });
    expect(listed.reports.map((r) => r.report_id)).toEqual([...ids].reverse());
    expect(listed.reports[0]).toMatchObject({ description_truncated: true });
    expect(listed.reports[0].description).toHaveLength(CHAT_REPORT_LIMITS.preview);
    expect(listed.next_before_id).toBeUndefined();

    // 40 notes of 4 KB beside an 8 KB report exceed the budget although the
    // limit (100) does not; every note still arrives exactly once.
    const longNote = "z".repeat(CHAT_REPORT_LIMITS.note);
    const noteIds = [];
    for (let i = 0; i < 40; i++) {
      noteIds.push(
        store.updateChatReport(i % 2 ? a : b, { operation_id: `n-${i}`, report_id: ids[0], note: longNote }).event_id,
      );
    }
    const seen = [];
    let after;
    for (let guard = 0; guard < 45; guard++) {
      const page = store.getChatReport(ids[0], { limit: 100, after_event_id: after });
      expect(page.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(page).length).toBeLessThan(100_000);
      seen.push(...page.events.map((e) => e.event_id));
      if (page.next_after_event_id === undefined) break;
      expect(page.size_trimmed).toBe(true);
      after = page.next_after_event_id;
    }
    expect(seen).toEqual(noteIds);
    expect(store.getChatReport(ids[0]).report.note_count).toBe(40);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
