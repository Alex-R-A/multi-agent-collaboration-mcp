// mark_read accepts a room alongside message_id when it names that message's
// room; read_history reads another joined room without changing the active one.
import { randomUUID } from "node:crypto";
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

test("MCP: message_id with its own room, a wrong room, or seq; read_history room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-room-args-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "room-args-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db },
        stderr: "ignore",
      }),
    );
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
    const me = (await call("identify_persona", { brand: "fixture", model: "rooms", version: "1" })).agent_id;
    const store = new ChatStore(db);
    const pm = mkMember(store, mkRoom(store, "scratch").id, "fixture-pm-000009");
    const alpha = store.createRoom("alpha", null, null, pm).id;
    const beta = store.createRoom("beta", null, null, pm).id;
    store.createRoom("gamma", null, null, pm);
    for (const r of [alpha, beta]) store.joinRoom(r, pm);
    store.postMessage(alpha, pm, "alpha one", "text", null, null, null);
    const ask = store.postMessage(alpha, pm, "for you in alpha", "text", [me], null, null);
    store.postMessage(beta, pm, "beta one", "text", null, null, null);
    store.close();
    await call("join_room", { room: "beta" });
    await call("join_room", { room: "alpha" });
    const entry = (await call("my_mentions")).messages.find((m) => m.seq === ask.seq);

    // A room naming a different room is refused, naming the message's room.
    const wrong = await call("mark_read", { operation_id: randomUUID(), message_id: entry.message_id, room: "beta" });
    expect(wrong.isError).toBe(true);
    expect(wrong.error).toContain(`message_id ${entry.message_id} is in room "alpha", not "beta"`);
    // seq with message_id stays refused.
    const withSeq = await call("mark_read", { operation_id: randomUUID(), message_id: entry.message_id, seq: 1 });
    expect(withSeq.error).toMatch(/omit seq/);
    // The message's own room, by name or by id, is accepted.
    const op = randomUUID();
    const ok = await call("mark_read", { operation_id: op, message_id: entry.message_id, room: "alpha" });
    expect(ok).toMatchObject({ isError: false, room_id: alpha, new: ask.seq });
    const byId = await call("mark_read", { operation_id: randomUUID(), ack_operation_id: op, message_id: entry.message_id, room: String(alpha) });
    expect(byId).toMatchObject({ isError: false, room_id: alpha });

    // read_history on another joined room, without changing the active room.
    const hist = await call("read_history", { room: "beta" });
    expect(hist).toMatchObject({ isError: false, room_id: beta, room_name: "beta" });
    expect(hist.messages.map((m) => m.content)).toEqual(["beta one"]);
    expect((await call("whoami")).room_name).toBe("alpha");
    const active = await call("read_history");
    expect(active.room_name).toBe("alpha");
    expect(active.messages.map((m) => m.content)).toEqual(["alpha one", "for you in alpha"]);
    // A room you never joined is refused.
    const never = await call("read_history", { room: "gamma" });
    expect(never.isError).toBe(true);
    expect(never.error).toMatch(/never joined/);
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("MCP: a numeric room id, as my_mentions returns it, works wherever a room is taken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-room-numeric-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "room-numeric-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, AGENT_CHAT_DB: db }, stderr: "ignore" }));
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
    const me = (await call("identify_persona", { brand: "fixture", model: "numeric", version: "1" })).agent_id;
    const store = new ChatStore(db);
    const pm = mkMember(store, mkRoom(store, "scratch").id, "fixture-pm-000009");
    const room = store.createRoom("numbers", null, null, pm).id;
    const other = store.createRoom("other", null, null, pm).id;
    store.joinRoom(room, pm);
    store.joinRoom(other, pm);
    const ask = store.postMessage(room, pm, "tagged for you", "text", [me], null, null);
    store.close();
    await call("join_room", { room: String(room) });
    await call("join_room", { room: other });
    const entry = (await call("my_mentions")).messages.find((m) => m.seq === ask.seq);
    expect(typeof entry.room_id).toBe("number");
    // The findings-document case: pass the inbox's numeric room_id straight back.
    const msg = await call("get_message", { room: entry.room_id, seq: entry.seq });
    expect(msg).toMatchObject({ isError: false, content: "tagged for you" });
    expect((await call("read_history", { room: entry.room_id })).room_id).toBe(room);
    expect((await call("get_thread", { room: entry.room_id, seq: entry.seq })).isError).toBe(false);
    const hits = await call("search_messages", { query: "tagged", rooms: [entry.room_id] });
    expect(hits.matches.map((m) => m.room_id)).toEqual([room]);
    const read = await call("catch_up", { operation_id: randomUUID(), room: entry.room_id });
    expect(read).toMatchObject({ isError: false, room_id: room });
    // Out-of-range or non-integer numbers are still rejected by the schema.
    expect((await call("get_message", { room: 0, seq: 1 })).isError).toBe(true);
    expect((await call("get_message", { room: 1.5, seq: 1 })).isError).toBe(true);
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
