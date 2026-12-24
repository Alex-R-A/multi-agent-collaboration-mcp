#!/usr/bin/env node
// Operate on one global, direct Node registration. Never start a candidate on
// the user's database, remove a registration, or restore data during rollback.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants, copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { checkLaunchArgs, configPath, loadConfig, resolveDbPath, windowsCodexTarget } from "../web/config.mjs";
import { openDatabase, requireNodeApi } from "../web/sqlite-native.mjs";
import { checkDbFiles } from "../web/viewer.mjs";
import { checkSettingsRecovery } from "./settings-recovery.mjs";

const usage = `Usage:
  agent-chat-admin [--help | --version]
  agent-chat-admin setup CLIENT
      Register this installation if absent. Restart the client and check server_info.
  agent-chat-admin doctor CLIENT [--running-commit COMMIT] [--running-artifact-hash HASH]
      Check settings, installed files and database. Compare with values from server_info.
  agent-chat-admin backup CLIENT
      Save and verify a standalone SQLite backup.
  agent-chat-admin upgrade CLIENT [--server /release/dist/index.js]
  agent-chat-admin rollback CLIENT --server /old/release/dist/index.js
      Switch one client between compatible releases. Keep the current data.
Clients: codex, claude, antigravity, opencode.`;
// Gemini CLI was a client until Google replaced it with Antigravity. An old guide
// or an old registration can still name it, so the refusal says what happened.
const geminiRemoved = "gemini is no longer a client: Google replaced Gemini CLI with Antigravity. " +
  "Use antigravity. An agent-chat entry left in ~/.gemini/settings.json is not updated any more; remove it there by hand.";
const name = "agent-chat";
const home = homedir();
const stat = path => lstatSync(path, { throwIfNoEntry: false });
// Backup and settings-copy names say when (UTC) and why they were made, then
// mkdtemp adds six random characters so two runs in one minute cannot collide.
const stamp = why => new Date().toISOString().slice(0, 16).replace(":", "").replace("T", "-") + "Z-" + why + "-";
// Count and size of earlier copies, from names and sizes only; nothing is opened.
function copies(folder, prefix) {
  let count = 0, bytes = 0;
  for (const name of stat(folder)?.isDirectory() ? readdirSync(folder) : []) {
    if (!name.startsWith(prefix) || !stat(join(folder, name))?.isDirectory()) continue;
    count++;
    for (const file of readdirSync(join(folder, name))) bytes += stat(join(folder, name, file))?.size ?? 0;
  }
  return { folder, count, bytes };
}
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
function check(valid, message) {
  if (!valid) throw new Error(message);
}

const paths = {
  codex: join(process.env.CODEX_HOME || join(home, ".codex"), "config.toml"),
  claude: join(process.env.CLAUDE_CONFIG_DIR || home, ".claude.json"),
  antigravity: process.env.AGENT_CHAT_AGY_CONFIG || join(home, ".gemini/config/mcp_config.json"),
  opencode: join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "opencode/opencode.json"),
};

