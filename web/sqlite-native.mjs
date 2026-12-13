// The one place Agent Chat opens SQLite. Shared by the MCP server, the watcher,
// the check command and the web viewer (plain JS, no build step, like
// config.mjs), so every command picks the same native module and gives the
// same clear errors.
//
// better-sqlite3's own Linux binary needs glibc 2.34, so it cannot load on
// Debian 11, Ubuntu 20.04 or RHEL 8. The package ships the SAME better-sqlite3
// version compiled from its unmodified source against glibc 2.28, in
// prebuilds/linux-<arch>/, and uses it only on a Linux whose glibc is older
// than 2.34. macOS, Windows, Alpine (musl) and newer Linux load better-sqlite3's
// own file exactly as before. Nothing runs at install time.
//
// The module also needs Node-API 10 (Node 22.14+, 23.6+); older Node dies with
// a segmentation fault and no message, so that is checked first.
import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MIN_NODE_API = 10;

/** Throws a plain error on a Node.js too old for the SQLite module. */
export function requireNodeApi(napi = Number(process.versions.napi), version = process.version) {
  if (!(napi >= MIN_NODE_API)) {
    throw new Error(
      `Agent Chat needs Node.js 22.14 or newer (Node-API ${MIN_NODE_API}); this is Node.js ` +
        `${version} (Node-API ${Number.isFinite(napi) ? napi : "unknown"}). Install a current Node.js 22 or 24.`,
    );
  }
}

let glibcCache;
/** The running glibc version ("2.31"), or undefined off glibc (macOS, Windows, musl). */
export function glibcVersion() {
  if (glibcCache !== undefined) return glibcCache ?? undefined;
  if (process.platform !== "linux") {
    glibcCache = null;
    return undefined;
  }
  // Without excludeNetwork the report can wait on name lookups.
  const report = process.report;
  const excluded = report?.excludeNetwork;
  try {
    if (report) report.excludeNetwork = true;
    glibcCache = report?.getReport()?.header?.glibcVersionRuntime ?? null;
  } catch {
    glibcCache = null;
  } finally {
    if (report) report.excludeNetwork = excluded;
  }
  return glibcCache ?? undefined;
}

/** True for a glibc older than 2.34, comparing major and minor as numbers. */
export function needsBundledSqlite(version) {
  const match = /^(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < 2 || (major === 2 && minor < 34);
}

function installedBetterSqliteVersion() {
  const require = createRequire(import.meta.url);
  return JSON.parse(readFileSync(require.resolve("better-sqlite3/package.json"), "utf8")).version;
}

/**
 * Path of the bundled SQLite module when this system needs it, else undefined
 * (better-sqlite3 then loads its own). On an old glibc a missing file or one
 * built for a different better-sqlite3 version is an error: better-sqlite3's
 * own file cannot load there either, and a mismatched pair can crash.
 */
export function sqliteBindingPath({
  glibc = glibcVersion(),
  arch = process.arch,
  root = PACKAGE_ROOT,
  installed = undefined,
} = {}) {
  if (!needsBundledSqlite(glibc)) return undefined;
  const dir = join(root, "prebuilds", `linux-${arch}`);
  const file = join(dir, "better_sqlite3.node");
  const versionFile = join(dir, "better-sqlite3.version");
  if (!existsSync(file) || !existsSync(versionFile)) {
    throw new Error(
      `this Linux has glibc ${glibc}, older than the 2.34 that better-sqlite3's own module needs, ` +
        `and Agent Chat ships no SQLite module for linux-${arch}. Use a Linux with glibc 2.34 or newer, ` +
        "or an x64 or arm64 machine. In a source checkout, build the modules first with " +
        "node scripts/build-prebuilds.mjs (needs Docker).",
    );
  }
  const built = readFileSync(versionFile, "utf8").trim();
  const have = installed ?? installedBetterSqliteVersion();
  if (built !== have) {
    throw new Error(
      `this Linux has glibc ${glibc}, so Agent Chat uses its own SQLite module, built for better-sqlite3 ` +
        `${built}, but better-sqlite3 ${have} is installed. Reinstall multi-agent-collaboration-mcp ` +
        "without overriding its better-sqlite3 version.",
    );
  }
  return file;
}

/** Opens a SQLite database with the module that fits this system. */
export function openDatabase(path, options = {}) {
  requireNodeApi();
  const binding = sqliteBindingPath();
  return new Database(path, binding === undefined ? options : { ...options, nativeBinding: binding });
}
