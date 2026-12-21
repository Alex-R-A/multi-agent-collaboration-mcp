// The MCP server serves the web viewer on one fixed local port: the first
// process wins it, others stay quiet and take over when it exits; it is off
// with AGENT_CHAT_VIEWER=off and off by default under a database override;
// and it never writes to the MCP server's stdout.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ChatStore } from "../src/db.ts";
import { expect, test } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function startMcp(env) {
  const client = new Client({ name: "auto-viewer-test", version: "1" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, ...env }, stderr: "ignore" }),
  );
  const info = async () => JSON.parse((await client.callTool({ name: "server_info", arguments: {} })).content[0].text);
  return { client, info };
}

async function pageUp(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    return r.status === 200 && (r.headers.get("content-type") || "").includes("text/html");
  } catch {
    return false;
  }
}

async function until(cond, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

test("first MCP serves the page, a second stays quiet and takes over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-auto-viewer-"));
  const port = await freePort();
  const env = { AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "on", AGENT_CHAT_VIEWER_PORT: String(port), AGENT_CHAT_VIEWER_RETRY_MS: "200" };
  const first = await startMcp(env);
  let second;
  try {
    expect(await until(() => pageUp(port))).toBe(true);
    expect((await first.info()).viewer_url).toBe(`http://127.0.0.1:${port}`);
    // A second process finds the port taken: it keeps working and reports the
    // same page, which the first process still serves.
    second = await startMcp(env);
    // It reports the page once it has confirmed the holder serves this
    // database.
    expect(await until(async () => (await second.info()).viewer_url === `http://127.0.0.1:${port}`)).toBe(true);
    expect(await pageUp(port)).toBe(true);
    // The first exits; the second takes the port on its next retry.
    await first.client.close();
    expect(await until(() => pageUp(port))).toBe(true);
    expect((await second.info()).viewer_url).toBe(`http://127.0.0.1:${port}`);
  } finally {
    await first.client.close().catch(() => {});
    await second?.client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a backup with the same database ID cannot borrow the original viewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-auto-backup-"));
  const port = await freePort();
  const db = new ChatStore(join(dir, "original.db"));
  const copy = join(dir, "copy.db");
  const env = { AGENT_CHAT_VIEWER: "on", AGENT_CHAT_VIEWER_PORT: String(port), AGENT_CHAT_VIEWER_RETRY_MS: "150" };
  let first, second;
  try {
    await db.db.backup(copy);
    first = await startMcp({ ...env, AGENT_CHAT_DB: db.path });
    expect(await until(() => pageUp(port))).toBe(true);
    second = await startMcp({ ...env, AGENT_CHAT_DB: copy });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect((await second.info()).viewer_url).toBeNull();
  } finally {
    await second?.client.close();
    await first?.client.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a port held by something serving a different database is not reported as the viewer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-auto-viewer-other-"));
  const port = await freePort();
  const { createServer: createHttp } = await import("node:http");
  // It answers like a viewer, but for a different database: the case of an
  // unrelated program or a viewer left running on another database.
  const other = createHttp((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ database_id: "0".repeat(32) }));
  }).listen(port, "127.0.0.1");
  await new Promise((r) => other.once("listening", r));
  const mcp = await startMcp({ AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "on", AGENT_CHAT_VIEWER_PORT: String(port), AGENT_CHAT_VIEWER_RETRY_MS: "200" });
  try {
    await new Promise((r) => setTimeout(r, 800));
    expect((await mcp.info()).viewer_url).toBeNull();
  } finally {
    await mcp.client.close().catch(() => {});
    await new Promise((r) => other.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("off by default under a database override, and off when disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-auto-viewer-off-"));
  const port = await freePort();
  const base = { AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER_PORT: String(port), AGENT_CHAT_VIEWER_RETRY_MS: "200" };
  const overridden = await startMcp(base);
  const disabled = await startMcp({ ...base, AGENT_CHAT_VIEWER: "off" });
  try {
    expect((await overridden.info()).viewer_url).toBeNull();
    expect((await disabled.info()).viewer_url).toBeNull();
    await new Promise((r) => setTimeout(r, 600));
    expect(await pageUp(port)).toBe(false);
  } finally {
    await overridden.client.close().catch(() => {});
    await disabled.client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("serving the page writes nothing but protocol frames to stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-auto-viewer-stdout-"));
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, AGENT_CHAT_DB: join(dir, "chat.db"), AGENT_CHAT_VIEWER: "on", AGENT_CHAT_VIEWER_PORT: String(port) },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
    expect(await until(() => pageUp(port))).toBe(true);
    // Load the page and an API route while the server runs.
    await fetch(`http://127.0.0.1:${port}/api/rooms`).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    const lines = out.split("\n").filter((l) => l.trim() !== "");
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
    expect(JSON.parse(lines[0]).id).toBe(1);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
