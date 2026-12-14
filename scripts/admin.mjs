#!/usr/bin/env node
// Operate on one global, direct Node registration. Never start a candidate on
// the user's database, remove a registration, or restore data during rollback.
import { spawnSync } from "node:child_process";
import {
  constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveDbPath } from "../web/config.mjs";
import { openDatabase, requireNodeApi } from "../web/sqlite-native.mjs";
import { checkDbFiles } from "../web/viewer.mjs";

const usage = 'Usage: agent-chat-admin COMMAND CLIENT [options]\n' +
  '  setup                Register this installation if absent.\n' +
  '  doctor [--running-commit COMMIT]   Compare with server_info.\n' +
  '  backup               Verify a standalone SQLite backup.\n' +
  '  upgrade [--server /release/dist/index.js]\n' +
  '  rollback --server /old/release/dist/index.js\n' +
  'Clients: codex, claude, antigravity, gemini, opencode.';
const name = "agent-chat";
const home = homedir();
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
function check(valid, message) {
  if (!valid) throw new Error(message);
}

function settingsPath(client) {
  const paths = {
    codex: join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml"),
    claude: join(home, ".claude.json"),
    antigravity: process.env.AGENT_CHAT_AGY_CONFIG ?? join(home, ".gemini/config/mcp_config.json"),
    gemini: join(home, ".gemini/settings.json"),
  };
  if (client === "opencode") {
    const base = join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "opencode/opencode.json");
    check(!stat(base) || !stat(base + "c"), "Found both OpenCode config files. Resolve the ambiguity first.");
    return stat(base) ? base : base + "c";
  }
  check(Object.hasOwn(paths, client), usage);
  return paths[client];
}

