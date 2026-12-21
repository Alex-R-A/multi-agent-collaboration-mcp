import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { BoundedLineTransform } from "../dist/bounded-lines.js";
import { ChatStore } from "../dist/db.js";
import { NUDGE_PREFIX } from "../dist/terminal-nudge.js";
import { windowsJobLaunch } from "../scripts/windows-job.mjs";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";
import { afterEach, expect, test, vi } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "scripts", "codex-dispatcher-poc.mjs"), "utf8");
const DEFAULT_DISPATCHER_PERSONA = {
  brand: "openai",
  model: "gpt-5.6-luna",
  version: "5.6",
};

function sourceBetween(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`dispatcher source markers not found: ${start}`);
  return source.slice(from, to);
}

const Dispatcher = Function("NUDGE_PREFIX",
  `"use strict";
${sourceBetween("function deliveryPrompt(roomId)", "async function waitFor(")}
return Dispatcher;`,
)(NUDGE_PREFIX);
const CodexWorker = Function(
  `"use strict";\n${sourceBetween("class CodexWorker", "function deliveryPrompt(roomId)")}\nreturn CodexWorker;`,
)();
const windowsCodexTarget = Function(
  "existsSync", "win32", "process",
  `"use strict";\n${sourceBetween("function windowsCodexTarget", "class AppServerClient")}\nreturn windowsCodexTarget;`,
)(existsSync, win32, process);
const makeClient = (
  child,
  spawnChild = () => child,
  platform = process.platform,
  launchWindows = windowsJobLaunch,
  resolveWindowsCodex = windowsCodexTarget,
) => Function(
  "spawn", "BoundedLineTransform", "process", "windowsJobLaunch", "windowsCodexTarget",
  `"use strict";\n${sourceBetween("class AppServerClient", "class CodexWorker")}\nreturn AppServerClient;`,
)(spawnChild, BoundedLineTransform, new Proxy(process, {
  get: (target, key) => key === "platform" ? platform : Reflect.get(target, key),
}), launchWindows, resolveWindowsCodex);
const bootstrapWorker = Function(
  "fail",
  `"use strict";\n${sourceBetween("async function bootstrapWorker", "function makeSender")}\nreturn bootstrapWorker;`,
)((message) => { throw new Error(message); });
const findAcknowledgement = Function(
  `"use strict";\n${sourceBetween("function findAcknowledgement", "async function runSelfTest")}\nreturn findAcknowledgement;`,
)();

function bootstrapReply(text) {
  return {
    async startTurn() { return "bootstrap"; },
    async waitForTurn() { return { status: "completed" }; },
    bootstrapTextForTurn() { return text; },
  };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal) => {
    child.signalCode = signal;
    child.emit("exit", null, signal);
  };
  return child;
}

function setupWorkerStore(otherRecipients = 0) {
  const store = new ChatStore(":memory:");
  const room = mkRoom(store, `dispatcher-${otherRecipients}`).id;
  const sender = mkAgent(store, "sender");
  store.joinRoom(room, sender, {});
  for (let i = 0; i < otherRecipients; i++) {
    const recipient = `a${String(i).padStart(3, "0")}`;
    mkAgent(store, recipient);
    store.joinRoom(room, recipient, {});
    store.postMessage(room, sender, "other work", "text", [recipient], null, null);
  }
  const workerId = mkAgent(store, "z-worker");
  store.joinRoom(room, workerId, {});
  store.postMessage(room, sender, "target work", "text", [workerId], null, null);
  return { store, room, workerId };
}

function makeWorker() {
  return {
    activeTurnId: null,
    completedTurns: new Map(),
    starts: [],
    async startTurn(prompt) {
      const turnId = `turn-${this.starts.length + 1}`;
      this.starts.push({ prompt, turnId });
      this.activeTurnId = turnId;
      return turnId;
    },
    async steer() {
      return this.activeTurnId;
    },
  };
}

