// preview_chars bounds the reply_to parent preview as well as the body, and 0
// gives metadata-only rows on my_mentions, read_history and crossed previews
// (accepted and stale-rejected posts). Also the lost-ack recovery error text.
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
const SERVER = join(ROOT, "dist", "index.js");
const PARENT = "Parent text that is long. ".repeat(10);

function fixture() {
  const store = new ChatStore(":memory:");
  const room = mkRoom(store, "reviews").id;
  const director = mkMember(store, room, "fixture-director");
  const reader = mkMember(store, room, "fixture-reader");
  const peer = mkMember(store, room, "fixture-peer");
  return { store, room, director, reader, peer };
}

test("reply_to.preview obeys preview_chars; 0 is metadata only", () => {
  const { store, room, director, reader, peer } = fixture();
  try {
    const parent = store.postMessage(room, reader, PARENT, "text", null, null, null);
    const reply = store.postMessage(room, peer, "reply body here", "text", [director], parent.seq, null);

    // Default keeps the 100-codepoint parent preview.
    const plain = store.myMentions(reader, 10).messages.find((m) => m.seq === reply.seq);
    expect(Array.from(plain.reply_to.preview).length).toBe(103); // 100 + "..."

    // A small budget cuts the parent preview to the same size.
    const one = store.myMentions(reader, 10, 1).messages.find((m) => m.seq === reply.seq);
    expect(one.content).toBe("r");
    expect(one.reply_to.preview).toBe("P...");

    // A budget above 100 does not widen the parent preview.
    const wide = store.myMentions(reader, 10, 500).messages.find((m) => m.seq === reply.seq);
    expect(wide.reply_to.preview).toBe(plain.reply_to.preview);

    // 0: no body text, no parent text, metadata intact.
    const meta = store.myMentions(reader, 10, 0).messages.find((m) => m.seq === reply.seq);
    expect(meta.content).toBe("");
    expect(meta.truncated).toBe(true);
    expect(meta.length).toBe("reply body here".length);
    expect(meta.reply_to).toEqual({ seq: parent.seq, from: reader, preview: "" });
    expect(meta.from).toBe(peer);
    expect(meta.to).toEqual([director]);

    const history = store.readHistory(room, 10, undefined, 0).messages;
    expect(history.length).toBe(2);
    for (const m of history) {
      expect(m.content).toBe("");
      expect(JSON.stringify(m)).not.toContain("Parent text");
      expect(JSON.stringify(m)).not.toContain("reply body");
    }
    // read_history with 0 moves no marker: catch_up still returns both.
    expect(store.catchUp(room, director, 10).messages.map((m) => m.seq)).toEqual([parent.seq, reply.seq]);
  } finally {
    store.close();
  }
});

test("crossed_preview_chars 0 hides text on accepted and stale-rejected posts", () => {
  const { store, room, director, reader, peer } = fixture();
  try {
    const draft = store.postMessage(room, peer, "SECRET peer draft for the director", "text", [director], null, null);

    // Omitted on a stale rejection: rows without text (it used to preview 300
    // chars of messages addressed to others); asking gives text.
    const staleDefault = store.postMessage(room, reader, "verdict", "text", [director], null, null, { ifLastReadSeq: 0 });
    expect(staleDefault.rejected).toBe("stale_read");
    expect(staleDefault.crossed_messages[0]).toMatchObject({ seq: draft.seq, content: "" });
    expect(JSON.stringify(staleDefault)).not.toContain("SECRET");
    const staleAsked = store.postMessage(room, reader, "verdict", "text", [director], null, null, { ifLastReadSeq: 0, crossedPreviewChars: 40 });
    expect(staleAsked.crossed_messages[0].content).toContain("SECRET");

    // 0 on a stale rejection: rows without text, counts and range intact.
    const staleMeta = store.postMessage(room, reader, "verdict", "text", [director], null, null, {
      ifLastReadSeq: 0,
      crossedPreviewChars: 0,
    });
    expect(staleMeta.posted).toBe(false);
    expect(staleMeta.rejected).toBe("stale_read");
    expect(staleMeta.crossed).toBe(1);
    expect(staleMeta.crossed_range).toEqual({ from_seq: draft.seq, to_seq: draft.seq });
    expect(staleMeta.crossed_messages).toHaveLength(1);
    expect(staleMeta.crossed_messages[0]).toMatchObject({ seq: draft.seq, from: peer, directed: false, content: "" });
    expect(JSON.stringify(staleMeta)).not.toContain("SECRET");

    // 0 on an accepted post: same metadata rows; the draft stays unread.
    const accepted = store.postMessage(room, reader, "ready", "text", [director], null, null, { crossedPreviewChars: 0 });
    expect(accepted.posted).toBe(true);
    expect(accepted.crossed_messages[0]).toMatchObject({ seq: draft.seq, directed: false, content: "" });
    expect(JSON.stringify(accepted)).not.toContain("SECRET");
    expect(store.catchUp(room, reader, 10).messages.map((m) => m.seq)).toContain(draft.seq);
  } finally {
    store.close();
  }
});