// Use Codex's own parser in a private home, including for the proposed edit.
function codexEntry(source) {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-codex-"));
  try {
    writeFileSync(join(dir, "config.toml"), source, { mode: 0o600 });
    const result = spawnSync("codex", ["mcp", "get", name, "--json"], {
      cwd: dir, env: { ...process.env, CODEX_HOME: dir }, encoding: "utf8", timeout: 15000,
    });
    if (result.status === 1 && !result.stdout.trim() &&
        result.stderr.trim() === "Error: No MCP server named 'agent-chat' found.") return undefined;
    check(result.status === 0, "Codex could not verify config.toml. Check the Codex CLI and settings.");
    const parsed = JSON.parse(result.stdout);
    check(parsed.name === name && parsed.transport?.type === "stdio", "Expected a direct Codex stdio server.");
    return parsed.transport;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function registration(client) {
  const path = settingsPath(client);
  check(isAbsolute(path), "Settings must use an absolute path.");
  const before = stat(path);
  check(!before || (before.isFile() && before.nlink === 1), "Expected a single regular settings file: " + path);
  const bytes = before ? readFileSync(path) : Buffer.alloc(0);
  const source = bytes.toString("utf8");
  check(Buffer.from(source).equals(bytes), "Invalid UTF-8. Settings left unchanged.");
  const local = client === "opencode";
  const key = local ? "mcp" : "mcpServers";
  let config, entry;
  if (client === "codex") entry = codexEntry(source);
  else {
    try { config = before ? JSON.parse(source) : {}; }
    catch { throw new Error("Expected plain JSON without comments or trailing commas. Left unchanged: " + path); }
    check(object(config) && (!Object.hasOwn(config, key) || object(config[key])), "Unsupported settings layout.");
    entry = config[key]?.[name];
  }
  let node = process.execPath, server, env;
  if (entry !== undefined) {
    const supported = local
      ? entry?.type === "local" && Array.isArray(entry.command) && entry.command.length === 2
      : (!entry?.type || entry.type === "stdio") && Array.isArray(entry?.args) && entry.args.length === 1;
    check(supported, "Only direct Node installations are supported. Leave custom launchers and npx settings intact.");
    node = local ? entry.command[0] : entry.command;
    server = local ? entry.command[1] : entry.args[0];
    env = local ? entry.environment : entry.env;
    check(typeof node === "string" && /^(node|node\.exe)$/i.test(basename(node)) &&
      typeof server === "string" && isAbsolute(server) && (env == null || object(env)),
      "Expected Node and an absolute server path. Custom launchers are unsupported.");
  }
  check(!env?.AGENT_CHAT_DB || !process.env.AGENT_CHAT_DB || env.AGENT_CHAT_DB === process.env.AGENT_CHAT_DB,
    "AGENT_CHAT_DB differs from the saved database. Verify the path and unset the override.");
  const db = env?.AGENT_CHAT_DB ?? process.env.AGENT_CHAT_DB;
  check(!server || db === undefined || env?.AGENT_CHAT_DB === db,
    "This registration has no saved database override. Unset AGENT_CHAT_DB to inspect the default, or verify the client environment separately.");
  check(db === undefined || (typeof db === "string" && isAbsolute(db) && db.trim() === db),
    "AGENT_CHAT_DB must be an absolute file path.");
  const database = resolveDbPath({ AGENT_CHAT_DB: db });
  return { path, before, source, client, key, config, entry, local, node, server, database, override: db };
}

function proposed(item, target) {
  const { client, key, config, entry, local, node, server, database } = item;
  let source = item.source;
  if (server) {
    const token = JSON.stringify(server);
    check(source.split(token).length === 2, "Cannot isolate the old server path. Settings left unchanged.");
    source = source.replace(token, () => JSON.stringify(target));
    if (local) entry.command[1] = target;
    else entry.args[0] = target;
  } else if (client === "codex") {
    source += "\n[mcp_servers.agent-chat]\ncommand = " + JSON.stringify(node) +
      "\nargs = [" + JSON.stringify(target) + "]\n";
    if (item.override) source += "[mcp_servers.agent-chat.env]\nAGENT_CHAT_DB = " + JSON.stringify(database) + "\n";
  } else {
    // Explicitly setting even the default DB turns off the automatic viewer.
    const env = item.override ? { AGENT_CHAT_DB: database } : {};
    const value = local ? { type: "local", command: [node, target], environment: env }
      : { command: node, args: [target], env };
    if (!item.before) source = "{}";
    const container = config[key] ?? config;
    const field = config[key] ? name : key;
    const matches = [...source.matchAll(config[key] ? new RegExp('"' + key + '"\\s*:\\s*\\{', "g") : /^\s*\{/g)];
    check(matches.length === 1, "Cannot isolate the server settings. File left unchanged.");
    const at = matches[0].index + matches[0][0].length;
    const comma = Object.keys(container).length ? "," : "";
    container[field] = config[key] ? value : { [name]: value };
    source = source.slice(0, at) + "\n  " + JSON.stringify(field) + ": " +
      JSON.stringify(container[field]) + comma + "\n" + source.slice(at);
  }
  if (client === "codex") {
    const parsed = codexEntry(source);
    check(server ? isDeepStrictEqual(parsed, entry) :
      parsed?.command === node && isDeepStrictEqual(parsed.args, [target]) && parsed.env?.AGENT_CHAT_DB === item.override,
      "Codex did not read back the intended settings.");
  } else check(isDeepStrictEqual(JSON.parse(source), config), "Unexpected change to other settings.");
  return source;
}

function publish({ path, before, source }, updated) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(parent, ".agent-chat-settings-"));
  const backup = join(folder, "previous");
  const staged = join(folder, "next");
  let captured = false, published = false;
  const matches = file => {
    const s = stat(file);
    return s?.dev === before.dev && s.ino === before.ino && s.nlink === 1 &&
      s.mode === before.mode && readFileSync(file, "utf8") === source;
  };
  try {
    writeFileSync(staged, updated, { flag: "wx", mode: before ? before.mode & 0o777 : 0o600, flush: true });
    if (before) {
      check(matches(path), "Settings changed during the upgrade. Retry after closing the client.");
      renameSync(path, backup);
      captured = true;
      check(matches(backup), "Concurrent settings change detected.");
    }
    // Never overwrite a new file another client saved during the switch.
    linkSync(staged, path);
    published = true;
    check((!captured || matches(backup)) && readFileSync(path, "utf8") === updated,
      "A client saved settings during installation. Inspect " + path + (captured ? " and " + backup : ""));
    if (captured) console.log("Previous settings retained at " + backup);
  } catch (error) {
    if (captured && !published) {
      try { linkSync(backup, path); unlinkSync(backup); captured = false; }
      catch { throw new Error("Settings changed during publication. Compare " + path + " with " + backup); }
    }
    throw error;
  } finally {
    if (captured) rmSync(staged, { force: true });
    else rmSync(folder, { recursive: true, force: true });
  }
}

function identity(db) {
  check(db.pragma("application_id", { simple: true }) === 0x41494348, "Expected an Agent Chat database.");
  const id = db.prepare("SELECT database_id FROM database_identity WHERE singleton=1").pluck().get();
  check(typeof id === "string" && /^[0-9a-f]{32}$/.test(id), "Invalid database identity.");
  return {
    id, messages: db.prepare("SELECT count(*) FROM messages").pluck().get(),
    version: db.pragma("user_version", { simple: true }),
    schema: db.prepare("SELECT sql FROM sqlite_schema ORDER BY type, name").pluck().all(),
  };
}

async function snapshot(path, save) {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  check(before?.isFile() && before.nlink === 1n, "Missing or aliased Agent Chat database: " + path);
  checkDbFiles({ path, dev: before.dev, ino: before.ino });
  const db = openDatabase(path, { readonly: true, fileMustExist: true });
  try {
    db.exec("BEGIN");
    const state = identity(db);
    if (!save) return { state };
    const base = join(home, ".agent-chat-mcp/backups");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(base, "chat-" + Date.now() + "-"));
    const partial = join(dir, "chat.partial");
    writeFileSync(partial, "", { flag: "wx", mode: 0o600 });
    await db.backup(partial, { progress: () => 1024 });
    const copy = openDatabase(partial, { fileMustExist: true });
    try {
      copy.pragma("journal_mode = DELETE");
      check(isDeepStrictEqual(identity(copy), state) &&
        copy.pragma("integrity_check", { simple: true }) === "ok" && !copy.prepare("PRAGMA foreign_key_check").get(),
        "Backup failed verification.");
    } finally { copy.close(); }
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    check(current?.dev === before.dev && current.ino === before.ino, "Database replaced during backup.");
    const file = join(dir, "chat.db");
    renameSync(partial, file);
    console.log("Verified Agent Chat backup: " + file);
    return { state, file };
  } finally { db.close(); }
}

