import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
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
      expect(store.pruneMessages(room.id, id, 1, true)).toEqual({ deleted: 2, kept: 1 });
      expect(store.readHistory(room.id, 10).messages.map(({ seq }) => seq)).toEqual([3]);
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
});
