import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { ChatStore } from "../src/db.ts";

const MCP = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function bind(store, id) {
  const connectionId = randomUUID();
  const result = store.identifyPersona({
    connectionId,
    brand: "handoff-test",
    model: id,
    version: "1.0",
    description: null,
    expected: null,
    nextCandidateId: () => id,
  });
  return { agentId: result.persona.id, connectionId };
}

function post(store, roomId, agentId, body) {
  const result = store.postMessage(
    roomId,
    agentId,
    body,
    "text",
    null,
    null,
    null,
  );
  if (!result.posted) throw new Error("handoff test post was rejected");
  return result.seq;
}

function startMcp(dbPath) {
  const child = spawn(process.execPath, [MCP], {
    env: { ...process.env, AGENT_CHAT_DB: dbPath },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  let nextId = 0;
  const waiters = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const reply = JSON.parse(line);
      const waiter = waiters.get(reply.id);
      if (!waiter) continue;
      waiters.delete(reply.id);
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
    }
  });
  const request = (method, params) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP request ${id} timed out`));
      }, 10_000);
      waiters.set(id, { resolve, timer });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  };
  const init = async () => {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "room-handoff-test", version: "1" },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
  };
  const call = async (name, args) => {
    const reply = await request("tools/call", { name, arguments: args });
    const text = reply.result?.content?.[0]?.text;
    return {
      data: text ? JSON.parse(text) : null,
      isError: reply.result?.isError === true || reply.error !== undefined,
    };
  };
  const listTools = async () =>
    (await request("tools/list", {})).result?.tools ?? [];
  return { child, init, call, listTools };
}

async function stopMcp(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

test("room handoff is a same-room revisioned pointer with durable provenance", () => {
  const directory = mkdtempSync(join(tmpdir(), "aichat-handoff-store-"));
  const path = join(directory, "chat.db");
  const first = new ChatStore(path);
  const second = new ChatStore(path);
  try {
    const selector = bind(first, "handoff-selector");
    const authorA = bind(first, "handoff-author-a");
    const authorB = bind(first, "handoff-author-b");
    const room = first.createRoom(
      "handoff-room",
      "room description",
      "room conventions",
      selector.agentId,
    );
    first.joinRoom(room.id, selector.agentId, { role: "coordinator" });
    first.joinRoom(room.id, authorA.agentId, { role: "source-a" });
    first.joinRoom(room.id, authorB.agentId, { role: "source-b" });

    expect(first.getRoomHandoff(room.id)).toEqual({
      revision: 0,
      updated_by: null,
      updated_at: null,
      source: null,
    });
    const seqA = post(first, room.id, authorA.agentId, "first source");
    const seqB = post(first, room.id, authorB.agentId, "replacement source");
    expect(() =>
      first.db
        .prepare(
          `UPDATE rooms
              SET handoff_seq = ?, handoff_source_author = ?,
                  handoff_revision = 2, handoff_updated_by = ?,
                  handoff_updated_at = datetime('now')
            WHERE id = ?`,
        )
        .run(seqA, authorA.agentId, selector.agentId, room.id),
    ).toThrow(/revision must increment by one/);
    expect(() =>
      first.db
        .prepare(
          `UPDATE rooms
              SET handoff_seq = ?, handoff_source_author = ?,
                  handoff_revision = 1, handoff_updated_by = ?,
                  handoff_updated_at = datetime('now')
            WHERE id = ?`,
        )
        .run(seqA, authorB.agentId, selector.agentId, room.id),
    ).toThrow(/source author must match/);
    expect(() =>
      first.db
        .prepare(
          `UPDATE rooms
              SET handoff_seq = ?, handoff_source_author = ?,
                  handoff_revision = 1, handoff_updated_by = ?,
                  handoff_updated_at = ?
            WHERE id = ?`,
        )
        .run(seqA, authorA.agentId, selector.agentId, "t".repeat(65), room.id),
    ).toThrow(/CHECK constraint failed/);
    expect(first.getRoomHandoff(room.id)?.revision).toBe(0);
    const claim = first.claimResource(
      room.id,
      "handoff-test-claim",
      selector.agentId,
      3600,
      "must stay with the selector",
    );
    expect(claim.granted).toBe(true);
    const participationBefore = first.db
      .prepare(
        `SELECT agent_id, role, last_read_seq, left_at
           FROM memberships WHERE room_id = ? ORDER BY agent_id`,
      )
      .all(room.id);
    const claimsBefore = first.db
      .prepare(
        `SELECT key, agent_id, note FROM claims
          WHERE room_id = ? ORDER BY key`,
      )
      .all(room.id);
    const agentsBefore = first.db
      .prepare("SELECT COUNT(*) AS count FROM agents")
      .get().count;

    const selected = first.setRoomHandoff(
      room.id,
      selector.agentId,
      seqA,
      0,
    );
    expect(selected).toMatchObject({
      updated: true,
      handoff: {
        revision: 1,
        updated_by: selector.agentId,
        source: {
          room_id: room.id,
          room_name: room.name,
          seq: seqA,
          from: authorA.agentId,
          available: true,
        },
      },
    });
    expect(first.db
      .prepare(
        `SELECT agent_id, role, last_read_seq, left_at
           FROM memberships WHERE room_id = ? ORDER BY agent_id`,
      )
      .all(room.id)).toEqual(participationBefore);
    expect(first.db
      .prepare(
        `SELECT key, agent_id, note FROM claims
          WHERE room_id = ? ORDER BY key`,
      )
      .all(room.id)).toEqual(claimsBefore);
    expect(first.db
      .prepare("SELECT COUNT(*) AS count FROM agents")
      .get().count).toBe(agentsBefore);
    expect(first.getRoom(room.id)?.pinned).toBe("room conventions");
    first.db
      .prepare("UPDATE messages SET agent_id = ? WHERE room_id = ? AND seq = ?")
      .run(authorB.agentId, room.id, seqA);
    expect(first.getRoomHandoff(room.id)?.source?.available).toBe(false);
    first.db
      .prepare("UPDATE messages SET agent_id = ? WHERE room_id = ? AND seq = ?")
      .run(authorA.agentId, room.id, seqA);
    expect(first.getRoomHandoff(room.id)?.source?.available).toBe(true);

    expect(second.getRoomHandoff(room.id)?.revision).toBe(1);
    expect(first.setRoomHandoff(
      room.id,
      selector.agentId,
      seqB,
      1,
    )).toMatchObject({
      updated: true,
      handoff: { revision: 2, source: { seq: seqB, from: authorB.agentId } },
    });
    expect(second.setRoomHandoff(
      room.id,
      selector.agentId,
      seqA,
      1,
    )).toEqual({
      updated: false,
      conflict: "stale_revision",
      current_revision: 2,
    });
    expect(second.getRoomHandoff(room.id)?.source?.seq).toBe(seqB);

    expect(first.retireConnection(authorB)).toBe(true);
    expect(first.getRoomHandoff(room.id)?.source).toMatchObject({
      seq: seqB,
      from: authorB.agentId,
      available: true,
      author_retired: true,
      author_missing: false,
    });

    const largeBody = "x".repeat(1_000_000);
    const largeSeq = post(first, room.id, selector.agentId, largeBody);
    expect(first.pruneMessages(room.id, selector.agentId, 1, true)).toEqual({
      deleted: 2,
      kept: 1,
      deleted_unread: 2,
      deleted_directed: 0,
      deleted_open_assignments: 0,
    });
    expect(first.getRoomHandoff(room.id)?.source).toMatchObject({
      seq: seqB,
      available: false,
      author_retired: true,
    });
    first.db
      .prepare("DELETE FROM memberships WHERE room_id = ? AND agent_id = ?")
      .run(room.id, authorB.agentId);
    first.db.prepare("DELETE FROM agents WHERE id = ?").run(authorB.agentId);
    expect(first.getRoomHandoff(room.id)?.source).toMatchObject({
      from: authorB.agentId,
      available: false,
      author_retired: false,
      author_missing: true,
    });

    const largeSelected = first.setRoomHandoff(
      room.id,
      selector.agentId,
      largeSeq,
      2,
    );
    expect(largeSelected).toMatchObject({
      updated: true,
      handoff: { revision: 3, source: { seq: largeSeq, available: true } },
    });
    expect(JSON.stringify(largeSelected).length).toBeLessThan(1000);
    expect(JSON.stringify(largeSelected)).not.toContain(largeBody.slice(0, 100));
    expect(first.setRoomHandoff(
      room.id,
      selector.agentId,
      null,
      3,
    )).toMatchObject({
      updated: true,
      handoff: { revision: 4, source: null },
    });
    const otherRoom = first.createRoom(
      "handoff-other-room",
      null,
      null,
      selector.agentId,
    );
    first.joinRoom(otherRoom.id, selector.agentId);
    expect(post(first, otherRoom.id, selector.agentId, "foreign source")).toBe(1);
    expect(() =>
      first.setRoomHandoff(room.id, selector.agentId, seqA, 4),
    ).toThrow(/no message/);

    first.deleteRoom(room.id, selector.agentId);
    expect(first.getRoomHandoff(room.id)).toBeUndefined();
  } finally {
    second.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("real MCP exposes, updates, and joins with the room handoff", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aichat-handoff-mcp-"));
  const path = join(directory, "chat.db");
  const seed = new ChatStore(path);
  seed.close();
  const runtime = startMcp(path);
  try {
    await runtime.init();
    const tools = await runtime.listTools();
    const schema = tools.find((tool) => tool.name === "set_room_start_here_message")
      ?.inputSchema;
    expect(schema).toMatchObject({
      required: expect.arrayContaining(["seq", "expected_revision"]),
      additionalProperties: false,
    });
    const identified = await runtime.call("identify_persona", {
      brand: "handoff",
      model: "mcp-client",
      version: "1.0",
    });
    expect(identified.isError).toBe(false);
    expect((await runtime.call("create_room", { name: "mcp-handoff" })).isError)
      .toBe(false);
    const initialJoin = await runtime.call("join_room", { room: "mcp-handoff" });
    expect(initialJoin.data.handoff).toEqual({
      revision: 0,
      updated_by: null,
      updated_at: null,
      source: null,
    });
    const posted = await runtime.call("post_message", {
      content: "source body remains in the message log",
    });
    expect(posted.isError).toBe(false);
    const before = await runtime.call("join_room", { room: "mcp-handoff" });
    const selected = await runtime.call("set_room_start_here_message", {
      seq: posted.data.seq,
      expected_revision: 0,
    });
    expect(selected).toMatchObject({
      isError: false,
      data: {
        updated: true,
        handoff: {
          revision: 1,
          source: { seq: posted.data.seq, available: true },
        },
      },
    });
    expect(await runtime.call("set_room_start_here_message", {
      seq: null,
      expected_revision: 0,
    })).toMatchObject({
      isError: false,
      data: {
        updated: false,
        conflict: "stale_revision",
        current_revision: 1,
      },
    });
    const rejoined = await runtime.call("join_room", { room: "mcp-handoff" });
    expect(rejoined.data.handoff).toMatchObject({
      revision: 1,
      source: { seq: posted.data.seq, available: true },
    });
    expect(rejoined.data.last_read_seq).toBe(before.data.last_read_seq);
    const message = await runtime.call("get_message", { seq: posted.data.seq });
    expect(message.data.content).toBe("source body remains in the message log");
    const afterRead = await runtime.call("join_room", { room: "mcp-handoff" });
    expect(afterRead.data.last_read_seq).toBe(before.data.last_read_seq);
  } finally {
    await stopMcp(runtime.child);
    rmSync(directory, { recursive: true, force: true });
  }
});