async function probe(node, target, build, backup) {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-probe-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "agent-chat-admin", version: "1" });
  try {
    if (backup) copyFileSync(backup.file, db, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await client.connect(new StdioClientTransport({
      command: node, args: [target], env: { AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off", HOME: dir },
    }), { timeout: 15000 });
    const result = await client.callTool({ name: "server_info", arguments: {} }, undefined, { timeout: 15000 });
    const info = JSON.parse(result.content[0].text);
    check(!result.isError && info.name === "agent-chat-mcp" && info.commit === build.commit &&
      info.artifact_hash === build.artifact_hash && !info.stale, "Release failed its server_info check.");
    const { state } = await snapshot(db, false);
    check(!backup || isDeepStrictEqual(state, backup.state), "Release changed the database layout, identity or message count.");
  } finally {
    try { await client.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

function release(server) {
  check(isAbsolute(server) && basename(server) === "index.js" && basename(dirname(server)) === "dist" &&
    stat(server)?.isFile(), "Expected an existing absolute /release/dist/index.js path.");
  const pkg = JSON.parse(readFileSync(join(dirname(server), "../package.json"), "utf8"));
  const build = JSON.parse(readFileSync(join(dirname(server), "build-info.json"), "utf8"));
  check(pkg.name === "multi-agent-collaboration-mcp" && build.commit && build.artifact_hash,
    "Expected a stamped Agent Chat release.");
  return build;
}

async function main() {
  requireNodeApi();
  const { values, positionals: [action, client, ...extra] } = parseArgs({
    allowPositionals: true, options: { server: { type: "string" }, "running-commit": { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) return console.log(usage);
  check(["setup", "doctor", "backup", "upgrade", "rollback"].includes(action) && !extra.length &&
    (values.server === undefined || ["upgrade", "rollback"].includes(action)) &&
    (values["running-commit"] === undefined || (action === "doctor" && values["running-commit"])) &&
    (action !== "rollback" || values.server), usage);
  const item = registration(client);
  const { node, server, database } = item;
  check(server || action === "setup", "No Agent Chat registration for " + client + ". Use setup first.");
  if (action === "backup") return snapshot(database, true);
  const runtime = spawnSync(node, ["-p", "process.versions.napi"], { timeout: 5000, encoding: "utf8" });
  check(runtime.status === 0 && Number(runtime.stdout) >= 10, "Configured Node is missing or lacks Node-API 10: " + node);
  if (action === "doctor") {
    const build = release(server);
    const { state } = await snapshot(database, false);
    const running = values["running-commit"];
    console.log(JSON.stringify({ client, node, server, database, database_source: item.override ? "saved" : "default",
      database_id: state.id, messages: state.messages,
      configured_commit: build.commit, artifact_hash: build.artifact_hash, running_commit: running ?? null }, null, 2));
    check(!running || running === build.commit, "Running build differs. Restart the client and recheck server_info.");
    if (!running) console.log("Running build unverified. Compare server_info or pass --running-commit.");
    return;
  }
  const target = values.server ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const build = release(target);
  check(!realpathSync(target).split(/[\\/]/).includes("_npx"), "Use a lasting installation outside the npx cache.");
  if (server === target) {
    if (stat(database) || action !== "setup") await snapshot(database, false);
    return console.log("Already configured. No settings changed.");
  }
  check(!server || action !== "setup", "Already registered elsewhere. Use upgrade for a compatible local release.");
  if (server && action === "upgrade") release(server);
  if (server && !values.server && stat(join(dirname(target), "../src"))) {
    throw new Error("From a source checkout, select a separate built release with upgrade CLIENT --server /release/dist/index.js.");
  }
  const updated = proposed(item, target);
  const backup = server || stat(database) ? await snapshot(database, true) : null;
  await probe(node, target, build, backup);
  if (backup) {
    const { state } = await snapshot(database, false);
    check(state.id === backup.state.id && state.version === backup.state.version && isDeepStrictEqual(state.schema, backup.state.schema),
      "Database changed during verification. Settings left unchanged.");
  } else check(!stat(database), "Database appeared during setup. Retry to verify it before registering.");
  publish(item, updated);
  console.log("Configured " + client + " for " + build.commit + " with " + database + ". Restart it and verify server_info.");
  if (action === "upgrade") console.log("Previous server for rollback --server: " + server);
}

main().catch(error => {
  console.error("agent-chat-admin: " + error.message);
  process.exitCode = 2;
});
