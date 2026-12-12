// get_message slicing of bodies stored in 768-codepoint chunks. A walk from
// offset 0 along next_offset must rebuild the exact body for any window size,
// across chunk boundaries, with astral characters and escape-heavy text that
// forces the serialized-size shrink. A missing chunk row is an error, never a
// silently short body.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const CHUNK = 768;

// Deterministic mix: ASCII, a two-unit astral emoji, CJK, quotes, backslashes,
// newlines and a control character (JSON-escaped to six characters).
function body(codepoints) {
  const alphabet = ["a", "\u{1F600}", "一", '"', "\\", "\n", "\u0001", "z", "\u{10348}"];
  let out = "";
  for (let i = 0; i < codepoints; i++) out += alphabet[(i * 7 + (i >> 3)) % alphabet.length];
  return out;
}

function walk(store, room, seq, maxChars) {
  const parts = [];
  let offset = 0;
  for (let guard = 0; guard < 100_000; guard++) {
    const m = store.getMessage(room, seq, offset, maxChars);
    if (offset === 0 && m.truncated !== true && m.offset === undefined) {
      parts.push(m.content);
      return { text: parts.join(""), steps: guard + 1 };
    }
    expect(typeof m.content).toBe("string");
    // Each slice fits the window once JSON-escaped, unless it is the single
    // codepoint that guarantees progress.
    const escaped = JSON.stringify(m.content).length - 2;
    expect(escaped <= maxChars || Array.from(m.content).length === 1).toBe(true);
    expect(m.offset).toBe(offset);
    expect(m.next_offset).toBe(offset + Array.from(m.content).length);
    parts.push(m.content);
    if (!m.truncated) return { text: parts.join(""), steps: guard + 1 };
    expect(m.next_offset).toBeGreaterThan(offset);
    offset = m.next_offset;
  }
  throw new Error("walk did not finish");
}

test("walking a chunked body rebuilds it exactly for every window size", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "chunks").id;
    const author = mkMember(store, room, "fixture-author");
    // Lengths around chunk boundaries: one chunk plus one, an exact multiple,
    // and a multiple plus a remainder.
    for (const n of [CHUNK + 1, CHUNK * 3, CHUNK * 4 + 17]) {
      const text = body(n);
      const posted = store.postMessage(room, author, text, "text", null, null, null);
      for (const maxChars of [1, 2, 7, CHUNK - 1, CHUNK, CHUNK + 1, 2000]) {
        const { text: rebuilt } = walk(store, room, posted.seq, maxChars);
        expect(rebuilt === text).toBe(true);
      }
      // A window that starts mid-chunk and ends in a later chunk returns the
      // same codepoints as slicing the original.
      for (const offset of [CHUNK - 1, CHUNK, CHUNK + 1, n - 1]) {
        const m = store.getMessage(room, posted.seq, offset, 50);
        const expected = Array.from(text).slice(offset, offset + Array.from(m.content).length).join("");
        expect(m.content === expected).toBe(true);
        expect(m.length).toBe(n);
      }
      // An offset at or past the end returns an empty final slice.
      const end = store.getMessage(room, posted.seq, n, 50);
      expect(end.content).toBe("");
      expect(end.truncated).toBe(false);
      expect(store.getMessage(room, posted.seq, n + 10, 50).content).toBe("");
    }
  } finally {
    store.close();
  }
});

test("a chunked JSON body parses when fetched whole and stays raw when sliced", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "json-chunks").id;
    const author = mkMember(store, room, "fixture-json");
    const value = { script: body(CHUNK * 2), n: 1 };
    const raw = JSON.stringify(value);
    const posted = store.postMessage(room, author, raw, "json", null, null, null);
    expect(store.getMessage(room, posted.seq, 0, 100_000).content).toEqual(value);
    const { text } = walk(store, room, posted.seq, 500);
    expect(JSON.parse(text)).toEqual(value);
  } finally {
    store.close();
  }
});

test("a missing chunk row fails loudly instead of returning a short body", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-chunks-"));
  const path = join(dir, "chat.db");
  try {
    const store = new ChatStore(path);
    const room = mkRoom(store, "broken").id;
    const author = mkMember(store, room, "fixture-broken");
    const posted = store.postMessage(room, author, body(CHUNK * 3), "text", null, null, null);
    store.close();
    const raw = new Database(path);
    const removed = raw
      .prepare(
        `DELETE FROM message_body_chunks
          WHERE chunk_no = 1 AND message_id = (SELECT id FROM messages WHERE room_id = ? AND seq = ?)`,
      )
      .run(room, posted.seq);
    raw.close();
    expect(removed.changes).toBe(1);
    const reopened = new ChatStore(path);
    try {
      expect(() => reopened.getMessage(room, posted.seq, CHUNK, 100)).toThrow(/incomplete body chunks/);
      // A window entirely inside an intact chunk still reads.
      expect(reopened.getMessage(room, posted.seq, 0, 100).content.length).toBeGreaterThan(0);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
