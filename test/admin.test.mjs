import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { openDatabase } from "../web/sqlite-native.mjs";
import { windowsCodexTarget } from "../web/config.mjs";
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
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(status);
  return status === 0 ? result.stdout : result.stderr;
}

function candidate() {
  for (const path of ["dist", "web", "scripts", "package.json"]) {
    cpSync(join(root, path), join(home, path), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(home, "node_modules"), "junction");
  return join(home, "dist/index.js");
}

// Probe tests intentionally change the candidate's behavior. Give those
// candidates a matching stamp so they reach the isolated runtime checks.
function stampCandidate() {
  const result = spawnSync(process.execPath, [join(home, "scripts/stamp-build.mjs")], {
    cwd: home, encoding: "utf8", timeout: 20000,
  });
  expect(result.status, result.stderr).toBe(0);
}

test("targeted setup leaves the default viewer enabled and preserves other registrations byte for byte", () => {
  const previous = '"other":{"n":1740000000000000001,"flag":true}';
  writeFileSync(config, '{"mcpServers":{' + previous + '},"setting":1}');
  const unrelated = join(home, "other-client.json");
  symlinkSync(join(home, "missing.json"), unrelated);
  run(["setup", "claude"], { AGENT_CHAT_AGY_CONFIG: unrelated });
  const saved = readFileSync(config, "utf8");
  expect(saved).toContain(previous);
  expect(JSON.parse(saved).mcpServers["agent-chat"]).toEqual({ command: process.execPath, args: [original], env: {} });
  expect(run(["setup", "claude"])).toContain("First launch creates it");
  expect(readFileSync(config, "utf8")).toBe(saved);
  expect(existsSync(join(home, ".codex"))).toBe(false);
  expect(existsSync(database)).toBe(false);
  expect(run(["backup", "claude"], {}, 2)).toContain("Missing");
  expect(run(["doctor", "claude"], {}, 2)).toContain("connect the configured client once");
  expect(run(["doctor", "claude"], { AGENT_CHAT_DB: join(home, "other.db") }, 2)).toContain("Unset");
  expect(existsSync(database)).toBe(false);
});

test("Claude operations use the explicit profile and leave the default registration alone", () => {
  const profile = join(home, "work profile");
  const settings = join(profile, ".claude.json");
  const env = { CLAUDE_CONFIG_DIR: profile };
  const saved = '{"mcpServers":{"agent-chat":{"command":"keep"}}}';
  writeFileSync(config, saved);
  expect(run(["setup", "claude"], { CLAUDE_CONFIG_DIR: "relative" }, 2)).toContain("absolute path");
  run(["setup", "claude"], env);
  expect(JSON.parse(readFileSync(settings, "utf8")).mcpServers["agent-chat"].args).toEqual([original]);
  new ChatStore(database).close();
  expect(JSON.parse(run(["doctor", "claude"], env)).server).toBe(original);
  run(["backup", "claude"], env);
  const server = candidate();
  run(["upgrade", "claude", "--server", server], env);
  expect(JSON.parse(run(["doctor", "claude"], env)).server).toBe(server);
  run(["rollback", "claude", "--server", original], env);
  expect(JSON.parse(run(["doctor", "claude"], env)).server).toBe(original);
  expect(readFileSync(config, "utf8")).toBe(saved);
});

test("backups and settings copies say when and why they were made, and doctor counts them", () => {
  const profile = join(home, "named profile");
  const env = { CLAUDE_CONFIG_DIR: profile };
  run(["setup", "claude"], env);
  new ChatStore(database).close();
  run(["backup", "claude"], env);
  run(["upgrade", "claude", "--server", candidate()], env);
  run(["rollback", "claude", "--server", original], env);
  const when = "\\d{4}-\\d{2}-\\d{2}-\\d{4}Z";
  const backups = join(home, ".agent-chat-mcp/backups");
  const names = readdirSync(backups).sort();
  expect(names.map(name => name.replace(new RegExp("^chat-" + when + "-"), "").slice(0, -7)).sort())
    .toEqual(["before-rollback", "before-upgrade", "manual"]);
  for (const name of names) expect(name).toMatch(new RegExp("^chat-" + when + "-[a-z-]+-[A-Za-z0-9]{6}$"));
  const settingsCopies = readdirSync(profile).filter(name => name.startsWith(".agent-chat-settings-"));
  expect(settingsCopies.map(name => name.split("Z-")[1].slice(0, -7)).sort()).toEqual(["rollback", "upgrade"]);   // setup found no settings file, so it kept no copy
  for (const name of settingsCopies) expect(name).toMatch(new RegExp("^\\.agent-chat-settings-" + when + "-[a-z]+-[A-Za-z0-9]{6}$"));
  const report = JSON.parse(run(["doctor", "claude"], env));
  expect(report.backups).toMatchObject({ folder: backups, count: 3 });
  expect(report.backups.bytes).toBeGreaterThan(0);
  expect(report.settings_copies).toMatchObject({ folder: profile, count: 2 });
});

test("blank DB values follow the client's home without masking conflicting paths", () => {
  run(["setup", "claude"], { AGENT_CHAT_DB: "  " });
  const settings = JSON.parse(readFileSync(config, "utf8"));
  const env = settings.mcpServers["agent-chat"].env;
  expect(env).not.toHaveProperty("AGENT_CHAT_DB");
  const clientHome = join(home, "profile");
  env[process.platform === "win32" ? "USERPROFILE" : "HOME"] = clientHome;
  const clientDb = join(clientHome, ".agent-chat-mcp/chat.db");
  new ChatStore(clientDb).close();
  for (const value of ["", "  "]) {
    env.AGENT_CHAT_DB = value;
    writeFileSync(config, JSON.stringify(settings));
    expect(JSON.parse(run(["doctor", "claude"], { AGENT_CHAT_DB: "" }))).toMatchObject({
      database: clientDb, database_source: "default", viewer_enabled: true,
    });
    expect(run(["backup", "claude"])).toContain("Verified Agent Chat backup");
    expect(run(["setup", "claude"], { AGENT_CHAT_DB: database }, 2)).toContain("Unset");
  }
  for (const value of [false, 0, "relative.db", " " + database]) {
    env.AGENT_CHAT_DB = value;
    writeFileSync(config, JSON.stringify(settings));
    expect(run(["doctor", "claude"], {}, 2)).toContain("AGENT_CHAT_DB");
  }
  expect(existsSync(database)).toBe(false);
});

test("doctor and backup distinguish recovery files from a first launch", () => {
  const db = join(home, "missing.db");
  run(["setup", "claude"], { AGENT_CHAT_DB: db });
  writeFileSync(db + "-wal", "keep");
  for (const action of ["doctor", "backup"]) {
    const message = run([action, "claude"], {}, 2);
    expect(message).toContain(db + "-wal");
    expect(message).not.toContain("connect the configured client");
  }
  expect(existsSync(db)).toBe(false);
  expect(readFileSync(db + "-wal", "utf8")).toBe("keep");
  const saved = JSON.parse(readFileSync(config, "utf8"));
  saved.mcpServers["agent-chat"].command = join(home, "missing", "node");
  writeFileSync(config, JSON.stringify(saved));
  const failure = run(["doctor", "claude"], {}, 2);
  expect(failure).toContain(config);
  expect(failure).toContain(process.execPath);
});

test("setup refuses orphaned recovery files, settings paths and ambiguous release arguments", () => {
  const path = join(home, "missing.db");
  expect(run(["setup", "claude", "-h"])).toContain("doctor CLIENT");
  expect(run(["rollback", "claude", "--server", original, "--server", original], {}, 2)).toContain("only once");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    writeFileSync(path + suffix, "preserve");
    expect(run(["setup", "claude"], { AGENT_CHAT_DB: path }, 2)).toContain(path + suffix);
    expect(readFileSync(path + suffix, "utf8")).toBe("preserve");
    rmSync(path + suffix);
  }
  const alias = join(home, "alias");
  symlinkSync(home, alias, "junction");
  for (const db of [config, join(alias, ".claude.json"), join(config, "chat.db"), join(home, ".codex/config.toml"), join(home, ".codex"),
    join(home, ".config/opencode/opencode.jsonc"), join(home, "config.json"), path + "-wal"]) {
    expect(run(["setup", "claude"], { AGENT_CHAT_DB: db }, 2)).toContain("separate database");
  }
  expect(existsSync(path)).toBe(false);
  expect(existsSync(config)).toBe(false);
});

