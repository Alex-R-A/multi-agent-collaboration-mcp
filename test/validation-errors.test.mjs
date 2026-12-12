// Refusals no other test asserts: room-name rules, conflicting room arguments,
// client_message_id checks, priority_only with a wait, and an operation that
// names itself as its own acknowledgement. Each refusal must store nothing.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

test("store: room names are exact identifiers, never padded or all digits", () => {
  const store = new ChatStore(":memory:");
  try {
    const id = mkAgent(store, "fixture-namer");
    for (const name of ["", " lead", "trail ", "\tx", "x\n"]) {
      expect(() => store.createRoom(name, null, null, id)).toThrow(/no leading or trailing whitespace/);
    }
    for (const name of ["0", "42", "007"]) {
      expect(() => store.createRoom(name, null, null, id)).toThrow(/cannot be all digits/);
    }
    // Digits with anything else are fine; nothing was created by the refusals.
    expect(store.createRoom("42-review", null, null, id).name).toBe("42-review");
    expect(store.createRoom("in side", null, null, id).name).toBe("in side");
    expect(store.listRooms().rooms.map((r) => r.name).sort()).toEqual(["42-review", "in side"]);
  } finally {
    store.close();
  }
});

test("store: client_message_id must be non-empty with no control characters", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "cmid").id;
    const id = mkAgent(store, "fixture-cmid");
    store.joinRoom(room, id);
    expect(() => store.postMessage(room, id, "x", "text", null, null, null, { clientMessageId: "" })).toThrow(/must not be empty/);
    for (const bad of ["a\u0000", "bell\u0007", "line\nbreak", "del\u007f"]) {
      expect(() => store.postMessage(room, id, "x", "text", null, null, null, { clientMessageId: bad })).toThrow();
    }
    expect(store.readHistory(room, 10).messages).toEqual([]);
    expect(store.postMessage(room, id, "ok", "text", null, null, null, { clientMessageId: "k-1" }).posted).toBe(true);
  } finally {
    store.close();
  }
});

test("MCP: conflicting or self-referential arguments are refused before any change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-validation-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "validation-test", version: "1" });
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
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = {};
      }
      return { ...body, text, isError: result.isError === true };
    };
    await call("identify_persona", { brand: "fixture", model: "validation", version: "1" });
    expect((await call("create_room", { name: " padded" })).text).toMatch(/leading or trailing whitespace/);
    expect((await call("create_room", { name: "2026" })).text).toMatch(/all digits/);
    await call("create_room", { name: "work" });
    await call("join_room", { room: "work" });

    // room and expected_room together: refused, nothing posted.
    const both = await call("post_message", { content: "x", room: "work", expected_room: "work" });
    expect(both.isError).toBe(true);
    expect(both.text).toMatch(/either room .* or expected_room .* not both/);
    const cmid = await call("post_message", { content: "x", client_message_id: "a\u0007b" });
    expect(cmid.isError).toBe(true);

    // priority_only cannot wait.
    const lossyWait = await call("catch_up", { operation_id: randomUUID(), priority_only: true, wait_seconds: 1 });
    expect(lossyWait.isError).toBe(true);
    expect(lossyWait.text).toMatch(/priority_only is lossy backlog triage/);

    // An operation cannot acknowledge itself, for any of the three tools.
    const self = randomUUID();
    for (const [tool, extra] of [["catch_up", {}], ["mark_read", {}], ["prune_messages", { keep_last: 1 }]]) {
      const r = await call(tool, { operation_id: self, ack_operation_id: self, ...extra });
      expect({ tool, isError: r.isError }).toEqual({ tool, isError: true });
      expect(r.text).toMatch(/cannot acknowledge itself/);
    }

    // None of the refused calls stored a message or created a room.
    const raw = new Database(db, { readonly: true });
    try {
      expect(raw.prepare("SELECT COUNT(*) AS c FROM messages").get().c).toBe(0);
      expect(raw.prepare("SELECT name FROM rooms ORDER BY id").all().map((r) => r.name)).toEqual(["work"]);
    } finally {
      raw.close();
    }
    // The same calls without the conflict succeed.
    expect((await call("post_message", { content: "x", room: "work" })).isError).toBe(false);
    expect((await call("catch_up", { operation_id: randomUUID(), priority_only: true })).isError).toBe(false);
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
