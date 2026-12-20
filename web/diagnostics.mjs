// The MCP, poller and standalone viewer share a private append-only issue
// file. Callers supply server-defined fields only, never raw errors or inputs.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";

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
    const path = dbPath + ".issues.jsonl";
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
        const lock = path + ".rotate";
        try {
          mkdirSync(lock, { mode: 0o700 });
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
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
          rmdirSync(lock);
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
