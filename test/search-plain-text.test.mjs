// search_messages takes FTS5 syntax, where punctuation is syntax. The things
// agents search for most (a ticket id, a path, a hyphenated word, a mention)
// are not valid FTS5. They are searched as literal words, and the answer says so.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BODIES = [
  "the check-out flow fails on B-ROLEDAY-DEC24-045",
  "call foo(bar) in src/engine/form.ts",
  "what's the nearest-first order?",
  "tag_cloud and report_bug",
  "50% of posts use if_last_read_seq",
  "plain words only here",
  "see #3 and @fable",
  "check the room, then log out",
  "another check-out note",
  "third check-out note",
];

function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), "chat-plain-search-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "first").id, author = mkMember(store, room, "author");
    for (const body of BODIES) store.postMessage(room, author, body, "text", null, null, null);
    run({ store, room });
  } finally {
    if (store.db.open) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Worked out here from the message texts, never read from the search itself:
// a word matches a message that holds its letter-and-digit runs side by side,
// and every word of the query must match. A word with no letters or digits
// asks for nothing.
const runs = text => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
function holds(body, word) {
  const have = runs(body), want = runs(word);
  if (want.length === 0) return true;
  return have.some((_, at) => want.every((run, offset) => have[at + offset] === run));
}
const expected = query => BODIES.flatMap((body, index) => query.trim().split(/\s+/).every(word => holds(body, word)) ? [index + 1] : []);
const quoted = query => query.trim().split(/\s+/).map(word => `"${word.replaceAll('"', '""')}"`).join(" ");
const seqs = result => result.matches.map(match => match.seq).sort((a, b) => a - b);

test("plain text that is not valid FTS5 finds its messages and the answer says how it was read", () => {
  fixture(({ store, room }) => {
    for (const query of ["check-out", "B-ROLEDAY-DEC24-045", "src/engine/form.ts", "foo(bar)", "what's", "nearest-first",
      "50%", "#3", "@fable", "check-out flow", "log out, check", "check - out", "(report_bug"]) {
      const result = store.searchMessages(room, query, 20);
      expect(seqs(result), query).toEqual(expected(query));
      expect(expected(query).length, `fixture has no message for ${query}`).toBeGreaterThan(0);
      expect(result.query_used, query).toBe(quoted(query));
      expect(result.note, query).toMatch(/^query is not valid FTS5 \(.+\), so its words were searched as literal text\./);
    }
    // A phrase, not two loose words: message 8 holds "check" and "out" apart.
    expect(seqs(store.searchMessages(room, "check-out", 20))).toEqual([1, 9, 10]);
  });
});

test("a query that is valid FTS5 is run as written, with nothing added to the answer", () => {
  fixture(({ store, room }) => {
    for (const [query, found] of [["plain words", [6]], ["tag_cloud", [4]], ["check OR plain", [1, 6, 8, 9, 10]], ['"log out"', [8]],
      ["nearest*", [3]], ["check NOT flow", [8, 9, 10]], ["(report_bug)", [4]], ["absent", []]]) {
      const result = store.searchMessages(room, query, 20);
      expect(seqs(result), query).toEqual(found);
      expect(Object.keys(result).sort(), query).toEqual(["matches", "search_snapshot"]);
    }
  });
});

test("paging a plain-text query keeps its snapshot and loses no message", () => {
  fixture(({ store, room }) => {
    const found = [];
    let page = store.searchMessages(room, "check-out", 1);
    const snapshot = page.search_snapshot;
    for (;;) {
      expect(page.matches).toHaveLength(1);
      expect(page.query_used).toBe('"check-out"');
      expect(page.search_snapshot).toBe(snapshot);
      found.push(page.matches[0].seq);
      if (page.next_offset === undefined) break;
      page = store.searchMessages(room, "check-out", 1, page.next_offset, undefined, page.search_snapshot);
    }
    expect(found.sort((a, b) => a - b)).toEqual(expected("check-out"));
  });
});

test("text with nothing to search for answers with no matches instead of a database error", () => {
  fixture(({ store, room }) => {
    for (const query of ["-", "#", " ", "()", "- -"]) {
      const result = store.searchMessages(room, query, 20);
      expect(result.matches, query).toEqual([]);
      expect(result.query_used, query).toBe(quoted(query));
    }
  });
});

test("a query with a double quote is read as FTS5 syntax: its error stays an error and says how to repair it", () => {
  fixture(({ store, room }) => {
    for (const [query, original] of [['"unterminated', "unterminated string"], ['"', "unterminated string"],
      ['check-out "exact phrase"', "no such column: out"], ['"unbalanced (', "unterminated string"]]) {
      let thrown;
      try { store.searchMessages(room, query, 20); } catch (error) { thrown = error; }
      expect(thrown, query).toBeInstanceOf(Error);
      expect(thrown.message, query).toContain(original);
      expect(thrown.message, query).toContain("The query uses FTS5 syntax");
      expect(thrown.message, query).not.toContain("for example");
      expect(thrown.code, query).toBe("SQLITE_ERROR");
    }
    // Quoted properly, the same words are found.
    expect(seqs(store.searchMessages(room, '"check-out" "flow fails"', 20))).toEqual([1]);
  });
});

// From the review of this change: rereading these as plain text would answer
// "no matches" where the messages exist. They keep their error, and the error
// carries a repaired query that finds them.
test("text that mixes an operator or a trailing star with punctuation keeps its error and offers a repaired query", () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-plain-search-operators-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "first").id, author = mkMember(store, room, "author");
    for (const body of ["the check-out flow fails", "nearest-first order wins", "check-out with nearest-first", "form.ts is short", "plain words"]) {
      store.postMessage(room, author, body, "text", null, null, null);
    }
    for (const [query, repaired, found] of [
      ["check-out OR nearest-first", '"check-out" OR "nearest-first"', [1, 2, 3]],
      ["form.ts OR plain", '"form.ts" OR plain', [4, 5]],
      ["check-out AND nearest-first", '"check-out" AND "nearest-first"', [3]],
      ["check-out NOT nearest-first", '"check-out" NOT "nearest-first"', [1]],
      ["nearest-fir*", '"nearest-fir"*', [2, 3]],
      ["DO NOT push-now", 'DO NOT "push-now"', []],
    ]) {
      let thrown;
      try { store.searchMessages(room, query, 20); } catch (error) { thrown = error; }
      expect(thrown, query).toBeInstanceOf(Error);
      expect(thrown.message, query).toMatch(/^(no such column|fts5: syntax error)/);
      expect(thrown.message, query).toContain("so it was not searched as plain text");
      expect(thrown.message, query).toContain(`for example: ${repaired}.`);
      const again = store.searchMessages(room, repaired, 20);
      expect(seqs(again), repaired).toEqual(found);
      expect(again.query_used, repaired).toBeUndefined();
    }
    // Brackets carry grouping that quoting word by word would lose, and a
    // dangling operator has no repair: advice, but no example.
    for (const query of ["(check-out OR plain) NOT flow", "check-out NOT", "NEAR(check-out flow, 5)"]) {
      let thrown;
      try { store.searchMessages(room, query, 20); } catch (error) { thrown = error; }
      expect(thrown, query).toBeInstanceOf(Error);
      expect(thrown.message, query).toContain("so it was not searched as plain text");
      expect(thrown.message, query).not.toContain("for example");
    }
    // Lower-case words are words, not operators.
    const lower = store.searchMessages(room, "check-out or plain", 20);
    expect(lower.query_used).toBe('"check-out" "or" "plain"');
    expect(lower.matches).toEqual([]);
  } finally {
    if (store.db.open) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken index is reported as it is, not explained away as a bad query", () => {
  fixture(({ store, room }) => {
    store.db.exec("DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(other)");
    for (const query of ["check-out", '"unterminated', "plain"]) {
      let thrown;
      try { store.searchMessages(room, query, 20); } catch (error) { thrown = error; }
      expect(thrown, query).toBeInstanceOf(Error);
      expect(thrown.message, query).toMatch(/no such column: (?:f\.)?body/);
      expect(thrown.message, query).not.toContain("FTS5 syntax");
    }
  });
});

