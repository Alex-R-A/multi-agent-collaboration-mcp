// config.json beside the database: built-in defaults when absent, every key
// honored, environment variables beat the file, and any bad value fails with
// the file path and key instead of silently falling back.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { loadConfig } from "../web/config.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

// The suite runner exports AGENT_CHAT_MAX_WAIT_SECONDS, and an environment
// variable rightly beats the file; strip the overriding variables so these
// processes test the file itself.
function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ["AGENT_CHAT_MAX_WAIT_SECONDS", "AGENT_CHAT_VIEWER", "AGENT_CHAT_VIEWER_PORT"]) delete env[k];
  return env;
}

function withConfig(contents) {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-config-"));
  if (contents !== undefined) {
    writeFileSync(join(dir, "config.json"), typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return { dir, env: { AGENT_CHAT_DB: join(dir, "chat.db") } };
}

test("loadConfig: defaults, file values, environment precedence, and errors", () => {
  const none = withConfig(undefined);
  const full = withConfig({ viewer_enabled: false, viewer_port: 40001, max_wait_seconds: 60, watcher_timeout_seconds: 600, watcher_interval_seconds: 10 });
  try {
    expect(loadConfig(none.env)).toMatchObject({
      configPath: join(none.dir, "config.json"),
      viewerMode: "default",
      viewerPort: 47821,
      maxWaitSeconds: 25,
      watcherTimeoutSeconds: undefined,
      watcherIntervalSeconds: undefined,
    });
    expect(loadConfig(full.env)).toMatchObject({ viewerMode: "off", viewerPort: 40001, maxWaitSeconds: 60, watcherTimeoutSeconds: 600, watcherIntervalSeconds: 10 });
    // The environment beats the file.
    expect(loadConfig({ ...full.env, AGENT_CHAT_VIEWER: "on", AGENT_CHAT_VIEWER_PORT: "40002", AGENT_CHAT_MAX_WAIT_SECONDS: "30" }))
      .toMatchObject({ viewerMode: "on", viewerPort: 40002, maxWaitSeconds: 30 });
    expect(() => loadConfig({ ...none.env, AGENT_CHAT_VIEWER: "maybe" })).toThrow(/AGENT_CHAT_VIEWER must be on or off/);
    expect(() => loadConfig({ ...none.env, AGENT_CHAT_MAX_WAIT_SECONDS: "121" })).toThrow(/from 1 to 120/);
    // An in-memory database has no folder, so no config file.
    expect(loadConfig({ AGENT_CHAT_DB: ":memory:" }).configPath).toBeNull();
  } finally {
    rmSync(none.dir, { recursive: true, force: true });
    rmSync(full.dir, { recursive: true, force: true });
  }
  const cases = [
    ["{ not json", /is not valid JSON/],
    ["[1, 2]", /must contain a JSON object/],
    [{ viewer_prot: 1 }, /unknown key "viewer_prot"/],
    [{ constructor: 1 }, /unknown key "constructor"/],
    [{ toString: false }, /unknown key "toString"/],
    ['{"__proto__":42}', /unknown key "__proto__"/],
    [{ viewer_enabled: "yes" }, /"viewer_enabled" must be true or false/],
    [{ viewer_port: 70000 }, /"viewer_port" must be an integer from 0 to 65535/],
    [{ max_wait_seconds: 0 }, /"max_wait_seconds" must be an integer from 1 to 120/],
    [{ watcher_interval_seconds: 4 }, /"watcher_interval_seconds" must be an integer from 5 to 3600/],
    [{ watcher_timeout_seconds: 1.5 }, /"watcher_timeout_seconds" must be an integer/],
  ];
  for (const [contents, error] of cases) {
    const c = withConfig(contents);
    try {
      expect(() => loadConfig(c.env)).toThrow(error);
      expect(() => loadConfig(c.env)).toThrow(join(c.dir, "config.json"));
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  }
});

test("rejects database names that overlap startup and recovery files", () => {
  const { dir } = withConfig();
  try {
    for (const name of ["config.json", "CONFIG.JSON", ".agent-chat-pollers", "chat.db-wal",
      "chat.db-shm", "chat.db-journal", "chat.issues.jsonl", "chat.issues.jsonl.1",
      "chat.issues.jsonl.rotate", "chat.allow-terminal-nudges"]) {
      expect(() => loadConfig({ AGENT_CHAT_DB: join(dir, name) })).toThrow(/separate database/);
    }
    expect(loadConfig({ AGENT_CHAT_DB: join(dir, "config.json.db") }).viewerMode).toBe("default");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("settings links must resolve to a readable regular file", () => {
  const { dir, env } = withConfig();
  const target = join(dir, "settings");
  try {
    symlinkSync(target, join(dir, "config.json"));
    expect(() => loadConfig(env)).toThrow(/cannot read .*config\.json/);
    writeFileSync(target, '{"viewer_enabled":false}');
    expect(loadConfig(env).viewerMode).toBe("off");
    rmSync(target);
    symlinkSync(dir, target);
    expect(() => loadConfig(env)).toThrow(/regular settings file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test.each([true, false])("generated watcher uses the MCP database in a separate shell (custom: %s)", async custom => {
  const home = mkdtempSync(join(tmpdir(), "agent-chat-home-"));
  const db = custom ? join(home, "team's chat", "room.db") : join(home, ".agent-chat-mcp", "chat.db");
  const env = { HOME: home, USERPROFILE: home };
  const client = new Client({ name: "watcher-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [SERVER], stderr: "ignore",
      env: { ...env, AGENT_CHAT_VIEWER: "off", AGENT_CHAT_DB: custom ? db : "" },
    }));
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    await call("identify_persona", { brand: "fixture", model: "watcher", version: "1" });
    await call("create_room", { name: "team" });
    const joined = await call("join_room", { room: "team" });
    const watch = await call("get_watcher_command", { room: "team", timeout: 1 });
    for (const { poller_launch: launch } of [joined, watch]) {
      expect(launch.args.filter(arg => arg === "--db")).toHaveLength(1);
      expect(launch.args[launch.args.indexOf("--db") + 1]).toBe(db);
    }
    const { command, args } = watch.poller_launch;
    const shell = join(home, "shell");
    const other = join(home, "other.db");
    for (const shellEnv of [{ HOME: shell, USERPROFILE: shell }, { ...env, AGENT_CHAT_DB: other }]) {
      const result = spawnSync(command, args, { env: shellEnv, encoding: "utf8", timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ has_updates: false, timed_out: true });
    }
    expect(existsSync(other + ".issues.jsonl")).toBe(false);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("MCP: watcher defaults, wait cap, and viewer come from config.json", async () => {
  const port = await freePort();
  const c = withConfig({ viewer_enabled: true, viewer_port: port, max_wait_seconds: 10, watcher_timeout_seconds: 600, watcher_interval_seconds: 10 });
  const client = new Client({ name: "config-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: cleanEnv(c.env), stderr: "ignore" }));
    const tools = (await client.listTools()).tools;
    const watcher = tools.find((t) => t.name === "get_watcher_command");
    expect(watcher.inputSchema.properties.timeout.description).toContain("(default 600)");
    expect(watcher.inputSchema.properties.interval.description).toContain("(default 10)");
    expect(tools.find((t) => t.name === "catch_up").inputSchema.properties.wait_seconds.maximum).toBe(10);
    const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    await call("identify_persona", { brand: "fixture", model: "config", version: "1" });
    await call("create_room", { name: "r" });
    await call("join_room", { room: "r" });
    const plain = await call("get_watcher_command");
    expect(plain.poller_launch.args.join(" ")).toContain("--timeout 600 --interval 10");
    // An explicit value still beats the file.
    const explicit = await call("get_watcher_command", { timeout: 30, interval: 7 });
    expect(explicit.poller_launch.args.join(" ")).toContain("--timeout 30 --interval 7");
    // The viewer comes up on the configured port, even under the override,
    // because the file beside that database turns it on.
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    expect(up).toBe(true);
    expect((await call("server_info")).viewer_url).toBe(`http://127.0.0.1:${port}`);
  } finally {
    await client.close().catch(() => {});
    rmSync(c.dir, { recursive: true, force: true });
  }
}, 30_000);

test("MCP explains an invalid database directory before any logging problem", () => {
  const c = withConfig({});
  try {
    const db = join(c.dir, "config.json", "chat.db");
    const result = spawnSync(process.execPath, [SERVER], {
      env: cleanEnv({ AGENT_CHAT_DB: db }), input: "", encoding: "utf8", timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr.split("\n")[0]).toContain("cannot read");
    expect(result.stderr).not.toContain("throw new Error");
    expect(existsSync(db)).toBe(false);
  } finally {
    rmSync(c.dir, { recursive: true, force: true });
  }
});

test("MCP: a bad config.json stops startup with the key named, before the database is created", async () => {
  const c = withConfig({ watcher_interval_seconds: 1 });
  try {
    const child = spawn(process.execPath, [SERVER], { env: cleanEnv(c.env), stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    const code = await new Promise((r) => child.on("exit", r));
    expect(code).not.toBe(0);
    expect(err).toContain('"watcher_interval_seconds" must be an integer from 5 to 3600');
    expect(existsSync(join(c.dir, "chat.db"))).toBe(false);
  } finally {
    rmSync(c.dir, { recursive: true, force: true });
  }
}, 30_000);