function makePendingStore(readPending) {
  const knownRoomIds = new Set();
  const rows = () => {
    const pending = readPending();
    for (const entry of pending) knownRoomIds.add(entry.room_id);
    return pending;
  };
  return {
    pendingDirectedRoomPage(limit, afterRoomId, agentId) {
      const pending = rows();
      const candidates = [...knownRoomIds]
        .filter((roomId) => afterRoomId === undefined || roomId > afterRoomId)
        .sort((a, b) => a - b);
      const scanned = candidates.slice(0, limit);
      const selected = new Set(scanned);
      return {
        pending: pending.filter((entry) => selected.has(entry.room_id)),
        scanned_room_ids: scanned,
        ...(candidates.length > limit
          ? { next_after_room_id: scanned[scanned.length - 1] }
          : {}),
        agentId,
      };
    },
    pendingDirectedForRooms(_agentId, roomIds) {
      const selected = new Set(roomIds);
      return rows().filter((entry) => selected.has(entry.room_id));
    },
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

test("dispatcher selects its worker before paging", async () => {
  const { store, workerId } = setupWorkerStore(100);
  const worker = makeWorker();
  const dispatcher = new Dispatcher({ store, worker, agentId: workerId, intervalMs: 1_000, retainDiagnostics: true });
  const pendingPage = vi.spyOn(store, "pendingDirectedRoomPage");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);

  try {
    expect(store.pendingDirected(100).pending.some((row) => row.agent_id === workerId)).toBe(false);
    await dispatcher.tick();
    expect(pendingPage).toHaveBeenCalledWith(100, undefined, workerId);
    expect(worker.starts).toHaveLength(1);
    expect(dispatcher.dispatches[0]?.key).toMatch(/:\d+$/);
  } finally {
    store.close();
  }
});

test("dispatcher retries one failed delivery and then reports terminal failure", async () => {
  const { store, room, workerId } = setupWorkerStore();
  const worker = makeWorker();
  const dispatcher = new Dispatcher({ store, worker, agentId: workerId, intervalMs: 1_000 });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  try {
    await dispatcher.tick();
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(1);

    worker.completedTurns.set("turn-1", { id: "turn-1", status: "failed" });
    worker.activeTurnId = null;
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);

    worker.completedTurns.set("turn-2", { id: "turn-2", status: "failed" });
    worker.activeTurnId = null;
    await dispatcher.tick();
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);
    expect(errors.mock.calls.flat().join(" ")).toContain("Delivery failed");

    store.catchUp(room, workerId, 50, undefined, 100_000);
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("completed turns that leave work unread are retried and reported", async () => {
  const { store, room, workerId } = setupWorkerStore();
  const worker = makeWorker();
  const dispatcher = new Dispatcher({ store, worker, agentId: workerId, intervalMs: 1_000 });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await dispatcher.tick();
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(1);
    worker.completedTurns.set("turn-1", { id: "turn-1", status: "completed" });
    worker.activeTurnId = null;
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);
    worker.completedTurns.set("turn-2", { id: "turn-2", status: "completed" });
    worker.activeTurnId = null;
    await dispatcher.tick();
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);
    expect(errors.mock.calls.flat().join(" ")).toContain("Delivery failed");
    store.catchUp(room, workerId, 50, undefined, 100_000);
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("consumed work is not redelivered when its turn completes", async () => {
  const { store, room, workerId } = setupWorkerStore();
  const worker = makeWorker();
  const dispatcher = new Dispatcher({ store, worker, agentId: workerId, intervalMs: 1_000 });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await dispatcher.tick();
    store.catchUp(room, workerId, 50, undefined, 100_000);
    worker.completedTurns.set("turn-1", { id: "turn-1", status: "completed" });
    worker.activeTurnId = null;
    await dispatcher.tick();
    expect(worker.starts).toHaveLength(1);
    expect(dispatcher.deliveries.size).toBe(0);
  } finally {
    store.close();
  }
});

test("dispatcher follows every bounded target page using the target filter", async () => {
  const calls = [];
  const unread = new Set([1, 2]);
  const entry = (roomId) => ({
    room_id: roomId,
    room_name: roomId === 1 ? "one" : "two",
    oldest_seq: 1,
  });
  const store = {
    pendingDirectedRoomPage(limit, afterRoomId, agentId) {
      calls.push({ limit, afterRoomId, agentId });
      const roomId = afterRoomId === undefined ? 1 : 2;
      return {
        pending: unread.has(roomId) ? [entry(roomId)] : [],
        scanned_room_ids: [roomId],
        ...(roomId === 1 ? { next_after_room_id: 1 } : {}),
      };
    },
    pendingDirectedForRooms(_agentId, roomIds) {
      return roomIds.filter((roomId) => unread.has(roomId)).map(entry);
    },
  };
  const worker = makeWorker();
  const dispatcher = new Dispatcher({ store, worker, agentId: "target", intervalMs: 1_000, retainDiagnostics: true });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await dispatcher.tick();
  unread.delete(1);
  worker.completedTurns.set("turn-1", { id: "turn-1", status: "completed" });
  worker.activeTurnId = null;
  await dispatcher.tick();
  await dispatcher.tick();
  expect(calls).toEqual([
    { limit: 100, afterRoomId: undefined, agentId: "target" },
    { limit: 100, afterRoomId: 1, agentId: "target" },
  ]);
  expect(dispatcher.dispatches.map((entry) => entry.key)).toEqual(["1:1", "2:1"]);
});

test("store scans one fixed membership page without recounting other rooms", () => {
  const store = new ChatStore(":memory:");
  const sender = mkAgent(store, "page-sender");
  const target = mkAgent(store, "page-target");
  const roomIds = [];
  try {
    for (let i = 0; i < 205; i++) {
      const room = mkRoom(store, `page-${String(i).padStart(3, "0")}`);
      roomIds.push(room.id);
      store.joinRoom(room.id, sender, {});
      store.joinRoom(room.id, target, {});
      store.postMessage(room.id, sender, "work", "text", [target], null, null);
    }

    const first = store.pendingDirectedRoomPage(100, undefined, target);
    const second = store.pendingDirectedRoomPage(100, first.next_after_room_id, target);
    const third = store.pendingDirectedRoomPage(100, second.next_after_room_id, target);
    expect(first.scanned_room_ids).toEqual(roomIds.slice(0, 100));
    expect(second.scanned_room_ids).toEqual(roomIds.slice(100, 200));
    expect(third.scanned_room_ids).toEqual(roomIds.slice(200));
    expect(first.pending).toHaveLength(100);
    expect(second.pending).toHaveLength(100);
    expect(third.pending).toHaveLength(5);
    expect(first.next_after_room_id).toBe(roomIds[99]);
    expect(second.next_after_room_id).toBe(roomIds[199]);
    expect(third.next_after_room_id).toBeUndefined();
    expect(store.pendingDirectedForRooms(target, [roomIds[150]])).toEqual([
      expect.objectContaining({ room_id: roomIds[150], agent_id: target }),
    ]);
  } finally {
    store.close();
  }
});

test("exhausted items stay suppressed across pages and delivery prompts identify automation", async () => {
  const entries = Array.from({ length: 1001 }, (_, i) => ({ room_id: i + 1, oldest_seq: 1 }));
  const store = makePendingStore(() => entries);
  const worker = makeWorker();
  const sent = [];
  worker.steer = async prompt => { sent.push(prompt); return worker.activeTurnId; };
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const dispatcher = new Dispatcher({ store, worker, agentId: "target" });
  const ticks = async count => {
    for (let i = 0; i < count; i++) {
      await dispatcher.tick();
      if (worker.activeTurnId) worker.completedTurns.set(worker.activeTurnId, { status: "completed" });
      worker.activeTurnId = null;
    }
  };
  await ticks(70);
  const prompts = [...sent, ...worker.starts.map(x => x.prompt)];
  expect(worker.starts.length).toBeGreaterThan(0);
  expect(sent.length).toBeGreaterThan(0);
  expect(prompts.every(p => p.startsWith("[Agent Chat MCP automation] Not from the user. "))).toBe(true);
  expect(new Set(prompts).size).toBe(1000);
  expect(prompts.length).toBe(2000);
  expect(dispatcher.terminalDeliveries.size).toBe(1000);
  expect(errors.mock.calls.filter(([line]) => line.includes("retry capacity"))).toHaveLength(1);
  entries.shift();
  await ticks(30);
  expect(worker.starts.at(-1).prompt).toContain("room 1001.");
  expect(worker.starts.length + sent.length).toBe(2002);
});

test("dispatcher bounds retry state and eventually rotates through every room", async () => {
  const roomIds = Array.from({ length: 250 }, (_, index) => index + 1);
  const unread = new Set(roomIds.filter((roomId) => roomId !== 50));
  const pageCalls = [];
  const attempted = [];
  const entry = (roomId) => ({
    room_id: roomId,
    room_name: `room-${roomId}`,
    oldest_seq: 1,
  });
  const store = {
    pendingDirectedRoomPage(limit, afterRoomId, agentId) {
      pageCalls.push({ limit, afterRoomId, agentId });
      const candidates = roomIds.filter(
        (roomId) => afterRoomId === undefined || roomId > afterRoomId,
      );
      const scanned = candidates.slice(0, limit);
      return {
        pending: scanned.filter((roomId) => unread.has(roomId)).map(entry),
        scanned_room_ids: scanned,
        ...(candidates.length > limit
          ? { next_after_room_id: scanned[scanned.length - 1] }
          : {}),
      };
    },
    pendingDirectedForRooms(_agentId, selected) {
      return selected.filter((roomId) => unread.has(roomId)).map(entry);
    },
  };
  let nextTurn = 0;
  const worker = {
    activeTurnId: null,
    completedTurns: new Map(),
    async startTurn(prompt) {
      this.activeTurnId = `turn-${++nextTurn}`;
      this.record(prompt);
      return this.activeTurnId;
    },
    async steer(prompt) {
      this.record(prompt);
      return this.activeTurnId;
    },
    record(prompt) {
      const roomId = Number(prompt.match(/room (\d+)/)?.[1]);
      attempted.push({ roomId, pageCalls: pageCalls.length });
      unread.delete(roomId);
    },
  };
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const dispatcher = new Dispatcher({ store, worker, agentId: "target", intervalMs: 1_000 });
  const retained = [];
  await dispatcher.tick();
  retained.push(dispatcher.deliveries.size);
  await dispatcher.tick();
  retained.push(dispatcher.deliveries.size);
  expect(pageCalls).toHaveLength(1);
  expect(dispatcher.deliveries.size).toBe(99);
  worker.completedTurns.set(worker.activeTurnId, {
    id: worker.activeTurnId,
    status: "completed",
  });
  worker.activeTurnId = null;
  await dispatcher.tick();
  retained.push(dispatcher.deliveries.size);
  unread.add(50);
  for (let page = 0; page < 2; page++) {
    await dispatcher.tick();
    retained.push(dispatcher.deliveries.size);
    worker.completedTurns.set(worker.activeTurnId, {
      id: worker.activeTurnId,
      status: "completed",
    });
    worker.activeTurnId = null;
    await dispatcher.tick();
    retained.push(dispatcher.deliveries.size);
  }
  await dispatcher.tick();
  retained.push(dispatcher.deliveries.size);

  expect(attempted[0].pageCalls).toBe(1);
  expect(pageCalls.map(({ afterRoomId }) => afterRoomId)).toEqual([
    undefined,
    100,
    200,
    undefined,
  ]);
  expect(Math.max(...retained)).toBeLessThanOrEqual(100);
  expect(attempted.map(({ roomId }) => roomId)).toHaveLength(250);
  expect(new Set(attempted.map(({ roomId }) => roomId)).size).toBe(250);
  expect(attempted.at(-1).roomId).toBe(50);
});

test("dispatcher sends one notice for a duplicated room snapshot", async () => {
  const rows = [
    { room_id: 1, room_name: "line\nfeed", oldest_seq: 2 },
    { room_id: 1, room_name: "line\nfeed", oldest_seq: 4 },
  ];
  const store = makePendingStore(() => rows);
  const worker = makeWorker();
  const log = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const dispatcher = new Dispatcher({ store, worker, agentId: "target", retainDiagnostics: true });
  await dispatcher.tick();
  expect(dispatcher.dispatches.map(({ key }) => key)).toEqual(["1:4"]);
  expect(log.mock.calls[0][0]).toContain('room="line\\nfeed"');
  expect(log.mock.calls[0][0].split("\n")).toHaveLength(2);
});

test("a rejected room uses its retry budget without blocking another room", async () => {
  const pending = [
    { room_id: 1, room_name: "first", oldest_seq: 1 },
    { room_id: 2, room_name: "second", oldest_seq: 1 },
  ];
  const starts = [];
  const worker = {
    activeTurnId: null, completedTurns: new Map(),
    async startTurn(prompt) {
      const room = Number(prompt.match(/room (\d+)/)?.[1]);
      starts.push(room);
      if (room === 1) throw Object.assign(new Error("declined"), { rpcRejected: true });
      return "accepted";
    },
  };
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const errors = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const dispatcher = new Dispatcher({ store: makePendingStore(() => pending), worker, agentId: "target" });
  await dispatcher.tick();
  await dispatcher.tick();
  await dispatcher.tick();
  expect(starts).toEqual([1, 2, 1]);
  expect(errors.mock.calls.flat().join(" ")).toContain("retry limit reached");
});

test("completion before start response leaves the worker idle for directed work", async () => {
  let resolveStart;
  const methods = [];
  const client = {
    onNotification: () => () => {},
    request(method) {
      methods.push(method);
      if (methods.length === 1) return new Promise((resolve) => { resolveStart = resolve; });
      return Promise.resolve({ turn: { id: "second" } });
    },
  };
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  worker.threadId = "thread";
  const firstStart = worker.startTurn("initial task");
  worker.onNotification({ method: "turn/started", params: { turn: { id: "first" } } });
  worker.onNotification({ method: "turn/completed", params: { turn: { id: "first", status: "completed" } } });
  let pending = false;
  const store = makePendingStore(() => pending
    ? [{ room_id: 1, room_name: "one", oldest_seq: 1 }]
    : []);
  const dispatcher = new Dispatcher({ store, worker, agentId: "target", intervalMs: 1_000 });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  await dispatcher.tick();
  expect(worker.completedTurns.has("first")).toBe(true);
  resolveStart({ turn: { id: "first" } });
  await firstStart;
  expect(worker.activeTurnId).toBeNull();
  await dispatcher.tick();
  expect(worker.completedTurns.size).toBe(0);
  pending = true;
  await dispatcher.tick();
  expect(methods).toEqual(["turn/start", "turn/start"]);
  worker.close();
});

test("normal dispatcher releases completed turn data over repeated deliveries", async () => {
  const client = { onNotification: () => () => {}, request: async () => ({ turn: { id: `t${++client.n}` } }), n: 0 };
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  worker.threadId = "thread";
  worker.onNotification({ method: "item/completed", params: { turnId: "bootstrap", item: { type: "agentMessage", text: "bootstrap output" } } });
  expect(worker.textForTurn("bootstrap")).toBe("bootstrap output");
  worker.finishBootstrap();
  let pending = true;
  const store = makePendingStore(() => pending
    ? [{ room_id: 1, room_name: "one", oldest_seq: client.n + 1 }]
    : []);
  const dispatcher = new Dispatcher({ store, worker, agentId: "target", intervalMs: 1_000 });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  for (let i = 0; i < 100; i++) {
    pending = true;
    await dispatcher.tick();
    const id = `t${i + 1}`;
    worker.onNotification({ method: "item/completed", params: { turnId: id, item: { type: "agentMessage", text: "retained payload" } } });
    worker.onNotification({ method: "item/completed", params: { turnId: id, item: { type: "commandExecution" } } });
    worker.onNotification({ method: "turn/completed", params: { turn: { id, status: "completed" } } });
    pending = false;
    await dispatcher.tick();
  }
  expect(worker.agentMessages.size).toBe(0);
  expect(worker.commandExecutions.size).toBe(0);
  expect(worker.completedTurns.size).toBe(0);
  expect(dispatcher.dispatches).toHaveLength(0);
  worker.close();
});

test("bootstrap identity uses the final answer and a last-message legacy fallback", () => {
  const client = { onNotification: () => () => {} };
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  worker.onNotification({
    method: "item/completed",
    params: {
      turnId: "phased",
      item: { type: "agentMessage", phase: "commentary", text: "AGENT_CHAT_PERSONA=wrong" },
    },
  });
  worker.onNotification({
    method: "item/completed",
    params: {
      turnId: "phased",
      item: { type: "agentMessage", phase: "final_answer", text: "AGENT_CHAT_PERSONA=right" },
    },
  });
  worker.onNotification({
    method: "item/completed",
    params: { turnId: "legacy", item: { type: "agentMessage", text: "AGENT_CHAT_PERSONA=old" } },
  });
  worker.onNotification({
    method: "item/completed",
    params: { turnId: "legacy", item: { type: "agentMessage", text: "AGENT_CHAT_PERSONA=current" } },
  });

  expect(worker.bootstrapTextForTurn("phased")).toBe("AGENT_CHAT_PERSONA=right");
  expect(worker.bootstrapTextForTurn("legacy")).toBe("AGENT_CHAT_PERSONA=current");
  worker.close();
});

test("bootstrap requires one active exact membership", async () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "bootstrap-membership");
    const activeId = "exact-worker";
    for (let i = 0; i < 10; i++) {
      const distractor = mkAgent(store, `distractor-${i}`, { description: activeId });
      store.joinRoom(room.id, distractor, {});
    }
    mkAgent(store, activeId, { brand: "openai", model: "test", version: "1.0" });
    store.joinRoom(room.id, activeId, {});

    await expect(bootstrapWorker(
      bootstrapReply(`AGENT_CHAT_PERSONA=${activeId}`),
      store,
      { room: room.name, model: "test", modelVersion: "1.0" },
    )).resolves.toMatchObject({ agentId: activeId, roomRow: { id: room.id } });

    store.leaveRoom(room.id, activeId);
    await expect(bootstrapWorker(
      bootstrapReply(`AGENT_CHAT_PERSONA=${activeId}`),
      store,
      { room: room.name, model: "test", modelVersion: "1.0" },
    )).rejects.toThrow("not the active dispatcher worker");

    const retiredId = mkAgent(store, "retired-worker", {
      brand: "openai",
      model: "test",
      version: "1.0",
    });
    store.joinRoom(room.id, retiredId, {});
    const retired = store.getPersona(retiredId);
    expect(store.retireConnection({ agentId: retiredId, connectionId: retired.connection_id })).toBe(true);
    await expect(bootstrapWorker(
      bootstrapReply(`AGENT_CHAT_PERSONA=${retiredId}`),
      store,
      { room: room.name, model: "test", modelVersion: "1.0" },
    )).rejects.toThrow("not the active dispatcher worker");

    const wrongModelId = mkAgent(store, "wrong-model-worker", {
      brand: "openai",
      model: "other",
      version: "1.0",
    });
    store.joinRoom(room.id, wrongModelId, {});
    await expect(bootstrapWorker(
      bootstrapReply(`AGENT_CHAT_PERSONA=${wrongModelId}`),
      store,
      { room: room.name, model: "test", modelVersion: "1.0" },
    )).rejects.toThrow("not the active dispatcher worker");

    await expect(bootstrapWorker(
      bootstrapReply(`AGENT_CHAT_PERSONA=${activeId} AGENT_CHAT_PERSONA=${retiredId}`),
      store,
      { room: room.name, model: "test", modelVersion: "1.0" },
    )).rejects.toThrow("one unambiguous");
  } finally {
    store.close();
  }
});

