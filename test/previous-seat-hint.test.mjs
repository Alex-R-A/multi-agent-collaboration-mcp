// After an MCP restart an agent has a new id: it starts with every message
// unread and without its room role. join_room points at the retired seat of
// the same model in that room, and moves nothing: the server cannot tell a
// reconnected session from a new session of the same model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const server = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let dir, db, store, room;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chat-previous-seat-"));
  db = join(dir, "chat.db");
  store = new ChatStore(db);
  room = mkRoom(store, "alpha").id;
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

async function connect() {
  const client = new Client({ name: "previous-seat", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [server],
    env: { HOME: dir, PATH: dir, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" }, stderr: "ignore",
  }));
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  return { client, call };
}

async function firstSession(tuple, role) {
  const { client, call } = await connect();
  const id = (await call("identify_persona", tuple)).agent_id;
  await call("join_room", { room });
  if (role) await call("set_role", { role, room });
  const peer = mkMember(store, room, "peer");
  for (const text of ["one", "two", "three"]) store.postMessage(room, peer, text, "text", [], null, null);
  await call("catch_up", { room, operation_id: "first-read" });
  await client.close();
  return id;
}

test("a restarted seat is pointed at its retired seat: read position and role, nothing moved", async () => {
  const old = await firstSession({ brand: "anthropic", model: "claude-opus", version: "5.6" }, "reviewer");
  const { client, call } = await connect();
  try {
    // Same model spelled another way, as one client did on 2026-12-25.
    await call("identify_persona", { brand: "Anthropic", model: "Claude Opus", version: "5.6" });
    const joined = await call("join_room", { room });
    expect(store.getPersona(old).retired_at).not.toBeNull();
    expect(joined.previous_seat).toMatchObject({ agent_id: old, last_read_seq: 3, role: "reviewer" });
    // Nothing is moved on the new seat.
    expect(joined.last_read_seq).toBe(0);
    expect(joined.role).toBe(null);
    // Joining again is not a new membership: no hint.
    expect((await call("join_room", { room })).previous_seat).toBeUndefined();
    // The calls in the hint work exactly as printed.
    const calls = [...joined.previous_seat.next.matchAll(/(mark_read|set_role)\((\{.*?\})\)/g)];
    expect(calls.map(c => c[1])).toEqual(["mark_read", "set_role"]);
    for (const [, name, args] of calls) await call(name, JSON.parse(args));
    expect(store.getCursor(room, joined.agent_id).last_read_seq).toBe(3);
    expect(store.getRole(room, joined.agent_id)).toBe("reviewer");
  } finally { await client.close(); }
}, 60_000);

test("another model, or a seat that had read nothing and had no role, gives no hint", async () => {
  await firstSession({ brand: "anthropic", model: "claude-opus", version: "5.6" }, null);
  const other = await connect();
  try {
    await other.call("identify_persona", { brand: "anthropic", model: "claude-opus", version: "5.5" });
    expect((await other.call("join_room", { room })).previous_seat).toBeUndefined();
  } finally { await other.client.close(); }
  // A same-model seat that never read anything and had no role: nothing to point at.
  const { client, call } = await connect();
  await call("identify_persona", { brand: "x", model: "quiet", version: "1" });
  const quiet = (await call("join_room", { room })).agent_id;
  await client.close();
  const again = await connect();
  try {
    await again.call("identify_persona", { brand: "x", model: "quiet", version: "1" });
    const joined = await again.call("join_room", { room });
    expect(store.getPersona(quiet).retired_at).not.toBeNull();
    expect(joined.previous_seat).toBeUndefined();
  } finally { await again.client.close(); }
}, 60_000);

test("two restarts in a row: the seat in between that read nothing does not hide the one that did", async () => {
  const tuple = { brand: "anthropic", model: "claude-opus", version: "5.6" };
  const old = await firstSession(tuple, "reviewer");
  await new Promise(resolve => setTimeout(resolve, 1100)); // retired_at has whole seconds
  const between = await connect();
  await between.call("identify_persona", tuple);
  await between.call("join_room", { room, role: "reviewer" });
  await between.client.close();
  const { client, call } = await connect();
  try {
    await call("identify_persona", tuple);
    expect((await call("join_room", { room })).previous_seat).toMatchObject({ agent_id: old, last_read_seq: 3 });
  } finally { await client.close(); }
}, 60_000);

test("only what is still missing is suggested", async () => {
  const tuple = { brand: "anthropic", model: "claude-opus", version: "5.6" };
  await firstSession(tuple, "reviewer");
  const first = await connect();
  await first.call("identify_persona", tuple);
  // Same position and role as the old seat: nothing left to do.
  expect((await first.call("join_room", { room, role: "reviewer", cursor_start: "latest" })).previous_seat).toBeUndefined();
  await first.client.close();
  store.postMessage(room, mkMember(store, room, "peer2"), "while away", "text", [], null, null);
  const { client, call } = await connect();
  try {
    await call("identify_persona", tuple);
    const joined = await call("join_room", { room, role: "reviewer", cursor_start: "latest" });
    expect(joined.last_read_seq).toBe(4);
    // Starting at the latest skipped seq 4; the hint leads back to it, and the role is already set.
    expect(joined.previous_seat.next).toContain('"seq":3');
    expect(joined.previous_seat.next).not.toContain("set_role");
  } finally { await client.close(); }
}, 60_000);