test("setup detects a config link to the database before trying to parse it as JSON", () => {
  new ChatStore(database).close();
  const settings = join(home, ".agent-chat-mcp/config.json");
  symlinkSync(database, settings);
  const result = run(["setup", "claude"], {}, 2);
  expect(result).toContain("separate database");
  expect(result).toContain(settings);
  expect(result).not.toContain("SQLite format");
  expect(existsSync(config)).toBe(false);
});

test("client settings cannot occupy database sidecars or shared runtime paths", () => {
  const alias = join(home, "alias");
  symlinkSync(home, alias, "junction");
  const db = join(home, "chat.db");
  const setup = (file, status) => run(["setup", "antigravity"], {
    AGENT_CHAT_DB: db, AGENT_CHAT_AGY_CONFIG: join(alias, file),
  }, status);
  const variants = ["darwin", "win32"].includes(process.platform) ? ["CONFIG.JSON", "CHAT.DB-WAL"] : [];
  for (const file of [...variants, "config.json", "chat.db-wal", "chat.db-shm", "chat.db-journal",
    "chat.db.issues.jsonl", "chat.db.issues.jsonl.1", "chat.db.issues.jsonl.rotate",
    "chat.db.allow-terminal-nudges", ".agent-chat-pollers/config.json"]) {
    expect(setup(file, 2)).toContain(join(alias, file));
    expect(existsSync(join(home, file))).toBe(false);
  }
  expect(setup("client.json", 0)).toContain("Configured antigravity");
  expect(existsSync(db)).toBe(false);
});