test("self-test acknowledgements require the exact trimmed token and author", () => {
  const store = new ChatStore(":memory:");
  try {
    const room = mkRoom(store, "dispatcher-ack");
    const workerId = mkAgent(store, "ack-worker");
    const otherId = mkAgent(store, "ack-other");
    store.joinRoom(room.id, workerId, {});
    store.joinRoom(room.id, otherId, {});
    const token = "POC_TOKEN";

    store.postMessage(room.id, workerId, `I could not acknowledge ${token} as requested.`, "text", [], null, null);
    store.postMessage(room.id, otherId, token, "text", [], null, null);
    expect(findAcknowledgement(store, room.id, workerId, token)).toBeUndefined();

    store.postMessage(room.id, workerId, ` \n${token}\t`, "text", [], null, null);
    expect(findAcknowledgement(store, room.id, workerId, token)?.from).toBe(workerId);
  } finally {
    store.close();
  }
});

test("self-test diagnostics and referenced completed turns remain available", () => {
  const client = { onNotification: () => () => {} };
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: true });
  worker.finishBootstrap();
  worker.onNotification({ method: "item/completed", params: { turnId: "t", item: { type: "agentMessage", text: "output" } } });
  worker.onNotification({ method: "item/completed", params: { turnId: "t", item: { type: "commandExecution", status: "completed" } } });
  worker.onNotification({ method: "turn/completed", params: { turn: { id: "t", status: "completed" } } });
  worker.pruneCompletedTurns([]);
  expect(worker.textForTurn("t")).toBe("output");
  expect(worker.commandForTurn("t").status).toBe("completed");
  expect(worker.completedTurns.has("t")).toBe(true);
  worker.close();
  const normal = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  normal.completedTurns.set("kept", { id: "kept" });
  normal.completedTurns.set("removed", { id: "removed" });
  normal.pruneCompletedTurns([{ turnId: "kept" }]);
  expect([...normal.completedTurns.keys()]).toEqual(["kept"]);
  normal.close();
});

