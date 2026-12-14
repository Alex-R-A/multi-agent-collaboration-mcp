import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { openDatabase } from "../web/sqlite-native.mjs";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "scripts/admin.mjs");
const original = join(root, "dist/index.js");
let home, config, database;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "chat-admin-")));
  config = join(home, ".claude.json");
  database = join(home, ".agent-chat-mcp/chat.db");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(args, env = {}, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { HOME: home, PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(status);
  return status === 0 ? result.stdout : result.stderr;
}

function candidate() {
  for (const path of ["dist", "web", "package.json"]) {
    cpSync(join(root, path), join(home, path), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(home, "node_modules"), "junction");
  return join(home, "dist/index.js");
}

test("targeted setup leaves the default viewer enabled and preserves other registrations byte for byte", () => {
  const previous = '"other":{"n":1740000000000000001,"flag":true}';
  writeFileSync(config, '{"mcpServers":{' + previous + '},"setting":1}');
  run(["setup", "claude"]);
  const saved = readFileSync(config, "utf8");
  expect(saved).toContain(previous);
  expect(JSON.parse(saved).mcpServers["agent-chat"]).toEqual({ command: process.execPath, args: [original], env: {} });
  expect(run(["setup", "claude"])).toContain("Already configured");
  expect(readFileSync(config, "utf8")).toBe(saved);
  expect(existsSync(join(home, ".codex"))).toBe(false);
  expect(existsSync(database)).toBe(false);
  expect(run(["backup", "claude"], {}, 2)).toContain("Missing");
  expect(run(["doctor", "claude"], { AGENT_CHAT_DB: join(home, "other.db") }, 2)).toContain("Unset");
  expect(existsSync(database)).toBe(false);
});

test("switch and rollback preserve custom settings and messages added after the first backup", () => {
  const path = join(home, "shared.db");
  const store = new ChatStore(path);
  try {
    const room = mkRoom(store, "preserved").id;
    const sender = mkMember(store, room, "sender");
    const send = body => store.postMessage(room, sender, body, "text", [], null, null);
    run(["setup", "claude"], { AGENT_CHAT_DB: path });
    const settings = JSON.parse(readFileSync(config, "utf8"));
    const entry = settings.mcpServers["agent-chat"];
    expect(entry.env.AGENT_CHAT_DB).toBe(path);
    entry.env.KEEP = "yes";
    entry.timeout = 45;
    const before = JSON.stringify(settings);
    writeFileSync(config, before);
    send("in WAL");
    expect(existsSync(path + "-wal")).toBe(true);
    const file = run(["backup", "claude"]).trim().split("Verified Agent Chat backup: ")[1];
    const copy = openDatabase(file, { readonly: true, fileMustExist: true });
    try { expect(copy.prepare("SELECT body FROM messages").pluck().all()).toEqual(["in WAL"]); }
    finally { copy.close(); }
    const next = candidate();
    run(["upgrade", "claude", "--server", next]);
    expect(readFileSync(config, "utf8")).toBe(before.replace(original, next));
    expect(run(["doctor", "claude", "--running-commit", "other"], {}, 2)).toContain("Restart");
    send("after switch");
    run(["rollback", "claude", "--server", original]);
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(run(["doctor", "claude"])).toContain('"messages": 2');
    expect(store.db.prepare("SELECT body FROM messages ORDER BY id").pluck().all()).toEqual(["in WAL", "after switch"]);
  } finally { store.close(); }
});

test("a broken release or a layout change cannot alter settings or the original database", () => {
  run(["setup", "opencode"]);
  const store = new ChatStore(database);
  store.close();
  const path = join(home, ".config/opencode/opencode.jsonc");
  const saved = readFileSync(path, "utf8");
  const target = candidate();
  const source = readFileSync(target, "utf8");
  writeFileSync(target, "process.exit(1);");
  run(["upgrade", "opencode", "--server", target], {}, 2);
  expect(readFileSync(path, "utf8")).toBe(saved);
  writeFileSync(target, source + '\nimport { openDatabase as testOpen } from "../web/sqlite-native.mjs";\n' +
    'testOpen(process.env.AGENT_CHAT_DB).exec("CREATE TABLE incompatible (id INTEGER)");\n');
  expect(run(["upgrade", "opencode", "--server", target], {}, 2)).toContain("layout");
  expect(readFileSync(path, "utf8")).toBe(saved);
  const db = openDatabase(database, { readonly: true, fileMustExist: true });
  try { expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='incompatible'").get()).toBeUndefined(); }
  finally { db.close(); }
});

test("setup does not overwrite custom launchers or a different application database", () => {
  const custom = '{"mcpServers":{"agent-chat":{"command":"npx","args":["-y","multi-agent-collaboration-mcp"]}}}';
  writeFileSync(config, custom);
  expect(run(["setup", "claude"], {}, 2)).toContain("direct Node");
  expect(readFileSync(config, "utf8")).toBe(custom);
  const other = join(home, "other.db");
  const db = openDatabase(other);
  db.exec("CREATE TABLE other(id INTEGER)");
  db.close();
  writeFileSync(other + "-wal", "preserve");
  writeFileSync(other + "-shm", "also preserve");
  expect(run(["setup", "gemini"], { AGENT_CHAT_DB: other }, 2)).toContain("not an Agent Chat database");
  expect(readFileSync(other + "-wal", "utf8")).toBe("preserve");
  expect(readFileSync(other + "-shm", "utf8")).toBe("also preserve");
  expect(existsSync(join(home, ".gemini/settings.json"))).toBe(false);
});

test("a settings save during publication survives and the old settings are recoverable", () => {
  const before = '{"important":true}';
  writeFileSync(config, before);
  const hook = join(home, "save.mjs");
  writeFileSync(hook, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === ${JSON.stringify(config)}) fs.writeFileSync(to, '{"concurrent":true}', { flag: 'wx' });
      return link(from, to);
    };
    syncBuiltinESMExports();
  `);
  const failure = run(["setup", "claude"], { NODE_OPTIONS: "--import=" + hook }, 2);
  expect(failure).toContain("Settings changed during publication");
  expect(readFileSync(config, "utf8")).toBe('{"concurrent":true}');
  expect(readFileSync(failure.trim().split(" with ")[1], "utf8")).toBe(before);
});