test("the note and query_used count against the answer's size limit", () => {
  fixture(({ store, room }) => {
    const result = store.searchMessages(room, "check-out", 20, 0, 1000);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(1000);
    expect(seqs(result).length).toBeGreaterThan(0);
    // A match that would fit alone must still leave room for the explanation.
    const author = store.db.prepare("SELECT agent_id FROM messages LIMIT 1").pluck().get();
    // Sized so that the whole message fits the limit alone but not with the explanation beside it.
    store.postMessage(room, author, "re-check " + "long ".repeat(140), "text", null, null, null);
    const tight = store.searchMessages(room, "re-check", 20, 0, 1000);
    expect(tight.query_used).toBe('"re-check"');
    expect(tight.matches).toHaveLength(1);
    expect(JSON.stringify(tight).length).toBeLessThanOrEqual(1000);
    // Too long to explain inside the limit: the original error is reported.
    expect(() => store.searchMessages(room, "a-b ".repeat(200).trim(), 20, 0, 1000)).toThrowError("no such column: b");
  });
});

test("the served tool describes the fallback and returns it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-plain-search-served-"));
  const client = new Client({ name: "plain-search-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], stderr: "ignore",
      env: { ...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "off" } }));
    const call = async (name, args = {}) => {
      const reply = await client.callTool({ name, arguments: args });
      expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
      return JSON.parse(reply.content[0].text);
    };
    const tool = (await client.listTools()).tools.find(entry => entry.name === "search_messages");
    expect(tool.description).toContain("literal words");
    expect(tool.description).toContain("Text with a double quote, AND, OR, NOT, NEAR or a trailing * is always read as FTS5 syntax");
    await call("identify_persona", { brand: "fixture", model: "plain-search", version: "1" });
    await call("create_room", { name: "one" });
    await call("join_room", { room: "one" });
    await call("post_message", { content: "the check-out flow fails on B-ROLEDAY-DEC24-045" });
    const found = await call("search_messages", { query: "B-ROLEDAY-DEC24-045" });
    expect(found.matches).toHaveLength(1);
    expect(found).toMatchObject({ query_used: '"B-ROLEDAY-DEC24-045"', note: expect.stringContaining("searched as literal text") });
    const plain = await call("search_messages", { query: "flow fails" });
    expect(plain.matches).toHaveLength(1);
    expect(plain.query_used).toBeUndefined();
    const malformed = await client.callTool({ name: "search_messages", arguments: { query: '"unterminated' } });
    expect(malformed.isError).toBe(true);
    expect(JSON.parse(malformed.content[0].text).error).toContain("Close every quote");
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