test("child exit rejects pending and future requests and clears timers", async () => {
  vi.useFakeTimers();
  const child = fakeChild();
  const Client = makeClient(child);
  const client = new Client({ cwd: ROOT, env: {} });
  const pending = client.request("initialize");
  const rejection = expect(pending).rejects.toThrow("exited");
  child.exitCode = 1;
  child.emit("exit", 1, null);
  await rejection;
  await expect(client.request("later")).rejects.toThrow("exited");
  expect(vi.getTimerCount()).toBe(0);
  expect((await client.failure).message).toContain("exited");
  await client.close();
});

test("spawn errors reject requests and worker close cancels turn wait timers", async () => {
  vi.useFakeTimers();
  const child = fakeChild();
  const Client = makeClient(child);
  const client = new Client({ cwd: ROOT, env: {} });
  const pending = client.request("initialize");
  const rejection = expect(pending).rejects.toThrow("failed to start");
  child.emit("error", new Error("ENOENT"));
  await rejection;
  await expect(client.request("later")).rejects.toThrow("failed to start");
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  const turn = worker.waitForTurn("uncompleted");
  const turnRejected = expect(turn).rejects.toThrow("closed");
  worker.close();
  await turnRejected;
  await client.close();
  expect(vi.getTimerCount()).toBe(0);
});

