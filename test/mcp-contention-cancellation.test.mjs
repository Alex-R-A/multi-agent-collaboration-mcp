import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (milliseconds) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function startMcp(dbPath, nodeArgs = []) {
  const child = spawn(
    process.execPath,
    [...nodeArgs, join(ROOT, "dist", "index.js")],
    {
      env: {
        ...process.env,
        AGENT_CHAT_DB: dbPath,
        AGENT_CHAT_MAX_WAIT_SECONDS: "25",
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const replies = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined) replies.set(message.id, message);
      } catch {}
    }
  });

  const send = (message) => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  let nextId = 10;
  let catchUpSequence = 0;
  let pendingCatchUpAck;
  const catchUpRequests = new Map();
  const request = (name, args) => {
    const id = ++nextId;
    let callArgs = args;
    if (name === "catch_up") {
      const operationId =
        args.operation_id ?? `contention-catch-${++catchUpSequence}`;
      const acknowledged =
        args.ack_operation_id ?? pendingCatchUpAck;
      callArgs = {
        ...args,
        operation_id: operationId,
        ...(acknowledged === undefined
          ? {}
          : { ack_operation_id: acknowledged }),
      };
      catchUpRequests.set(id, { operationId, acknowledged });
    }
    send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: callArgs },
    });
    return id;
  };
  const waitFor = async (id, timeoutMs = 3_000, allowNoResponse = false) => {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (replies.has(id)) {
        const reply = replies.get(id);
        replies.delete(id);
        return reply;
      }
      if (child.exitCode !== null) {
        throw new Error(`MCP child exited before reply ${id}`);
      }
      await sleep(10);
    }
    if (allowNoResponse) return null;
    throw new Error(`MCP reply ${id} timed out after ${timeoutMs}ms`);
  };
  const parse = (reply) => {
    if (reply === null) return null;
    const text = reply.result?.content?.[0]?.text;
    const data = text ? JSON.parse(text) : null;
    const isError =
      reply.result?.isError === true || reply.error !== undefined;
    const catchUpRequest = catchUpRequests.get(reply.id);
    catchUpRequests.delete(reply.id);
    if (catchUpRequest && !isError) {
      if (data?.ack_required === true) {
        pendingCatchUpAck = data.operation_id;
      } else if (pendingCatchUpAck === catchUpRequest.acknowledged) {
        pendingCatchUpAck = undefined;
      }
    }
    return {
      isError,
      data,
      rpcError: reply.error,
    };
  };
  const call = async (name, args) => parse(await waitFor(request(name, args)));
  const cancel = (id) => {
    send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id, reason: "contention regression" },
    });
  };
  const waitForExit = (timeoutMs) =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`MCP child did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  const init = async () => {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "contention-test", version: "1" },
      },
    });
    await waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  return {
    call,
    cancel,
    child,
    init,
    parse,
    request,
    waitFor,
    waitForExit,
  };
}

async function createFixture(nodeArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), "aichat-contention-"));
  const dbPath = join(dir, "chat.db");
  const store = new ChatStore(dbPath);
  const roomId = mkRoom(store, "contended-room", null, null).id;
  mkAgent(store, "peer");
  store.joinRoom(roomId, "peer", {});
  const client = startMcp(dbPath, nodeArgs);
  await client.init();
  const identified = await client.call("identify_persona", {
    brand: "contention",
    model: "regression",
    version: "1.0",
  });
  const agentId = identified.data.agent_id;
  const joined = await client.call("join_room", { room: "contended-room" });
  if (joined.isError) throw new Error(JSON.stringify(joined));
  return { agentId, client, dbPath, dir, roomId, store };
}

async function disposeFixture(fixture) {
  if (fixture.client.child.exitCode === null) {
    fixture.client.child.kill("SIGKILL");
    try {
      await fixture.client.waitForExit(1_000);
    } catch {}
  }
  fixture.store.close();
  rmSync(fixture.dir, { recursive: true, force: true });
}

async function waitForLease(dbPath, roomId, agentId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const statement = db.prepare(
      "SELECT 1 FROM wait_leases WHERE room_id = ? AND agent_id = ?",
    );
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      if (statement.get(roomId, agentId)) return;
      await sleep(10);
    }
    throw new Error("blocking catch_up did not publish its wait lease");
  } finally {
    db.close();
  }
}

test("an uncertain catch_up response replays through the MCP operation id", async () => {
  const fixture = await createFixture();
  try {
    fixture.store.postMessage(
      fixture.roomId,
      "peer",
      "lost transport response",
      "text",
      [fixture.agentId],
      null,
      null,
    );
    const lostRequest = fixture.client.request("catch_up", {
      operation_id: "uncertain-delivery",
    });
    const lostReply = await fixture.client.waitFor(lostRequest);
    const lostData = JSON.parse(lostReply.result.content[0].text);
    expect(lostData).toMatchObject({
      operation_id: "uncertain-delivery",
      ack_required: true,
      new_last_read_seq: 1,
    });
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        ?.last_read_seq,
    ).toBe(1);
    expect(fixture.store.myMentions(fixture.agentId, 50).messages).toEqual([]);

    const driftRoom = fixture.store.createRoom(
      "replay-after-active-drift",
      null,
      null,
      "peer",
    );
    fixture.store.joinRoom(driftRoom.id, "peer", {});
    expect(
      (await fixture.client.call("join_room", {
        room: "replay-after-active-drift",
      })).data.room_id,
    ).toBe(driftRoom.id);

    const replay = await fixture.client.call("catch_up", {
      operation_id: "uncertain-delivery",
    });
    expect(replay.isError).toBe(false);
    expect(replay.data).toEqual(lostData);

    fixture.store.postMessage(
      fixture.roomId,
      "peer",
      "after acknowledgement",
      "text",
      null,
      null,
      null,
    );
    const next = await fixture.client.call("catch_up", {
      room: "contended-room",
    });
    expect(next.data.messages.map(({ content }) => content)).toEqual([
      "after acknowledgement",
    ]);
    expect(next.data.operation_id).not.toBe("uncertain-delivery");
  } finally {
    await disposeFixture(fixture);
  }
});

test("leave and immediate rejoin cannot revive an older catch_up", async () => {
  const fixture = await createFixture();
  try {
    const before = fixture.store.getMembership(
      fixture.roomId,
      fixture.agentId,
    ).last_read_seq;
    const waitId = fixture.client.request("catch_up", { wait_seconds: 3 });
    await waitForLease(
      fixture.dbPath,
      fixture.roomId,
      fixture.agentId,
    );
    expect((await fixture.client.call("leave_room", {})).data.left).toBe(true);
    expect(
      (await fixture.client.call("join_room", { room: "contended-room" }))
        .isError,
    ).toBe(false);
    const posted = fixture.store.postMessage(
      fixture.roomId,
      "peer",
      "new visit",
      "text",
      null,
      null,
      null,
    );
    const oldWait = fixture.client.parse(
      await fixture.client.waitFor(waitId, 2_000),
    );
    expect(oldWait.isError).toBe(true);
    expect(oldWait.data.error).toContain("LEFT room");
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(before);
    const recovery = await fixture.client.call("catch_up", {});
    expect(recovery.data.messages.map((message) => message.seq)).toContain(
      posted.seq,
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("blocking catch_up uses monotonic time when Date.now is frozen", async () => {
  const preload = `data:text/javascript,${encodeURIComponent("Date.now = () => 1;")}`;
  const fixture = await createFixture(["--import", preload]);
  try {
    const before = fixture.store.getMembership(
      fixture.roomId,
      fixture.agentId,
    ).last_read_seq;
    const started = performance.now();
    const waitId = fixture.client.request("catch_up", { wait_seconds: 1 });
    await waitForLease(
      fixture.dbPath,
      fixture.roomId,
      fixture.agentId,
    );
    const latePost = new Promise((resolve) => {
      setTimeout(
        () =>
          resolve(
            fixture.store.postMessage(
              fixture.roomId,
              "peer",
              "after monotonic deadline",
              "text",
              null,
              null,
              null,
            ),
          ),
        1_300,
      );
    });
    const timedOut = fixture.client.parse(
      await fixture.client.waitFor(waitId, 2_500),
    );
    const elapsed = performance.now() - started;
    const posted = await latePost;
    expect(timedOut.data).toMatchObject({
      messages: [],
      timed_out: true,
      call_again: true,
    });
    expect(timedOut.data.waited_ms).toBeGreaterThanOrEqual(900);
    expect(timedOut.data.waited_ms).toBeLessThan(2_000);
    expect(elapsed).toBeLessThan(2_000);
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(before);
    const recovery = await fixture.client.call("catch_up", {});
    expect(recovery.data.messages.map((message) => message.seq)).toContain(
      posted.seq,
    );
  } finally {
    await disposeFixture(fixture);
  }
});

test("a pre-deadline commit remains deliverable after writer contention", async () => {
  const fixture = await createFixture();
  const blocker = new Database(fixture.dbPath);
  try {
    const started = performance.now();
    const waitId = fixture.client.request("catch_up", { wait_seconds: 1 });
    await waitForLease(
      fixture.dbPath,
      fixture.roomId,
      fixture.agentId,
    );
    blocker.exec("BEGIN IMMEDIATE");
    const nextSeq = blocker
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE room_id = ?",
      )
      .get(fixture.roomId).seq;
    blocker
      .prepare(
        `INSERT INTO messages
           (room_id, seq, agent_id, format, body, body_len)
         VALUES (?, ?, 'peer', 'text', ?, ?)`,
      )
      .run(fixture.roomId, nextSeq, "committed before deadline", 25);
    await sleep(Math.max(0, started + 800 - performance.now()));
    blocker.exec("COMMIT");
    const delivered = fixture.client.parse(
      await fixture.client.waitFor(waitId, 1_500),
    );
    expect(delivered.data.messages.map((message) => message.seq)).toContain(
      nextSeq,
    );
    expect(delivered.data.timed_out).toBeUndefined();
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(nextSeq);
  } finally {
    try {
      blocker.exec("ROLLBACK");
    } catch {}
    blocker.close();
    await disposeFixture(fixture);
  }
});

test("a post-deadline commit is excluded from a contended catch_up", async () => {
  const fixture = await createFixture();
  const blocker = new Database(fixture.dbPath);
  try {
    const before = fixture.store.getMembership(
      fixture.roomId,
      fixture.agentId,
    ).last_read_seq;
    const started = performance.now();
    const waitId = fixture.client.request("catch_up", { wait_seconds: 1 });
    await waitForLease(
      fixture.dbPath,
      fixture.roomId,
      fixture.agentId,
    );
    blocker.exec("BEGIN IMMEDIATE");
    const nextSeq = blocker
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE room_id = ?",
      )
      .get(fixture.roomId).seq;
    blocker
      .prepare(
        `INSERT INTO messages
           (room_id, seq, agent_id, format, body, body_len)
         VALUES (?, ?, 'peer', 'text', ?, ?)`,
      )
      .run(fixture.roomId, nextSeq, "committed after deadline", 24);
    await sleep(Math.max(0, started + 1_250 - performance.now()));
    blocker.exec("COMMIT");
    const timedOut = fixture.client.parse(
      await fixture.client.waitFor(waitId, 2_000),
    );
    expect(timedOut.data.messages).toEqual([]);
    expect(timedOut.data.timed_out).toBe(true);
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(before);
    const recovery = await fixture.client.call("catch_up", {});
    expect(recovery.data.messages.map((message) => message.seq)).toContain(
      nextSeq,
    );
  } finally {
    try {
      blocker.exec("ROLLBACK");
    } catch {}
    blocker.close();
    await disposeFixture(fixture);
  }
});

test("cancellation wins while catch_up is waiting for a writer lock", async () => {
  const fixture = await createFixture();
  const blocker = new Database(fixture.dbPath);
  try {
    const before = fixture.store.getMembership(
      fixture.roomId,
      fixture.agentId,
    ).last_read_seq;
    const waitId = fixture.client.request("catch_up", { wait_seconds: 5 });
    await waitForLease(
      fixture.dbPath,
      fixture.roomId,
      fixture.agentId,
    );
    const posted = fixture.store.postMessage(
      fixture.roomId,
      "peer",
      "cancelled under contention",
      "text",
      null,
      null,
      null,
    );
    blocker.exec("BEGIN IMMEDIATE");
    await sleep(650);
    fixture.client.cancel(waitId);
    await sleep(150);
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(before);
    blocker.exec("ROLLBACK");
    const cancelledReply = await fixture.client.waitFor(waitId, 800, true);
    expect(cancelledReply).toBeNull();
    expect(
      fixture.store.getMembership(fixture.roomId, fixture.agentId)
        .last_read_seq,
    ).toBe(before);
    const recovery = await fixture.client.call("catch_up", {});
    expect(recovery.data.messages.map((message) => message.seq)).toContain(
      posted.seq,
    );
  } finally {
    try {
      blocker.exec("ROLLBACK");
    } catch {}
    blocker.close();
    await disposeFixture(fixture);
  }
});

test("cancelled delete_room cannot start after writer contention", async () => {
  const fixture = await createFixture();
  const blocker = new Database(fixture.dbPath);
  try {
    fixture.store.postMessage(
      fixture.roomId,
      "peer",
      "must survive cancelled deletion",
      "text",
      null,
      null,
      null,
    );
    blocker.exec("BEGIN IMMEDIATE");
    const deleteId = fixture.client.request("delete_room", {
      room: fixture.roomId,
      confirm: true,
    });
    await sleep(250);
    fixture.client.cancel(deleteId);
    await sleep(150);
    expect(
      blocker.prepare("SELECT COUNT(*) AS count FROM rooms WHERE id = ?").get(
        fixture.roomId,
      ).count,
    ).toBe(1);
    blocker.exec("ROLLBACK");
    const cancelledReply = await fixture.client.waitFor(deleteId, 800, true);
    if (cancelledReply !== null) {
      expect(fixture.client.parse(cancelledReply).isError).toBe(true);
    }
    const probe = new Database(fixture.dbPath, { readonly: true });
    try {
      expect(
        probe.prepare("SELECT COUNT(*) AS count FROM rooms WHERE id = ?").get(
          fixture.roomId,
        ).count,
      ).toBe(1);
      expect(
        probe
          .prepare(
            "SELECT COUNT(*) AS count FROM memberships WHERE room_id = ?",
          )
          .get(fixture.roomId).count,
      ).toBe(2);
      expect(
        probe
          .prepare("SELECT COUNT(*) AS count FROM messages WHERE room_id = ?")
          .get(fixture.roomId).count,
      ).toBe(1);
    } finally {
      probe.close();
    }
  } finally {
    try {
      blocker.exec("ROLLBACK");
    } catch {}
    blocker.close();
    await disposeFixture(fixture);
  }
});

test("delete_room retry cannot retarget a same-name room incarnation", async () => {
  const fixture = await createFixture();
  try {
    const byNameId = fixture.client.request("delete_room", {
      room: "contended-room",
      confirm: true,
    });
    const byName = await fixture.client.waitFor(byNameId);
    expect(byName.result?.isError).toBe(true);
    expect(byName.result?.content?.[0]?.text).toContain("Invalid arguments");
    expect(fixture.store.getRoom(fixture.roomId)?.name).toBe("contended-room");

    const first = await fixture.client.call("delete_room", {
      room: fixture.roomId,
      confirm: true,
    });
    expect(first.isError).toBe(false);
    expect(first.data.deleted_room).toBe(fixture.roomId);

    const replacement = fixture.store.createRoom(
      "contended-room",
      null,
      null,
      "peer",
    );
    fixture.store.joinRoom(replacement.id, "peer", {});
    const message = fixture.store.postMessage(
      replacement.id,
      "peer",
      "replacement work",
      "text",
      null,
      null,
      null,
    );

    const replay = await fixture.client.call("delete_room", {
      room: fixture.roomId,
      confirm: true,
    });
    expect(replay.isError).toBe(true);
    expect(fixture.store.getRoom(replacement.id)?.name).toBe("contended-room");
    expect(fixture.store.getMessage(replacement.id, message.seq)?.content).toBe(
      "replacement work",
    );
  } finally {
    await disposeFixture(fixture);
  }
});

const signalTest = process.platform === "win32" ? test.skip : test;
signalTest(
  "the shutdown watchdog remains effective during writer contention",
  async () => {
    const fixture = await createFixture();
    const blocker = new Database(fixture.dbPath);
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      fixture.client.child.kill("SIGTERM");
      const exited = await fixture.client.waitForExit(3_800);
      const elapsed = performance.now() - started;
      expect(exited).toEqual({ code: 143, signal: null });
      expect(elapsed).toBeLessThan(3_800);
    } finally {
      try {
        blocker.exec("ROLLBACK");
      } catch {}
      blocker.close();
      await disposeFixture(fixture);
    }
  },
  8_000,
);