test("doctor and backup follow the client's home without turning it into a database override", () => {
  const clientHome = join(home, "another home");
  const clientDb = join(clientHome, ".agent-chat-mcp/chat.db");
  new ChatStore(database).close();
  new ChatStore(clientDb).close();
  const id = path => {
    const db = openDatabase(path, { readonly: true, fileMustExist: true });
    try { return db.prepare("SELECT database_id FROM database_identity WHERE singleton=1").pluck().get(); }
    finally { db.close(); }
  };
  expect(id(clientDb)).not.toBe(id(database));
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const env = { [homeKey]: clientHome };
  const save = () => writeFileSync(config, JSON.stringify({ mcpServers: {
    "agent-chat": { command: process.execPath, args: [original], env },
  } }));
  save();
  const settings = join(clientHome, ".agent-chat-mcp/config.json");
  writeFileSync(settings, '{"viewer_port":3333}');
  expect(JSON.parse(run(["doctor", "claude"]))).toMatchObject({
    database: clientDb, database_id: id(clientDb), config_path: settings, viewer_enabled: true, viewer_port: 3333,
  });
  const backup = spawnSync(process.execPath, [cli, "backup", "claude"], {
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 20000,
  });
  expect(backup.status, backup.stderr).toBe(0);
  expect(backup.stderr).toContain(`Backed up ${clientDb} (database ${id(clientDb)}, 0 messages)`);
  const copy = backup.stdout.trim().split("Verified Agent Chat backup: ")[1];
  expect(backup.stdout.trim()).toBe("Verified Agent Chat backup: " + copy);
  expect(id(copy)).toBe(id(clientDb));
  env[homeKey] = "relative";
  save();
  expect(run(["backup", "claude"], {}, 2)).toContain(homeKey);
  env.AGENT_CHAT_DB = database;
  save();
  expect(JSON.parse(run(["doctor", "claude"]))).toMatchObject({ database_id: id(database), viewer_enabled: false });
});

test("failed backup verification removes only the failed copy", () => {
  run(["setup", "claude"]);
  new ChatStore(database).close();
  const backups = join(home, ".agent-chat-mcp/backups");
  run(["backup", "claude"]);
  const previous = readdirSync(backups);
  expect(previous).toHaveLength(1);
  const source = openDatabase(database);
  try {
    source.pragma("foreign_keys = OFF");
    source.exec("INSERT INTO memberships(room_id,agent_id) VALUES(123,'missing')");
  } finally { source.close(); }
  expect(run(["backup", "claude"], {}, 2)).toContain("Backup failed verification");
  expect(readdirSync(backups)).toEqual(previous);
  expect(existsSync(join(backups, previous[0], "chat.db"))).toBe(true);
  expect(existsSync(database)).toBe(true);
});

test("checks the actual startup settings but keeps backup available when the viewer is misconfigured", () => {
  new ChatStore(database).close();
  const settings = join(home, ".agent-chat-mcp/config.json");
  writeFileSync(settings, '{"viewer_port":70000}');
  expect(run(["setup", "claude"], {}, 2)).toContain("viewer_port");
  expect(existsSync(config)).toBe(false);
  writeFileSync(settings, '{"viewer_port":65535}');
  run(["setup", "claude"]);
  expect(JSON.parse(run(["doctor", "claude"]))).toMatchObject({
    config_path: settings, viewer_enabled: true, viewer_port: 65535, running_commit: null,
  });
  const data = JSON.parse(readFileSync(config, "utf8"));
  const env = data.mcpServers["agent-chat"].env;
  env.AGENT_CHAT_VIEWER = "off";
  env.AGENT_CHAT_VIEWER_PORT = "12345";
  writeFileSync(config, JSON.stringify(data));
  expect(JSON.parse(run(["doctor", "claude"], { AGENT_CHAT_VIEWER: "on" }))).toMatchObject({
    viewer_enabled: false, viewer_port: 12345,
  });
  env.AGENT_CHAT_VIEWER = false;
  writeFileSync(config, JSON.stringify(data));
  expect(run(["doctor", "claude"], {}, 2)).toContain("AGENT_CHAT_VIEWER must be a string");
  env.AGENT_CHAT_VIEWER = "sometimes";
  const before = JSON.stringify(data);
  writeFileSync(config, before);
  for (const args of [["doctor", "claude"], ["upgrade", "claude", "--server", candidate()]]) {
    expect(run(args, {}, 2)).toContain("AGENT_CHAT_VIEWER");
  }
  expect(run(["backup", "claude"])).toContain("Verified Agent Chat backup");
  expect(readFileSync(config, "utf8")).toBe(before);
});