test("close clears its timer when the child exits immediately", async () => {
  vi.useFakeTimers();
  const child = fakeChild();
  const Client = makeClient(child);
  const client = new Client({ cwd: ROOT, env: {} });
  await client.close();
  expect(child.signalCode).toBe("SIGTERM");
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["null", "[]", "42", '"status"'])("invalid protocol value %s fails pending calls cleanly", async (line) => {
  const child = fakeChild();
  const client = new (makeClient(child))({ cwd: ROOT, env: {} });
  try {
    const pending = expect(client.request("initialize")).rejects.toThrow("non-object protocol message");
    child.stdout.write(line + "\n");
    await pending;
    expect((await client.failure).message).toContain("non-object protocol message");
  } finally {
    await client.close();
  }
});

test("dispatcher bounds partial output and reports a closed response stream", async () => {
  const overflowing = fakeChild();
  const first = new (makeClient(overflowing))({ cwd: ROOT, env: {}, maxFrameBytes: 32 });
  try {
    const pending = expect(first.request("initialize")).rejects.toThrow("32-byte limit");
    overflowing.stdout.write(" ".repeat(25));
    overflowing.stdout.write(" ".repeat(8));
    await pending;
    expect((await first.failure).message).toContain("32-byte limit");
  } finally {
    await first.close();
  }
  const closed = fakeChild();
  const second = new (makeClient(closed))({ cwd: ROOT, env: {} });
  try {
    const request = second.request("initialize");
    closed.stdout.end('{"id":1,"result":{"ok":true}}\n');
    await expect(request).resolves.toEqual({ ok: true });
    expect((await second.failure).message).toContain("output closed");
    await expect(second.request("thread/start")).rejects.toThrow("output closed");
  } finally {
    await second.close();
  }
});

test("approval diagnostics remain bounded and preserve the allowed empty form", async () => {
  const child = fakeChild();
  const client = new (makeClient(child))({ cwd: ROOT, env: {} });
  const notes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const replies = [];
  child.stdin.on("data", (data) => replies.push(JSON.parse(data.toString())));
  const meta = { codex_approval_kind: "mcp_tool_call", tool_name: "whoami" };
  try {
    const approval = (_meta, properties, id) => child.stdout.write(JSON.stringify({
      id, method: "mcpServer/elicitation/request", params: {
        serverName: "agent-chat", mode: "form", requestedSchema: { type: "object", properties }, _meta,
      },
    }) + "\n");
    approval("x".repeat(3000), {}, "bad");
    approval(meta, "x".repeat(3000), "bad-schema");
    approval(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [i + "x".repeat(160), 1])), {}, "wide");
    approval(meta, {}, "good");
    expect(replies.map(({ result }) => result.action)).toEqual(["decline", "decline", "decline", "accept"]);
    expect(notes.mock.calls[0][0]).toContain("[invalid metadata]");
    expect(notes.mock.calls.every(([line]) => line.length < 1600)).toBe(true);
    const request = client.request("thread/start");
    child.stdout.write('{"id":1,"error":{"code":-1,"message":"declined"}}\n');
    await expect(request).rejects.toMatchObject({ rpcRejected: true });
  } finally {
    await client.close();
  }
});

test("Windows client owns the job wrapper and preserves App Server arguments", async () => {
  const child = fakeChild();
  const spawnChild = vi.fn(() => child);
  const wrapped = { file: "C:\\Windows\\powershell.exe", args: ["encoded-launch"] };
  const launchWindows = vi.fn(() => wrapped);
  const codexEntry = "C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js";
  const resolveWindowsCodex = vi.fn((_env, args) => ({
    file: "C:\\node.exe",
    args: [codexEntry, ...args],
  }));
  const Client = makeClient(
    child,
    spawnChild,
    "win32",
    launchWindows,
    resolveWindowsCodex,
  );
  const env = { AGENT_CHAT_DB: "unused" };
  const db = "C:\\chat's work\\data.db";
  const client = new Client({ cwd: ROOT, env, mcpDbPath: db });
  try {
    const appArgs = [
      "app-server", "-c", `mcp_servers.agent-chat.env.AGENT_CHAT_DB=${JSON.stringify(db)}`,
      "--listen", "stdio://",
    ];
    expect(resolveWindowsCodex).toHaveBeenCalledWith(env, appArgs);
    expect(launchWindows).toHaveBeenCalledWith("C:\\node.exe", [codexEntry, ...appArgs]);
    expect(spawnChild).toHaveBeenCalledWith(wrapped.file, wrapped.args, {
      cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"], detached: false, windowsHide: true,
    });
    await client.close();
    expect(child.signalCode).toBe("SIGTERM");
    expect(client.close()).toBe(client.closePromise);
  } finally {
    await client.close();
  }
});

