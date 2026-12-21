// Machine-wide settings for Agent Chat, read once at startup by the MCP server
// and by the standalone viewer command.
//
// The file is config.json in the same folder as the database (normally
// ~/.agent-chat-mcp/config.json). Living beside the database means a test that
// points the database at a temp folder never reads the user's real settings.
// Every key is optional; a missing file means built-in defaults. An
// environment variable, when set, beats the file. Any problem with the file
// (unreadable, not JSON, an unknown key, a wrong type, out of range) throws
// with the file path and the key, so a typo never silently falls back.
//
// Plain ESM (no build step) so the viewer can import it without the
// TypeScript build; the MCP server imports the same file.
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";

export const DEFAULT_VIEWER_PORT = 47821;
export const DEFAULT_MAX_WAIT_SECONDS = 25;
export const HARD_MAX_WAIT_SECONDS = 120;

// npm's Windows command shim needs a shell. Run its JS entry directly so
// setup, notifications and the dispatcher preserve every argument boundary.
export function windowsCodexTarget(env, args, nodePath = process.execPath, fileExists = existsSync) {
  const pathValue = Object.entries(env ?? {})
    .find(([key, value]) => key.toLowerCase() === "path" && typeof value === "string")?.[1];
  if (typeof pathValue !== "string") return { file: "codex", args };
  for (const rawEntry of pathValue.split(win32.delimiter)) {
    let directory = rawEntry.trim();
    if (directory.startsWith('"') && directory.endsWith('"')) {
      directory = directory.slice(1, -1);
    }
    if (!win32.isAbsolute(directory)) continue;
    const executable = win32.join(directory, "codex.exe");
    if (fileExists(executable)) return { file: executable, args };
    if (!fileExists(win32.join(directory, "codex.cmd"))) continue;
    const packageDirectory = win32.basename(directory).toLowerCase() === ".bin"
      ? win32.join(directory, "..", "@openai", "codex")
      : win32.join(directory, "node_modules", "@openai", "codex");
    const entry = win32.join(packageDirectory, "bin", "codex.js");
    if (fileExists(entry)) return { file: nodePath, args: [entry, ...args] };
  }
  // Preserve CreateProcessW's existing executable search for installations
  // outside PATH or layouts this npm-specific fallback does not recognize.
  return { file: "codex", args };
}

// Called only by the five CLI entry points. The servers take no runtime
// arguments. Admin, check and poller have their own argument parsers.
export function checkLaunchArgs(serverUsage) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--version") {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    writeFileSync(1, pkg.version + "\n");
    process.exit(0);
  }
  if (!serverUsage || !args.length) return;
  const help = args.length === 1 && ["-h", "--help"].includes(args[0]);
  writeFileSync(help ? 1 : 2, (help ? "" : "Unsupported arguments. ") + serverUsage + "\n");
  process.exit(help ? 0 : 2);
}

// Same resolution as the MCP store (kept in sync deliberately: the viewer
// cannot import the TypeScript build). Absolute always.
export function resolveDbPath(env = process.env) {
  const override = env.AGENT_CHAT_DB;
  if (override && override.trim().length > 0) {
    const t = override.trim();
    if (t === ":memory:") return t;
    return resolve(t);
  }
  return join(homedir(), ".agent-chat-mcp", "chat.db");
}

/** Where config.json is looked for, or null for an in-memory database. */
export function configPath(env = process.env) {
  const db = resolveDbPath(env);
  return db === ":memory:" ? null : join(dirname(db), "config.json");
}

const KEYS = {
  viewer_enabled: { type: "boolean" },
  viewer_port: { type: "integer", min: 0, max: 65535 },
  max_wait_seconds: { type: "integer", min: 1, max: HARD_MAX_WAIT_SECONDS },
  watcher_timeout_seconds: { type: "integer", min: 1, max: 86_400 },
  watcher_interval_seconds: { type: "integer", min: 5, max: 3600 },
};

function readFile(path) {
  let text;
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return {};
    // Only a missing setting file uses defaults. A dangling link means
    // settings such as viewer_enabled could not be read.
    if (!(entry.isSymbolicLink() ? statSync(path) : entry).isFile()) {
      throw new Error("expected a regular settings file");
    }
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error.message}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error.message}`);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(KEYS, key)) {
      throw new Error(
        `${path}: unknown key "${key}" (known: ${Object.keys(KEYS).join(", ")})`,
      );
    }
    const rule = KEYS[key];
    if (rule.type === "boolean" && typeof value !== "boolean") {
      throw new Error(`${path}: "${key}" must be true or false`);
    }
    if (
      rule.type === "integer" &&
      (!Number.isInteger(value) || value < rule.min || value > rule.max)
    ) {
      throw new Error(
        `${path}: "${key}" must be an integer from ${rule.min} to ${rule.max}`,
      );
    }
  }
  return data;
}

function envInteger(env, name, min, max) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const t = raw.trim();
  const n = /^\d+$/.test(t) ? Number(t) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}, got "${raw}"`);
  }
  return n;
}

/**
 * Resolve every setting: environment variable, then config.json, then the
 * built-in default. Throws on any invalid value.
 *
 * viewerMode is "on" or "off" when chosen (environment or file), else
 * "default": the MCP server then serves the viewer unless the database path is
 * overridden. Watcher values are undefined when not configured, so generated
 * commands keep the watcher's own defaults (1200 s, 5 s).
 */
export function loadConfig(env = process.env) {
  const dbPath = resolveDbPath(env);
  const name = basename(dbPath).toLowerCase();
  if (name === "config.json" || name === ".agent-chat-pollers" ||
      /(?:-(?:wal|shm|journal)|\.issues\.jsonl(?:\.1|\.rotate)?|\.allow-terminal-nudges)$/.test(name)) {
    throw new Error("Choose a separate database file. This name is reserved for Agent Chat settings, runtime or recovery files.");
  }
  const path = configPath(env);
  const file = path === null ? {} : readFile(path);
  const rawMode = (env.AGENT_CHAT_VIEWER ?? "").trim().toLowerCase();
  let viewerMode = "default";
  if (["off", "0", "false", "no"].includes(rawMode)) viewerMode = "off";
  else if (["on", "1", "true", "yes"].includes(rawMode)) viewerMode = "on";
  else if (rawMode !== "") {
    throw new Error(`AGENT_CHAT_VIEWER must be on or off, got "${env.AGENT_CHAT_VIEWER}"`);
  } else if (file.viewer_enabled !== undefined) {
    viewerMode = file.viewer_enabled ? "on" : "off";
  }
  return {
    configPath: path,
    dbPath,
    viewerMode,
    viewerPort:
      envInteger(env, "AGENT_CHAT_VIEWER_PORT", 0, 65535) ??
      file.viewer_port ??
      DEFAULT_VIEWER_PORT,
    maxWaitSeconds:
      envInteger(env, "AGENT_CHAT_MAX_WAIT_SECONDS", 1, HARD_MAX_WAIT_SECONDS) ??
      file.max_wait_seconds ??
      DEFAULT_MAX_WAIT_SECONDS,
    watcherTimeoutSeconds: file.watcher_timeout_seconds,
    watcherIntervalSeconds: file.watcher_interval_seconds,
  };
}