function settingsPath(client) {
  if (client === "opencode") {
    const base = paths.opencode;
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
    const args = ["mcp", "get", name, "--json"];
    const target = process.platform === "win32" ? windowsCodexTarget(process.env, args) : { file: "codex", args };
    const result = spawnSync(target.file, target.args, {
      cwd: dir, env: { ...process.env, CODEX_HOME: dir }, encoding: "utf8", timeout: 15000,
    });
    check(result.error?.code !== "ENOENT", "Cannot find the Codex CLI. Check the launcher on PATH.");
    if (result.status === 1 && !result.stdout.trim()) {
      // Codex can skip creating helper binaries in our disposable home.
      // No other diagnostic should turn a failed lookup into a new registration.
      const lines = result.stderr.trim().split(/\r?\n/);
      const missing = lines.pop() === "Error: No MCP server named 'agent-chat' found.";
      if (missing && (!lines.length || (lines.length === 1 &&
        lines[0].startsWith("WARNING: proceeding, even though we could not create PATH aliases: Cannot create Codex helper binaries because CODEX_HOME resolves to ") &&
        lines[0].includes(" under the system temporary directory ")))) return undefined;
    }
    check(result.status === 0, "Codex could not verify config.toml. Check the Codex CLI and settings.");
    const parsed = JSON.parse(result.stdout);
    check(parsed.name === name && parsed.transport?.type === "stdio", "Expected a direct Codex stdio server.");
    return parsed;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function registration(client) {
  const path = settingsPath(client);
  check(isAbsolute(path), "Settings must use an absolute path.");
  const before = stat(path);
  checkSettingsRecovery(path, before);
  check(!before || (before.isFile() && before.nlink === 1), "Expected a single regular settings file: " + path);
  const bytes = before ? readFileSync(path) : Buffer.alloc(0);
  const source = bytes.toString("utf8");
  check(Buffer.from(source).equals(bytes), "Invalid UTF-8. Settings left unchanged.");
  const local = client === "opencode";
  const key = local ? "mcp" : "mcpServers";
  const keys = [key];
  let config, entry, disabled;
  if (client === "codex") {
    const saved = codexEntry(source);
    entry = saved?.transport;
    disabled = saved?.enabled === false;
  } else {
    try { config = before ? JSON.parse(source) : {}; }
    catch { throw new Error("Expected plain JSON without comments or trailing commas. Left unchanged: " + path); }
    check(object(config) && (!Object.hasOwn(config, key) || object(config[key])), "Unsupported settings layout.");
    let servers = config[key] ?? {};
    if (local) {
      // V2 uses mcp.servers. Keep an existing flat registration in place.
      check(!Object.hasOwn(servers, "servers") || object(servers.servers), "Unsupported OpenCode servers layout.");
      check(!Object.hasOwn(servers, name) || !Object.hasOwn(servers.servers ?? {}, name),
        "Found two OpenCode Agent Chat registrations. Resolve the ambiguity first.");
      if (!Object.hasOwn(servers, name) && (servers.servers || Object.keys(servers).every(k => k === "timeout"))) {
        keys.push("servers");
        servers = servers.servers ?? {};
      }
    }
    entry = servers[name];
    disabled = entry?.enabled === false || entry?.disabled === true;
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
  const saved = env?.AGENT_CHAT_DB;
  check(saved === undefined || typeof saved === "string", "AGENT_CHAT_DB must be a string in " + path);
  const savedDb = saved?.trim() ? saved : undefined;
  const shellDb = process.env.AGENT_CHAT_DB?.trim() ? process.env.AGENT_CHAT_DB : undefined;
  check(!savedDb || !shellDb || savedDb === shellDb,
    "AGENT_CHAT_DB differs from the saved database. Verify the path and unset the override.");
  const db = savedDb ?? shellDb;
  check(!server || db === undefined || savedDb === db,
    "This registration has no saved database override. Unset AGENT_CHAT_DB to inspect the default, or verify the client environment separately.");
  check(db === undefined || (isAbsolute(db) && db.trim() === db),
    "AGENT_CHAT_DB must be an absolute file path.");
  const environment = { ...process.env, ...env, AGENT_CHAT_DB: db };
  // The server's homedir() sees the client's environment. The admin process
  // still uses its own home for locating the client settings and saving backups.
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  if (db === undefined && env?.[homeKey] !== undefined) {
    const savedHome = env[homeKey];
    check(typeof savedHome === "string" && isAbsolute(savedHome),
      homeKey + " must be an absolute directory to identify the client's default chat database.");
    // Only for resolving the database and config.json here. Keep the viewer's
    // default behavior by leaving the actual registration without a DB override.
    environment.AGENT_CHAT_DB = join(savedHome, ".agent-chat-mcp", "chat.db");
  }
  const database = resolveDbPath(environment);
  return { path, before, source, client, keys, config, entry, local, node, server, database, override: db, environment, disabled };
}

// Locate just the requested object in already validated JSON. Project
// settings can contain the same map and even the same executable path.
// Editing the original text preserves whitespace and large numeric tokens.
function objectRange(source, keys) {
  const stack = [];
  let key, start, end;
  for (const { 0: token, index } of source.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
    if (token[0] === '"') {
      key = token;
      continue;
    }
    if (token === "{" || token === "[") {
      stack.push(key && JSON.parse(key));
      if (token === "{" && stack.length === keys.length + 1 && keys.every((k, i) => stack[i + 1] === k)) {
        check(start === undefined, "Duplicate server settings. File left unchanged.");
        start = index + 1;
      }
    } else {
      if (start !== undefined && end === undefined && stack.length === keys.length + 1) end = index;
      stack.pop();
    }
    key = undefined;
  }
  check(end !== undefined, "Cannot isolate the server settings. File left unchanged.");
  return [start, end];
}

function proposed(item, target) {
  const { client, keys, config, entry, local, node, server, database } = item;
  let source = item.source;
  if (server) {
    let [start, end] = client === "codex" ? [0, source.length] : objectRange(source, [...keys, name]);
    if (client === "codex") {
      // Scope the edit when the registration has a dedicated TOML table.
      // Codex must still read back exactly the proposed transport below.
      const table = /^[ \t]*\[mcp_servers\.(?:agent-chat|"agent-chat"|'agent-chat')\][ \t]*(?:#.*)?$/m.exec(source);
      if (table) {
        start = table.index + table[0].length;
        const next = source.slice(start).search(/^[ \t]*\[/m);
        if (next !== -1) end = start + next;
      }
    }
    const section = source.slice(start, end);
    const ambiguous = "Cannot isolate the old server path. Settings left unchanged.";
    let token, offset;
    if (client === "codex") {
      token = JSON.stringify(server);
      if (!section.includes(token) && !server.includes("'")) token = "'" + server + "'";
      check(section.split(token).length === 2, ambiguous);
      offset = section.indexOf(token);
    } else {
      // Equivalent JSON strings can use different slash and Unicode escapes.
      for (const { 0: literal, index } of section.matchAll(/"(?:\\.|[^"\\])*"/g)) {
        if (JSON.parse(literal) !== server) continue;
        check(token === undefined, ambiguous);
        token = literal;
        offset = index;
      }
      check(token !== undefined, ambiguous);
    }
    source = source.slice(0, start + offset) + JSON.stringify(target) + source.slice(start + offset + token.length);
    if (local) entry.command[1] = target;
    else entry.args[0] = target;
  } else if (client === "codex") {
    source += "\n[mcp_servers.agent-chat]\ncommand = " + JSON.stringify(node) +
      "\nargs = [" + JSON.stringify(target) + "]\n";
    if (item.override) source += "[mcp_servers.agent-chat.env]\nAGENT_CHAT_DB = " + JSON.stringify(database) + "\n";
  } else {
    // Explicitly setting even the default DB turns off the automatic viewer.
    const env = item.override ? { AGENT_CHAT_DB: database } : {};
    let value = local ? { type: "local", command: [node, target], environment: env }
      : { command: node, args: [target], env };
    if (!item.before) source = "{}";
    let container = config, depth = 0;
    while (depth < keys.length && Object.hasOwn(container, keys[depth])) container = container[keys[depth++]];
    const [at] = objectRange(source, keys.slice(0, depth));
    const fields = [...keys, name];
    for (let i = fields.length - 1; i > depth; i--) value = { [fields[i]]: value };
    const field = fields[depth];
    const comma = Object.keys(container).length ? "," : "";
    container[field] = value;
    source = source.slice(0, at) + "\n  " + JSON.stringify(field) + ": " +
      JSON.stringify(container[field]) + comma + "\n" + source.slice(at);
  }
  if (client === "codex") {
    const saved = codexEntry(source);
    const parsed = saved?.transport;
    check((saved?.enabled === false) === item.disabled && (server ? isDeepStrictEqual(parsed, entry) :
      parsed?.command === node && isDeepStrictEqual(parsed.args, [target]) && parsed.env?.AGENT_CHAT_DB === item.override),
      "Codex did not read back the intended settings.");
  } else check(isDeepStrictEqual(JSON.parse(source), config), "Unexpected change to other settings.");
  return source;
}

function publish({ path, before, source }, updated, action) {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(parent, ".agent-chat-settings-" + stamp(action)));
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
  const markers = createHash("sha256");
  for (const row of db.prepare(
    "SELECT room_id, agent_id, last_read_seq FROM memberships ORDER BY room_id, agent_id",
  ).raw().iterate()) markers.update(JSON.stringify(row) + "\n");
  return {
    markers: markers.digest("hex"),
    id, messages: db.prepare("SELECT count(*) FROM messages").pluck().get(),
    version: db.pragma("user_version", { simple: true }),
    schema: db.prepare("SELECT name, sql FROM sqlite_schema ORDER BY type, name").all(),
  };
}

async function snapshot(path, save, expected, why) {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before) {
    checkNewDatabase(path);
    throw new Error("Missing Agent Chat database at " + path +
      ". For a new installation, connect the configured client once. If you expected history, verify the path and backups before starting.");
  }
  check(before.isFile() && before.nlink === 1n, "Expected a regular Agent Chat database without links at " + path);
  check(!expected || (expected.dev === before.dev && expected.ino === before.ino),
    "Database replaced during verification. Settings left unchanged.");
  checkDbFiles({ path, dev: before.dev, ino: before.ino });
  const db = openDatabase(path, { readonly: true, fileMustExist: true });
  let pending;
  try {
    db.exec("BEGIN");
    const state = identity(db);
    if (!save) return { state };
    const base = join(home, ".agent-chat-mcp/backups");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync(join(base, "chat-" + stamp(why)));
    pending = dir;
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
    pending = undefined;
    console.error(`Backed up ${path} (database ${state.id}, ${state.messages} ${state.messages === 1 ? "message" : "messages"}).`);
    console.log("Verified Agent Chat backup: " + file);
    return { state, file, source: before };
  } finally {
    db.close();
    if (pending) {
      // A replaced source could make the partial copy the only one left.
      try {
        const current = lstatSync(path, { bigint: true });
        if (current.dev === before.dev && current.ino === before.ino && current.size >= before.size) {
          rmSync(pending, { recursive: true });
          pending = undefined;
        }
      } catch {}
      if (pending) console.error("Unverified backup retained for inspection at " + pending);
    }
  }
}

async function probe(node, target, build, backup) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-probe-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "agent-chat-admin", version: "1" });
  try {
    if (backup) copyFileSync(backup.file, db, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    const transport = new StdioClientTransport({
      command: node, args: [target], stderr: "pipe", env: { AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off", HOME: dir },
    });
    let diagnostics = "";
    transport.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-4096); });
    try { await client.connect(transport, { timeout: 15000 }); }
    catch (error) {
      const reason = /^\w*Error: (.+)$/m.exec(diagnostics)?.[1] ?? error.message;
      throw new Error("Could not start " + target + " on the test database. Settings unchanged. " + reason.slice(0, 500));
    }
    const result = await client.callTool({ name: "server_info", arguments: {} }, undefined, { timeout: 15000 });
    const info = JSON.parse(result.content[0].text);
    check(!result.isError && info.name === "agent-chat-mcp" && info.commit === build.commit &&
      info.artifact_hash === build.artifact_hash && !info.stale, "Release failed its server_info check.");
    const { state } = await snapshot(db, false);
    if (backup) {
      const { schema, ...data } = state;
      const { schema: previous, ...saved } = backup.state;
      check(isDeepStrictEqual(data, saved), "Release changed database identity, version, message count or read markers.");
      if (!isDeepStrictEqual(schema, previous)) {
        // Only the known same-format upgrade may change the probe schema.
        const { ChatStore } = await import("../dist/db.js");
        const reference = new ChatStore(":memory:");
        const changed = new Set(["idx_messages_reply", "idx_messages_supersedes", "idx_messages_room_ids", "idx_claims_room_key",
          "idx_memberships_join_order", "idx_claims_holder", "idx_claims_expiry", "deleted_catch_up",
          "sqlite_autoindex_deleted_catch_up_1", "keep_deleted_catch_up"]);
        // Published 0.20.0 predates assignments and the current-member index.
        // Permit additions only, never a rewrite of these objects.
        for (const name of ["assignment_events", "idx_assignment_latest", "idx_assignment_roots", "idx_memberships_room_present"]) {
          if (!previous.some(row => row.name === name)) changed.add(name);
        }
        const unchanged = rows => rows.filter(row => !changed.has(row.name));
        try {
          check(isDeepStrictEqual(unchanged(schema), unchanged(previous)) &&
            isDeepStrictEqual(schema, identity(reference.db).schema), "Release changed the database layout.");
        } finally { reference.close(); }
      }
    }
  } finally {
    try { await client.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

async function release(server, verifyFiles = true) {
  check(isAbsolute(server) && basename(server) === "index.js" && basename(dirname(server)) === "dist" &&
    stat(server)?.isFile(), "Expected an existing absolute /release/dist/index.js path.");
  const pkg = JSON.parse(readFileSync(join(dirname(server), "../package.json"), "utf8"));
  const build = JSON.parse(readFileSync(join(dirname(server), "build-info.json"), "utf8"));
  check(pkg.name === "multi-agent-collaboration-mcp" && build.commit && build.artifact_hash,
    "Expected a stamped Agent Chat release.");
  if (verifyFiles) {
    // Older manifests listed whole directories. Check the core files and
    // binaries as well as all individually listed runtime assets.
    check(object(pkg.bin) && Array.isArray(pkg.files), "Incomplete Agent Chat package manifest for " + server);
    if (build.file_hashes === undefined) {
      console.error("Older build stamp. File contents cannot be verified for " + server);
    } else {
      check(object(build.file_hashes), "Invalid file checksums for " + server);
    }
    const files = new Set(["dist/db.js", "web/index.html", ...Object.values(pkg.bin), ...pkg.files]);
    for (const file of files) {
      if (!file.startsWith("dist/") && !file.startsWith("web/") && !file.startsWith("scripts/")) continue;
      const path = join(dirname(server), "..", file);
      const entry = stat(path);
      check(entry?.isFile() && entry.size > 0, "Incomplete Agent Chat release at " + path +
        ". Rebuild the checkout or switch to a complete installation. Keep your settings and database.");
      if (build.file_hashes && file !== "dist/build-info.json") {
        const expected = build.file_hashes[file];
        check(typeof expected === "string", "Missing build checksum for " + file);
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        check(hash.digest("hex") === expected, "File differs from the build stamp at " + path +
          ". Rebuild the checkout or use a complete release. Keep your settings and database.");
      }
    }
  }
  return build;
}

// Compare paths even before the database or client settings have been created.
function installationPath(path) {
  let parent = path;
  const missing = [];
  while (!existsSync(parent)) {
    missing.unshift(basename(parent));
    const next = dirname(parent);
    check(next !== parent, "Could not resolve installation path: " + path);
    parent = next;
  }
  return join(realpathSync.native(parent), ...missing);
}

// The first launch can create a database. Recovery files alone are not a fresh installation.
function checkNewDatabase(path) {
  check(!stat(path), "Database appeared during verification. Retry to check it.");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    check(!stat(path + suffix), "Missing database but found " + path + suffix +
      ". Keep the files together and verify the database path before starting.");
  }
}

async function main() {
  checkLaunchArgs();
  const { tokens, values, positionals: [action, typedClient, ...extra] } = parseArgs({
    tokens: true, allowPositionals: true,
    options: { server: { type: "string" }, "running-commit": { type: "string" },
      "running-artifact-hash": { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(usage);
  requireNodeApi();
  check(String(typedClient).toLowerCase() !== "gemini", geminiRemoved);
  check(tokens.filter(token => token.kind === "option").length === Object.keys(values).length, "Specify each option only once.\n" + usage);
  const actions = ["setup", "doctor", "backup", "upgrade", "rollback"];
  // A client name is accepted in any letter case: "setup Claude" means claude.
  const client = typedClient !== undefined && Object.hasOwn(paths, typedClient.toLowerCase()) ? typedClient.toLowerCase() : typedClient;
  // Name the mistake before the usage. The usage alone leaves the reader to
  // compare their line with twelve others.
  const mistake = action === undefined ? "Give a command: " + actions.join(", ") + "."
    : !actions.includes(action)
      ? "Unknown command " + action + "." + ({ update: " Did you mean upgrade?", install: " Did you mean setup?" }[action] ?? "")
    : client === undefined ? action + " needs a client name."
    : !Object.hasOwn(paths, client) ? "Unknown client " + client + "."
    : extra.length ? "Unexpected extra word: " + extra[0] + "."
    : action === "rollback" && !values.server ? "rollback needs --server PATH, the old release's dist/index.js."
    : "";
  check(!mistake, mistake + "\n" + usage);
  check(actions.includes(action) && !extra.length &&
    (values.server === undefined || ["upgrade", "rollback"].includes(action)) &&
    (values["running-commit"] === undefined || (action === "doctor" && values["running-commit"])) &&
    (values["running-artifact-hash"] === undefined || (action === "doctor" && /^[0-9a-f]{64}$/.test(values["running-artifact-hash"]))) &&
    (action !== "rollback" || values.server), usage);
  const item = registration(client);
  const { node, server, database } = item;
  check(server || action === "setup", "No Agent Chat registration for " + client + ". Use setup first.");
  if (action === "backup") return snapshot(database, true, undefined, "manual");
  if (item.disabled) {
    check(action !== "setup" && action !== "doctor", "Agent Chat is disabled in " + item.path + ". Enable it there if intended. Settings unchanged.");
    console.error("Agent Chat will stay disabled in " + client + ".");
  }
  if (server && action !== "rollback" && !stat(server)) {
    throw new Error("Missing registered server at " + server + ". Keep the settings. Close " + client +
      " and run agent-chat-admin rollback " + client + " --server /working/release/dist/index.js.");
  }
  const dbPath = installationPath(database);
  // Missing names cannot be resolved with realpath. Reserve case variants
  // on platforms where two such names commonly refer to the same file.
  const pathKey = path => process.platform === "darwin" || process.platform === "win32"
    ? path.normalize().toLowerCase() : path;
  const overlaps = (a, b) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
  const runtimePaths = [
    dbPath, join(dirname(dbPath), ".agent-chat-pollers"),
    ...["-wal", "-shm", "-journal", ".issues.jsonl", ".issues.jsonl.1", ".issues.jsonl.rotate",
      ".allow-terminal-nudges"].map(suffix => dbPath + suffix),
  ].map(pathKey);
  const chatConfig = configPath(item.environment);
  const configFile = pathKey(installationPath(chatConfig));
  check(!runtimePaths.some(file => overlaps(configFile, file)),
    "Choose a separate database file. Agent Chat settings at " + chatConfig + " conflict with storage for " + database + ".");
  runtimePaths.push(configFile);
  for (const path of [...Object.values(paths), paths.opencode + "c"]) {
    const settingsFile = pathKey(installationPath(path));
    check(!runtimePaths.some(file => overlaps(settingsFile, file)),
      "Choose a separate database file. Client settings at " + path + " conflict with storage for " + database + ".");
  }
  if (action === "setup" && !stat(database)) checkNewDatabase(database);
  // The isolated probe deliberately disables the viewer and cannot see these settings.
  for (const key of ["AGENT_CHAT_VIEWER", "AGENT_CHAT_VIEWER_PORT", "AGENT_CHAT_MAX_WAIT_SECONDS"]) {
    check(item.environment[key] === undefined || typeof item.environment[key] === "string", key + " must be a string in " + item.path);
  }
  const settings = loadConfig(item.environment);
  if (!isAbsolute(node)) {
    console.error("This check resolves Node in the admin shell. The client's PATH or working directory may differ. " +
      "Use an absolute Node path in the registration to verify the same executable.");
  }
  const runtime = spawnSync(node, ["-p", "process.versions.napi"], { timeout: 5000, encoding: "utf8" });
  check(runtime.status === 0 && Number(runtime.stdout) >= 10, "Configured Node is missing or lacks Node-API 10: " + node +
    ". Close the client and check the agent-chat command in " + item.path + ". This admin command uses " + process.execPath + ".");
  if (action === "doctor") {
    const build = await release(server);
    const { state } = await snapshot(database, false);
    const running = values["running-commit"];
    const runningHash = values["running-artifact-hash"];
    console.log(JSON.stringify({ client, node, server, database, database_source: item.override ? "saved" : "default",
      config_path: settings.configPath, viewer_enabled: settings.viewerMode === "on" || (settings.viewerMode === "default" && !item.override),
      viewer_port: settings.viewerPort,
      database_id: state.id, messages: state.messages,
      configured_commit: build.commit, artifact_hash: build.artifact_hash, running_commit: running ?? null,
      running_artifact_hash: runningHash ?? null, files_verified: !!build.file_hashes,
      backups: copies(join(home, ".agent-chat-mcp/backups"), "chat-"),
      settings_copies: copies(dirname(item.path), ".agent-chat-settings-") }, null, 2));
    check((!running || running === build.commit) && (!runningHash || runningHash === build.artifact_hash),
      "Running build differs. Restart the client and recheck server_info.");
    if (!runningHash) console.error("Running build unverified. Pass --running-artifact-hash from server_info. A commit alone can match different builds.");
    return;
  }
  const target = values.server ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const build = await release(target);
  check(!realpathSync(target).split(/[\\/]/).includes("_npx"), "Use a lasting installation outside the npx cache.");
  // Repeat setup preserves directory aliases. An explicit upgrade can pin
  // the registration to a different spelling of the same release.
  if (server === target || (action === "setup" && server && stat(server)?.isFile() &&
      realpathSync.native(server) === realpathSync.native(target))) {
    if (action === "setup" && !stat(database)) {
      checkNewDatabase(database);
      return console.log("Already configured. No database at " + database + ". First launch creates it. If you expected existing chat data, check the path before restarting.");
    }
    await snapshot(database, false);
    return console.log("Already configured. No settings changed.");
  }
  check(!server || action !== "setup", "Already registered elsewhere. Use upgrade for a compatible local release.");
  // A broken installation must still be replaceable by a verified one.
  if (server && action === "upgrade") await release(server, false);
  if (server && !values.server && stat(join(dirname(target), "../src"))) {
    throw new Error("From a source checkout, select a separate built release with upgrade CLIENT --server /release/dist/index.js.");
  }
  const updated = proposed(item, target);
  const backup = server || stat(database) ? await snapshot(database, true, undefined, "before-" + action) : null;
  await probe(node, target, build, backup);
  if (backup) {
    const { state } = await snapshot(database, false, backup.source);
    check(state.id === backup.state.id && state.version === backup.state.version && isDeepStrictEqual(state.schema, backup.state.schema),
      "Database changed during verification. Settings left unchanged.");
  } else {
    checkNewDatabase(database);
    check(installationPath(database) === dbPath, "Database path changed during setup. Settings left unchanged.");
  }
  publish(item, updated, action);
  console.log("Configured " + client + " for " + build.commit + " with " + database + "." +
    (item.disabled ? " Agent Chat remains disabled." : " Restart " + client + " and check server_info."));
  if (action === "upgrade") console.log("Previous server for rollback --server: " + server);
}

main().catch(error => {
  console.error("agent-chat-admin: " + error.message);
  process.exitCode = 2;
});