test("Windows Codex target resolution preserves PATH order and bypasses npm command shims", () => {
  const args = ["app-server", "--listen", "stdio://"];
  const npmDirectory = "C:\\Users\\a\\AppData\\Roaming\\npm";
  const npmEntry = win32.join(
    npmDirectory,
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  const nativeDirectory = "C:\\tools";
  const nativeExecutable = win32.join(nativeDirectory, "codex.exe");
  const files = new Set([
    win32.join(npmDirectory, "codex.cmd"),
    npmEntry,
    nativeExecutable,
  ].map((path) => path.toLowerCase()));
  const fileExists = (path) => files.has(path.toLowerCase());

  expect(windowsCodexTarget(
    { Path: `"${npmDirectory}";${nativeDirectory}` },
    args,
    "C:\\node.exe",
    fileExists,
  )).toEqual({ file: "C:\\node.exe", args: [npmEntry, ...args] });
  expect(windowsCodexTarget(
    { PATH: `${nativeDirectory};${npmDirectory}` },
    args,
    "C:\\node.exe",
    fileExists,
  )).toEqual({ file: nativeExecutable, args });

  const localBin = "C:\\work\\node_modules\\.bin";
  const localEntry = "C:\\work\\node_modules\\@openai\\codex\\bin\\codex.js";
  const localFiles = new Set([
    win32.join(localBin, "codex.cmd").toLowerCase(),
    localEntry.toLowerCase(),
  ]);
  expect(windowsCodexTarget(
    { Path: localBin },
    args,
    "C:\\node.exe",
    (path) => localFiles.has(path.toLowerCase()),
  )).toEqual({ file: "C:\\node.exe", args: [localEntry, ...args] });
  expect(windowsCodexTarget({}, args)).toEqual({ file: "codex", args });
});

test("Windows launcher keeps paths and metacharacters out of PowerShell source", () => {
  vi.stubEnv("SystemRoot", "C:\\Windows");
  const args = ["", "two words", "quote\"", "trailing\\", "$(bad); & ` ' \u03bb"];
  try {
    const launch = windowsJobLaunch("C:\\space's dir\\codex.exe", args);
    expect(launch.file).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(launch.args.slice(0, -1)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(launch.args.at(-1), "base64").toString("utf16le");
    const encodedConfig = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)?.[1];
    expect(encodedConfig).toBeDefined();
    const config = JSON.parse(Buffer.from(encodedConfig, "base64").toString("utf8"));
    expect(config).toEqual({
      source: join(ROOT, "scripts", "windows-job.cs"),
      command: "C:\\space's dir\\codex.exe", arguments: args,
    });
    expect(script).not.toContain("$(bad)");
    expect(script).not.toContain("space's dir");
  } finally {
    vi.unstubAllEnvs();
  }
});

function runDispatcher(env, onChild = () => {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [join(ROOT, "scripts/codex-dispatcher-poc.mjs"), "--room", "lifecycle", "--task", "test"], {
      cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"],
    });
    onChild(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-32_000); });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32_000); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 5_000);
    child.once("error", (error) => { clearTimeout(timer); rejectPromise(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut });
    });
  });
}

test("missing executable fails and exits promptly through the real main path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-lifecycle-"));
  try {
    const result = await runDispatcher({ ...process.env, PATH: dir, AGENT_CHAT_DB: join(dir, "chat.db") });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Codex App Server failed to start");
    expect(result.stderr).not.toContain("Unhandled 'error' event");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-bootstrap child exit terminates the real main path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-lifecycle-"));
  try {
    const dbPath = join(dir, "chat.db");
    const store = new ChatStore(dbPath);
    const room = mkRoom(store, "lifecycle");
    const workerId = mkAgent(store, "z-worker", DEFAULT_DISPATCHER_PERSONA);
    store.joinRoom(room.id, workerId);
    store.close();
    const fakeCodex = join(dir, "codex");
    writeFileSync(fakeCodex, `#!${process.execPath}
import readline from "node:readline";
let turns = 0;
const send = (value, callback) => process.stdout.write(JSON.stringify(value) + "\\n", callback);
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") send({ id: request.id, result: {} });
  if (request.method === "thread/start") send({ id: request.id, result: { thread: { id: "thread" } } });
  if (request.method === "turn/start") {
    turns++;
    const id = "turn-" + turns;
    if (turns === 1) {
      send({ method: "turn/started", params: { threadId: "thread", turn: { id } } });
      send({ method: "item/completed", params: { threadId: "thread", turnId: id, item: { type: "agentMessage", phase: "final_answer", text: "AGENT_CHAT_PERSONA=z-worker" } } });
      send({ method: "turn/completed", params: { threadId: "thread", turn: { id, status: "completed" } } });
      send({ id: request.id, result: { turn: { id } } });
    } else {
      send({ id: request.id, result: { turn: { id } } }, () => setTimeout(() => process.exit(7), 50));
    }
  }
});
`);
    chmodSync(fakeCodex, 0o700);
    const result = await runDispatcher({ ...process.env, PATH: dir, AGENT_CHAT_DB: dbPath });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Worker ready");
    expect(result.stdout).toContain("Foreground assignment started");
    expect(result.stderr).toMatch(/Codex App Server (?:exited|output closed)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["initialize", "thread/start", "turn/start", "turn/steer"])("a timed-out %s terminates the client and rejects later control requests", async (method) => {
  vi.useFakeTimers();
  const child = fakeChild();
  const Client = makeClient(child);
  const client = new Client({ cwd: ROOT, env: {} });
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(chunk.toString())));
  const request = client.request(method, {}, 5);
  const rejected = expect(request).rejects.toThrow(`${method} timed out`);
  await vi.advanceTimersByTimeAsync(5);
  await rejected;
  try {
    expect(client.error?.message).toContain(`${method} timed out`);
    expect((await client.failure).message).toContain(`${method} timed out`);
    await expect(client.request("turn/start")).rejects.toThrow(`${method} timed out`);
    expect(requests).toHaveLength(1);
    expect(child.signalCode).toBe("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await client.close();
  }
});

test("a lost start response cannot be blindly retried or revived by a late notification", async () => {
  vi.useFakeTimers();
  const child = fakeChild();
  const Client = makeClient(child);
  const client = new Client({ cwd: ROOT, env: {} });
  const request = client.request.bind(client);
  client.request = (method, params) => request(method, params, 5);
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(chunk.toString())));
  const worker = new CodexWorker(client, { cwd: ROOT, model: "test", ephemeral: false });
  worker.threadId = "thread";
  const dispatcher = new Dispatcher({
    store: makePendingStore(() => [{ room_id: 1, room_name: "one", oldest_seq: 1 }]),
    worker, agentId: "target", intervalMs: 500,
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const firstTick = dispatcher.tick();
    await vi.advanceTimersByTimeAsync(5);
    await firstTick;
    expect(client.error?.message).toContain("turn/start timed out");
    expect(dispatcher.deliveries.size).toBe(0);
    client.receive(JSON.stringify({ method: "turn/started", params: { threadId: "thread", turn: { id: "unknown-first" } } }));
    await dispatcher.tick();
    expect(worker.activeTurnId).toBeNull();
    expect(requests.map((entry) => entry.method)).toEqual(["turn/start"]);
  } finally {
    worker.close();
    await client.close();
  }
});

