import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { mkHuman } from "./persona-helpers.mjs";
import { ChatStore, DEFAULT_MAX_BYTES, MAX_LIST_ROOMS, MAX_RECIPIENT_IDS } from "../src/db.ts";

function withStore(fn) {
  const store = new ChatStore(":memory:");
  try {
    fn(store);
  } finally {
    store.close();
  }
}

function identifyPersona(store, seed, connectionId = randomUUID()) {
  return store.identifyPersona({
    connectionId,
    brand: "testbrand",
    model: "testmodel",
    version: "1",
    description: `${seed} persona`,
    expected: null,
    nextCandidateId: () => `${seed}-agent`,
  });
}

describe("ChatStore edge behavior", () => {
  it("rejects invalid prune counts without deleting messages", () => {
    withStore((store) => {
      const id = identifyPersona(store, "prune-count").persona.id;
      const room = store.createRoom("prune-count", null, null, id);
      store.joinRoom(room.id, id);
      for (const body of ["one", "two", "three"]) {
        store.postMessage(room.id, id, body, "text", null, null, null);
      }
      for (const limit of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => store.pruneMessages(room.id, id, limit, true)).toThrow(/keep_last/);
        expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq).sort()).toEqual([1, 2, 3]);
      }
      expect(store.pruneMessages(room.id, id, 1, true)).toEqual({
        deleted: 2, kept: 1, deleted_unread: 0, deleted_directed: 0, deleted_open_assignments: 0,
      });
      expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq)).toEqual([3]);
    });
  });

  it("replays an uncertain prune without deleting its retained messages", () => {
    withStore((store) => {
      const connectionId = randomUUID();
      const identity = identifyPersona(store, "prune-replay", connectionId);
      const id = identity.persona.id;
      const room = store.createRoom("prune-replay", null, null, id);
      store.joinRoom(room.id, id);
      for (let seq = 1; seq <= 5; seq++) {
        store.postMessage(room.id, id, `message ${seq}`, "text", null, null, null);
      }
      const deliver = (
        operationId,
        requestKey,
        acknowledgeOperationId,
      ) =>
        store.pruneMessages(room.id, id, 3, true, {
          operationId,
          requestKey,
          ...(acknowledgeOperationId === undefined
            ? {}
            : { acknowledgeOperationId }),
        });

      const first = deliver("prune-1", "keep-three-force");
      expect(first).toEqual({
        deleted: 2, kept: 3, deleted_unread: 0, deleted_directed: 0, deleted_open_assignments: 0,
      });
      for (let seq = 6; seq <= 7; seq++) {
        store.postMessage(room.id, id, `message ${seq}`, "text", null, null, null);
      }
      expect(() => store.pruneMessages(room.id, id, 3, true)).toThrow(
        /still unacknowledged/,
      );
      expect(deliver("prune-1", "keep-three-force")).toEqual(first);
      expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq)).toEqual([
        3, 4, 5, 6, 7,
      ]);
      expect(() => deliver("prune-1", "changed-request")).toThrow(
        /different arguments/,
      );
      expect(() => deliver("prune-2", "keep-three-force")).toThrow(
        /still unacknowledged/,
      );

      const second = deliver("prune-2", "keep-three-force", "prune-1");
      expect(second).toEqual(first);
      expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq)).toEqual([
        5, 6, 7,
      ]);
      expect(
        store.db
          .prepare("SELECT operation_id FROM prune_replays WHERE agent_id = ?")
          .get(id),
      ).toEqual({ operation_id: "prune-2" });

      store.deleteRoom(room.id, id);
      expect(store.pruneReplay(id, "prune-2")).toMatchObject({
        room_id: room.id,
        request_key: "keep-three-force",
        result: second,
      });
      expect(store.retireConnection({ agentId: id, connectionId })).toBe(true);
      expect(
        store.db.prepare("SELECT count(*) AS n FROM prune_replays").get(),
      ).toEqual({ n: 0 });
    });
  });

  it("replays a refused prune after the unread blocker advances", () => {
    withStore((store) => {
      const author = identifyPersona(store, "prune-refusal-author").persona.id;
      const reader = identifyPersona(store, "prune-refusal-reader").persona.id;
      const room = store.createRoom("prune-refusal", null, null, author);
      store.joinRoom(room.id, author);
      store.joinRoom(room.id, reader);
      for (let seq = 1; seq <= 3; seq++) {
        store.postMessage(
          room.id,
          author,
          `blocked ${seq}`,
          "text",
          null,
          null,
          null,
        );
      }
      const delivery = (operationId, acknowledgeOperationId) => ({
        operationId,
        requestKey: "keep-one-safe",
        ...(acknowledgeOperationId === undefined
          ? {}
          : { acknowledgeOperationId }),
      });

      const refused = store.pruneMessages(
        room.id,
        author,
        1,
        false,
        delivery("refused-1"),
      );
      expect(refused).toMatchObject({
        deleted: 0,
        kept: 3,
        refused: true,
        would_delete_unread: 2,
      });
      store.markRead(room.id, reader);
      expect(
        store.pruneMessages(
          room.id,
          author,
          1,
          false,
          delivery("refused-1"),
        ),
      ).toEqual(refused);
      expect(store.readHistory(room.id, 10).messages).toHaveLength(3);

      expect(
        store.pruneMessages(
          room.id,
          author,
          1,
          false,
          delivery("refused-2", "refused-1"),
        ),
      ).toEqual({ deleted: 2, kept: 1 });
    });
  });

  it("rolls back a prune when persisting its replay fails", () => {
    withStore((store) => {
      const id = identifyPersona(store, "prune-rollback").persona.id;
      const room = store.createRoom("prune-rollback", null, null, id);
      store.joinRoom(room.id, id);
      for (let seq = 1; seq <= 3; seq++) {
        store.postMessage(room.id, id, `message ${seq}`, "text", null, null, null);
      }
      store.db.exec(`
        CREATE TRIGGER reject_prune_replay
        BEFORE INSERT ON prune_replays BEGIN
          SELECT RAISE(ABORT, 'injected prune replay failure');
        END;
      `);

      expect(() =>
        store.pruneMessages(room.id, id, 1, true, {
          operationId: "rollback-prune",
          requestKey: "rollback-request",
        }),
      ).toThrow(/injected prune replay failure/);
      expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq)).toEqual([
        1, 2, 3,
      ]);
      expect(
        store.db.prepare("SELECT count(*) AS n FROM prune_replays").get(),
      ).toEqual({ n: 0 });
    });
  });

  it("replays uncertain mark_read targets without consuming later arrivals", () => {
    withStore((store) => {
      const connectionId = randomUUID();
      const identity = identifyPersona(store, "mark-replay-reader", connectionId);
      const reader = identity.persona.id;
      const writer = identifyPersona(store, "mark-replay-writer").persona.id;
      const room = store.createRoom("mark-replay", null, null, reader);
      store.joinRoom(room.id, reader);
      store.joinRoom(room.id, writer);
      const deliver = (operationId, seq, acknowledgeOperationId) =>
        store.markRead(room.id, reader, seq, {
          operationId,
          requestKey: JSON.stringify({ seq: seq ?? null }),
          ...(acknowledgeOperationId === undefined
            ? {}
            : { acknowledgeOperationId }),
        });

      store.postMessage(room.id, writer, "first", "text", null, null, null);
      const first = deliver("mark-1", undefined);
      expect(first).toEqual({ previous: 0, new: 1, latest: 1, skipped_unread: 1 });
      store.postMessage(room.id, writer, "second", "text", null, null, null);
      expect(() => store.markRead(room.id, reader)).toThrow(
        /still unacknowledged/,
      );
      expect(deliver("mark-1", undefined)).toEqual(first);
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(1);
      expect(() => deliver("mark-1", 0)).toThrow(/different arguments/);
      expect(() => deliver("mark-2", 100)).toThrow(/still unacknowledged/);

      const second = deliver("mark-2", 100, "mark-1");
      expect(second).toEqual({ previous: 1, new: 2, latest: 2, skipped_unread: 1 });
      store.postMessage(room.id, writer, "third", "text", null, null, null);
      expect(deliver("mark-2", 100)).toEqual(second);
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(2);
      expect(store.unreadProbe(room.id, reader)).toBe(1);
      expect(
        store.db
          .prepare(
            "SELECT operation_id FROM mark_read_replays WHERE agent_id = ?",
          )
          .get(reader),
      ).toEqual({ operation_id: "mark-2" });

      store.deleteRoom(room.id, reader);
      expect(store.markReadReplay(reader, "mark-2")).toMatchObject({
        room_id: room.id,
        request_key: JSON.stringify({ seq: 100 }),
        result: second,
      });
      expect(
        store.retireConnection({ agentId: reader, connectionId }),
      ).toBe(true);
      expect(
        store.db.prepare("SELECT count(*) AS n FROM mark_read_replays").get(),
      ).toEqual({ n: 0 });
    });
  });

  it("rolls back mark_read when persisting its replay fails", () => {
    withStore((store) => {
      const reader = identifyPersona(store, "mark-rollback-reader").persona.id;
      const writer = identifyPersona(store, "mark-rollback-writer").persona.id;
      const room = store.createRoom("mark-rollback", null, null, reader);
      store.joinRoom(room.id, reader);
      store.joinRoom(room.id, writer);
      store.postMessage(room.id, writer, "unread", "text", null, null, null);
      store.db.exec(`
        CREATE TRIGGER reject_mark_read_replay
        BEFORE INSERT ON mark_read_replays BEGIN
          SELECT RAISE(ABORT, 'injected mark_read replay failure');
        END;
      `);

      expect(() =>
        store.markRead(room.id, reader, undefined, {
          operationId: "rollback-mark",
          requestKey: JSON.stringify({ seq: null }),
        }),
      ).toThrow(/injected mark_read replay failure/);
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(0);
      expect(
        store.db.prepare("SELECT count(*) AS n FROM mark_read_replays").get(),
      ).toEqual({ n: 0 });
    });
  });

  it("enforces direct recipient and room page limits before fetching or inserting rows", () => {
    withStore((store) => {
      const id = identifyPersona(store, "store-caps").persona.id;
      const room = store.createRoom("store-caps", null, null, id);
      store.joinRoom(room.id, id);
      expect(() => store.listRooms(MAX_LIST_ROOMS + 1)).toThrow(/list_rooms limit/);
      expect(store.listRooms(MAX_LIST_ROOMS).rooms).toHaveLength(1);
      const recipients = Array.from({ length: MAX_RECIPIENT_IDS }, (_, i) => `person-${i}`);
      expect(() => store.postMessage(
        room.id, id, "oversized", "text", [...recipients, "overflow"], null, null,
      )).toThrow(/at most 100 ids/);
      expect(store.readHistory(room.id, 10).messages).toEqual([]);
      const posted = store.postMessage(room.id, id, "at limit", "text", recipients, null, null);
      expect(store.getMessage(room.id, posted.seq)?.to).toEqual(recipients);
    });
  });

  it("rejects malformed mention metadata from direct message writers", () => {
    withStore((store) => {
      const writer = identifyPersona(store, "mention-writer").persona.id;
      const reader = identifyPersona(store, "mention-reader").persona.id;
      const room = store.createRoom("mention-shape", null, null, writer);
      store.joinRoom(room.id, writer);
      store.joinRoom(room.id, reader);
      const insert = store.db.prepare(
        `INSERT INTO messages
           (room_id, seq, agent_id, format, body, body_len, mentions)
         VALUES (?, 1, ?, 'text', 'direct', 6, ?)`,
      );
      const invalid = [
        "not-json",
        JSON.stringify(reader),
        JSON.stringify({ recipient: reader }),
        JSON.stringify([reader, 1]),
      ];
      for (const mentions of invalid) {
        expect(() => insert.run(room.id, writer, mentions)).toThrow(
          /mentions must be a JSON array containing only strings/,
        );
      }

      const valid = JSON.stringify([reader]);
      insert.run(room.id, writer, valid);
      expect(store.getMessage(room.id, 1)?.to).toEqual([reader]);
      expect(store.myMentions(reader, 10).messages[0]?.to).toEqual([reader]);
      expect(store.unreadByRoom(reader, 10).rooms).toMatchObject([
        { room_id: room.id, unread: 1, directed: 1 },
      ]);
      expect(store.pendingDirected(10, undefined, reader).pending).toMatchObject([
        { agent_id: reader, room_id: room.id, directed_unread: 1 },
      ]);
      expect(
        store.postMessage(room.id, reader, "response", "text", null, null, null),
      ).toMatchObject({ posted: true, crossed: 1, crossed_directed: 1 });

      const update = store.db.prepare(
        "UPDATE messages SET mentions = ? WHERE room_id = ? AND seq = 1",
      );
      for (const mentions of invalid) {
        expect(() => update.run(mentions, room.id)).toThrow(
          /mentions must be a JSON array containing only strings/,
        );
        expect(store.getMessage(room.id, 1)?.to).toEqual([reader]);
      }
      expect(update.run("[]", room.id).changes).toBe(1);
      expect(store.getMessage(room.id, 1)?.to).toEqual([]);
      expect(store.myMentions(reader, 10).messages).toEqual([]);
      expect(store.unreadByRoom(reader, 10).rooms).toMatchObject([
        { room_id: room.id, unread: 1, directed: 0 },
      ]);
      expect(store.pendingDirected(10, undefined, reader).pending).toEqual([]);
    });
  });

  it("uses the retained reply author after the parent body is pruned", () => {
    withStore((store) => {
      const author = identifyPersona(store, "parent").persona.id;
      const responder = identifyPersona(store, "responder").persona.id;
      const room = store.createRoom("retain-reply-author", null, null, author);
      store.joinRoom(room.id, author);
      store.joinRoom(room.id, responder);
      const parent = store.postMessage(room.id, author, "parent body", "text", null, null, null);
      const reply = store.postMessage(room.id, responder, "reply body", "text", null, parent.seq, null);
      expect(store.getMessage(room.id, parent.seq)?.reply_to).toBeNull();
      expect(store.getMessage(room.id, reply.seq)?.reply_to).toMatchObject({ from: author, preview: "parent body" });
      store.pruneMessages(room.id, author, 1, true);
      expect(store.getMessage(room.id, parent.seq)).toBeUndefined();
      expect(store.getMessage(room.id, reply.seq)?.reply_to).toMatchObject({ from: author, seq: parent.seq });
    });
  });

  it("ignores future last_seen for activity while honoring a live wait lease", () => {
    withStore((store) => {
      const id = identifyPersona(store, "future-seen").persona.id;
      const room = store.createRoom("future-seen", null, null, id);
      store.joinRoom(room.id, id);
      const setSeen = store.db.prepare("UPDATE memberships SET last_seen = datetime('now', ?) WHERE room_id = ? AND agent_id = ?");
      const roster = () => store.listAgents(room.id, 5).agents[0];
      const status = () => store.recipientStatus(room.id, [id], 5)[0];
      for (const [offset, active] of [["-1 day", false], ["+1 day", false], ["-1 minute", true]]) {
        setSeen.run(offset, room.id, id);
        expect(roster()).toMatchObject({ active, watching: false });
        expect(status()?.status).toBe(active ? "active" : "idle");
      }
      setSeen.run("+1 day", room.id, id);
      store.beginWaitLease(room.id, id, 60);
      expect(roster()).toMatchObject({ active: true, watching: true });
      expect(status()).toMatchObject({ status: "active", watching: true });
    });
  });

  it("does not retire human identities through retireConnection", () => {
    withStore((store) => {
      const bootstrap = identifyPersona(store, "bootstrap");
      const room = store.createRoom("human-room", null, null, bootstrap.persona.id);
      const human = mkHuman(store, "guest-base", 1);
      store.joinRoom(room.id, human, {});

      expect(
        store.retireConnection({ agentId: human, connectionId: randomUUID() }),
      ).toBe(false);
      expect(store.getMembership(room.id, human)?.left_at).toBeNull();
      expect(store.getPersona(human)?.retired_at).toBeNull();
    });
  });

  it("classifies human identities as a binding mismatch", () => {
    withStore((store) => {
      const human = mkHuman(store, "binding-hint", 1);
      expect(
        store.personaLoss({ agentId: human, connectionId: randomUUID() }),
      ).toBe("binding_mismatch");
    });
  });

  it("bounds the complete serialized membership listing", () => {
    withStore((store) => {
      const bootstrap = identifyPersona(store, "agent-list-bootstrap");
      const room = store.createRoom("roster-room", null, null, bootstrap.persona.id);
      store.joinRoom(room.id, bootstrap.persona.id);

      for (let i = 0; i < 420; i++) {
        const seed = `agent-${String(i).padStart(3, "0")}`;
        const agent = store.identifyPersona({
          connectionId: randomUUID(),
          brand: "testbrand",
          model: "testmodel",
          version: "1",
          description: `desc-${seed}-` + "d".repeat(1_900),
          expected: null,
          nextCandidateId: () => `${seed}-agent`,
        }).persona;
        store.joinRoom(room.id, agent.id);
        store.setRole(room.id, agent.id, "writer");
      }

      const listing = store.listAgents(room.id, 120, undefined, 1_000);
      expect(listing.total).toBe(421);
      expect(listing.size_trimmed).toBe(true);
      expect(listing.agents.length).toBeLessThan(listing.total);
      expect(listing.next_after).toBeDefined();
      expect(JSON.stringify(listing).length).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
      expect(listing.agents.some((agent) => agent.description_truncated)).toBe(true);
    });
  });

  it("allows a non-holder to release an expired claim", () => {
    withStore((store) => {
      const holder = identifyPersona(store, "expired-holder");
      const intruder = identifyPersona(store, "expired-intruder");
      const room = store.createRoom("expired-room", null, null, holder.persona.id);
      store.joinRoom(room.id, holder.persona.id);
      store.joinRoom(room.id, intruder.persona.id);

      expect(
        store.claimResource(
          room.id,
          "claim:exclusive",
          holder.persona.id,
          60,
          "owned",
        ).granted,
      ).toBe(true);
      store.db
        .prepare(
          "UPDATE claims SET expires_at = datetime('now', '-2 seconds') WHERE room_id = ? AND key = ?",
        )
        .run(room.id, "claim:exclusive");

      expect(
        store.releaseClaim(room.id, "claim:exclusive", intruder.persona.id),
      ).toEqual({ released: true, key: "claim:exclusive" });
      expect(store.listClaims(room.id).total).toBe(0);
    });
  });

  it("fences a retried release from a later claim tenure", () => {
    withStore((store) => {
      const holder = identifyPersona(store, "release-holder").persona.id;
      const peer = identifyPersona(store, "release-peer").persona.id;
      const room = store.createRoom("release-tenure", null, null, holder);
      store.joinRoom(room.id, holder);
      store.joinRoom(room.id, peer);

      const first = store.claimResource(
        room.id,
        "file:tenure",
        holder,
        60,
        "first",
      );
      expect(first).toMatchObject({ granted: true, renewed: false });
      if (!first.granted) throw new Error("fixture claim was not granted");
      const renewed = store.claimResource(
        room.id,
        "file:tenure",
        holder,
        60,
        "renewed",
      );
      expect(renewed).toMatchObject({
        granted: true,
        renewed: true,
        claim_id: first.claim_id,
      });
      expect(
        store.releaseClaim(
          room.id,
          "file:tenure",
          holder,
          first.claim_id,
        ),
      ).toEqual({ released: true, key: "file:tenure" });

      const second = store.claimResource(
        room.id,
        "file:tenure",
        holder,
        60,
        "second tenure",
      );
      expect(second).toMatchObject({ granted: true, renewed: false });
      if (!second.granted) throw new Error("fixture reacquisition was not granted");
      expect(second.claim_id).toBeGreaterThan(first.claim_id);
      expect(
        store.releaseClaim(
          room.id,
          "file:tenure",
          holder,
          first.claim_id,
        ),
      ).toMatchObject({ released: false, reason: expect.stringMatching(/tenure changed/) });
      expect(store.listClaims(room.id).claims).toMatchObject([
        { key: "file:tenure", claim_id: second.claim_id, holder },
      ]);
      expect(
        store.releaseClaim(room.id, "file:tenure", holder),
      ).toMatchObject({ released: false, reason: expect.stringMatching(/claim_id is required/) });
      expect(
        store.releaseClaim(
          room.id,
          "file:tenure",
          peer,
          second.claim_id,
        ),
      ).toMatchObject({ released: false, reason: expect.stringMatching(/held by/) });
      expect(
        store.releaseClaim(
          room.id,
          "file:tenure",
          holder,
          second.claim_id,
        ),
      ).toEqual({ released: true, key: "file:tenure" });
    });
  });

  it("distinguishes an expired reacquisition from a live renewal", () => {
    withStore((store) => {
      const id = identifyPersona(store, "renewal").persona.id;
      const room = store.createRoom("renewal", null, null, id);
      store.joinRoom(room.id, id);
      const acquire = (key) => store.claimResource(room.id, key, id, 60, null);
      expect(acquire("first")).toMatchObject({ granted: true, renewed: false });
      expect(acquire("first")).toMatchObject({ granted: true, renewed: true });
      expect(acquire("second")).toMatchObject({ granted: true, renewed: false });
      store.db.prepare("UPDATE claims SET expires_at = datetime('now', '-1 second')").run();
      expect(store.listClaims(room.id)).toMatchObject({ claims: [], total: 0 });
      expect(store.db.prepare("SELECT count(*) AS n FROM claims").get().n).toBe(2);
      expect(acquire("first")).toMatchObject({ granted: true, renewed: false });
      expect(store.db.prepare("SELECT key FROM claims ORDER BY key").all()).toEqual([{ key: "first" }]);
    });
  });

  it("a one-second claim includes the fraction of the second in which it was granted", async () => {
    const store = new ChatStore(":memory:");
    try {
      const holder = identifyPersona(store, "claim-holder").persona.id;
      const peer = identifyPersona(store, "claim-peer").persona.id;
      const room = store.createRoom("claim-precision", null, null, holder);
      store.joinRoom(room.id, holder);
      store.joinRoom(room.id, peer);
      let grantedAt;
      await vi.waitFor(() => {
        grantedAt = Date.now();
        expect(grantedAt % 1000).toBeGreaterThanOrEqual(250);
        expect(grantedAt % 1000).toBeLessThan(800);
      }, { timeout: 1600, interval: 20 });
      const grant = store.claimResource(room.id, "short", holder, 1, null);
      expect(grant.granted).toBe(true);
      expect(Date.parse(grant.expires_at) - grantedAt).toBeGreaterThanOrEqual(1000);
      expect(store.claimResource(room.id, "short", peer, 1, null)).toMatchObject({
        granted: false, holder, expires_at: grant.expires_at, expires_in_seconds: 1,
      });
      expect(store.listClaims(room.id).claims[0]?.expires_at).toBe(grant.expires_at);
    } finally {
      store.close();
    }
  });

  it("lists claims under a concurrent writer using one expiry cutoff without changing rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-claims-reader-"));
    let store;
    let blocker;
    try {
      const path = join(dir, "chat.db");
      store = new ChatStore(path);
      const id = identifyPersona(store, "claims-reader").persona.id;
      const room = store.createRoom("claims-reader", null, null, id);
      store.joinRoom(room.id, id);
      for (const key of ["expired", "held"]) store.claimResource(room.id, key, id, 60, null);
      store.db.prepare("UPDATE claims SET expires_at = datetime('now', '-1 second') WHERE key = 'expired'").run();
      blocker = new Database(path, { fileMustExist: true });
      blocker.exec("BEGIN IMMEDIATE");
      const listing = store.listClaims(room.id);
      expect(listing.total).toBe(1);
      expect(listing.claims.map(({ key }) => key)).toEqual(["held"]);
      expect(store.db.prepare("SELECT count(*) AS n FROM claims").get().n).toBe(2);
    } finally {
      blocker?.close();
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("orders and filters unread room summaries", () => {
    withStore((store) => {
      const viewer = identifyPersona(store, "unread-summary-viewer");
      const peer = identifyPersona(store, "unread-summary-peer");
      const roomA = store.createRoom("room-a", null, null, viewer.persona.id);
      const roomB = store.createRoom("room-b", null, null, viewer.persona.id);
      const roomC = store.createRoom("room-c", null, null, viewer.persona.id);

      for (const room of [roomA, roomB, roomC]) {
        store.joinRoom(room.id, viewer.persona.id);
        store.joinRoom(room.id, peer.persona.id);
      }
      store.postMessage(roomA.id, peer.persona.id, "a1", "text", null, null, null);
      store.postMessage(
        roomA.id,
        peer.persona.id,
        "a2",
        "text",
        [viewer.persona.id],
        null,
        null,
      );
      store.postMessage(roomA.id, peer.persona.id, "a3", "text", null, null, null);
      store.postMessage(
        roomB.id,
        peer.persona.id,
        "b1",
        "text",
        [viewer.persona.id],
        null,
        null,
      );
      store.postMessage(
        roomB.id,
        peer.persona.id,
        "b2",
        "text",
        [viewer.persona.id],
        null,
        null,
      );
      store.postMessage(roomC.id, peer.persona.id, "c1", "text", null, null, null);

      const topTwo = store.unreadByRoom(viewer.persona.id, 2);
      expect(topTwo).toMatchObject({ truncated: true });
      expect(topTwo.rooms).toMatchObject([
        { room_id: roomB.id, unread: 2, directed: 2 },
        { room_id: roomA.id, unread: 3, directed: 1 },
      ]);

      const withoutA = store.unreadByRoom(viewer.persona.id, 10, roomA.id);
      expect(withoutA.rooms.map((entry) => entry.room_id)).toEqual([
        roomB.id,
        roomC.id,
      ]);

      store.leaveRoom(roomA.id, viewer.persona.id);
      const afterLeave = store.unreadByRoom(viewer.persona.id, 10);
      expect(afterLeave.rooms.map((entry) => entry.room_id)).toEqual([
        roomB.id,
        roomC.id,
      ]);
    });
  });

  it("replays an uncertain catch_up result until the caller acknowledges it", () => {
    withStore((store) => {
      const reader = identifyPersona(store, "catch-up-reader").persona.id;
      const writer = identifyPersona(store, "catch-up-writer").persona.id;
      const room = store.createRoom("catch-up-replay", null, null, reader);
      store.joinRoom(room.id, reader);
      store.joinRoom(room.id, writer);
      store.postMessage(
        room.id,
        writer,
        "directed one",
        "text",
        [reader],
        null,
        null,
      );
      store.postMessage(
        room.id,
        writer,
        "directed two",
        "text",
        [reader],
        null,
        null,
      );
      const deliver = (operationId, requestKey, acknowledgeOperationId) =>
        store.catchUp(room.id, reader, 1, undefined, 100_000, null, undefined, {
          operationId,
          requestKey,
          ...(acknowledgeOperationId === undefined
            ? {}
            : { acknowledgeOperationId }),
        });

      const first = deliver("catch-1", "same-request");
      expect(first.messages.map(({ seq }) => seq)).toEqual([1]);
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(1);
      expect(store.myMentions(reader, 50).messages.map(({ seq }) => seq)).toEqual([
        2,
      ]);

      store.pruneMessages(room.id, reader, 1, true);
      expect(store.getMessage(room.id, 1)).toBeUndefined();
      expect(deliver("catch-1", "same-request")).toEqual(first);
      expect(() => deliver("catch-1", "changed-request")).toThrow(
        /different arguments/,
      );
      expect(() => deliver("catch-2", "next-request")).toThrow(
        /still unacknowledged/,
      );
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(1);

      const second = deliver("catch-2", "next-request", "catch-1");
      expect(second.messages.map(({ seq }) => seq)).toEqual([2]);
      expect(store.myMentions(reader, 50).messages).toEqual([]);
      expect(
        store.db
          .prepare(
            "SELECT operation_id FROM catch_up_replays WHERE agent_id = ?",
          )
          .get(reader),
      ).toEqual({ operation_id: "catch-2" });

      store.postMessage(
        room.id,
        writer,
        "directed three",
        "text",
        [reader],
        null,
        null,
      );
      store.db.exec(`
        CREATE TRIGGER reject_replay_replacement
        BEFORE INSERT ON catch_up_replays
        WHEN NEW.operation_id = 'catch-3' BEGIN
          SELECT RAISE(ABORT, 'injected replacement failure');
        END;
      `);
      expect(() => deliver("catch-3", "third-request", "catch-2")).toThrow(
        /injected replacement failure/,
      );
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(2);
      expect(
        store.db
          .prepare(
            "SELECT operation_id FROM catch_up_replays WHERE agent_id = ?",
          )
          .get(reader),
      ).toEqual({ operation_id: "catch-2" });
      store.db.exec("DROP TRIGGER reject_replay_replacement");

      const third = deliver("catch-3", "third-request", "catch-2");
      expect(third.messages.map(({ seq }) => seq)).toEqual([3]);
      const empty = deliver("catch-4", "empty-request", "catch-3");
      expect(empty.messages).toEqual([]);
      expect(
        store.db
          .prepare("SELECT operation_id FROM catch_up_replays WHERE agent_id = ?")
          .get(reader),
      ).toBeUndefined();

      store.postMessage(
        room.id,
        writer,
        "discarded low priority",
        "text",
        null,
        null,
        null,
      );
      const lossy = store.catchUp(
        room.id,
        reader,
        50,
        undefined,
        100_000,
        { priorityOnly: true },
        undefined,
        { operationId: "catch-5", requestKey: "lossy-request" },
      );
      expect(lossy).toMatchObject({
        messages: [],
        lossy: true,
        advanced: true,
        skipped_count: 1,
      });
      const lossyRetry = store.catchUp(
        room.id,
        reader,
        50,
        undefined,
        100_000,
        { priorityOnly: true },
        undefined,
        { operationId: "catch-5", requestKey: "lossy-request" },
      );
      expect(lossyRetry).toEqual(lossy);
    });
  });

  it("rolls back the catch_up cursor when persisting its replay fails", () => {
    withStore((store) => {
      const reader = identifyPersona(store, "catch-up-rollback-reader").persona.id;
      const writer = identifyPersona(store, "catch-up-rollback-writer").persona.id;
      const room = store.createRoom("catch-up-rollback", null, null, reader);
      store.joinRoom(room.id, reader);
      store.joinRoom(room.id, writer);
      store.postMessage(
        room.id,
        writer,
        "must remain unread",
        "text",
        [reader],
        null,
        null,
      );
      store.db.exec(`
        CREATE TRIGGER reject_catch_up_replay
        BEFORE INSERT ON catch_up_replays BEGIN
          SELECT RAISE(ABORT, 'injected replay failure');
        END;
      `);

      expect(() =>
        store.catchUp(room.id, reader, 50, undefined, 100_000, null, undefined, {
          operationId: "rollback-op",
          requestKey: "rollback-request",
        }),
      ).toThrow(/injected replay failure/);
      expect(store.getMembership(room.id, reader)?.last_read_seq).toBe(0);
      expect(store.myMentions(reader, 50).messages.map(({ seq }) => seq)).toEqual([
        1,
      ]);
      expect(
        store.db.prepare("SELECT count(*) AS n FROM catch_up_replays").get(),
      ).toEqual({ n: 0 });
    });
  });
});
