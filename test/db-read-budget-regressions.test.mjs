import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

import { expect, test } from "vitest";

test("getThread returns a short reply that fits below the stub allowance", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "thread-budget", null, null).id;
    mkAgent(store, "writer");
    store.joinRoom(room, "writer", {});

    const focal = store.postMessage(
      room,
      "writer",
      "f".repeat(99_440),
      "text",
      null,
      null,
      null,
    );
    store.postMessage(room, "writer", "x", "text", null, focal.seq, null);

    const thread = store.getThread(room, focal.seq, 3, 1);
    expect(thread).toBeDefined();
    expect(thread.replies).toHaveLength(1);
    expect(thread.replies[0].content).toBe("x");
    expect(JSON.stringify(thread).length).toBeLessThanOrEqual(100_000);
  } finally {
    store.close();
  }
});

test("getThread still omits a reply that cannot fit below the stub allowance", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "thread-overflow", null, null).id;
    mkAgent(store, "writer");
    store.joinRoom(room, "writer", {});

    const focal = store.postMessage(
      room,
      "writer",
      "f".repeat(99_440),
      "text",
      null,
      null,
      null,
    );
    store.postMessage(
      room,
      "writer",
      "r".repeat(1_000),
      "text",
      null,
      focal.seq,
      null,
    );

    const thread = store.getThread(room, focal.seq, 3);
    expect(thread).toBeDefined();
    expect(thread.replies).toHaveLength(0);
    expect(thread.byte_limited).toBe(true);
    expect(JSON.stringify(thread).length).toBeLessThanOrEqual(100_000);
  } finally {
    store.close();
  }
});

test("searchMessages projects bodies only until the response budget is full", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "search-projection", null, null).id;
    mkAgent(store, "writer");
    store.joinRoom(room, "writer", {});
    for (let i = 0; i < 12; i++) {
      store.postMessage(
        room,
        "writer",
        `needle-${i} ${"z".repeat(25_000)}`,
        "text",
        null,
        null,
        null,
      );
    }

    const control = store.searchMessages(room, "needle", 10);
    let projectionCalls = 0;
    let projectedCharacters = 0;
    store.db.function("observe_preview", (value) => {
      projectionCalls++;
      projectedCharacters += value.length;
      return value;
    });
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = function instrumentBodyProjection(sql) {
      if (
        typeof sql === "string" &&
        sql.includes("WHERE g.id = ?") &&
        sql.includes("group_concat(c.body, '' ORDER BY c.chunk_no)")
      ) {
        const instrumented = sql.replace(
          "group_concat(c.body, '' ORDER BY c.chunk_no)",
          "observe_preview(group_concat(c.body, '' ORDER BY c.chunk_no))",
        );
        if (instrumented === sql) {
          throw new Error("search body projection SQL was not instrumented");
        }
        return prepare(instrumented);
      }
      return prepare(sql);
    };

    let observed;
    try {
      observed = store.searchMessages(room, "needle", 10);
    } finally {
      store.db.prepare = prepare;
    }

    expect(observed).toEqual(control);
    expect(observed.byte_limited).toBe(true);
    expect(observed.next_offset).toBe(observed.matches.length);
    expect(JSON.stringify(observed).length).toBeLessThanOrEqual(100_000);
    expect(projectionCalls).toBe(observed.matches.length + 1);
    expect(projectionCalls).toBeLessThan(11);
    expect(projectedCharacters).toBeLessThan(150_000);
  } finally {
    store.close();
  }
});