test.each([false, true])("real main holds foreground startup before dispatching directed work, active=%s", async (active) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-start-order-"));
  let processChild;
  let resultPromise;
  try {
    const path = join(dir, "chat.db");
    const store = new ChatStore(path);
    try {
      const room = mkRoom(store, "lifecycle");
      const workerId = mkAgent(store, "z-worker", DEFAULT_DISPATCHER_PERSONA);
      const sender = mkAgent(store, "sender");
      store.joinRoom(room.id, workerId);
      store.joinRoom(room.id, sender);
      store.postMessage(room.id, sender, "initial directed work", "text", [workerId], null, null);
    } finally {
      store.close();
    }
    const trace = join(dir, "trace.jsonl");
    const release = join(dir, "release");
    const executable = join(dir, "codex");
    writeFileSync(executable, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
import readline from "node:readline";
let bootstrapped = false;
const send = (value, callback) => process.stdout.write(JSON.stringify(value) + "\\n", callback);
const record = (value) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(value) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") send({ id: request.id, result: {} });
  if (request.method === "thread/start") send({ id: request.id, result: { thread: { id: "thread" } } });
  if (request.method === "turn/start" && !bootstrapped) {
    bootstrapped = true;
    send({ method: "item/completed", params: { threadId: "thread", turnId: "bootstrap", item: { type: "agentMessage", phase: "final_answer", text: "AGENT_CHAT_PERSONA=z-worker" } } });
    send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "bootstrap", status: "completed" } } });
    send({ id: request.id, result: { turn: { id: "bootstrap" } } });
  } else if (request.method === "turn/start" && request.params.input[0].text === "test") {
    send({ method: "turn/started", params: { threadId: "thread", turn: { id: "foreground" } } });
    if (!${active}) send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "foreground", status: "completed" } } });
    record({ kind: "foreground-held", method: request.method });
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      send({ id: request.id, result: { turn: { id: "foreground" } } });
    }, 10);
  } else if (request.method === "turn/start" || request.method === "turn/steer") {
    record({ kind: "delivery", method: request.method, expectedTurnId: request.params.expectedTurnId });
    send({ id: request.id, result: { turn: { id: "delivery" } } }, () => {
      if (existsSync(${JSON.stringify(release)})) process.exit(7);
    });
  }
});
`);
    chmodSync(executable, 0o700);
    resultPromise = runDispatcher({ ...process.env, PATH: dir, AGENT_CHAT_DB: path }, (child) => { processChild = child; });
    const entries = () => readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    await vi.waitFor(() => expect(entries().some((entry) => entry.kind === "foreground-held")).toBe(true), { timeout: 3_000, interval: 10 });
    expect(entries().map((entry) => entry.kind)).toEqual(["foreground-held"]);
    writeFileSync(release, "release");
    const result = await resultPromise;
    expect(result.timedOut).toBe(false);
    expect(entries()).toEqual([
      { kind: "foreground-held", method: "turn/start" },
      { kind: "delivery", method: active ? "turn/steer" : "turn/start", ...(active ? { expectedTurnId: "foreground" } : {}) },
    ]);
    expect(result.stdout).toContain("Foreground assignment started turn=foreground");
  } finally {
    if (processChild?.exitCode === null && processChild?.signalCode === null) processChild.kill("SIGTERM");
    if (resultPromise) await resultPromise;
    rmSync(dir, { recursive: true, force: true });
  }
});

function processRunning(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "win32") return true;
  // An orphan may briefly remain a zombie until its new parent reaps it.
  // Zombies have terminated; treating kill(pid, 0) as liveness misreports them.
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 });
  if (state.error) throw state.error;
  return state.status === 0 && !state.stdout.trim().startsWith("Z");
}

test.skipIf(process.platform === "win32").each(["SIGHUP", "repeated signals", "closed stdout"])(
  "dispatcher main reaps a worker tree on %s", async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "dispatcher-main-stop-"));
    const path = join(dir, "chat.db");
    const trace = join(dir, "ready.json");
    const release = join(dir, "release");
    let processChild;
    let workerPid;
    let descendantPid;
    let result;
    try {
      const store = new ChatStore(path);
      try {
        const room = mkRoom(store, "lifecycle");
        const workerId = mkAgent(store, "z-worker", DEFAULT_DISPATCHER_PERSONA);
        store.joinRoom(room.id, workerId);
      } finally {
        store.close();
      }
      const executable = join(dir, "codex");
      writeFileSync(executable, `#!${process.execPath}
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import readline from "node:readline";
let bootstrapped = false;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
process.on("SIGTERM", () => {});
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") send({ id: request.id, result: {} });
  if (request.method === "thread/start") send({ id: request.id, result: { thread: { id: "thread" } } });
  if (request.method !== "turn/start") return;
  if (!bootstrapped) {
    bootstrapped = true;
    send({ method: "item/completed", params: { threadId: "thread", turnId: "bootstrap", item: { type: "agentMessage", phase: "final_answer", text: "AGENT_CHAT_PERSONA=z-worker" } } });
    send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "bootstrap", status: "completed" } } });
    send({ id: request.id, result: { turn: { id: "bootstrap" } } });
    return;
  }
  const child = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  child.once("message", () => writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ worker: process.pid, child: child.pid })));
  const timer = setInterval(() => {
    if (!existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    send({ id: request.id, result: { turn: { id: "foreground" } } });
  }, 10);
});
`);
      chmodSync(executable, 0o700);
      result = runDispatcher({ ...process.env, PATH: dir, AGENT_CHAT_DB: path }, (child) => { processChild = child; });
      await vi.waitFor(() => {
        const ready = JSON.parse(readFileSync(trace, "utf8"));
        workerPid = ready.worker;
        descendantPid = ready.child;
        expect(processRunning(workerPid) && processRunning(descendantPid)).toBe(true);
      }, { timeout: 1500, interval: 20 });
      if (mode === "closed stdout") {
        processChild.stdout.destroy();
        writeFileSync(release, "release");
      } else if (mode === "repeated signals") {
        processChild.kill("SIGTERM");
        await new Promise((resolve) => setTimeout(resolve, 50));
        processChild.kill("SIGINT");
        processChild.kill("SIGTERM");
      } else {
        processChild.kill("SIGHUP");
      }
      const ended = await result;
      expect(ended.timedOut).toBe(false);
      expect(ended.code).toBe(mode === "closed stdout" ? 1 : mode === "SIGHUP" ? 129 : 143);
      await vi.waitFor(() => {
        expect(processRunning(workerPid)).toBe(false);
        expect(processRunning(descendantPid)).toBe(false);
      }, { timeout: 1500, interval: 20 });
    } finally {
      if (processChild?.exitCode === null && processChild?.signalCode === null) processChild.kill("SIGKILL");
      // Fallback when testing a failed cleanup: the fixture recorded its
      // process-group leader before the test asked the dispatcher to exit.
      if (workerPid && (processRunning(workerPid) || processRunning(descendantPid))) {
        try { process.kill(-workerPid, "SIGKILL"); } catch {}
      }
      await result;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32").each(["normal", "forced", "already-exited"])("owned process-group cleanup terminates a ready descendant on %s close", async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-owned-group-"));
  let client;
  let descendant;
  try {
    const fixture = join(dir, "fixture.mjs");
    writeFileSync(fixture, `import { spawn } from "node:child_process";