const hasCodex = process.platform === "win32"
  ? windowsCodexTarget(process.env, []).file !== "codex"
  : process.env.PATH?.split(delimiter).some(dir => existsSync(join(dir, "codex")));
test.each([
  ["claude", "CLAUDE_CONFIG_DIR", ".claude.json"],
  ["opencode", "XDG_CONFIG_HOME", ".config/opencode/opencode.jsonc"],
  ["antigravity", "AGENT_CHAT_AGY_CONFIG", ".gemini/config/mcp_config.json"],
  ...(hasCodex ? [["codex", "CODEX_HOME", ".codex/config.toml"]] : []),
])("%s uses its default for an empty setting but rejects relative paths", (client, key, file) => {
  const args = ["setup", client];
  expect(run(args, { [key]: "relative" }, 2)).toContain("absolute path");
  expect(existsSync(join(home, file))).toBe(false);
  run(args, { [key]: "" });
  expect(readFileSync(join(home, file), "utf8")).toContain("agent-chat");
});

test.skipIf(!hasCodex)("Codex setup works with a canonical temp directory and still rejects malformed TOML", () => {
  const dir = join(home, ".codex");
  mkdirSync(dir);
  const path = join(dir, "config.toml");
  const env = { TMPDIR: home, TMP: home, TEMP: home };
  writeFileSync(path, "[broken");
  expect(run(["setup", "codex"], env, 2)).toContain("could not verify");
  expect(readFileSync(path, "utf8")).toBe("[broken");
  writeFileSync(path, "# keep\n");
  run(["setup", "codex"], env);
  expect(readFileSync(path, "utf8")).toMatch(/^# keep\n\n\[mcp_servers\.agent-chat\]/);
});

test.skipIf(!hasCodex)("Codex upgrades a literal path without changing another server using that path", () => {
  const dir = join(home, ".codex");
  const path = join(dir, "config.toml");
  mkdirSync(dir);
  const next = candidate();
  const oldPath = next.includes("'") ? JSON.stringify(next) : "'" + next + "'";
  const other = '[mcp_servers.other]\ncommand = "node"\nargs = [' + oldPath + ']\n';
  const header = '[mcp_servers.agent-chat]\ncommand = "node"\nargs = [';
  writeFileSync(path, header + oldPath + "]\n" + other);
  new ChatStore(database).close();
  run(["upgrade", "codex", "--server", original]);
  expect(readFileSync(path, "utf8")).toBe(header + JSON.stringify(original) + "]\n" + other);
});

test("repeat setup keeps a directory alias while explicit upgrade can pin the release", () => {
  const link = join(home, "current");
  symlinkSync(root, link, "junction");
  const alias = join(link, "dist/index.js");
  const before = JSON.stringify({ mcpServers: { "agent-chat": { command: process.execPath, args: [alias] } } });
  writeFileSync(config, before);
  expect(run(["setup", "claude"])).toContain("Already configured");
  expect(readFileSync(config, "utf8")).toBe(before);
  new ChatStore(database).close();
  run(["upgrade", "claude", "--server", original]);
  expect(JSON.parse(readFileSync(config, "utf8")).mcpServers["agent-chat"].args).toEqual([original]);
});

test("JSON upgrades preserve unrelated escaped paths and refuse ambiguous matches", () => {
  const next = candidate();
  const literal = JSON.stringify(original).replaceAll("/", "\\/").replace("index", "\\u0069ndex");
  const entry = `{"command":${JSON.stringify(process.execPath)},"args":[${literal}]}`;
  const before = `{"mcpServers":{"other":${entry},"agent-chat":${entry}}}`;
  new ChatStore(database).close();
  const upgrade = ["upgrade", "claude", "--server", next];
  const ambiguous = before.replace('"agent-chat":{', `"agent-chat":{"note":${JSON.stringify(original)},`);
  writeFileSync(config, ambiguous);
  expect(run(upgrade, {}, 2)).toContain("Cannot isolate");
  expect(readFileSync(config, "utf8")).toBe(ambiguous);
  writeFileSync(config, before);
  run(upgrade);
  const changed = entry.replace(literal, () => JSON.stringify(next));
  expect(readFileSync(config, "utf8")).toBe(`{"mcpServers":{"other":${entry},"agent-chat":${changed}}}`);
  // A raw substring search would replace the suffix of NOTE instead.
  const env = { NOTE: 'was "' + next };
  writeFileSync(config, JSON.stringify({ mcpServers: { "agent-chat": { command: process.execPath, env, args: [next] } } }));
  run(["rollback", "claude", "--server", original]);
  expect(JSON.parse(readFileSync(config, "utf8")).mcpServers["agent-chat"]).toEqual({
    command: process.execPath, env, args: [original],
  });
});

test("global setup and upgrade leave matching project registrations untouched", () => {
  const project = JSON.stringify({ projects: { 'a"{': { mcpServers: {
    "agent-chat": { command: process.execPath, args: [original] },
  } } } }).slice(1, -1);
  writeFileSync(config, '{"mcpServers":{},' + project + ',"extra":[{"n":1740000000000000001}]}');
  run(["setup", "claude"]);
  const installed = readFileSync(config, "utf8");
  expect(installed).toContain(project);
  expect(installed).toContain("1740000000000000001");
  expect(JSON.parse(installed).mcpServers["agent-chat"].args).toEqual([original]);
  new ChatStore(database).close();
  const next = candidate();
  run(["upgrade", "claude", "--server", next]);
  expect(readFileSync(config, "utf8")).toBe(installed.replace(JSON.stringify(original), () => JSON.stringify(next)));
});

test("OpenCode setup respects existing server maps and refuses two registrations", () => {
  const dir = join(home, ".config/opencode");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "opencode.json");
  const other = { type: "local", command: ["other"] };
  for (const mcp of [{ timeout: { startup: 10000 } }, { servers: { other } }, { other }]) {
    writeFileSync(path, JSON.stringify({ mcp }));
    run(["setup", "opencode"]);
    const updated = JSON.parse(readFileSync(path, "utf8")).mcp;
    const servers = mcp.other ? updated : updated.servers;
    expect(servers["agent-chat"].command).toEqual([process.execPath, original]);
    delete servers["agent-chat"];
    expect(updated).toEqual(mcp.timeout ? { ...mcp, servers: {} } : mcp);
  }
  const both = JSON.stringify({ mcp: { "agent-chat": other, servers: { "agent-chat": other } } });
  writeFileSync(path, both);
  expect(run(["setup", "opencode"], {}, 2)).toContain("two OpenCode");
  expect(readFileSync(path, "utf8")).toBe(both);
});

