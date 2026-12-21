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
import {
  chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync,
  openSync, readFileSync, readSync, statSync,
} from "node:fs";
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

// POSIX record locks belong to the process. Closing a second descriptor
// can drop a live SQLite lock, even when that descriptor only read the header.
// Keep at most one such descriptor per overlapping file, until the last
// SQLite connection closes. Standalone checks still close immediately.
const liveFiles = new Map();
const fileKey = file => `${file.dev}:${file.ino}`;

function releaseFile(entry) {
  if (--entry.connections !== 0) return;
  liveFiles.delete(entry.key);
  if (entry.fd !== undefined) closeSync(entry.fd);
}

const abandoned = new FinalizationRegistry(releaseFile);

/** Opens a SQLite database with the module that fits this system. */
export function openDatabase(path, options = {}) {
  requireNodeApi();
  const binding = sqliteBindingPath();
  const db = new Database(path, binding === undefined ? options : { ...options, nativeBinding: binding });
  if (db.memory || process.platform === "win32") return db;
  try {
    const key = fileKey(statSync(db.name.trim(), { bigint: true }));
    const entry = liveFiles.get(key) ?? { key, connections: 0 };
    liveFiles.set(key, entry);
    entry.connections++;
    abandoned.register(db, entry, db);
    const close = db.close.bind(db);
    db.close = () => {
      const result = close();
      if (abandoned.unregister(db)) releaseFile(entry);
      return result;
    };
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const CHECK_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const SQLITE_FILE_HEADER = Buffer.from("SQLite format 3\0");
const SQLITE_DATABASE_HEADER_BYTES = 72;
const SQLITE_APPLICATION_ID_OFFSET = 68;
// SQLite reserves this header field for application ownership. "AICH" is
// written before WAL mode or schema creation, so an unrelated SQLite file can
// be rejected from raw bytes before SQLite or chmod sees it.
export const AGENT_CHAT_APPLICATION_ID = 0x41494348;
const RECOVERY_SUFFIXES = ["-wal", "-shm", "-journal"];

export function recoveryFile(path) {
  return RECOVERY_SUFFIXES.find(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }));
}

/** Check ownership before SQLite can open or clean up neighboring files. */
export function checkDbFiles(named, { allowEmpty = false, tighten = false } = {}) {
  const filename = named.path;
  // better-sqlite3 trims its filename. A symlink can resolve to a name
  // whose trimmed form is an entirely different database.
  if (filename !== filename.trim()) {
    throw new Error("Resolved database path has leading or trailing whitespace. Use a filename without it.");
  }
  const uid = process.getuid?.();
  const verifiedFds = [];
  let shmToTighten = null;
  const live = liveFiles.get(fileKey(named));
  // A retained fd still names the old inode after a pathname replacement.
  if (live) {
    const current = lstatSync(filename, { bigint: true });
    if (!current.isFile() || current.dev !== named.dev || current.ino !== named.ino) {
      throw new Error("database path changed during preflight");
    }
  }
  const fd = live?.fd ?? openSync(filename, CHECK_OPEN_FLAGS);
  try {
    let file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.dev !== named.dev || file.ino !== named.ino) {
      throw new Error("database path changed during preflight");
    }
    if (live) live.fd = fd;
    if (file.nlink !== 1n) throw new Error("database file must not be hard-linked");
    if (allowEmpty && file.size === 0n) {
      const suffix = recoveryFile(filename);
      if (suffix) {
        // Another first launch can be committing the ownership marker in
        // rollback mode. Give it the same two seconds as the SQLite lock.
        const deadline = performance.now() + 2000;
        const delay = new Int32Array(new SharedArrayBuffer(4));
        while ((file = fstatSync(fd, { bigint: true })).size === 0n) {
          if (suffix !== "-journal" || performance.now() >= deadline) {
            throw new Error(`Empty database with recovery file ${filename + suffix}. Keep the files together and verify the database path.`);
          }
          Atomics.wait(delay, 0, 0, 10);
        }
      }
    }
    const header = Buffer.alloc(SQLITE_DATABASE_HEADER_BYTES);
    const bytes = readSync(fd, header, 0, header.length, 0);
    if (file.size === 0n) {
      if (!allowEmpty) throw new Error(tighten ? "file is not an Agent Chat database" : "file is not a database");
    } else if (
      bytes < SQLITE_FILE_HEADER.length ||
      !header.subarray(0, SQLITE_FILE_HEADER.length).equals(SQLITE_FILE_HEADER)
    ) {
      throw new Error("file is not a database");
    } else if (
      bytes < SQLITE_DATABASE_HEADER_BYTES ||
      header.readUInt32BE(SQLITE_APPLICATION_ID_OFFSET) !== AGENT_CHAT_APPLICATION_ID
    ) {
      throw new Error("file is not an Agent Chat database");
    }
    // Even an identical chmod changes ctime on each watcher launch.
    const toTighten = [];
    if (tighten && (file.mode & 0o7777n) !== 0o600n) toTighten.push(fd);
    for (const suffix of RECOVERY_SUFFIXES) {
      const sidecarPath = filename + suffix;
      const namedSidecar = lstatSync(sidecarPath, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!namedSidecar) continue;
      if (
        !namedSidecar.isFile() ||
        namedSidecar.nlink !== 1n ||
        (uid !== undefined && namedSidecar.uid !== BigInt(uid))
      ) {
        throw new Error(`unsafe SQLite sidecar: ${sidecarPath}`);
      }
      // The viewer and installer only inspect sidecar metadata. Never open
      // -shm here, since a close could release SQLite's shared-memory locks.
      if (!tighten) continue;
      if (suffix === "-shm") {
        if ((namedSidecar.mode & 0o7777n) !== 0o600n) shmToTighten = sidecarPath;
        continue;
      }
      const sidecarFd = openSync(sidecarPath, CHECK_OPEN_FLAGS);
      verifiedFds.push(sidecarFd);
      const openedSidecar = fstatSync(sidecarFd, { bigint: true });
      if (
        !openedSidecar.isFile() ||
        openedSidecar.dev !== namedSidecar.dev ||
        openedSidecar.ino !== namedSidecar.ino ||
        openedSidecar.nlink !== 1n ||
        (uid !== undefined && openedSidecar.uid !== BigInt(uid))
      ) {
        throw new Error(`unsafe SQLite sidecar: ${sidecarPath}`);
      }
      if ((openedSidecar.mode & 0o7777n) !== 0o600n) toTighten.push(sidecarFd);
    }
    // Tighten only after every path passed validation.
    for (const verifiedFd of toTighten) {
      try {
        fchmodSync(verifiedFd, 0o600);
      } catch {}
    }
    if (shmToTighten !== null) {
      try {
        chmodSync(shmToTighten, 0o600);
      } catch {}
    }
  } finally {
    if (live?.fd !== fd) closeSync(fd);
    for (let i = verifiedFds.length - 1; i >= 0; i--) {
      closeSync(verifiedFds[i]);
    }
  }
}
