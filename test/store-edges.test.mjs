// Store paths no other test reaches: nickname exhaustion during a tuple change
// (must roll back, leaving the old binding live), and the lost-ack error for a
// stored catch_up response spanning more than one read_history page.
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { ChatStore, NicknameExhaustedError } from "../dist/db.js";

test("nickname exhaustion on a tuple change rolls back: the old persona stays bound and present", () => {
  const store = new ChatStore(":memory:");
  try {
    const connectionId = randomUUID();
    const base = { connectionId, brand: "fixture", model: "m1", version: "1", description: null, expected: null };
    const first = store.identifyPersona({ ...base, nextCandidateId: () => "fixture-first" }).persona.id;
    const room = store.createRoom("edge", null, null, first).id;
    store.joinRoom(room, first);

    let calls = 0;
    expect(() =>
      store.identifyPersona({
        ...base,
        model: "m2",
        expected: { agentId: first, connectionId },
        maxAttempts: 3,
        // Always collides with the existing persona's id.
        nextCandidateId: () => {
          calls++;
          return "fixture-first";
        },
      }),
    ).toThrow(NicknameExhaustedError);
    expect(calls).toBe(3);

    // Nothing was retired or created: the original tuple still binds exactly.
    const again = store.identifyPersona({
      ...base,
      expected: { agentId: first, connectionId },
      nextCandidateId: () => "fixture-unused",
    });
    expect(again.persona.id).toBe(first);
    expect(again.bindingReused).toBe(true);
    expect(store.listAgents(room, 5).agents.map((a) => [a.id, a.present, a.retired])).toEqual([[first, true, false]]);
    expect(store.postMessage(room, first, "still live", "text", null, null, null).posted).toBe(true);
  } finally {
    store.close();
  }
});

test("lost-ack error for a stored response wider than 500 seqs gives paging advice", () => {
  const store = new ChatStore(":memory:");
  try {
    const mk = (id) =>
      store.identifyPersona({
        connectionId: randomUUID(), brand: "fixture", model: id, version: "1",
        description: null, expected: null, nextCandidateId: () => id,
      }).persona.id;
    const reader = mk("fixture-reader");
    const peer = mk("fixture-peer");
    const room = store.createRoom("wide", null, null, peer).id;
    store.joinRoom(room, reader);
    store.joinRoom(room, peer);
    store.postMessage(room, peer, "first", "text", null, null, null);
    // The reader's own posts are never returned, so one response can hold
    // peer rows far apart: seq 1 and seq 602.
    for (let i = 0; i < 600; i++) store.postMessage(room, reader, `own ${i}`, "text", null, null, null);
    const last = store.postMessage(room, peer, "last", "text", null, null, null).seq;
    expect(last).toBe(602);

    const delivery = (operationId, extra = {}) => ({ operationId, requestKey: "k", ...extra });
    const lost = store.catchUp(room, reader, 10, undefined, undefined, {}, undefined, delivery("op-wide"));
    expect(lost.messages.map((m) => m.seq)).toEqual([1, 602]);

    let message = "";
    try {
      store.catchUp(room, reader, 10, undefined, undefined, {}, undefined, delivery("op-next"));
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain(`It held messages seq 1 to 602 in room ${room}`);
    expect(message).toContain(`read_history({room: "${room}", before_seq: 603, limit: 500}), then page back with before_seq until seq 1.`);

    // The advice works: two read_history pages from there reach seq 1.
    const page1 = store.readHistory(room, 500, 603);
    const page2 = store.readHistory(room, 500, page1.oldest_seq);
    const seqs = [...page1.messages, ...page2.messages].map((m) => m.seq);
    expect(seqs).toContain(602);
    expect(seqs).toContain(1);
  } finally {
    store.close();
  }
});