test("a lost catch_up response: the error names the id and both ways out", () => {
  const { store, room, reader, peer } = fixture();
  try {
    store.postMessage(room, peer, "first", "text", null, null, null);
    const lost = store.catchUp(room, reader, 10, undefined, undefined, {}, undefined, {
      operationId: "op-lost",
      requestKey: "k1",
    });
    expect(lost.messages.length).toBe(1);
    let message = "";
    try {
      store.catchUp(room, reader, 10, undefined, undefined, {}, undefined, { operationId: "op-new", requestKey: "k2" });
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain('"op-lost"');
    expect(message).toContain("retry with that operation_id and the same arguments");
    expect(message).toContain("ack_operation_id");
    expect(message).toContain("read_history can reread");
    expect(message).toContain(`It held messages seq 1 to 1 in room ${room}`);
    expect(message).toContain(`read_history({room: "${room}", before_seq: 2, limit: 1})`);
    // The documented way out works, and read_history does reread the row.
    store.catchUp(room, reader, 10, undefined, undefined, {}, undefined, {
      operationId: "op-new",
      requestKey: "k2",
      acknowledgeOperationId: "op-lost",
    });
    expect(store.readHistory(room, 10).messages.map((m) => m.content)).toContain("first");
  } finally {
    store.close();
  }
});

test("MCP schemas: 0 accepted where metadata-only is safe, refused on catch_up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-meta-"));
  const client = new Client({ name: "metadata-preview-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "off" },
        stderr: "ignore",
      }),
    );
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { text: result.content?.[0]?.text ?? "", isError: result.isError === true };
    };
    await call("identify_persona", { brand: "fixture", model: "meta", version: "1" });
    await call("create_room", { name: "meta-room" });
    await call("join_room", { room: "meta-room" });
    expect((await call("my_mentions", { preview_chars: 0 })).isError).toBe(false);
    expect((await call("read_history", { preview_chars: 0 })).isError).toBe(false);
    expect((await call("post_message", { content: "hi", crossed_preview_chars: 0 })).isError).toBe(false);
    // catch_up advances the marker, so a text-free read there would mark
    // messages read that were never shown: 0 stays refused.
    const refused = await call("catch_up", { operation_id: "op-zero", preview_chars: 0 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/preview_chars/);
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a directed reply's preview is withheld when its parent was addressed to others", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-withheld-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "withheld-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" },
        stderr: "ignore",
      }),
    );
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let body = {};
      try { body = JSON.parse(text); } catch {}
      return { ...body, text, isError: result.isError === true };
    };
    const me = (await call("identify_persona", { brand: "fixture", model: "withheld", version: "1" })).agent_id;
    await call("create_room", { name: "notes" });
    await call("join_room", { room: "notes" });
    const store = new ChatStore(db);
    const room = store.getRoom(1).id;
    const lead = mkMember(store, room, "fixture-lead");
    const hr = mkMember(store, room, "fixture-hr");
    const post = (from, body, to, replyTo = null) => store.postMessage(room, from, body, "text", to, replyTo, null).seq;
    // Parents of every kind, each answered by a reply addressed to me.
    const secret = post(hr, "CONFIDENTIAL note for the lead only.", [lead]);
    const broadcast = post(hr, "BROADCAST status for everyone.", null);
    const shared = post(hr, "SHARED note for the lead and me.", [lead, me]);
    store.close();
    const mine = (await call("post_message", { content: "MINE question from me." })).seq;
    // My own message addressed to someone else: its reply keeps the preview.
    const mineTagged = (await call("post_message", { content: "OWNTAGGED note from me to the lead.", to: [lead] })).seq;
    const store2 = new ChatStore(db);
    const repliedToMe = post2(store2, room, hr, "TOME reply to my question, tagged to the lead.", [lead], mine);
    const r = {
      secret: post2(store2, room, lead, "Reply A to the secret note.", [me], secret),
      broadcast: post2(store2, room, lead, "Reply B to the broadcast.", [me], broadcast),
      shared: post2(store2, room, lead, "Reply C to the shared note.", [me], shared),
      mine: post2(store2, room, lead, "Reply D to my question.", [me], mine),
      mineTagged: post2(store2, room, lead, "Reply G to my note to the lead.", [me], mineTagged),
      repliedToMe: post2(store2, room, lead, "Reply E to the reply to me.", [me], repliedToMe),
      // Not addressed to me: outside the rule (a documented limit).
      untagged: post2(store2, room, lead, "Reply F to the secret note, untagged.", null, secret),
    };
    store2.close();

    const expectWithheld = (row, parentSeq) => {
      expect(row.reply_to.seq).toBe(parentSeq);
      expect(row.reply_to.from).toBe(hr);
      expect(row.reply_to.preview).toBe("");
      expect(row.reply_to.preview_withheld).toBe(
        `seq ${parentSeq} was addressed to other people, so its preview is left out; this is not an access limit: get_message({seq: ${parentSeq}}) returns it`,
      );
    };
    const expectShown = (row, marker) => {
      expect(row.reply_to.preview).toContain(marker);
      expect(row.reply_to.preview_withheld).toBeUndefined();
    };

    // get_message, whole and paged.
    expectWithheld(await call("get_message", { room: "notes", seq: r.secret }), secret);
    const page = await call("get_message", { room: "notes", seq: r.secret, max_chars: 100, offset: 3 });
    expectWithheld(page, secret);
    expect(page.text).not.toContain("CONFIDENTIAL");
    expectShown(await call("get_message", { room: "notes", seq: r.broadcast }), "BROADCAST");
    expectShown(await call("get_message", { room: "notes", seq: r.shared }), "SHARED");
    expectShown(await call("get_message", { room: "notes", seq: r.mine }), "MINE");
    expectShown(await call("get_message", { room: "notes", seq: r.mineTagged }), "OWNTAGGED");
    expectShown(await call("get_message", { room: "notes", seq: r.repliedToMe }), "TOME");
    expectShown(await call("get_message", { room: "notes", seq: r.untagged }), "CONFIDENTIAL");
    // The parent itself stays readable.
    expect((await call("get_message", { room: "notes", seq: secret })).content).toContain("CONFIDENTIAL");

    // my_mentions (default preview), read_history, search: same rule.
    const inbox = (await call("my_mentions")).messages;
    expectWithheld(inbox.find((m) => m.seq === r.secret), secret);
    expectShown(inbox.find((m) => m.seq === r.broadcast), "BROADCAST");
    expect(JSON.stringify(inbox)).not.toContain("CONFIDENTIAL");
    const history = (await call("read_history", { limit: 50 })).messages;
    expectWithheld(history.find((m) => m.seq === r.secret), secret);
    expectShown(history.find((m) => m.seq === r.untagged), "CONFIDENTIAL");
    const found = (await call("search_messages", { query: "Reply" })).matches;
    expectWithheld(found.find((m) => m.seq === r.secret), secret);

    // catch_up, including priority_only (which returns every directed row).
    const lossy = await call("catch_up", { operation_id: "op-lossy", priority_only: true });
    expectWithheld(lossy.messages.find((m) => m.seq === r.secret), secret);
    expect(JSON.stringify(lossy.messages.filter((m) => m.seq !== secret && m.seq !== r.untagged))).not.toContain("CONFIDENTIAL");

    // get_thread returns the parent itself, so it withholds nothing.
    const thread = await call("get_thread", { room: "notes", seq: r.secret });
    expect(thread.text).toContain("CONFIDENTIAL");
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

function post2(store, room, from, body, to, replyTo) {
  return store.postMessage(room, from, body, "text", to, replyTo, null).seq;
}
