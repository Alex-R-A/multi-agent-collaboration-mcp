// The MCP, poller and standalone viewer share a private append-only issue
// file. Callers supply server-defined fields only, never raw errors or inputs.
import { hash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

function inCheckout(dir) {
  // Linked worktrees use a .git file instead of a directory.
  for (;;) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function issuePath(dbPath) {
  let db;
  try {
    db = realpathSync(dbPath);
  } catch (error) {
    // Argument and startup errors can precede database creation.
    if (error.code !== "ENOENT") throw error;
    db = join(realpathSync(dirname(dbPath)), basename(dbPath));
  }
  if (!inCheckout(dirname(db))) return db + ".issues.jsonl";

  // Keep same-named databases separate without exposing their paths.
  const logs = join(homedir(), ".agent-chat-mcp", "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const target = realpathSync(logs);
  if (inCheckout(target)) throw new Error("Diagnostic directory is inside a checkout");
  return join(target, hash("sha256", db) + ".issues.jsonl");
}

// Publish a nonempty directory atomically. Removing the exact, unique
// marker cannot revoke a later owner's lock, even with concurrent cleaners.
function rotationLock(lock) {
  const stage = mkdtempSync(lock + "-");
  const marker = process.pid + "-" + basename(stage).slice(-6);
  let acquired = false;
  try {
    mkdirSync(join(stage, marker), { mode: 0o700 });
    try {
      renameSync(stage, lock);
      acquired = true;
      return () => {
        rmdirSync(join(lock, marker));
        removeEmpty(lock);
      };
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
    }
    const current = lstatSync(lock, { throwIfNoEntry: false });
    if (!current?.isDirectory()) return;
    const entries = readdirSync(lock);
    if (entries.length === 0) return removeEmpty(lock);
    if (entries.length !== 1 || !/^\d+-[a-zA-Z0-9]{6}$/.test(entries[0])) return;
    try {
      process.kill(Number(entries[0].split("-")[0]), 0);
    } catch (error) {
      if (error.code !== "ESRCH") return;
      rmdirSync(join(lock, entries[0]));
      removeEmpty(lock);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    if (!acquired) {
      removeEmpty(join(stage, marker));
      removeEmpty(stage);
    }
  }
}

function removeEmpty(path) {
  try { rmdirSync(path); }
  catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

export const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();
let version = "0.0.0-dev";
let commit = "unknown";
try {
  const stamp = JSON.parse(readFileSync(new URL("../dist/build-info.json", import.meta.url), "utf8"));
  if (typeof stamp.version === "string" && typeof stamp.commit === "string") {
    version = stamp.version;
    commit = stamp.commit;
  }
} catch {
  // The standalone viewer also runs from an unbuilt checkout.
}

export function issueCode(error) {
  const code = error?.code;
  if (typeof code === "string" && /^(SQLITE_[A-Z_]+|EACCES|EPERM|EROFS|ENOENT|ENOSPC|EMFILE|EADDRINUSE|EPIPE|CHAT_DB_CHANGED)$/.test(code)) {
    return code;
  }
  return undefined;
}

const issueCounts = new Map();
let issueWindow = 0;
let warnedAboutLog = false;

export function writeIssue(dbPath, source, event, detail = {}) {
  if (!dbPath || dbPath === ":memory:") return;
  try {
    const now = Date.now();
    if (now >= issueWindow) {
      issueCounts.clear();
      issueWindow = now + 60_000;
    }
    const issue = { source, event, ...detail };
    const key = JSON.stringify(issue);
    const count = (issueCounts.get(key) ?? 0) + 1;
    if (issueCounts.size >= 128 && count === 1) issueCounts.delete(issueCounts.keys().next().value);
    issueCounts.set(key, count);
    // One stale post is an ordinary race. Keep repeated conflicts visible.
    if (event === "stale_read" && count === 1) return;
    if (count & (count - 1)) return;
    const line = JSON.stringify({
      at: new Date(now).toISOString(), pid: process.pid, started_at: PROCESS_STARTED_AT,
      version, commit, ...issue, count,
    }) + "\n";
    const path = issuePath(dbPath);
    // One append per record. Only competing rotations need to wait.
    for (let attempt = 0; attempt < 6; attempt++) {
      const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT |
        constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 ||
            (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
          throw new Error("Unsafe diagnostic file");
        }
        if (stat.size + Buffer.byteLength(line) <= 512 * 1024) {
          writeFileSync(fd, line);
          return;
        }
        const release = rotationLock(path + ".rotate");
        if (!release) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
          continue;
        }
        try {
          // Another process may already have rotated this descriptor.
          // Never replace the backup with its freshly created successor.
          const current = lstatSync(path, { throwIfNoEntry: false });
          if (current && current.dev === stat.dev && current.ino === stat.ino) {
            renameSync(path, path + ".1");
          }
        } finally {
          release();
        }
      } finally {
        closeSync(fd);
      }
    }
    throw new Error("Log rotation raced another writer");
  } catch {
    if (!warnedAboutLog) {
      warnedAboutLog = true;
      try { writeFileSync(2, "Agent Chat could not save a diagnostic. Check log permissions, free space and the .rotate lock.\n"); } catch {}
    }
  }
}