test.each(["nested", "flat"])("disabled %s registrations stay disabled through backup and release recovery", layout => {
  run(["setup", "opencode"]);
  new ChatStore(database).close();
  const path = join(home, ".config/opencode/opencode.jsonc");
  const data = JSON.parse(readFileSync(path, "utf8"));
  expect(data.mcp.servers["agent-chat"].command).toEqual([process.execPath, original]);
  if (layout === "flat") {
    data.mcp = data.mcp.servers;
    data.mcp["agent-chat"].enabled = false;
  } else data.mcp.servers["agent-chat"].disabled = true;
  const before = JSON.stringify(data);
  writeFileSync(path, before);
  for (const action of ["setup", "doctor"]) expect(run([action, "opencode"], {}, 2)).toContain("disabled");
  expect(run(["backup", "opencode"])).toContain("Verified Agent Chat backup");
  expect(readFileSync(path, "utf8")).toBe(before);
  const next = candidate();
  const output = run(["upgrade", "opencode", "--server", next]);
  expect(output).toContain("remains disabled");
  expect(output).not.toContain("Restart");
  expect(readFileSync(path, "utf8")).toBe(before.replace(JSON.stringify(original), () => JSON.stringify(next)));
  rmSync(next);
  run(["rollback", "opencode", "--server", original]);
  expect(readFileSync(path, "utf8")).toBe(before);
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
    expect(readFileSync(config, "utf8")).toBe(before.replace(JSON.stringify(original), () => JSON.stringify(next)));
    expect(run(["doctor", "claude", "--running-commit", "other"], {}, 2)).toContain("Restart");
    send("after switch");
    run(["rollback", "claude", "--server", original]);
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(JSON.parse(run(["doctor", "claude"]))).toMatchObject({ messages: 2, viewer_enabled: false });
    expect(store.db.prepare("SELECT body FROM messages ORDER BY id").pluck().all()).toEqual(["in WAL", "after switch"]);
  } finally { store.close(); }
});

