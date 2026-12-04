import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";
import { expect, test } from "vitest";

import { ChatStore } from "../dist/db.js";
import { mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

async function waitFor(predicate, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error(message);
}

test("stdio backpressure bounds completed tool work and serializes writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "aichat-stdio-flow-"));
  const dbPath = join(root, "chat.db");
  const preloadPath = join(root, "hold-stdout.mjs");
  let child;
  try {
    const seed = new ChatStore(dbPath);
    const metadata = "x".repeat(1000);
    for (let i = 0; i < 25; i++) {
      mkRoom(seed, `seed-${String(i).padStart(2, "0")}`, metadata, metadata);
    }
    seed.close();

    // Deterministic backpressure: once armed over IPC, retain each attempted
    // stdout write and return false. Draining writes the exact retained bytes
    // before emitting the event awaited by the SDK transport.
    writeFileSync(
      preloadPath,
      `const originalWrite = process.stdout.write.bind(process.stdout);
let blocked = false;
const held = [];
process.stdout.write = function (...args) {
  if (!blocked) return originalWrite(...args);
  held.push(args);
  process.stderr.write("TEST_STDOUT_HELD " + held.length + "\\n");
  return false;
};
process.on("message", (message) => {
  if (message === "block-stdout") {
    blocked = true;
    process.stderr.write("TEST_STDOUT_BLOCKED\\n");
    return;
  }
  if (message === "drain-stdout") {
    blocked = false;
    const writes = held.splice(0);
    for (const args of writes) originalWrite(...args);
    process.stdout.emit("drain");
    process.stderr.write("TEST_STDOUT_DRAINED " + writes.length + "\\n");
  }
});
`,
    );

    child = spawn(
      process.execPath,
      ["--import", preloadPath, SERVER],
      {
        cwd: ROOT,
        env: { ...process.env, AGENT_CHAT_DB: dbPath },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      },
    );

    const responses = new Map();
    const responseCounts = new Map();
    let stdoutBuffer = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        const message = JSON.parse(line);
        if (message.id === undefined) continue;
        responses.set(message.id, message);
        responseCounts.set(message.id, (responseCounts.get(message.id) ?? 0) + 1);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    const send = (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const waitForResponse = async (id) => {
      await waitFor(
        () => responseCounts.get(id) === 1,
        `timed out waiting for MCP response ${id}; stderr=${stderr}`,
      );
      return responses.get(id);
    };
    const sendControl = (message) =>
      new Promise((resolve, reject) => {
        child.send(message, (error) => (error ? reject(error) : resolve()));
      });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "backpressure-test", version: "1.0" },
      },
    });
    await waitForResponse(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "identify_persona",
        arguments: { brand: "test", model: "flow", version: "1.0" },
      },
    });
    expect((await waitForResponse(2)).result?.isError).not.toBe(true);
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "server_info", arguments: {} },
    });
    const serverInfoResponse = await waitForResponse(3);
    const serverInfo = JSON.parse(serverInfoResponse.result.content[0].text);
    const responseCap = serverInfo.limits.undrained_tool_response_cap;
    expect(responseCap).toBe(8);

    await sendControl("block-stdout");
    await waitFor(
      () => stderr.includes("TEST_STDOUT_BLOCKED"),
      `stdout block was not armed; stderr=${stderr}`,
    );

    const listIds = Array.from({ length: responseCap }, (_, i) => 10 + i);
    const createIds = Array.from({ length: 12 }, (_, i) => 100 + i);
    const frames = [
      ...listIds.map((id) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "list_rooms", arguments: { limit: 25 } },
      })),
      ...createIds.map((id, index) => ({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: "create_room",
          arguments: { name: `flow-created-${String(index).padStart(2, "0")}` },
        },
      })),
    ];
    child.stdin.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));

    await waitFor(
      () => /TEST_STDOUT_HELD \d+/.test(stderr),
      `no backpressured write was observed; stderr=${stderr}`,
    );
    await delay(200);

    const heldBeforeDrain = [...stderr.matchAll(/TEST_STDOUT_HELD/g)].length;
    const inspector = new Database(dbPath, { readonly: true });
    const createdBeforeDrain = inspector
      .prepare("SELECT COUNT(*) AS count FROM rooms WHERE name LIKE 'flow-created-%'")
      .get().count;
    inspector.close();
    expect(heldBeforeDrain).toBe(1);
    expect(createdBeforeDrain).toBe(0);
    expect(stderr).not.toContain("MaxListenersExceededWarning");

    await sendControl("drain-stdout");
    await waitFor(
      () => stderr.includes("TEST_STDOUT_DRAINED 1"),
      `stdout drain did not complete; stderr=${stderr}`,
    );
    const allIds = [...listIds, ...createIds];
    await waitFor(
      () => allIds.every((id) => responseCounts.get(id) === 1),
      `not every queued response arrived exactly once; stderr=${stderr}`,
    );
    expect(allIds.every((id) => responseCounts.get(id) === 1)).toBe(true);
    expect(
      createIds.every((id) => responses.get(id).result?.isError !== true),
    ).toBe(true);

    const finalInspector = new Database(dbPath, { readonly: true });
    const createdAfterDrain = finalInspector
      .prepare("SELECT COUNT(*) AS count FROM rooms WHERE name LIKE 'flow-created-%'")
      .get().count;
    finalInspector.close();
    expect(createdAfterDrain).toBe(createIds.length);

    const exited = new Promise((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );
    child.stdin.end();
    const exitCode = await Promise.race([
      exited,
      delay(5_000).then(() => "timeout"),
    ]);
    expect(exitCode).toBe(0);
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