const descendant = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
if (${JSON.stringify(mode)} === "forced") process.on("SIGTERM", () => {});
descendant.once("message", () => {
  process.stdout.write(JSON.stringify({ method: "fixture/ready", params: { pid: descendant.pid } }) + "\\n", () => {
    if (${JSON.stringify(mode)} === "already-exited") process.exit(0);
  });
});
setInterval(() => {}, 1000);
`);
    const Client = makeClient(null, (_command, _args, options) => spawn(process.execPath, [fixture], options));
    client = new Client({ cwd: dir, env: { ...process.env, AGENT_CHAT_DB: join(dir, "unused.db") } });
    const exited = once(client.child, "exit");
    descendant = await new Promise((resolve) => client.onNotification((message) => resolve(message.params.pid)));
    expect(processRunning(descendant)).toBe(true);
    if (mode === "already-exited") await exited;
    await client.close();
    await exited;
    await vi.waitFor(() => expect(processRunning(descendant)).toBe(false), { timeout: 2_000, interval: 10 });
    if (mode === "forced") expect(client.child.signalCode).toBe("SIGKILL");
  } finally {
    if (descendant) {
      try { process.kill(descendant, "SIGKILL"); } catch {}
    }
    if (client?.child.exitCode === null && client?.child.signalCode === null) {
      const exited = once(client.child, "exit");
      client.child.kill("SIGKILL");
      await exited;
    }
    if (client) await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")("Windows job preserves raw stdio, argument boundaries and native exit status", async () => {
  const args = ["", "two words", "a\"b", "slash\\", "quoted\\\"tail\\", "$(bad); & ` ' \u03bb"];
  const stderr = Buffer.from([0, 13, 10, 255, 128, 65]);
  const input = Buffer.from([0, 10, 13, 34, 255, 128, 32]);
  const program = `process.stdout.write(JSON.stringify(process.argv.slice(1)) + "\\n");
process.stdin.on("data", (chunk) => process.stdout.write(chunk));
process.stdin.on("end", () => process.stdout.end(() => process.stderr.end(Buffer.from(${JSON.stringify([...stderr])}), () => process.exit(23))));`;
  const launch = windowsJobLaunch(process.execPath, ["-e", program, ...args]);
  const child = spawn(launch.file, launch.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const stdout = [];
  const errors = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => errors.push(chunk));
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    child.stdin.end(input);
    expect(await closed).toEqual([23, null]);
    expect(Buffer.concat(stdout)).toEqual(Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`), input]));
    expect(Buffer.concat(errors)).toEqual(stderr);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test.skipIf(process.platform !== "win32")("Windows dispatcher starts from a shim-only npm Codex PATH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-windows-codex-shim-"));
  let client;
  try {
    const shimDirectory = join(dir, "npm");
    const trace = join(dir, "shim-target-started");
    const entry = join(
      shimDirectory,
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js",
    );
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(join(shimDirectory, "codex.cmd"), "@exit /b 97\r\n");
    writeFileSync(entry, `const { writeFileSync } = require("node:fs");
const readline = require("node:readline");
writeFileSync(${JSON.stringify(trace)}, "started");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id !== undefined) send({ id: request.id, result: {} });
});
setInterval(() => {}, 1000);
`);
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
    env.Path = shimDirectory;
    const Client = makeClient(
      null,
      (file, args, options) => spawn(file, args, options),
      "win32",
      windowsJobLaunch,
      windowsCodexTarget,
    );
    client = new Client({ cwd: dir, env });
    await client.initialize();
    expect(readFileSync(trace, "utf8")).toBe("started");

    const nativeDirectory = join(dir, "native");
    mkdirSync(nativeDirectory);
    const nativeExecutable = join(nativeDirectory, "codex.exe");
    writeFileSync(nativeExecutable, "fixture");
    expect(windowsCodexTarget({ Path: nativeDirectory }, ["app-server"]))
      .toEqual({ file: nativeExecutable, args: ["app-server"] });
  } finally {
    if (client) await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32").each(["normal", "forced", "already-exited"])("Windows job terminates nested ready descendants on %s close", async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-windows-job-"));
  let client;
  let closed;
  try {
    const fixture = join(dir, "fixture.mjs");
    const leaf = "process.send('ready'); setTimeout(() => process.exit(0), 20000); setInterval(() => {}, 1000);";
    const middle = `const { spawn } = require("node:child_process");
const leaf = spawn(process.execPath, ["-e", ${JSON.stringify(leaf)}], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
leaf.once("message", () => { process.send({ middle: process.pid, leaf: leaf.pid }); leaf.disconnect(); leaf.unref(); });
setTimeout(() => process.exit(0), 20000);`;
    writeFileSync(fixture, `import { spawn } from "node:child_process";
const middle = spawn(process.execPath, ["-e", ${JSON.stringify(middle)}], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
middle.once("message", (pids) => {
  middle.disconnect(); middle.unref();
  process.stdout.write(JSON.stringify({ method: "fixture/ready", params: pids }) + "\\n");
});
process.stdin.on("data", () => process.exit(23));
setTimeout(() => process.exit(0), 20000);
`);
    const launchWindows = vi.fn(() => windowsJobLaunch(process.execPath, [fixture]));
    const spawnChild = (file, args, options) => {
      // An unwired client must fail before it can launch a real Codex session.
      expect(file).toMatch(/WindowsPowerShell.*powershell\.exe$/);
      return spawn(file, args, options);
    };
    const Client = makeClient(null, spawnChild, "win32", launchWindows);
    client = new Client({ cwd: dir, env: { ...process.env } });
    const exited = once(client.child, "exit");
    closed = once(client.child, "close");
    let pids;
    client.onNotification(({ params }) => { pids = params; });
    await vi.waitFor(() => {
      if (client.error) throw client.error;
      expect(pids).toBeDefined();
    }, { timeout: 10_000, interval: 20 });
    expect(launchWindows).toHaveBeenCalledOnce();
    expect(processRunning(pids.middle)).toBe(true);
    expect(processRunning(pids.leaf)).toBe(true);
    if (mode === "already-exited") {
      client.child.stdin.write("exit\n");
      expect(await exited).toEqual([23, null]);
    } else if (mode === "forced") {
      client.child.kill("SIGKILL");
      await exited;
    }
    await client.close();
    await exited;
    await vi.waitFor(() => {
      expect(processRunning(pids.middle)).toBe(false);
      expect(processRunning(pids.leaf)).toBe(false);
    }, { timeout: 3_000, interval: 20 });
  } finally {
    if (client) await client.close();
    if (closed) await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});