test.each([false, true])("release probe preserves read markers and accepts known upgrades (assignment table present: %s)", hasAssignments => {
  run(["setup", "claude"]);
  const before = readFileSync(config, "utf8");
  const store = new ChatStore(database);
  try {
    const room = mkRoom(store, "upgrade").id;
    const sender = mkMember(store, room, "sender");
    store.postMessage(room, sender, "unread", "text", [], null, null);
    // The npm 0.20.0 release predates the assignment table and both indexes.
    if (!hasAssignments) store.db.exec("DROP TABLE assignment_events");
    store.db.exec(`DROP TRIGGER keep_deleted_catch_up;
      DROP TABLE deleted_catch_up;
      DROP INDEX idx_claims_expiry;
      DROP INDEX idx_memberships_room_present;
      DROP INDEX idx_messages_reply;
      CREATE INDEX idx_messages_reply ON messages(room_id, reply_to_seq);`);
  } finally { store.close(); }
  const target = candidate();
  const source = readFileSync(target, "utf8");
  writeFileSync(target, source + '\nimport { openDatabase as testOpen } from "../web/sqlite-native.mjs";\n' +
    'testOpen(process.env.AGENT_CHAT_DB).exec("UPDATE memberships SET last_read_seq = 1 - last_read_seq");\n');
  stampCandidate();
  expect(run(["upgrade", "claude", "--server", target], {}, 2)).toContain("read markers");
  expect(readFileSync(config, "utf8")).toBe(before);
  writeFileSync(target, source);
  stampCandidate();
  run(["upgrade", "claude", "--server", target]);
  const originalDb = openDatabase(database, { readonly: true, fileMustExist: true });
  try {
    expect(originalDb.prepare("SELECT 1 FROM sqlite_schema WHERE name='deleted_catch_up'").get()).toBeUndefined();
    expect(originalDb.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_memberships_room_present'").get()).toBeUndefined();
    expect(!!originalDb.prepare("SELECT 1 FROM sqlite_schema WHERE name='assignment_events'").get()).toBe(hasAssignments);
  } finally { originalDb.close(); }
});

test("refuses a database replacement even when the copy has the same chat identity", () => {
  run(["setup", "claude"]);
  new ChatStore(database).close();
  const before = readFileSync(config, "utf8");
  const replacement = join(home, "another.db");
  cpSync(database, replacement);
  const hook = join(home, "replace.mjs");
  writeFileSync(hook, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const copy = fs.copyFileSync;
    fs.copyFileSync = (from, to, flags) => {
      copy(from, to, flags);
      if (to.includes("agent-chat-probe-")) fs.renameSync(${JSON.stringify(replacement)}, ${JSON.stringify(database)});
    };
    syncBuiltinESMExports();
  `);
  const result = run(["upgrade", "claude", "--server", candidate()], { NODE_OPTIONS: "--import=" + pathToFileURL(hook).href }, 2);
  expect(existsSync(replacement)).toBe(false);
  expect(result).toContain("Database replaced during verification");
  expect(readFileSync(config, "utf8")).toBe(before);
});

test("a broken release or a layout change cannot alter settings or the original database", () => {
  run(["setup", "opencode"]);
  const store = new ChatStore(database);
  store.close();
  const path = join(home, ".config/opencode/opencode.jsonc");
  const saved = readFileSync(path, "utf8");
  const target = candidate();
  const source = readFileSync(target, "utf8");
  writeFileSync(target, 'throw new Error("candidate startup failed");');
  stampCandidate();
  expect(run(["upgrade", "opencode", "--server", target], {}, 2)).toContain("candidate startup failed");
  expect(readFileSync(path, "utf8")).toBe(saved);
  writeFileSync(target, source + '\nimport { openDatabase as testOpen } from "../web/sqlite-native.mjs";\n' +
    'testOpen(process.env.AGENT_CHAT_DB).exec("CREATE TABLE incompatible (id INTEGER)");\n');
  stampCandidate();
  expect(run(["upgrade", "opencode", "--server", target], {}, 2)).toContain("layout");
  expect(readFileSync(path, "utf8")).toBe(saved);
  const db = openDatabase(database, { readonly: true, fileMustExist: true });
  try { expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='incompatible'").get()).toBeUndefined(); }
  finally { db.close(); }
});

test("doctor compares the running artifact and rejects mixed release files before switching", () => {
  const target = candidate();
  new ChatStore(database).close();
  const saved = JSON.stringify({ mcpServers: { "agent-chat": { command: process.execPath, args: [target] } } });
  writeFileSync(config, saved);
  const stampPath = join(home, "dist/build-info.json");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const args = ["doctor", "claude", "--running-commit", stamp.commit, "--running-artifact-hash"];
  expect(JSON.parse(run([...args, stamp.artifact_hash]))).toMatchObject({
    running_artifact_hash: stamp.artifact_hash, files_verified: true,
  });
  expect(run([...args, "0".repeat(64)], {}, 2)).toContain("Running build differs");
  expect(run(["setup", "claude", "--running-artifact-hash", stamp.artifact_hash], {}, 2)).toContain("Usage");
  for (const key of ["dist/poller.js", "web/viewer.mjs", "scripts/settings-recovery.mjs"]) {
    const path = join(home, key);
    const originalBytes = readFileSync(path);
    writeFileSync(path, Buffer.alloc(originalBytes.length, 32));
    expect(run(["doctor", "claude"], {}, 2)).toContain(path);
    expect(run(["upgrade", "claude", "--server", target], {}, 2)).toContain("differs from the build stamp");
    writeFileSync(path, originalBytes);
  }
  delete stamp.file_hashes;
  writeFileSync(stampPath, JSON.stringify(stamp));
  expect(JSON.parse(run(["doctor", "claude"])).files_verified).toBe(false);
  expect(readFileSync(config, "utf8")).toBe(saved);
});

test("doctor distinguishes a bare client command from an absolute Node path", () => {
  new ChatStore(database).close();
  for (const command of ["node", process.execPath]) {
    const entry = { command, args: [original], env: { PATH: join(home, "missing") } };
    const saved = JSON.stringify({ mcpServers: { "agent-chat": entry } });
    writeFileSync(config, saved);
    const result = spawnSync(process.execPath, [cli, "doctor", "claude"], {
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH }, encoding: "utf8", timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).node).toBe(command);
    expect(result.stderr.includes("client's PATH")).toBe(command === "node");
    expect(readFileSync(config, "utf8")).toBe(saved);
  }
});

test("an incomplete installation is detected and remains replaceable", () => {
  const server = candidate();
  new ChatStore(database).close();
  const saved = JSON.stringify({ mcpServers: { "agent-chat": { command: process.execPath, args: [server] } } });
  writeFileSync(config, saved);
  expect(JSON.parse(run(["doctor", "claude"])).server).toBe(server);
  const asset = join(home, "web/index.html");
  writeFileSync(asset, "");
  expect(run(["doctor", "claude"], {}, 2)).toContain(asset);
  cpSync(join(root, "web/index.html"), asset);
  const helper = join(home, "scripts/settings-recovery.mjs");
  rmSync(helper);
  expect(run(["doctor", "claude"], {}, 2)).toContain(helper);
  expect(run(["upgrade", "claude", "--server", server], {}, 2)).toContain(helper);
  cpSync(join(root, "scripts/settings-recovery.mjs"), helper);
  const module = join(home, "dist/db.js");
  rmSync(module);
  expect(run(["doctor", "claude"], {}, 2)).toContain(module);
  expect(run(["upgrade", "claude", "--server", server], {}, 2)).toContain(module);
  expect(readFileSync(config, "utf8")).toBe(saved);
  expect(run(["backup", "claude"])).toContain("Verified");
  run(["upgrade", "claude", "--server", original]);
  expect(JSON.parse(run(["doctor", "claude"])).server).toBe(original);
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
  expect(run(["setup", "antigravity"], { AGENT_CHAT_DB: other }, 2)).toContain("not an Agent Chat database");
  expect(readFileSync(other + "-wal", "utf8")).toBe("preserve");
  expect(readFileSync(other + "-shm", "utf8")).toBe("also preserve");
  expect(existsSync(join(home, ".gemini/config/mcp_config.json"))).toBe(false);
});

test("gemini is refused by name on every command, and nothing is written under ~/.gemini", () => {
  const removed = "agent-chat-admin: gemini is no longer a client: Google replaced Gemini CLI with Antigravity. " +
    "Use antigravity. An agent-chat entry left in ~/.gemini/settings.json is not updated any more; remove it there by hand.\n";
  // An old registration, as a Gemini CLI user of an earlier release has it.
  const settings = join(home, ".gemini/settings.json");
  mkdirSync(join(home, ".gemini"));
  const old = '{"mcpServers":{"agent-chat":{"command":"node","args":["/old/release/dist/index.js"]}}}';
  writeFileSync(settings, old);
  for (const args of [["setup", "gemini"], ["doctor", "gemini"], ["backup", "gemini"], ["upgrade", "gemini"],
    ["rollback", "gemini", "--server", "/old/release/dist/index.js"], ["setup", "Gemini"]]) {
    expect(run(args, {}, 2), args.join(" ")).toBe(removed);
  }
  expect(readFileSync(settings, "utf8")).toBe(old);
  expect(readdirSync(join(home, ".gemini"))).toEqual(["settings.json"]);
  // The help no longer offers it, and Antigravity still registers in its own file there.
  expect(run(["--help"])).toContain("Clients: codex, claude, antigravity, opencode.");
  run(["setup", "antigravity"]);
  expect(readFileSync(join(home, ".gemini/config/mcp_config.json"), "utf8")).toContain("agent-chat");
  expect(readFileSync(settings, "utf8")).toBe(old);
});

function interruptPublication(file, linked) {
  const hook = join(home, "interrupt.mjs");
  writeFileSync(hook, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to !== ${JSON.stringify(file)}) return link(from, to);
      if (${linked}) link(from, to);
      process.exit(78);
    };
    syncBuiltinESMExports();
  `);
  return { NODE_OPTIONS: "--import=" + pathToFileURL(hook).href };
}

test.each([false, true])("setup identifies an interrupted update without replacing either file (linked: %s)", linked => {
  const before = '{"important":true}';
  writeFileSync(config, before);
  run(["setup", "claude"], interruptPublication(config, linked), 78);
  const folder = join(home, readdirSync(home).find(name => name.startsWith(".agent-chat-settings-")));
  const next = readFileSync(join(folder, "next"), "utf8");
  const failure = run(["setup", "claude"], {}, 2);
  expect(failure).toContain(folder);
  expect(failure).toContain("previous");
  expect(readFileSync(join(folder, "previous"), "utf8")).toBe(before);
  expect(readFileSync(join(folder, "next"), "utf8")).toBe(next);
  expect(existsSync(config)).toBe(linked);
  if (linked) expect(readFileSync(config, "utf8")).toBe(next);
});

test.each([["admin", false], ["refresh", false], ["refresh", true]])("both writers detect an interrupted Antigravity %s (linked: %s)", (writer, linked) => {
  const file = join(home, "mcp_config.json");
  const before = '{"mcpServers":{"other":{"command":"keep"}}}';
  writeFileSync(file, before);
  const env = { AGENT_CHAT_AGY_CONFIG: file };
  const refresh = extra => spawnSync(process.execPath, [
    join(root, "scripts/update-antigravity-config.mjs"), file, "agent-chat", process.execPath, original,
  ], { encoding: "utf8", env: { ...env, ...extra } });
  const setup = ["setup", "antigravity"];
  const stop = interruptPublication(file, linked);
  if (writer === "admin") run(setup, { ...env, ...stop }, 78);
  else {
    expect(refresh(stop).status).toBe(78);
    // The refresh process exited. Exercise the retry after clearing its dead lock.
    rmSync(file + ".agent-chat-refresh.lock");
  }
  const folder = join(home, readdirSync(home).find(name => name.startsWith(".agent-chat-settings-")));
  const staged = writer === "admin" ? join(folder, "next") : join(home, readdirSync(home).find(n => n.endsWith(".tmp")));
  const proposed = readFileSync(staged, "utf8");
  expect(existsSync(file)).toBe(linked);
  expect(run(setup, env, 2)).toContain(staged);
  const retry = refresh();
  expect(retry.status).toBe(1);
  expect(retry.stderr).toContain(staged);
  expect(existsSync(file)).toBe(linked);
  if (linked) expect(readFileSync(file, "utf8")).toBe(proposed);
  expect(readFileSync(join(folder, "previous"), "utf8")).toBe(before);
  expect(readFileSync(staged, "utf8")).toBe(proposed);
  // A completed backup or another file's temporary copy must not block setup.
  rmSync(staged);
  writeFileSync(join(home, ".other.json.agent-chat-123-example.tmp"), "{}");
  expect(run(setup, env)).toContain(linked ? "Already configured" : "Configured antigravity");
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
  const failure = run(["setup", "claude"], { NODE_OPTIONS: "--import=" + pathToFileURL(hook).href }, 2);
  expect(failure).toContain("Settings changed during publication");
  expect(readFileSync(config, "utf8")).toBe('{"concurrent":true}');
  expect(readFileSync(failure.trim().split(" with ")[1], "utf8")).toBe(before);
});

test("a wrong word is named on the first line, before the usage", () => {
  const cases = [
    [["setup", "cursor"], "agent-chat-admin: Unknown client cursor."],
    [["update", "claude"], "agent-chat-admin: Unknown command update. Did you mean upgrade?"],
    [["install", "claude"], "agent-chat-admin: Unknown command install. Did you mean setup?"],
    [["remove", "claude"], "agent-chat-admin: Unknown command remove."],
    [["setup"], "agent-chat-admin: setup needs a client name."],
    [["rollback", "claude"], "agent-chat-admin: rollback needs --server PATH, the old release's dist/index.js."],
    [[], "agent-chat-admin: Give a command: setup, doctor, backup, upgrade, rollback."],
    [["setup", "claude", "now"], "agent-chat-admin: Unexpected extra word: now."],
  ];
  for (const [args, first] of cases) {
    const lines = run(args, {}, 2).split("\n");
    expect(lines[0], args.join(" ")).toBe(first);
    expect(lines[1], args.join(" ")).toBe("Usage:");
    // Nothing was written for a refused line.
    expect(existsSync(config), args.join(" ")).toBe(false);
  }
});

test("a client name is accepted in any letter case", () => {
  // Reaches the registration lookup instead of the usage, and names the client in lower case.
  expect(run(["doctor", "Claude"], {}, 2)).toBe("agent-chat-admin: No Agent Chat registration for claude. Use setup first.\n");
  run(["setup", "CLAUDE"]);
  expect(JSON.parse(readFileSync(config, "utf8")).mcpServers["agent-chat"].args).toEqual([original]);
});
