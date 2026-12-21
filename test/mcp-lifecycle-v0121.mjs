// Focused MCP lifecycle/order regressions. One server process only; every wait
// and child has a hard deadline, and the suite runner owns the process group.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

import { expect, test } from "vitest";

const stopModes = ["EOF", ...(process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"])];
test.each(stopModes)("MCP lifecycle preserves data through %s", async (mode) => {
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, condition, detail) {
  console.log(
    `${condition ? "PASS" : "FAIL"}  ${name}${condition ? "" : "  >> " + JSON.stringify(detail)}`,
  );
  if (!condition) failures++;
}

function startMcp(dbPath) {
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], {
    env: { ...process.env, AGENT_CHAT_DB: dbPath },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const replies = new Map();
  const waiters = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined) continue;
      const waiter = waiters.get(message.id);
      if (waiter) {
        waiters.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        replies.set(message.id, message);
      }
    }
  });
  const waitFor = (id, timeoutMs = 5_000) => {
    if (replies.has(id)) {
      const reply = replies.get(id);
      replies.delete(id);
      return Promise.resolve(reply);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP reply ${id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.set(id, { resolve, timer });
    });
  };
  const sendBatch = (messages) => {
    child.stdin.write(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  };
  let catchUpSequence = 0;
  let pendingCatchUpAck;
  const catchUpRequests = new Map();
  const tool = (id, name, args) => {
    let callArgs = args;
    if (name === "catch_up") {
      const acknowledged = pendingCatchUpAck;
      callArgs = {
        ...args,
        operation_id: `lifecycle-catch-${++catchUpSequence}`,
        ...(acknowledged === undefined
          ? {}
          : { ack_operation_id: acknowledged }),
      };
      catchUpRequests.set(id, { acknowledged });
    }
    return {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: callArgs },
    };
  };
  const data = (reply) => {
    const text = reply.result?.content?.[0]?.text;
    const parsed = text ? JSON.parse(text) : null;
    const catchUpRequest = catchUpRequests.get(reply.id);
    catchUpRequests.delete(reply.id);
    if (catchUpRequest && reply.result?.isError !== true && !reply.error) {
      if (parsed?.ack_required === true) {
        pendingCatchUpAck = parsed.operation_id;
      } else if (pendingCatchUpAck === catchUpRequest.acknowledged) {
        pendingCatchUpAck = undefined;
      }
    }
    return parsed;
  };
  const waitForExit = (timeoutMs = 3_000) =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null) return resolve(child.exitCode);
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`MCP child did not exit within ${timeoutMs}ms`));
      }, timeoutMs);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  return { child, data, sendBatch, tool, waitFor, waitForExit };
}

