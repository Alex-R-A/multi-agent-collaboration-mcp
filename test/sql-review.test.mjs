import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkMember, mkRoom } from "./persona-helpers.mjs";

function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "chat-query-"));
  const file = join(dir, "chat.db");
  const s = new ChatStore(file);
  try {
    const room = mkRoom(s, "first").id;
    const a = mkMember(s, room, "manager");
    const b = mkMember(s, room, "worker");
    const post = (from, body = "sample", to = null, parent = null) =>
      s.postMessage(room, from, body, "text", to, parent, null).seq;
    run({ s, room, a, b, post, file });
  } finally {
    if (s.db.open) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("unread totals use covering indexes and stay exact across gaps, own posts and pruning", () => {
  fixture(({ s, room, a, b, post }) => {
    expect(s.unreadCount(room, 0, b)).toBe(0);
    post(a); post(b); post(a); post(a, "tag", [b]); post(b);
    s.db.prepare("DELETE FROM messages WHERE room_id = ? AND seq = 3").run(room);
    const prepare = s.db.prepare;
    const queries = [];
    s.db.prepare = function(sql) {
      queries.push(sql);
      return prepare.call(this, sql);
    };
    try {
      expect(s.unreadCount(room, 0, b)).toBe(2);
      expect(s.unreadByRoom(b, 10).rooms).toMatchObject([{ unread: 2, directed: 1 }]);
    } finally { s.db.prepare = prepare; }
    const plans = [
      s.db.prepare("EXPLAIN QUERY PLAN " + queries[0]).all({ room, after: 0, agent: b }),
      s.db.prepare("EXPLAIN QUERY PLAN " + queries[1]).all(b, b, b, 11),
    ];
    for (const plan of plans) {
      const scans = plan.map(row => row.detail).filter(detail => detail.includes("COVERING INDEX"));
      expect(scans.some(detail => detail.includes("(room_id=? AND seq>?)"))).toBe(true);
      expect(scans.some(detail => detail.includes("(room_id=? AND agent_id=? AND seq>?)"))).toBe(true);
    }
    s.pruneMessages(room, a, 2, true);
    expect(s.unreadCount(room, 0, b)).toBe(1);
    expect(s.unreadByRoom(b, 10).rooms).toMatchObject([{ unread: 1, directed: 1 }]);
    expect(s.catchUp(room, b, 1)).toMatchObject({ remaining: 0, messages: [{ seq: 4 }] });
    expect(s.unreadByRoom(b, 10).rooms).toEqual([]);
  });
});

test("skip counts preserve sparse inclusive and exclusive boundaries on replay", () => {
  fixture(({ s, room, a, b, post }) => {
    post(a); post(b); post(a); post(a); post(a);
    s.db.prepare("DELETE FROM messages WHERE room_id = ? AND seq = 3").run(room);
    expect(s.markRead(room, b, 4)).toMatchObject({ skipped_unread: 2 });
    expect(s.markRead(room, b, 0)).not.toHaveProperty("skipped_unread");
    const mark = () => s.markRead(room, b, 4, { operationId: "skip", requestKey: "receipt" }, { excludeTarget: true });
    const receipt = mark();
    expect(receipt).toMatchObject({ previous: 0, new: 4, skipped_unread: 1 });
    s.pruneMessages(room, a, 1, true);
    expect(mark()).toEqual(receipt);
    expect(s.getCursor(room, b).last_read_seq).toBe(4);
  });
});

test("a mixed export page prepares each query once and preserves each body", () => {
  fixture(({ s, room, a, post }) => {
    const bodies = Array.from({ length: 24 }, (_, i) => String(i) + (i % 2 ? "q".repeat(1500) : "short"));
    for (const body of bodies) post(a, body);
    const prepare = s.db.prepare;
    let count = 0;
    s.db.prepare = function(sql) {
      count++;
      return prepare.call(this, sql);
    };
    try {
      const page = s.exportRoom(room, 1);
      expect(page.next).toBeUndefined();
      expect(page.jsonl.trimEnd().split("\n").map(line => JSON.parse(line).body)).toEqual(bodies);
      expect(count).toBeLessThanOrEqual(4);
    } finally { s.db.prepare = prepare; }
  });
});

test("current membership counts and roster pages skip departed members in join order", () => {
  fixture(({ s, room, a, b }) => {
    const last = mkMember(s, room, "observer");
    const roster = "SELECT agent_id FROM memberships WHERE room_id=? AND left_at IS NULL AND rowid>? ORDER BY rowid LIMIT 100";
    const cursor = s.db.prepare("SELECT rowid FROM memberships WHERE room_id=? AND agent_id=?").pluck().get(room, a);
    const plan = s.db.prepare("EXPLAIN QUERY PLAN " + roster).all(room, cursor).map(r => r.detail).join(" ");
    expect(plan).toContain("idx_memberships_room_present");
    expect(plan).not.toContain("TEMP B-TREE");
    const members = () => s.db.prepare(roster).pluck().all(room, cursor);
    s.leaveRoom(room, b);
    expect(members()).toEqual([last]);
    expect(s.listRooms().rooms[0].members).toBe(2);
    s.joinRoom(room, b);
    expect(members()).toEqual([b, last]);
    expect(s.listRooms().rooms[0].members).toBe(3);
  });
});

test("reopening replaces old indexes once and preserves messages, memberships and claim uniqueness", () => {
  fixture(({ s, post, a, b, room, file }) => {
    post(a, "root");
    post(b, "child", null, 1);
    s.claimResource(room, "owned", a, 600, null);
    s.db.exec(`
      DROP INDEX idx_messages_reply;
      DROP INDEX idx_messages_supersedes;
      DROP INDEX idx_claims_room_key;
      DROP INDEX idx_memberships_room_present;
      CREATE INDEX idx_messages_reply ON messages(room_id, reply_to_seq);
      CREATE INDEX idx_messages_supersedes ON messages(room_id, supersedes_seq);
      CREATE UNIQUE INDEX idx_claims_room_key ON claims(room_id, key) WHERE shared_scope IS NULL;
    `);
    s.close();
    let version;
    for (let i = 0; i < 2; i++) {
      const next = new ChatStore(file);
      try {
        const v = next.db.pragma("schema_version", { simple: true });
        if (i) expect(v).toBe(version);
        version = v;
        expect(next.getThread(room, 1).replies[0].content).toBe("child");
        expect(next.listRooms(1, 0, b).rooms[0].id).toBe(room);
        expect(next.db.pragma("index_list(memberships)").find(i => i.name === "idx_memberships_room_present")?.partial).toBe(1);
        expect(next.claimResource(room, "owned", b, 60, null).granted).toBe(false);
        expect(next.db.pragma("foreign_key_check")).toEqual([]);
        expect(next.db.pragma("integrity_check", { simple: true })).toBe("ok");
        for (const name of ["idx_messages_reply", "idx_messages_supersedes"]) {
          expect(next.db.pragma("index_info(" + name + ")").map(c => c.name).at(-1)).toBe("seq");
          expect(next.db.pragma("index_list(messages)").find(i => i.name === name).partial).toBe(1);
        }
      } finally { next.close(); }
    }
  });
});

test.each([false, true])("a rolled-back reader can lose two rooms in succession (upgrade trigger: %s)", legacy => {
  fixture(({ s, room, a, b, post, file }) => {
    post(a);
    s.catchUp(room, b, 10, undefined, 10000, null, undefined, { operationId: "latest", requestKey: "read" });
    // The 0.20 reader creates the new replay without clearing the prior deleted room.
    s.db.prepare("INSERT INTO deleted_catch_up VALUES (?, 'earlier')").run(b);
    if (legacy) s.db.exec(`
      DROP TRIGGER keep_deleted_catch_up;
      CREATE TRIGGER keep_deleted_catch_up BEFORE DELETE ON memberships BEGIN
        INSERT INTO deleted_catch_up(agent_id, operation_id)
        SELECT agent_id, operation_id FROM catch_up_replays
        WHERE agent_id=OLD.agent_id AND room_id=OLD.room_id;
      END;
    `);
    s.close();
    const next = new ChatStore(file);
    let version;
    try {
      version = next.db.pragma("schema_version", { simple: true });
      expect(next.getCursor(room, b).last_read_seq).toBe(1);
      next.deleteRoom(room, a);
      expect(next.db.prepare("SELECT * FROM deleted_catch_up").all()).toEqual([{ agent_id: b, operation_id: "latest" }]);
      expect(next.db.prepare("SELECT * FROM catch_up_replays").all()).toEqual([]);
      expect(next.db.pragma("foreign_key_check")).toEqual([]);
    } finally { next.close(); }
    const reopened = new ChatStore(file);
    try {
      expect(reopened.db.pragma("schema_version", { simple: true })).toBe(version);
      const other = mkRoom(reopened, "another").id;
      reopened.joinRoom(other, b);
      const read = acknowledgeOperationId => reopened.catchUp(other, b, 10, undefined, 10000, null, undefined,
        { operationId: "new", requestKey: "read", acknowledgeOperationId });
      expect(() => read("earlier")).toThrow(/latest.*deleted/);
      expect(read("latest").messages).toEqual([]);
    } finally { reopened.close(); }
  });
});

test("a read from 0.20 after room deletion is the only acknowledgement due on upgrade", () => {
  fixture(({ s, room, a, b, post }) => {
    const read = (operationId, acknowledgeOperationId) => s.catchUp(room, b, 10, undefined, 10000, null,
      undefined, { operationId, requestKey: "implicit", acknowledgeOperationId });
    post(a, "first");
    const first = read("latest");
    s.db.prepare("INSERT INTO deleted_catch_up VALUES (?, 'earlier')").run(b);
    post(a, "next");
    expect(() => read("new", "earlier")).toThrow(/latest.*unacknowledged/);
    expect(() => read("earlier", "latest")).toThrow(/deleted/);
    expect(read("latest")).toEqual(first);
    expect(s.getCursor(room, b).last_read_seq).toBe(1);
    expect(read("new", "latest").messages.map(m => m.content)).toEqual(["next"]);
    expect(s.db.prepare("SELECT * FROM deleted_catch_up").all()).toEqual([]);
  });
});

test("deleted-room catch-up loses content but an implicit retry cannot consume a different room", () => {
  fixture(({ s, room, a, b, post }) => {
    const read = (id, operationId, acknowledgeOperationId) => s.catchUp(id, b, 10, undefined,
      10000, null, undefined, { operationId, requestKey: "implicit", acknowledgeOperationId });
    post(a, "private");
    expect(read(room, "old").messages).toHaveLength(1);
    s.deleteRoom(room, a);
    expect(s.db.prepare("SELECT * FROM catch_up_replays").all()).toEqual([]);
    expect(s.db.prepare("SELECT * FROM deleted_catch_up").all()).toEqual([{ agent_id: b, operation_id: "old" }]);
    const other = mkRoom(s, "first").id;
    s.joinRoom(other, a);
    s.joinRoom(other, b);
    s.postMessage(other, a, "new", "text", null, null, null);
    expect(() => read(other, "old")).toThrow(/deleted/);
    expect(() => read(other, "new")).toThrow(/ack_operation_id/);
    expect(s.getCursor(other, b).last_read_seq).toBe(0);
    expect(read(other, "new", "old").messages[0].content).toBe("new");
    expect(s.db.prepare("SELECT * FROM deleted_catch_up").all()).toEqual([]);
  });
});

test("history and its older-row probe share the same snapshot during concurrent prune", () => {
  fixture(({ s, a, room, file, post }) => {
    post(a); post(a); post(a);
    const second = new ChatStore(file);
    const prepare = s.db.prepare;
    let pruned;
    s.db.prepare = function(sql) {
      if (!pruned && sql.includes("AND seq < ? LIMIT 1")) pruned = second.pruneMessages(room, a, 1, true);
      return prepare.call(this, sql);
    };
    try {
      const result = s.readHistory(room, 2);
      expect(pruned.deleted).toBe(2);
      expect(result.messages.map(m => m.seq)).toEqual([2, 3]);
      expect(result.has_more).toBe(true);
      expect(s.readHistory(room, 2).has_more).toBe(false);
    } finally { s.db.prepare = prepare; second.close(); }
  });
});

test("tiny previews avoid fetching the raw budget across all four read paths", () => {
  fixture(({ s, a, b, room, post }) => {
    const root = post(b);
    for (let i = 0; i < 20; i++) post(a, "x".repeat(81920), [b], root);
    for (const rows of [s.getThread(room, root, 1, 1).replies, s.readHistory(room, 20, undefined, 1).messages,
      s.myMentions(b, 20, 1).messages, s.catchUp(room, b, 20, 1).messages]) {
      expect(rows).toHaveLength(20);
      for (const row of rows) expect(row).toMatchObject({ content: "x", truncated: true, length: 81920 });
    }
    expect(s.getCursor(room, b).last_read_seq).toBe(21);
  });
});

test("large serialized numbers survive whole reads and replay without altering ordinary JSON", () => {
  fixture(({ s, room, a, b }) => {
    const body = '{"value":9007199254740993,"overflow":1e400}';
    for (const text of [body, '{"ordinary":42}']) s.postMessage(room, a, text, "json", null, null, null);
    const read = () => s.catchUp(room, b, 10, undefined, 10000, null, undefined,
      { operationId: "x", requestKey: "same" });
    expect(s.getMessage(room, 1).content).toBe(body);
    for (const call of [read(), read()]) expect(call.messages.map(m => m.content)).toEqual([body, { ordinary: 42 }]);
  });
});

test("claims and assignments validate direct limits and latest joins disclose truncation", () => {
  fixture(({ s, room, a, post }) => {
    for (const n of [0, -1, 1.5, NaN, 1001, Number.MAX_SAFE_INTEGER]) {
      expect(() => s.listClaims(room, n)).toThrow(/limit/);
      expect(() => s.listAssignments(a, { limit: n })).toThrow(/limit/);
    }
    expect(() => s.listAssignments(a, { limit: 101 })).toThrow(/limit/);
    expect(() => s.claimResource(room, "", a, 60, null)).toThrow(/empty/);
    const late = mkAgent(s, "late");
    for (let i = 0; i < 21; i++) post(a, "ask", [late]);
    const result = s.joinRoom(room, late, { cursorStart: "latest" });
    expect(result.skipped_directed_seqs).toHaveLength(20);
    expect(result.skipped_directed_truncated).toBe(true);
  });
});

test("a dense first mention page skips unrelated history on both sides of its matches", () => {
  fixture(({ s, room, a, b, post }) => {
    const other = mkRoom(s, "other").id;
    s.joinRoom(other, a);
    const outside = () => s.postMessage(other, a, "unrelated", "text", [b], null, null);
    outside();
    for (let i = 0; i < 65; i++) post(a, "someone else", ["third"]);
    const prepare = s.db.prepare;
    let visits = 0;
    s.db.function("observe_inbox_id", () => { visits++; return 1; });
    s.db.prepare = function(sql) {
      if (sql.includes("idx_messages_directed_global") && sql.includes("g.id AS gid")) {
        sql = sql.replace("WHERE g.id > ?", "WHERE observe_inbox_id() AND g.id > ?");
      }
      return prepare.call(this, sql);
    };
    try {
      expect(s.myMentions(b, 1)).toMatchObject({ total_directed: 0, messages: [] });
      expect(visits).toBe(0);
      const first = post(a, "one", [b]);
      const second = post(a, "two", [b]);
      outside();
      const page = s.myMentions(b, 5);
      expect(page.total_directed).toBe(2);
      expect(page.messages.map(m => m.seq)).toEqual([first, second]);
      expect(visits).toBe(2);
      const part = s.myMentions(b, 1);
      const more = s.myMentions(b, 1, undefined, undefined, part.next_after_id);
      expect(more.messages.map(m => m.seq)).toEqual([second]);
      expect(more.total_directed).toBeUndefined();
      expect(s.getCursor(room, b).last_read_seq).toBe(0);
    } finally { s.db.prepare = prepare; }
  });
});

test("assignment plans skip unrelated traffic without capping results or widening targeted waits", () => {
  fixture(({ s, room, a, b, post }) => {
    const other = mkRoom(s, "unrelated").id;
    const c = mkMember(s, other, "outside"), d = mkMember(s, other, "reviewer");
    const task = (r, from, to) => s.postMessage(r, from, "task", "text", [to], null, null, { assignment: "assign" });
    post(a, "ordinary", [b]);
    const prepare = s.db.prepare, queries = [];
    s.db.prepare = function (sql) {
      queries.push(sql);
      return prepare.call(this, sql);
    };
    const plan = (run, params) => {
      queries.length = 0;
      run();
      const query = queries.find(q => q.includes("AS assignment_preview"));
      return prepare.call(s.db, "EXPLAIN QUERY PLAN " + query).all(params).map(r => r.detail).join("\n");
    };
    try {
      expect(s.listAssignments(b).assignments).toEqual([]);
      expect(queries.some(q => q.includes("AS assignment_preview"))).toBe(false);
      const first = task(room, a, b);
      for (let i = 0; i < 62; i++) task(other, c, d);
      const next = task(room, a, b);
      const list = () => s.listAssignments(b, { attention: true });
      const params = { agent: b, after: 0, limit: 26 };
      expect(plan(list, params)).toMatch(/SEARCH a USING INDEX idx_assignment_roots/);
      const sparse = list();
      expect(sparse.assignments.map(r => r.assignment_id)).toEqual([first.id, next.id]);
      task(other, c, d);
      expect(plan(list, params)).toMatch(/SEARCH root USING INDEX idx_messages_directed_candidates/);
      expect(list()).toEqual(sparse);
      expect(s.listAssignments(b, { after: first.id }).assignments.map(r => r.assignment_id)).toEqual([next.id]);
      const wake = plan(() => s.checkAssignmentWait(a, room, [first.seq]),
        { agent: a, room, after: 0, limit: 50, seqs: JSON.stringify([first.seq]) });
      expect(wake).toMatch(/idx_messages_directed_candidates \(room_id=\? AND seq=\?\)/);
      expect(queries).toHaveLength(1);
      const letter = String.fromCodePoint(0x10400);
      s.postMessage(room, b, letter.repeat(900), "text", null, first.seq, null, { assignment: "report" });
      const preview = { assignment_preview: "task", assignment_truncated: 0,
        latest_preview: letter.repeat(320), latest_truncated: 1 };
      expect(s.listAssignments(a, { attention: true }).assignments).toMatchObject([preview]);
      expect(s.checkAssignmentWait(a, room, [first.seq]).assignments).toMatchObject([preview]);
    } finally { s.db.prepare = prepare; }
  });
});

test("personal tasks and mention cursors follow active rooms across unrelated global ids", () => {
  fixture(({ s, room, a, b }) => {
    const other = mkRoom(s, "other").id;
    s.joinRoom(other, a);
    const c = mkMember(s, other, "other-worker");
    const task = (r, to) => s.postMessage(r, a, "task", "text", [to], null, null, { assignment: "assign" });
    const first = task(room, b);
    task(other, c);
    s.joinRoom(other, b);
    const second = task(other, b);
    const third = task(room, b);
    const page = s.listAssignments(b, { limit: 1 });
    expect(page.next_after).toBe(first.id);
    expect(s.listAssignments(b, { after: page.next_after, attention: true }).assignments
      .map(r => r.assignment_id)).toEqual([second.id, third.id]);
    expect(s.listAssignments(b, { room: other }).assignments).toHaveLength(2);
    const mentions = s.myMentions(b, 1);
    expect(mentions.next_after_id).toBe(first.id);
    expect(s.myMentions(b, 10, undefined, undefined, first.id).messages.map(m => m.room_id))
      .toEqual([other, room]);
    s.leaveRoom(other, b);
    expect(s.myMentions(b, 10).total_directed).toBe(2);
    expect(s.listAssignments(b, {}).assignments.map(r => r.assignment_id)).toEqual([first.id, third.id]);
  });
});

test("directed fanout deduplicates mentions and replies and pairs ages with the earliest sequence", () => {
  fixture(({ s, room, a, b, post }) => {
    const readers = Array.from({ length: 12 }, (_, i) => mkMember(s, room, "peer" + i));
    const parent = post(b);
    const first = post(a, "reply", [b], parent);
    const last = post(a, "again", [b]);
    s.db.prepare("UPDATE messages SET mentions = ?, created_at = '2024-01-01' WHERE seq = ?").run(JSON.stringify([b, b]), first);
    s.db.prepare("UPDATE messages SET created_at = '2021-01-01' WHERE seq = ?").run(last);
    const expected = { agent_id: b, directed_unread: 2, oldest_seq: first,
      oldest_seq_unix: 1704067200, oldest_unix: 1609459200 };
    expect(s.pendingDirected(1).pending).toMatchObject([expected]);
    for (const reader of readers) s.markRead(room, reader, last);
    expect(s.pendingDirected(1).pending).toMatchObject([expected]);
    expect(s.pendingDirected(1, undefined, b).pending).toMatchObject([expected]);
    expect(s.pendingDirectedForRooms(b, [room])).toMatchObject([expected]);
    expect(s.unreadByRoom(b, 10, room).rooms).toEqual([]);
  });
});

test("narrow and interleaved FTS windows keep global rank, ties and continuation order", () => {
  fixture(({ s, room, a, post }) => {
    post(a, "matching");
    post(a, "matching");
    const other = mkRoom(s, "other").id;
    s.joinRoom(other, a);
    for (let i = 0; i < 32; ++i) s.postMessage(other, a, "matching", "text", null, null, null);
    const first = s.searchMessages(room, "matching", 1);
    expect(first.matches.map(m => m.seq)).toEqual([1]);
    expect(s.searchMessages(room, "matching", 1, first.next_offset, undefined, first.search_snapshot)
      .matches.map(m => m.seq)).toEqual([2]);
    expect(s.searchMessages(room, "absent", 1).matches).toEqual([]);
    post(a, "matching");
    expect(s.searchMessages(room, "matching", 5).matches.map(m => m.seq)).toEqual([1, 2, 3]);
    expect(s.searchMessages([other, room], "matching", 3).matches.map(m => m.room_id)).toEqual([room, room, other]);
    s.pruneMessages(room, a, 1, true);
    expect(s.searchMessages(room, "matching", 5).matches.map(m => m.seq)).toEqual([3]);
  });
});

test("a long escaped reader ID cannot prevent a bounded prune refusal and replay", () => {
  fixture(({ s, room, a, b, post }) => {
    post(a);
    post(a);
    s.markRead(room, b, 2);
    mkMember(s, room, "\u0001".repeat(200));
    const result = s.pruneMessages(room, a, 1, false, { operationId: "trim", requestKey: "one" });
    expect(result).toMatchObject({ refused: true, would_delete_unread: 1, deleted: 0 });
    expect(result.blocking_agent_id).toBeUndefined();
    expect(s.pruneReplay(a, "trim").result).toEqual(result);
  });
});

test("prune chooses the earliest other reader, including ties and soft departures", () => {
  fixture(({ s, room, a, b, post }) => {
    const c = mkMember(s, room, "third");
    for (let i = 0; i < 4; i++) post(a);
    s.markRead(room, a, 0);
    s.markRead(room, b, 1);
    s.markRead(room, c, 1);
    s.leaveRoom(room, b);
    const refuse = () => s.pruneMessages(room, a, 1, false);
    expect(refuse()).toMatchObject({ refused: true, min_read_seq: 1, would_delete_unread: 2 });
    expect([b, c]).toContain(refuse().blocking_agent_id);
    s.markRead(room, c, 4);
    expect(refuse()).toMatchObject({ refused: true, min_read_seq: 1, would_delete_unread: 2, blocking_agent_id: b });
    s.retireConnection({ agentId: b, connectionId: s.getPersona(b).connection_id });
    expect(refuse()).toEqual({ deleted: 3, kept: 1 });
  });
});
