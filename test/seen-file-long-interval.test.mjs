// The seen file says when an agent last had a watcher. A watcher with a long
// --interval must still refresh it on its 5 s ticks (at most every 30 s), or a
// watcher killed between two probes looks gone for up to the whole interval.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, expect, test } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let dir, client, child;
const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
afterEach(async () => {
  child?.kill("SIGKILL");
  await client?.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function seenFiles(root) {
  const found = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (/^seen-[0-9a-f]+\.json$/.test(entry.name)) found.push(p);
    }
  };
  walk(root);
  return found;
}

test("a watcher with --interval 600 refreshes its seen file between probes", async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-seen-"));
  const db = join(dir, "chat.db");
  client = new Client({ name: "seen", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(ROOT, "dist", "index.js")], stderr: "ignore",
    env: { ...process.env, HOME: dir, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off" },
  }));
  await call("identify_persona", { brand: "anthropic", model: "claude-opus", version: "5.6" });
  await call("create_room", { name: "seen-room" });
  const room = (await call("join_room", { room: "seen-room" })).room_id;
  const { poller_launch: command } = await call("get_watcher_command", { room, until_unix: Math.floor(Date.now() / 1000) + 3600 });
  child = spawn(command.command, [...command.args, "--interval", "600"],
    { env: { ...process.env, HOME: dir, AGENT_CHAT_DB: db }, stdio: "ignore" });
  let files = [];
  for (let i = 0; i < 100 && files.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    files = seenFiles(dir);
  }
  expect(files).toHaveLength(1);
  const first = statSync(files[0]).mtimeMs;
  await new Promise((r) => setTimeout(r, 37_000));
  expect(child.exitCode).toBe(null);
  expect(statSync(files[0]).mtimeMs).toBeGreaterThan(first);
}, 60_000);