const dir = mkdtempSync(join(tmpdir(), "aichat-mcp-life-"));
const DB = join(dir, "chat.db");
let store;
let client;
try {
  store = new ChatStore(DB);
  const roomA = mkRoom(store, "order-a", null, null).id;
  const roomB = mkRoom(store, "order-b", null, null).id;
  mkAgent(store, "peer");
  store.joinRoom(roomA, "peer", {});
  store.joinRoom(roomB, "peer", {});

  client = startMcp(DB);
  client.sendBatch([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "lifecycle-test", version: "1" },
      },
    },
  ]);
  await client.waitFor(1);
  client.sendBatch([{ jsonrpc: "2.0", method: "notifications/initialized" }]);

  // Bind the persona before the pipelining cases: join_room requires one, and
  // this file is about REQUEST ORDER, not identity, so identification is setup.
  client.sendBatch([
    client.tool(9, "identify_persona", {
      brand: "lifecycle",
      model: "ordered-client",
      version: "1.0",
    }),
  ]);
  const orderedId = client.data(await client.waitFor(9)).agent_id;

  // One write is important: both requests reach the SDK in one input chunk.
  client.sendBatch([
    client.tool(10, "join_room", { room: "order-a" }),
    client.tool(11, "whoami", {}),
  ]);
  const [joinedReply, whoReply] = await Promise.all([
    client.waitFor(10),
    client.waitFor(11),
  ]);
  const joined = client.data(joinedReply);
  const who = client.data(whoReply);
  check(
    "pipelined whoami observes the earlier join",
    joined?.room_id === roomA && who?.joined === true &&
      who?.agent_id === orderedId && who?.room_id === roomA,
    { joined, who },
  );

  // A validation failure must release its FIFO ticket.
  client.sendBatch([
    client.tool(12, "whoami", { unknown_key: true }),
    client.tool(13, "whoami", {}),
  ]);
  const [invalid, afterInvalid] = await Promise.all([
    client.waitFor(12),
    client.waitFor(13),
  ]);
  check(
    "invalid pipelined request cannot deadlock the next request",
    invalid.result?.isError === true && client.data(afterInvalid)?.room_id === roomA,
    { invalid: invalid.result, after: client.data(afterInvalid) },
  );

  // An invalid middle request still owns a place in the wire-order chain. Its
  // early error must not let the following valid call overtake the join ahead
  // of it. Cover both SDK paths that bypass the registered tool callback.
  client.sendBatch([
    client.tool(14, "join_room", { room: "order-b" }),
    client.tool(15, "missing_tool", {}),
    client.tool(16, "whoami", {}),
  ]);
  const [joinedAfterUnknown, unknown, afterUnknown] = await Promise.all([
    client.waitFor(14),
    client.waitFor(15),
    client.waitFor(16),
  ]);
  check(
    "an unknown middle tool cannot route the following call before an earlier join",
    client.data(joinedAfterUnknown)?.room_id === roomB &&
      unknown.result?.isError === true &&
      client.data(afterUnknown)?.room_id === roomB,
    {
      joined: client.data(joinedAfterUnknown),
      unknown: unknown.result,
      after: client.data(afterUnknown),
    },
  );

  client.sendBatch([
    client.tool(17, "join_room", { room: "order-a" }),
    client.tool(18, "whoami", { unknown_key: true }),
    client.tool(19, "whoami", {}),
  ]);
  const [joinedAfterInvalid, invalidMiddle, afterInvalidMiddle] = await Promise.all([
    client.waitFor(17),
    client.waitFor(18),
    client.waitFor(19),
  ]);
  check(
    "a schema-invalid middle call cannot route the following call before an earlier join",
    client.data(joinedAfterInvalid)?.room_id === roomA &&
      invalidMiddle.result?.isError === true &&
      client.data(afterInvalidMiddle)?.room_id === roomA,
    {
      joined: client.data(joinedAfterInvalid),
      invalid: invalidMiddle.result,
      after: client.data(afterInvalidMiddle),
    },
  );

  client.sendBatch([client.tool(101, "post_message", { content: "oversized recipients", to: Array(101).fill(null) })]);
  client.child.stdin.write('{"jsonrpc":"2.0","id":102,"method":"tools/call","params":{"name":"post_message","arguments":{"content":{"measurement":1e400}}}}\n');
  client.child.stdin.write('{"jsonrpc":"2.0","id":104,"method":"tools/call","params":{"name":"post_message","arguments":{"content":{"nested":[12345678901234567890]}}}}\n');
  client.sendBatch([client.tool(105, "post_message", { content: [-9007199254740992] })]);
  const precise = { measurement: 12.5, absent: null, max: Number.MAX_SAFE_INTEGER, order: "12345678901234567890" };
  client.sendBatch([client.tool(103, "post_message", { content: precise })]);
  const [oversized, overflowed, valid] = await Promise.all([101, 102, 103].map((id) => client.waitFor(id)));
  expect(oversized.result?.isError).toBe(true);
  expect(oversized.result?.content?.[0]?.text).toContain("at most 100 ids");
  expect(overflowed.result?.isError).toBe(true);
  expect(overflowed.result?.content?.[0]?.text).toContain("number must be finite");
  for (const id of [104, 105]) {
    const rejected = await client.waitFor(id);
    expect(rejected.result?.isError).toBe(true);
    expect(rejected.result?.content?.[0]?.text).toMatch(/integer.*string/i);
  }
  const stored = store.readHistory(roomA, 10).messages;
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ seq: client.data(valid).seq, content: precise });

  // FIFO covers only the synchronous state-capture prefix: a long wait must
  // not serialize the later join, and it must remain bound to room A.
  const joinStarted = Date.now();
  client.sendBatch([
    client.tool(20, "catch_up", { wait_seconds: 3 }),
    client.tool(21, "join_room", { room: "order-b" }),
  ]);
  const moved = client.data(await client.waitFor(21, 1_500));
  const joinElapsed = Date.now() - joinStarted;
  store.postMessage(roomA, "peer", "wake-a", "text", null, null, null);
  const waited = client.data(await client.waitFor(20, 3_500));
  check(
    "state FIFO does not serialize a blocking wait",
    joinElapsed < 1_500 && moved?.room_id === roomB,
    { joinElapsed, moved },
  );
  check(
    "blocking wait stays captured on its pre-join room",
    waited?.room_id === roomA && waited?.messages?.[0]?.content === "wake-a",
    waited,
  );

  // Start another empty wait, prove its lease exists, then close stdin. EOF
  // must abort/drain the request and remove its lease. Post only after the
  // observed exit: stdin.end() alone has no cross-process happens-before edge,
  // so an immediate post would make scheduler timing masquerade as a bug.
  client.sendBatch([client.tool(30, "catch_up", { wait_seconds: 5 })]);
  let leases = 0;
  const leaseDeadline = Date.now() + 2_000;
  while (Date.now() < leaseDeadline) {
    const raw = new Database(DB, { readonly: true });
    leases = raw.prepare("SELECT COUNT(*) AS c FROM wait_leases").get().c;
    raw.close();
    if (leases > 0) break;
    await sleep(20);
  }
  const markerBefore = store.getMembership(roomB, orderedId).last_read_seq;
  store.claimResource(roomB, "eof-claim", orderedId, 600, "shutdown cleanup");
  const exited = client.waitForExit(5_000);
  if (mode === "EOF") client.child.stdin.end();
  else client.child.kill(mode);
  const exitCode = await exited;
  const expectedExitCode = { EOF: 0, SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[mode];
  const raw = new Database(DB, { readonly: true });
  const leasesAfter = raw.prepare("SELECT COUNT(*) AS c FROM wait_leases").get().c;
  const retiredAfter = raw
    .prepare(
      `SELECT a.connection_id, a.retired_at, m.left_at,
              (SELECT COUNT(*) FROM claims c WHERE c.agent_id = a.id) AS claims
         FROM agents a
         JOIN memberships m ON m.agent_id = a.id AND m.room_id = ?
        WHERE a.id = ?`,
    )
    .get(roomB, orderedId);
  raw.close();
  const markerAfter = store.getMembership(roomB, orderedId).last_read_seq;
  const peerPost = store.postMessage(
    roomB,
    "peer",
    "after-eof",
    "text",
    null,
    null,
    null,
  );
  check(`${mode} test established an active wait lease`, leases > 0, leases);
  check(
    `${mode} aborts waits, removes leases, and preserves the unread peer post`,
    exitCode === expectedExitCode && leasesAfter === 0 && markerAfter === markerBefore &&
      markerAfter < peerPost.seq,
    { exitCode, leasesAfter, markerBefore, markerAfter, peerSeq: peerPost.seq },
  );
  check(
    `${mode} retires the exact identity, leaves its membership, and clears claims`,
    retiredAfter?.connection_id === null &&
      retiredAfter?.retired_at !== null &&
      retiredAfter?.left_at !== null &&
      retiredAfter?.claims === 0,
    retiredAfter,
  );
} catch (error) {
  check("MCP lifecycle harness completed", false, String(error));
} finally {
  if (client?.child.exitCode === null) client.child.kill("SIGKILL");
  try {
    store?.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`);

expect(failures).toBe(0);
});
