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

test("reopening replaces old indexes once and preserves messages, memberships and claim uniqueness", () => {
  fixture(({ s, post, a, b, room, file }) => {
    post(a, "root");
    post(b, "child", null, 1);
    s.claimResource(room, "owned", a, 600, null);
    s.db.exec(`
      DROP INDEX idx_messages_reply;
      DROP INDEX idx_messages_supersedes;
      DROP INDEX idx_claims_room_key;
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
    s.markRead(room, c, 4);
    expect(refuse()).toMatchObject({ refused: true, min_read_seq: 1, would_delete_unread: 2 });
    s.retireConnection({ agentId: b, connectionId: s.getPersona(b).connection_id });
    expect(refuse()).toEqual({ deleted: 3, kept: 1 });
  });
});
