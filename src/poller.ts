#!/usr/bin/env node
// Hold one SQLite connection. Normal waits probe unread traffic, assignment
// waits check a bounded selection of commitments in the membership snapshot.
import type Database from "better-sqlite3";
import { openDatabase } from "../web/sqlite-native.mjs";
import { checkLaunchArgs } from "../web/config.mjs";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { assignmentWake, checkedDatabasePath, MAX_WAIT_ASSIGNMENTS } from "./db.js";
import { rememberPoller } from "./terminal-nudge.js";
import { issueCode, writeIssue } from "../web/diagnostics.mjs";

type Args = {
  agent: string;
  room?: string;
  ownerPid?: number;
  ownerToken?: string;
  db?: string;
  mentionsOnly: boolean;
  includeMessages: boolean;
  assignmentSeqs?: number[];
  allReports: boolean;
  intervalSeconds: number;
  timeoutSeconds: number;
  untilUnix?: number;
  timeoutOk: boolean;
  okIfRunning: boolean;
  follow: boolean;
};

type Hit = {
  room_id: number;
  room_name: string;
  messages?: { superseded_by?: number }[];
  more_directed?: boolean;
  assignments?: NonNullable<ReturnType<typeof assignmentWake>>["assignments"];
};

const READ_ACK = "For each new mark_read or catch_up, use a fresh operation_id. " +
  "If that same tool last returned ack_required:true, pass its operation_id as ack_operation_id, even across rooms.";

const USAGE = `agent-chat-poller: wait for unread work with one SQLite probe every five seconds.
Usage:
  agent-chat-poller --agent <id> [--room <id|name>] [--db <path>]
            [--owner-pid <pid> --owner-token <uuid>]
            [--mentions-only [--include-messages]] [--interval <seconds>] [--timeout <seconds>]
            [--assignment-seqs <seq,seq,...> [--all-reports]]
            [--until <unix-seconds>] [--ok-on-timeout] [--ok-if-running] [--follow]

Use --help or -h for help and --version for the package version.
An explicit --db overrides AGENT_CHAT_DB.
The interval must be 5..3600 seconds (default 5). The timeout must be
1..86400 seconds (default 1200). --until caps every launch at the same
absolute deadline. An expired command probes once without waiting.
--follow keeps running instead of exiting on work: it prints one JSON line
whenever it finds messages newer than the last one it reported, however many
(a backlog is reported once per launch), and one last line with
follow_ended:true when it stops: with the exact restart_command while the
listening window is open, without it when the window is over, or with the
error. Run it under a line reader such as Claude Code's Monitor. Use it for a
busy hand-off; in a quiet room a one-shot watcher with a long --until costs
no turns while nothing happens.
Exit 0 = work exists; with --ok-on-timeout,
exit 0 also reports a quiet deadline as has_updates:false. Without it,
timeout exits 124. With --ok-if-running a fresh matching watcher reports
already_watching:true and exits 0. Keep tracking the original watcher.
--include-messages prints complete directed messages on stdout, which may
be logged. Use my_mentions if the first message is too large. No automatic
mark_read. Acknowledge receipt in order before rearming, even if work continues.
${READ_ACK}
--assignment-seqs requires --room. Wait for any selected report (or all
with --all-reports), or a blocker, unread status answer, missed check-in,
worker departure or cancellation. Prints message previews. No marker change.
Exit 2 = invalid arguments, duplicate watcher, DB error, or
a terminal watcher state. Inspect stderr before re-arming:
  retired_identity      persona is terminally retired; it can never watch again
  left_room             persona left the scoped room
  left_all_rooms        persona left every joined room
  no_room_memberships   persona has no remaining room memberships

retired_identity is the one state no new command can fix. The others describe a
persona that still exists and can rejoin; a retired persona cannot, so it takes
precedence over every membership state. A retired persona keeps its history and
its non-advancing reads still work; what it can never do again is post, advance
a read marker, claim, join, or be watched.

There is no tenure argument. An agent_id is allocated once and never deleted,
reinserted, revived, or rebound, so it names one identity for the life of the
database; every probe re-reads that identity's live state, which is the whole
fence. --owner-pid together with --owner-token marks a GENERATED watcher owned
by one MCP process instance and enables its guarded liveness heartbeat; without
both it is strictly read-only.
`;

function argumentError(message: string): never {
  throw new Error(message);
}

// Every flag parseArgs accepts, for the unknown-argument message.
const KNOWN_FLAGS = [
  "--agent", "--room", "--db", "--owner-pid", "--owner-token", "--mentions-only", "--include-messages",
  "--interval", "--timeout", "--until", "--assignment-seqs", "--all-reports", "--ok-on-timeout", "--ok-if-running",
  "--follow", "--help", "--version",
] as const;
// The next step after a mistyped, cut or half-copied command.
const COPY_GENERATED_COMMAND = "Copy the command from get_watcher_command unchanged instead of retyping it.";

function parseInteger(value: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(value)) argumentError(`${flag} must be an integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    argumentError(`${flag} must be between ${min} and ${max}`);
  }
  return parsed;
}

function parseArgs(argv: string[]): Args {
  let agent: string | undefined;
  let room: string | undefined;
  let ownerPid: number | undefined;
  let ownerToken: string | undefined;
  let db: string | undefined;
  let mentionsOnly = false;
  let includeMessages = false;
  let assignmentSeqs: number[] | undefined;
  let allReports = false;
  let intervalSeconds = 5;
  let timeoutSeconds = 1200;
  let untilUnix: number | undefined;
  let timeoutOk = false;
  let okIfRunning = false;
  let follow = false;

  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i];
    let inline: string | undefined;
    const eq = flag.indexOf("=");
    if (eq !== -1) {
      inline = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    const take = (): string => {
      const value = inline ?? argv[++i];
      if (value === undefined || value.trim() === "") {
        argumentError(`${flag} requires a non-empty value`);
      }
      return value.trim();
    };

    if (flag === "--agent") {
      const value = take();
      if (agent && agent !== value) argumentError("--agent specifies different agents");
      agent = value;
    } else if (flag === "--room") {
      const value = take();
      if (room && room !== value) argumentError("--room specifies different rooms");
      room = value;
    } else if (flag === "--owner-pid") {
      ownerPid = parseInteger(take(), flag, 1, 2_147_483_647);
    }
    else if (flag === "--owner-token") {
      ownerToken = take();
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          ownerToken,
        )
      ) {
        // The token is never typed by hand: a malformed one means the
        // generated command was retyped or cut.
        argumentError(`${flag} must be a UUID v4. ${COPY_GENERATED_COMMAND}`);
      }
    }
    else if (flag === "--db") {
      const value = take();
      if (db && dbPath(value) !== dbPath(db)) argumentError("--db specifies different databases");
      db = value;
    }
    else if (flag === "--interval") {
      intervalSeconds = parseInteger(take(), flag, 5, 3600);
    } else if (flag === "--timeout") {
      timeoutSeconds = parseInteger(take(), flag, 1, 86_400);
    } else if (flag === "--until") {
      untilUnix = parseInteger(take(), flag, 1, 253402300799);
    } else if (flag === "--assignment-seqs") {
      const values = take().split(",");
      if (values.length > MAX_WAIT_ASSIGNMENTS) argumentError(`At most ${MAX_WAIT_ASSIGNMENTS} assignments per watch.`);
      assignmentSeqs = values.map(v => parseInteger(v, flag, 1, Number.MAX_SAFE_INTEGER)).sort((a, b) => a - b);
    } else if (flag === "--all-reports") {
      if (inline !== undefined) argumentError("--all-reports takes no value");
      allReports = true;
    } else if (flag === "--mentions-only") {
      if (inline !== undefined) argumentError(`${flag} takes no value`);
      mentionsOnly = true;
    } else if (flag === "--include-messages") {
      if (inline !== undefined) argumentError(`${flag} takes no value`);
      includeMessages = true;
    } else if (flag === "--ok-on-timeout") {
      if (inline !== undefined) argumentError(`${flag} takes no value`);
      timeoutOk = true;
    } else if (flag === "--ok-if-running") {
      if (inline !== undefined) argumentError(`${flag} takes no value`);
      okIfRunning = true;
    } else if (flag === "--follow") {
      if (inline !== undefined) argumentError(`${flag} takes no value`);
      follow = true;
    } else if (flag === "--since") {
      argumentError(
        "--since is intentionally unsupported: a frozen baseline re-fires forever once crossed; every probe reads the current read marker instead",
      );
    } else if (flag === "--help" || flag === "-h") {
      if (inline !== undefined) argumentError("--help takes no value");
      writeFileSync(1, USAGE);
      process.exit(0);
    } else {
      argumentError(
        `unknown argument: ${flag}. Valid flags: ${KNOWN_FLAGS.join(" ")}. ${COPY_GENERATED_COMMAND}`,
      );
    }
  }

  if (!agent) argumentError("--agent is required");
  if (assignmentSeqs && (!room || mentionsOnly || includeMessages)) {
    argumentError("--assignment-seqs requires --room without --mentions-only or --include-messages");
  }
  if (allReports && !assignmentSeqs) argumentError("--all-reports requires --assignment-seqs");
  if (includeMessages && !mentionsOnly) argumentError("--include-messages requires --mentions-only");
  if (follow && assignmentSeqs) argumentError("--follow cannot be combined with --assignment-seqs");
  if (follow && includeMessages) {
    argumentError("--follow does not print messages inline; drop --include-messages and read them with my_mentions or catch_up");
  }
  if (agent.length > 200) argumentError("--agent is too long");
  if (room && room.length > 500) argumentError("--room is too long");
  if ((ownerPid === undefined) !== (ownerToken === undefined)) {
    argumentError(`--owner-pid and --owner-token must be supplied together. ${COPY_GENERATED_COMMAND}`);
  }
  return {
    agent,
    room,
    ownerPid,
    ownerToken,
    db,
    mentionsOnly,
    includeMessages,
    assignmentSeqs,
    allReports,
    intervalSeconds,
    timeoutSeconds,
    untilUnix,
    timeoutOk,
    okIfRunning,
    follow,
  };
}

function dbPath(override?: string): string {
  const value = override ?? process.env.AGENT_CHAT_DB;
  if (value && value.trim()) {
    const trimmed = value.trim();
    return trimmed === ":memory:" ? trimmed : resolve(trimmed);
  }
  return join(homedir(), ".agent-chat-mcp", "chat.db");
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const LOCK_METADATA_READ_ATTEMPTS = 5;
const LOCK_METADATA_RETRY_DELAY_MS = 25;
const MAX_PRIVATE_METADATA_BYTES = 1024;
const OWNER_LEASE_MAX_AGE_MS = 15_000;
const FUTURE_TOLERANCE_MS = 5_000;
// A running watcher touches its lock every tick (verifyLocks), at worst about
// every 23 s. One left untouched this long belongs to a watcher that is gone,
// whatever its pid names today and whether or not it can be read: a killed
// watcher cannot remove its lock, and the system reuses process ids. Kept well
// above the 30 s freshness window: a lock that only looks a minute old may
// belong to a live watcher and is still refused.
// A computer asleep for longer makes a live watcher's lock look abandoned. A
// start just after waking can then take it over; the first watcher stops at
// its next check, because the token differs (verifyLocks), so one remains.
const LOCK_ABANDONED_MS = 120_000;

type PrivateMetadata = {
  value: unknown;
  mtimeMs: number;
};

/** Read only a small, private, stable regular file. */
function readPrivateMetadata(path: string): PrivateMetadata {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const before = lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) {
    argumentError(`metadata path is not a single-link regular file: ${path}`);
  }
  if (uid !== null && before.uid !== uid) {
    argumentError(`metadata file is owned by another user: ${path}`);
  }
  if (uid !== null && (before.mode & 0o077) !== 0) {
    argumentError(`metadata file is not private: ${path}`);
  }
  if (before.size > MAX_PRIVATE_METADATA_BYTES) {
    argumentError(
      `metadata file exceeds ${MAX_PRIVATE_METADATA_BYTES} bytes: ${path}`,
    );
  }

  const fd = openSync(
    path,
    constants.O_RDONLY |
      constants.O_NONBLOCK |
      (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      (uid !== null && opened.uid !== uid) ||
      (uid !== null && (opened.mode & 0o077) !== 0) ||
      opened.size > MAX_PRIVATE_METADATA_BYTES
    ) {
      argumentError(`metadata file changed or is unsafe: ${path}`);
    }
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.length) {
      const bytesRead = readSync(fd, content, offset, content.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      value: JSON.parse(content.subarray(0, offset).toString("utf8")),
      mtimeMs: opened.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

function pollerDirectory(databasePath: string): string {
  const path = join(dirname(databasePath), ".agent-chat-pollers");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (!stat.isDirectory()) {
    argumentError(`watcher lock path is not a directory: ${path}`);
  }
  if (uid !== null && stat.uid !== uid) {
    argumentError(`watcher lock directory is owned by another user: ${path}`);
  }
  if (uid !== null && (stat.mode & 0o022) !== 0) {
    argumentError(`watcher lock directory is group- or world-writable: ${path}`);
  }
  return path;
}

function ownerLeasePath(lockDir: string, pid: number): string {
  return join(lockDir, `owner-${pid}.lease`);
}

type Owner = { pid: number; token: string; lockDir: string };

/**
 * "stale" means the owner process exists and its lease names this exact
 * instance, but the timestamp is outside the freshness window. A clock
 * adjustment or just-resumed server earns a bounded grace
 * period; a missing process, a mismatched token or an unreadable lease is
 * "dead" at once.
 */
function ownerState(owner: Owner): "alive" | "stale" | "dead" {
  if (!processIsAlive(owner.pid)) return "dead";
  try {
    const metadata = readPrivateMetadata(
      ownerLeasePath(owner.lockDir, owner.pid),
    );
    const value = metadata.value as { pid?: unknown; token?: unknown };
    if (value.pid !== owner.pid || value.token !== owner.token) return "dead";
    const ageMs = Date.now() - metadata.mtimeMs;
    return ageMs >= -FUTURE_TOLERANCE_MS && ageMs <= OWNER_LEASE_MAX_AGE_MS ? "alive" : "stale";
  } catch {
    return "dead";
  }
}

// After a machine sleep both processes resume together, and the watcher can
// look before the server's 2 s lease refresh has run. Three refresh periods.
const OWNER_STALE_GRACE_MS = 6_000;
const OWNER_STALE_RECHECK_MS = 500;
// Monotonic start of the current stale episode. Set once and cleared only by
// a fresh lease, so repeated stale observations never extend the grace.
let ownerStaleSinceMs: number | null = null;

/** True while the owner is alive. A stale lease is waited out, at most
 *  OWNER_STALE_GRACE_MS from its first observation, rechecking every 500 ms. */
async function ownerConfirmed(owner: Owner): Promise<boolean> {
  for (;;) {
    const state = ownerState(owner);
    if (state === "alive") {
      ownerStaleSinceMs = null;
      return true;
    }
    if (state === "dead") return false;
    const now = performance.now();
    ownerStaleSinceMs ??= now;
    const left = ownerStaleSinceMs + OWNER_STALE_GRACE_MS - now;
    if (left <= 0) {
      argumentError(`owner lease stayed stale for MCP process ${owner.pid}. Check its activity and regenerate the poller command`);
    }
    await sleep(Math.min(OWNER_STALE_RECHECK_MS, left));
  }
}

/** What a lock tells other processes about the watcher holding it. The MCP
 *  server reads these to report `background_watcher` in list_agents; only
 *  pid and token matter to the locking itself. */
type LockDescription = {
  /** sha256 of the canonical database path. */
  db: string;
  agent: string;
  room_id: number | null;
  mentions_only: boolean;
  include_messages: boolean;
  owned: boolean;
};

function acquireLock(
  path: string, token: string, about: LockDescription, okIfRunning: boolean,
  untilUnix?: number, recoveryDb?: Database.Database,
): { already_watching: true; pid: number; started_unix: number; until_unix?: number; next: string } | undefined {
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, token, ...about, started_unix: Math.floor(Date.now() / 1000), until_unix: untilUnix }),
      );
    } catch (error) {
      try {
        unlinkSync(path);
      } catch {}
      throw error;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let owner: number | undefined;
    let observedToken: string | undefined;
    let observedMtimeMs: number | undefined;
    const retrySignal = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < LOCK_METADATA_READ_ATTEMPTS; attempt++) {
      try {
        const { value, mtimeMs } = readPrivateMetadata(path);
        const metadata = value as Record<string, unknown>;
        if (
          typeof metadata.pid === "number" &&
          Number.isSafeInteger(metadata.pid) &&
          metadata.pid > 0 &&
          metadata.pid <= 2_147_483_647 &&
          typeof metadata.token === "string" &&
          metadata.token.length > 0
        ) {
          owner = metadata.pid;
          observedToken = metadata.token;
          observedMtimeMs = mtimeMs;
          const age = Date.now() - mtimeMs;
          const until = typeof metadata.until_unix === "number" && Number.isSafeInteger(metadata.until_unix)
            ? metadata.until_unix : undefined;
          if (okIfRunning && age >= -FUTURE_TOLERANCE_MS && age <= 30_000 &&
              (metadata.until_unix === undefined || (until !== undefined && until * 1000 > Date.now())) &&
              Object.entries(about).every(([key, expected]) => metadata[key] === expected) &&
              typeof metadata.started_unix === "number" && Number.isSafeInteger(metadata.started_unix) &&
              metadata.started_unix > 0 && metadata.started_unix <= mtimeMs / 1000 + 1 &&
              processIsAlive(owner)) {
            return { already_watching: true, pid: owner, started_unix: metadata.started_unix, until_unix: until,
              next: "A matching watcher is already running. Keep tracking that process and do not start another." };
          }
          break;
        }
      } catch {}
      if (attempt + 1 < LOCK_METADATA_READ_ATTEMPTS) {
        Atomics.wait(retrySignal, 0, 0, LOCK_METADATA_RETRY_DELAY_MS);
      }
    }
    const untouchedTooLong = (mtimeMs: number): boolean => Date.now() - mtimeMs > LOCK_ABANDONED_MS;
    if (owner === undefined) {
      try {
        observedMtimeMs = lstatSync(path).mtimeMs;
      } catch {
        observedMtimeMs = undefined;
      }
    }
    const abandoned = observedMtimeMs !== undefined && untouchedTooLong(observedMtimeMs);
    if (owner === undefined && !abandoned) {
      // The exclusive create publishes the pathname before the tiny metadata
      // write completes. Give that bounded publication window time to settle,
      // then preserve exclusion without falsely calling an invalid lock stale.
      argumentError(
        `watcher lock metadata could not be read or validated; the lock may be ` +
          `initializing or stale, so acquisition is refused (lock: ${path}). ` +
          `Retry without removing it; inspect this exact lock before any manual ` +
          `recovery`,
      );
    }
    if (owner !== undefined && !abandoned && processIsAlive(owner)) {
      argumentError(
        `watcher lock references live pid ${owner}; refusing a duplicate (lock: ${path}). ` +
          `A watcher for this agent and scope is already running: keep tracking that one and do not start another. ` +
          `If none is running, a generated watcher takes this lock over once it has gone untouched for ` +
          `${LOCK_ABANDONED_MS / 1000} seconds, so retry then.`,
      );
    }
    if (recoveryDb && about.owned) {
      // Serialize recovery only. Another starter may already have replaced
      // the dead lock. Never unlink a new token, even at the same path: a
      // replacement is freshly written, so it fails the untouched test below.
      const deadPid = owner;
      const removed = recoveryDb.transaction(() => {
        let stillUntouched: boolean;
        try {
          stillUntouched = untouchedTooLong(lstatSync(path).mtimeMs);
        } catch {
          return false;
        }
        if (deadPid === undefined) {
          // It could not be read. Remove it only while it stays untouched.
          if (!stillUntouched) return false;
          unlinkSync(path);
          return true;
        }
        let current: Record<string, unknown>;
        try {
          current = readPrivateMetadata(path).value as Record<string, unknown>;
        } catch {
          return false;
        }
        if (current?.pid !== deadPid || current.token !== observedToken ||
            current.owned !== true || current.db !== about.db || current.agent !== about.agent ||
            current.room_id !== about.room_id || current.mentions_only !== about.mentions_only ||
            (processIsAlive(deadPid) && !stillUntouched)) return false;
        unlinkSync(path);
        return true;
      }).immediate();
      if (removed) pollerIssue("watcher_lock_recovered");
      // Retry exclusive creation once, without another recovery attempt.
      return acquireLock(path, token, about, okIfRunning, untilUnix);
    }
    argumentError(
      `stale watcher lock file: ${path}; remove only this exact file, then retry`,
    );
  }
}

const sleep = (milliseconds: number) =>
  new Promise<void>((done) => setTimeout(done, milliseconds));

async function sleepWhileOwnerAlive(
  milliseconds: number,
  owner: Owner | undefined,
  untilMs: number,
  heartbeat: (now: number) => void,
): Promise<boolean> {
  // Both kinds need a fresh lock for --ok-if-running, even on hour-long
  // intervals. Only an owned watcher checks its MCP and updates last_seen.
  const tick = owner ? 5_000 : 15_000;
  const deadline = performance.now() + milliseconds;
  for (;;) {
    const remaining = Math.min(deadline - performance.now(), untilMs - Date.now());
    if (remaining <= 0) return true;
    await sleep(Math.min(tick, remaining));
    if (owner && !(await ownerConfirmed(owner))) return false;
    verifyLocks(true);
    const now = performance.now();
    if (owner && now < deadline && Date.now() < untilMs) heartbeat(now);
  }
}

let database: Database.Database | null = null;
// Invalid options can precede --db. Never guess between competing paths
// or write their values to the issue record.
function argumentLogDb(argv: string[]): string {
  const flags = argv.filter(arg => /^--db(?:=|$)/.test(arg));
  if (!flags.length) return dbPath();
  if (flags.length !== 1) return "";
  const index = argv.indexOf(flags[0]);
  if (index && /^--(agent|room|owner-pid|owner-token|interval|timeout|until|assignment-seqs)$/.test(argv[index - 1])) return "";
  const value = flags[0] === "--db" ? argv[index + 1] : flags[0].slice(5);
  return value?.trim() && !value.startsWith("--") ? dbPath(value) : "";
}
checkLaunchArgs();
let logDb = argumentLogDb(process.argv.slice(2));
let phase = "arguments";
let ownsLock = false;
let roomId: number | undefined;
function pollerIssue(event: string, error?: unknown) {
  const message = phase === "arguments" && error instanceof Error ? error.message : "";
  const flag = /^--(?:agent|room|db|owner-pid|owner-token|interval|timeout|until|assignment-seqs|all-reports|mentions-only|include-messages|ok-on-timeout|ok-if-running|since) /.exec(message);
  const field = flag ? flag[0].trim() : message.startsWith("unknown argument:") ? "unknown"
    : message.startsWith("At most ") ? "--assignment-seqs" : undefined;
  writeIssue(logDb, "poller", event, { phase, room_id: roomId, code: issueCode(error), field });
}
const lockPaths: string[] = [];
/** A deleted lock may already have a new owner when a suspended watcher resumes. */
function verifyLocks(refresh: boolean): void {
  const now = new Date();
  for (const lockPath of lockPaths) {
    let token: unknown;
    try {
      token = (readPrivateMetadata(lockPath).value as { token?: unknown }).token;
    } catch {
      // An unreadable lock cannot establish exclusive ownership.
    }
    if (token !== lockToken) {
      ownsLock = false;
      argumentError("watcher lock lost or replaced. Check for another watcher before restarting");
    }
    if (!refresh) continue;
    try {
      utimesSync(lockPath, now, now);
    } catch (error) {
      pollerIssue("lock_refresh_failed", error);
    }
  }
}
const lockToken = randomUUID();
let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  try {
    database?.close();
  } catch (error) {
    pollerIssue("database_close_failed", error);
  }
  for (const lockPath of lockPaths) {
    try {
      const current = readPrivateMetadata(lockPath).value as {
        token?: string;
      };
      if (current.token === lockToken) unlinkSync(lockPath);
      else if (ownsLock) pollerIssue("lock_replaced");
    } catch (error) {
      if (ownsLock) pollerIssue("lock_cleanup_failed", error);
    }
  }
}

// Install lifecycle guards before argument parsing, database opening, and lock
// acquisition. A SIGHUP or broken output pipe must not strand the fail-closed
// watcher lock. Cleanup is synchronous/idempotent, so the exit hook also covers
// ordinary process.exit() calls and exceptions outside the main try/finally.
function terminate(code: number): never {
  cleanup();
  process.exit(code);
}
process.once("exit", cleanup);
process.once("SIGHUP", () => terminate(129));
process.once("SIGINT", () => terminate(130));
if (process.platform === "win32") process.once("SIGBREAK", () => terminate(130));
process.once("SIGTERM", () => terminate(143));
process.stdout.once("error", error => {
  pollerIssue("stdout_disconnected", error);
  terminate(2);
});
process.stderr.once("error", error => {
  pollerIssue("stderr_disconnected", error);
  terminate(2);
});

// The exact command that started this watcher, for a --follow watcher's last
// line: its reader restarts it from there without asking for a new command.
function restartCommand(): string {
  const quote = (part: string) => /^[A-Za-z0-9_./:=@%+-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`;
  return [process.execPath, ...process.argv.slice(1)].map(quote).join(" ");
}
let followMode = false;
let exitCode = 2;
try {
  const args = parseArgs(process.argv.slice(2));
  followMode = args.follow;
  phase = "database_preflight";
  const requestedPath = dbPath(args.db);
  logDb = requestedPath;
  if (requestedPath === ":memory:" || !existsSync(requestedPath)) {
    argumentError(`database not found: ${requestedPath}`);
  }
  // Canonicalize symlinks before deriving the singleton key, so aliases of
  // the same SQLite file cannot acquire separate watcher locks.
  const path = checkedDatabasePath(requestedPath);
  logDb = path;
  phase = "lock_directory";
  const lockDir = pollerDirectory(path);
  const owner =
    args.ownerPid === undefined
      ? undefined
      : { pid: args.ownerPid, token: args.ownerToken!, lockDir };
  phase = "owner";
  if (owner && !(await ownerConfirmed(owner))) {
    argumentError(
      `owner MCP process instance ${owner.pid} has ended; regenerate the poller command`,
    );
  }

  phase = "database_open";
  database = openDatabase(path, { fileMustExist: true });
  database.pragma("busy_timeout = 2000");
  // A GENERATED runtime watcher -- one this server's get_watcher_command handed
  // out, identified by carrying the paired owner PID and token -- refreshes its
  // persona's last_seen so an armed seat does not read as offline while the
  // model is between turns. Nothing else the watcher does may write, and a
  // watcher without it (a hand-run diagnostic watch) stays strictly
  // read-only.
  const heartbeatEnabled = args.ownerPid !== undefined;
  if (!heartbeatEnabled) database.pragma("query_only = ON");

  phase = "membership";
  let resolvedRoom: { id: number; name: string } | undefined;
  if (args.room) {
    const numericRoom =
      /^\d+$/.test(args.room) && Number.isSafeInteger(Number(args.room));
    resolvedRoom = numericRoom
      ? (database
          .prepare("SELECT id, name FROM rooms WHERE id = ?")
          .get(Number(args.room)) as { id: number; name: string } | undefined)
      : (database
          .prepare("SELECT id, name FROM rooms WHERE name = ?")
          .get(args.room) as { id: number; name: string } | undefined);
    if (!resolvedRoom) argumentError(`no room "${args.room}"`);
    roomId = resolvedRoom.id;
  }

  // Owned and diagnostic watches have different functions: the owned watcher
  // maintains liveness while the diagnostic watcher is read-only. Keep their
  // locks separate so a stray diagnostic cannot block the generated wake
  // channel and heartbeat. The numeric owner PID is not part of the identity;
  // only the watcher class matters.
  const scopeKey = JSON.stringify([
    path,
    args.agent,
    resolvedRoom?.id ?? null,
    args.ownerPid === undefined ? "diagnostic" : "owned",
    args.mentionsOnly,
    ...(args.assignmentSeqs ? [args.assignmentSeqs, args.allReports] : []),
  ]);
  // The viewer scans .lock files for chat listeners. Assignment waits
  // deliberately ignore chat, so never advertise them as covering a room.
  const lockName =
    createHash("sha256").update(scopeKey).digest("hex") + (args.assignmentSeqs ? ".assignment-lock" : ".lock");
  const lockPath = join(lockDir, lockName);

  const params: Record<string, string | number> = { agent: args.agent };

  /**
   * A terminally retired identity can never watch again.
   *
   * Checked unconditionally on every watcher, generated or hand-run. This is
   * the complete identity fence: an agent_id has one tenure, so "is this
   * identity finished" is the only question, and a watcher for a finished one
   * must exit rather than report traffic to a seat that cannot act on it or
   * advance its marker over it.
   *
   * It also takes precedence over every membership state. "left the room" and
   * "no memberships" describe a persona that can rejoin; a retired one cannot,
   * and telling a caller to rejoin would be advice that cannot be followed.
   */
  const checkRetired = (retiredAt: string | null): void => {
    if (retiredAt !== null) {
      argumentError(
        `retired_identity: persona "${args.agent}" is terminally retired. No ` +
          `watcher can represent it, and it can never post, advance a read ` +
          `marker, claim, or join again; its history stands and non-advancing ` +
          `reads of it still work. No new poller command will work for it. ` +
          `Identify a live persona and arm a watcher from that.`,
      );
    }
  };

  /**
   * A VANISHED persona stops every watcher, generated or hand-run. Looping
   * quietly against a deleted row is the one outcome no caller can interpret,
   * so it is a terminal exit rather than a quiet continue.
   */
  const checkExists = (exists: boolean): void => {
    if (!exists) {
      argumentError(
        `persona "${args.agent}" no longer exists; this watcher has nothing to watch`,
      );
    }
  };

  // ARM-TIME identity gate, before ANY membership state is consulted, for both
  // the scoped and all-room paths.
  //
  // Order is the point: identity outranks membership. A retired persona must
  // report retired_identity rather than left_room / left_all_rooms /
  // no_room_memberships, all of which imply a recoverable situation.
  //
  // Read identity and membership from one snapshot.
  //
  // Read as separate autocommit statements these disagree, and the disagreement
  // is exactly the ordering this gate exists to enforce: retirement updates
  // agents.retired_at and soft-leaves memberships in ONE immediate transaction,
  // so a retirement committing between the two reads leaves identity looking
  // live and membership looking left -- and startup then reports left_room or
  // left_all_rooms for a persona that is actually retired. A deferred read
  // transaction makes both reads see the same snapshot, so they cannot describe
  // two different moments. It covers startup only and is not held into the
  // probe loop.
  // Bound to a const first: `database` is a mutable module-level binding, so
  // TypeScript cannot keep its non-null narrowing inside a closure.
  const conn = database;
  const startup = conn
    .transaction(() => {
      const persona = conn
        .prepare("SELECT retired_at, connection_id FROM agents WHERE id = ?")
        .get(args.agent) as { retired_at: string | null; connection_id: string | null } | undefined;
      const membership = resolvedRoom
        ? (conn
            .prepare(
              "SELECT left_at FROM memberships WHERE room_id = ? AND agent_id = ?",
            )
            .get(resolvedRoom.id, args.agent) as
            | { left_at: string | null }
            | undefined)
        : undefined;
      const counts = resolvedRoom
        ? undefined
        : (conn
            .prepare(
              `SELECT COUNT(*) AS total,
                      COALESCE(SUM(CASE WHEN left_at IS NULL THEN 1 ELSE 0 END), 0)
                        AS present
               FROM memberships WHERE agent_id = ?`,
            )
            .get(args.agent) as { total: number; present: number });
      return { persona, membership, counts };
    })
    .deferred();

  const armPersona = startup.persona;
  if (!armPersona) {
    argumentError(
      `no persona "${args.agent}"; identify a persona and arm a watcher from it`,
    );
  }
  checkRetired(armPersona.retired_at);
  const directed = args.mentionsOnly || args.assignmentSeqs
    ? ` AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
        AND (EXISTS (SELECT 1 FROM json_each(g.mentions) WHERE value = @agent)
             OR g.reply_to_agent = @agent)`
    : "";
  let probe: (ending?: boolean) => Hit | undefined;
  let unreadDirectedChat = false;

  if (resolvedRoom) {
    // From the startup snapshot, not a fresh read: see the transaction above.
    const membership = startup.membership;
    if (!membership) {
      argumentError(
        `agent "${args.agent}" has not joined room ${resolvedRoom.id}`,
      );
    }
    if (membership.left_at !== null) {
      argumentError(
        `left_room: agent "${args.agent}" has left room ${resolvedRoom.id}; ` +
          `a watcher on a room you are absent from would deliver traffic peers ` +
          `can see you are not receiving. Rejoin with join_room and use the ` +
          `poller command it returns.`,
      );
    }
    params.room_id = resolvedRoom.id;
    // has_updates, retired_at and left_at are all COLUMNS of a row this query
    // always returns while the room and membership exist, so "no row" keeps
    // its single unambiguous meaning.
    //
    // The agents row arrives through a LEFT JOIN rather than two scalar
    // subqueries. Measured, not assumed: EXPLAIN QUERY PLAN on the subquery
    // form showed TWO `SEARCH a USING INDEX sqlite_autoindex_agents_1 (id=?)`
    // entries, one per subquery; the LEFT JOIN form shows one. LEFT, not inner,
    // so a vanished persona cannot turn this into "no row" -- that phrase has
    // to keep meaning the room or membership is gone, and a null agents_id
    // is how a vanished persona reports itself.
    const seqs = args.assignmentSeqs;
    const statement = database.prepare(
      `SELECT r.name AS room_name,
              a.id AS agents_id,
              a.retired_at AS retired_at,
              mb.left_at AS left_at,
              ${seqs ? "0" : `EXISTS (
                SELECT 1 FROM messages g
                WHERE g.room_id = r.id
                  AND g.seq > mb.last_read_seq
                  AND g.agent_id != @agent${directed}
                LIMIT 1
              )`} AS has_updates
       FROM rooms r
       JOIN memberships mb ON mb.room_id = r.id AND mb.agent_id = @agent
       LEFT JOIN agents a ON a.id = @agent
       WHERE r.id = @room_id`,
    );
    probe = ending => {
      const row = statement.get(params) as
        | {
            room_name: string;
            agents_id: string | null;
            retired_at: string | null;
            left_at: string | null;
            has_updates: number;
          }
        | undefined;
      if (!row) {
        argumentError(
          `room ${resolvedRoom.id} was deleted or the membership disappeared while watching`,
        );
      }
      // Identity FIRST: existence, then retirement, then membership.
      checkExists(row.agents_id !== null);
      checkRetired(row.retired_at);
      // Checked on EVERY probe, not just at arm time. A watcher armed while
      // present and left afterwards kept firing invisibly: peers correctly saw
      // the persona absent while its watcher still delivered. left_at rides as
      // returned DATA for the same reason retirement does -- as a WHERE
      // predicate it would produce "no row", which already means the room or
      // membership is gone, and the two need different diagnostics.
      //
      // This is a DIFFERENT exit from retired_identity. Both say do not
      // re-arm this command, but one means the identity is finished and the
      // other means this persona is not in the room; the next agent should not
      // have to guess which.
      if (row.left_at !== null) {
        argumentError(
          `left_room: agent "${args.agent}" left room ${resolvedRoom.id} while ` +
            `this watcher was armed; it stops rather than deliver traffic to a ` +
            `room peers can see you are absent from. Rejoin with join_room and ` +
            `use the poller command it returns.`,
        );
      }
      if (seqs) {
        const hit = assignmentWake(conn, args.agent, resolvedRoom.id, seqs, args.allReports);
        // Only inspect chat on a quiet JSON deadline, in the same snapshot.
        // A question can be an ordinary reply. Typed progress is not chat.
        if (!hit && ending && args.timeoutOk) {
          unreadDirectedChat = !!conn.prepare(`
            SELECT 1 FROM messages g INDEXED BY idx_messages_directed_candidates
            WHERE g.room_id = @room_id AND g.agent_id != @agent${directed}
              AND g.seq > (SELECT last_read_seq FROM memberships
                           WHERE room_id = @room_id AND agent_id = @agent)
              AND NOT EXISTS (SELECT 1 FROM assignment_events WHERE message_id = g.id)
            LIMIT 1`).get(params);
        }
        return hit && { room_id: resolvedRoom.id, room_name: row.room_name, ...hit };
      }
      return row.has_updates
        ? { room_id: resolvedRoom.id, room_name: row.room_name }
        : undefined;
    };
    if (seqs) probe = conn.transaction(probe).deferred;
  } else {
    // From the startup snapshot, not a fresh read: see the transaction above.
    const membershipCounts = startup.counts!;
    if (membershipCounts.total === 0) {
      argumentError(
        `no_room_memberships: agent "${args.agent}" has no room memberships; ` +
          "join a room and generate a fresh poller command",
      );
    }
    if (membershipCounts.present === 0) {
      argumentError(
        `left_all_rooms: agent "${args.agent}" has left every joined room; ` +
          "rejoin one with join_room and use the new poller command",
      );
    }
    // Anchor on the persona so every quiet probe still returns retirement and
    // membership state. A vanished persona yields no row.
    const statement = database.prepare(
      // FAIRNESS: report the room whose first qualifying unread message is
      // oldest (messages.id is database-wide and only grows). A bare LIMIT 1
      // let a room that keeps refilling win every wake while an older
      // directed request waited in another room. Each room's first qualifying
      // row is found by its (room_id, seq) order, then the rooms compete.
      `WITH firsts AS (
         SELECT mb.room_id AS room_id, r.name AS room_name,
                (SELECT g.id FROM messages g
                  WHERE g.room_id = mb.room_id
                    AND g.seq > mb.last_read_seq
                    AND g.agent_id != @agent${directed}
                  ORDER BY g.seq
                  LIMIT 1) AS first_id
         FROM memberships mb
         JOIN rooms r ON r.id = mb.room_id
         WHERE mb.agent_id = @agent AND mb.left_at IS NULL
       ),
       candidate AS (
         SELECT room_id, room_name FROM firsts
         WHERE first_id IS NOT NULL
         ORDER BY first_id
         LIMIT 1
       )
       SELECT a.retired_at AS retired_at,
              EXISTS (
                SELECT 1 FROM memberships all_mb
                WHERE all_mb.agent_id = @agent
              ) AS has_membership,
              EXISTS (
                SELECT 1 FROM memberships present_mb
                WHERE present_mb.agent_id = @agent
                  AND present_mb.left_at IS NULL
              ) AS has_present,
              candidate.room_id AS room_id,
              candidate.room_name AS room_name
       FROM agents a
       LEFT JOIN candidate ON TRUE
       WHERE a.id = @agent`,
    );
    probe = () => {
      const row = statement.get(params) as
        | {
            retired_at: string | null;
            has_membership: number;
            has_present: number;
            room_id: number | null;
            room_name: string | null;
          }
        | undefined;
      // No row means the persona itself is gone; that is terminal, not quiet.
      checkExists(!!row);
      // Retirement outranks BOTH membership states below, so a retired persona
      // never reports left_all_rooms or no_room_memberships -- both of which
      // would tell the caller to rejoin, which it cannot do.
      checkRetired(row!.retired_at);
      if (!row!.has_membership) {
        argumentError(
          `no_room_memberships: agent "${args.agent}" has no remaining room ` +
            "memberships; join a room and generate a fresh poller command",
        );
      }
      if (!row!.has_present) {
        argumentError(
          `left_all_rooms: agent "${args.agent}" left every joined room while ` +
            "this watcher was armed; rejoin one with join_room and use the new " +
            "poller command",
        );
      }
      if (row!.room_id === null) return undefined;
      if (row!.room_name === null) {
        argumentError(`room ${row!.room_id} has no name`);
      }
      return { room_id: row!.room_id, room_name: row!.room_name };
    };
  }

  // Check identity and membership before letting a duplicate report success.
  // Register before acquiring: a signal delivered immediately after the
  // synchronous create still lets cleanup find the token-owned file.
  phase = "acquire_lock";
  lockPaths.push(lockPath);
  const duplicate = acquireLock(lockPath, lockToken, {
    // A hash, not the path: lock metadata is capped at 1 KiB, and a long
    // database path must not make the lock unreadable to the next watcher.
    db: createHash("sha256").update(path).digest("hex"),
    agent: args.agent,
    room_id: resolvedRoom?.id ?? null,
    mentions_only: args.mentionsOnly,
    include_messages: args.includeMessages,
    owned: args.ownerPid !== undefined,
  }, args.okIfRunning, args.untilUnix, heartbeatEnabled ? conn : undefined);
  if (duplicate) {
    await new Promise<void>((done, reject) => {
      process.stdout.write(JSON.stringify(duplicate) + "\n", error => error ? reject(error) : done());
    });
    terminate(0);
  }
  ownsLock = true;
  if (owner && armPersona.connection_id) {
    phase = "poller_registration";
    try {
      await rememberPoller(path, { agentId: args.agent, connectionId: armPersona.connection_id }, owner);
    } catch (error) {
      // A failed terminal check must never prevent normal message delivery.
      pollerIssue("poller_registration_failed", error);
    }
  }
  phase = args.assignmentSeqs ? "assignment_probe" : args.mentionsOnly ? "directed_probe" : "unread_probe";

  /**
   * Liveness heartbeat for a generated runtime watcher.
   *
   * ONE prepared, fenced UPDATE. The EXISTS clause is the fence, and it tests
   * retirement: a watcher whose identity is finished matches no row. Without
   * it a retired seat could keep refreshing last_seen for up to one probe
   * interval, advertising a live listener that can never act. It sets last_seen
   * and nothing else: left_at is never cleared, so this cannot resurrect a seat
   * that left the room. Failure is swallowed: a watcher that cannot write must
   * still report traffic.
   *
   * Cost is one write per two minutes per armed watcher against five-second
   * reads. Its contention impact is UNMEASURED.
   */
  const HEARTBEAT_INTERVAL_MS = 120_000;
  const HEARTBEAT_RETRY_MS = 5_000;
  // Not due yet: look again in 30 s, so last_seen is refreshed within about
  // 150 s of the last contact. A read, not a write.
  const HEARTBEAT_RECHECK_MS = 30_000;
  // SCOPE MATTERS. A watcher with --room listens to exactly ONE room, so it may
  // only refresh THAT room. Refreshing every present membership from a scoped
  // watcher tells peers in rooms nobody is watching that this persona is
  // listening there, which is the same false availability the rest of this
  // work exists to remove. An unscoped watcher does watch every present room,
  // so it refreshes them all.
  const heartbeatScope = resolvedRoom ? " AND room_id = @room_id" : "";
  // ACROSS LAUNCHES: the throttle above lives in this process, so a run of
  // short watches (each relaunched at once) used to write on every start. A
  // membership whose last_seen is younger than the interval is not due. The
  // read runs first because even an UPDATE that matches no row takes SQLite's
  // write lock (measured: SQLITE_BUSY under a competing writer); the same
  // condition stays on the UPDATE for concurrent watchers.
  const heartbeatDue = `(last_seen IS NULL OR last_seen <= datetime('now', '-${HEARTBEAT_INTERVAL_MS / 1000} seconds'))`;
  const heartbeatDueStatement = heartbeatEnabled
    ? database.prepare(
        `SELECT EXISTS (SELECT 1 FROM memberships
                         WHERE agent_id = @agent AND left_at IS NULL${heartbeatScope}
                           AND ${heartbeatDue}) AS due`,
      )
    : null;
  const heartbeatStatement = heartbeatEnabled
    ? database.prepare(
        `UPDATE memberships SET last_seen = datetime('now')
          WHERE agent_id = @agent AND left_at IS NULL${heartbeatScope}
            AND ${heartbeatDue}
            AND EXISTS (SELECT 1 FROM agents a
                         WHERE a.id = @agent AND a.retired_at IS NULL)`,
      )
    : null;
  // Test hook (undocumented): trace each heartbeat write attempt on stderr.
  const traceHeartbeat = process.env.AGENT_CHAT_POLLER_TRACE_HEARTBEAT === "1";
  let nextHeartbeatAttemptMs = 0;
  let heartbeatFailures = 0;
  const heartbeat = (now: number): void => {
    if (!heartbeatStatement || !heartbeatDueStatement) return;
    if (now < nextHeartbeatAttemptMs) return;
    const params = {
      agent: args.agent,
      ...(resolvedRoom ? { room_id: resolvedRoom.id } : {}),
    };
    try {
      // Recently seen (by this persona's MCP calls or another watcher): check
      // again later instead of taking the write lock now.
      if ((heartbeatDueStatement.get(params) as { due: number }).due !== 1) {
        heartbeatFailures = 0;
        nextHeartbeatAttemptMs = now + HEARTBEAT_RECHECK_MS;
        return;
      }
    } catch (error) {
      if (++heartbeatFailures === 2) pollerIssue("heartbeat_probe_failed", error);
      nextHeartbeatAttemptMs = now + HEARTBEAT_RETRY_MS;
      return;
    }
    if (traceHeartbeat) process.stderr.write("heartbeat-attempt\n");
    database!.pragma("busy_timeout = 0");
    try {
      heartbeatStatement.run(params);
      heartbeatFailures = 0;
      nextHeartbeatAttemptMs = now + HEARTBEAT_INTERVAL_MS;
    } catch (error) {
      if (++heartbeatFailures === 2) pollerIssue("heartbeat_write_failed", error);
      nextHeartbeatAttemptMs = now + HEARTBEAT_RETRY_MS;
    } finally {
      database!.pragma("busy_timeout = 2000");
    }
  };
  const assertOwnerAlive = async (): Promise<void> => {
    if (owner && !(await ownerConfirmed(owner))) {
      argumentError(
        `owner MCP process instance ${owner.pid} has ended; regenerate the poller command`,
      );
    }
  };
  if (args.includeMessages) {
    // Read only directed rows in the winning room. Never include parent
    // previews. Stop at the first body that won't fit so an acknowledgement
    // cannot jump past an omitted directed message.
    const batch = conn.prepare(
      `SELECT g.id AS message_id, g.seq, g.agent_id AS "from", unixepoch(g.created_at) AS unix,
              g.format, g.mentions AS "to", g.reply_to_seq, g.supersedes_seq, g.priority,
              (SELECT MAX(s.seq) FROM messages s INDEXED BY idx_messages_supersedes
               WHERE s.room_id = g.room_id AND s.supersedes_seq = g.seq) AS superseded_by,
              e.action AS assignment, e.check_in_unix,
              CASE WHEN g.body_cp <= 4096 THEN g.body END AS content
       FROM messages g LEFT JOIN assignment_events e ON e.message_id = g.id
       WHERE g.room_id = @room_id AND g.agent_id != @agent${directed}
         AND g.seq > (SELECT last_read_seq FROM memberships
                      WHERE room_id = @room_id AND agent_id = @agent)
       ORDER BY g.seq LIMIT 6`,
    );
    const findRoom = probe;
    probe = conn.transaction(() => {
      const hit = findRoom();
      if (!hit) return undefined;
      const rows = batch.all({ agent: args.agent, room_id: hit.room_id }) as
        { content: string | null; to: string | null; priority: number; assignment: string | null;
          check_in_unix: number | null; superseded_by: number | null }[];
      const messages = [];
      let remaining = 8192 - 2; // Serialized array, including brackets.
      for (const row of rows) {
        if (messages.length === 5 || row.content === null) break;
        const message = { ...row, to: row.to === null ? null : JSON.parse(row.to), priority: !!row.priority,
          superseded_by: row.superseded_by ?? undefined,
          assignment: row.assignment ?? undefined, check_in_unix: row.check_in_unix ?? undefined };
        remaining -= Buffer.byteLength(JSON.stringify(message)) + (messages.length ? 1 : 0);
        if (remaining < 0) break;
        messages.push(message);
      }
      return { ...hit, messages: messages.length ? messages : undefined, more_directed: rows.length > messages.length };
    }).deferred;
  }
  // --follow: report each new arrival once, per room, and keep running. The
  // newest unread seq per watched room decides what is new; a backlog the
  // reader has not caught up on is never reported twice.
  const followNewest = args.follow
    ? conn.prepare(
        `SELECT mb.room_id AS room_id,
                (SELECT MAX(g.seq) FROM messages g
                  WHERE g.room_id = mb.room_id AND g.seq > mb.last_read_seq
                    AND g.agent_id != @agent${directed}) AS seq
           FROM memberships mb
          WHERE mb.agent_id = @agent AND mb.left_at IS NULL${resolvedRoom ? " AND mb.room_id = @room_id" : ""}`,
      )
    : undefined;
  const followReported = new Map<number, number>();
  const roomName = args.follow ? conn.prepare("SELECT name FROM rooms WHERE id = ?").pluck() : undefined;
  // Every watcher keeps a "seen" file fresh while it runs. Its mtime outlives
  // a killed watcher, so the server can say how long an agent has had none.
  // Named like web/watchers.mjs lastWatcherSeen looks it up: database, persona, scope.
  const seenDb = createHash("sha256").update(path).digest("hex");
  const seenPath = join(lockDir, `seen-${createHash("sha256")
    .update(`${seenDb}\0${args.agent}\0${resolvedRoom?.id ?? "*"}`).digest("hex")}.json`);
  let seenTouchedMs = -Infinity;
  // Each new identity leaves seen files behind; drop those untouched for 7 days.
  try {
    for (const name of readdirSync(lockDir)) {
      if (!/^seen-[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = join(lockDir, name);
      if (Date.now() - lstatSync(file).mtimeMs > 7 * 86_400_000) unlinkSync(file);
    }
  } catch (error) {
    pollerIssue("seen_cleanup_failed", error);
  }
  const touchSeen = () => {
    if (performance.now() - seenTouchedMs < 30_000) return;
    seenTouchedMs = performance.now();
    try {
      writeFileSync(seenPath, JSON.stringify({ agent: args.agent, room_id: resolvedRoom?.id ?? null }), { mode: 0o600 });
    } catch (error) {
      pollerIssue("seen_write_failed", error);
    }
  };
  // The monotonic cap survives clock rollback. Also honor the absolute end
  // on resume, including systems where monotonic time pauses during sleep.
  const untilMs = args.untilUnix === undefined ? Infinity : args.untilUnix * 1000;
  const deadline = performance.now() + Math.min(args.timeoutSeconds * 1000, Math.max(0, untilMs - Date.now()));
  const remainingMs = () => Math.min(deadline - performance.now(), untilMs - Date.now());
  // --timeout ends one launch, --until ends the listening window. Only the
  // second means stop. A generated pair can differ by a rounded-up second.
  const windowOver = () => untilMs - Date.now() <= 2_000;
  const scope = {
    room: resolvedRoom?.id ?? null, mentions_only: args.mentionsOnly,
    include_messages: args.includeMessages, assignment_seqs: args.assignmentSeqs,
    all_reports: args.assignmentSeqs ? args.allReports : undefined,
  };
  // A quiet verdict needs a probe that STARTED at or after the deadline: a
  // stall between an earlier probe and the clock read could otherwise report
  // a message committed just before the deadline as quiet. At most one extra
  // probe, so the loop stays bounded.
  const probeStallMs = Math.max(0, Number(process.env.AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS) || 0);
  // Directed waits depend only on committed data, including edits to old
  // recipients. Compare versions on this connection BEFORE the probe so a
  // concurrent commit can cause an extra scan but never hide an update.
  // Our only writes are last_seen heartbeats. Assignments depend on time.
  const dataVersion = args.mentionsOnly ? conn.prepare("PRAGMA data_version").pluck() : undefined;
  let quietVersion: number | undefined;
  let finalProbeDone = false;
  for (;;) {
    await assertOwnerAlive();
    touchSeen();
    const startedExpired = remainingMs() <= 0;
    // Probe before deciding that the deadline is quiet. The final sleep lands
    // on the deadline; checking time first discarded messages that arrived
    // during that last interval and reported a false timeout.
    const version = dataVersion?.get();
    const hit = typeof version === "number" && version === quietVersion ? undefined : probe(startedExpired || finalProbeDone);
    if (!hit && typeof version === "number") quietVersion = version;
    // Test hook (undocumented): stall after each probe, to reproduce a
    // scheduling delay between the probe and the deadline check.
    if (probeStallMs > 0) await sleep(probeStallMs);
    // A probe may wait on a database writer. Recheck the exact process
    // instance before delivering or writing a heartbeat afterward.
    await assertOwnerAlive();
    verifyLocks(false);
    if (hit && args.follow) {
      const rows = followNewest!.all(params) as { room_id: number; seq: number | null }[];
      const fresh = rows.filter(r => r.seq !== null && r.seq > (followReported.get(r.room_id) ?? 0));
      for (const r of rows) if (r.seq !== null) followReported.set(r.room_id, Math.max(r.seq, followReported.get(r.room_id) ?? 0));
      if (fresh.length) {
        // Name the room that has the NEW message. The probe's hit is the room
        // with the oldest unread message, which may be a backlog already
        // reported (review, room 4 seq 432).
        const target = fresh.find(r => r.room_id === hit.room_id) ?? fresh[0];
        const about = target.room_id === hit.room_id
          ? hit
          : { room_id: target.room_id, room_name: String(roomName!.get(target.room_id) ?? "") };
        const rooms = fresh.map(r => r.room_id).join(", ");
        await new Promise<void>((resolveWrite, rejectWrite) => {
          process.stdout.write(
            JSON.stringify({
              has_updates: true,
              follow: true,
              // A line reader may show only the start of a line (measured under
              // Claude Code's Monitor: 500 characters), so every --follow line
              // says what to do before its other fields, including the room
              // list, which grows with the number of rooms watched.
              next: (args.mentionsOnly
                ? `A message directed at you is unread in room ${rooms}. Read it with my_mentions or catch_up, then mark_read. `
                : `catch_up room ${rooms} until \`remaining\` is 0. `) +
                "This watcher is still running, do not restart it. " + READ_ACK,
              new_in_rooms: fresh.map(r => ({ room_id: r.room_id, newest_seq: r.seq })),
              reminder: "Each message is reported once per launch.",
              watch_scope: scope,
              agent: args.agent,
              mentions_only: args.mentionsOnly,
              ...about,
            }) + "\n",
            (error) => (error ? rejectWrite(error) : resolveWrite()),
          );
        });
      }
    } else if (hit) {
      const ended = windowOver() && (finalProbeDone || startedExpired || remainingMs() <= 0);
      await new Promise<void>((resolveWrite, rejectWrite) => {
        process.stdout.write(
          JSON.stringify({
            has_updates: true,
            reminder: "IMPORTANT. Watcher stopped. " + (ended
              ? "Deadline reached. Handle this result without restarting."
              : args.assignmentSeqs
              ? "Resolve the event first. Only wait again for unfinished work before the original deadline."
              : "Read and acknowledge before replying. If still expected to listen, restart the same tracked command before longer work or waiting. Stop on release or at the deadline."),
            until_unix: args.untilUnix,
            watch_scope: scope,
            agent: args.agent,
            mentions_only: args.mentionsOnly,
            // Mentions-only watchers lead with the choice: catch_up reads the
            // whole room, which a directed-only reader must avoid.
            next: (args.assignmentSeqs
              ? "Inspect assignments. Fetch cut previews with get_message using room_id as room and latest_seq as seq. " +
                "Catch up before decisions. Resolve exceptions and omit finished assignments from the next wait." +
                (hit.assignments?.some(row => row.action === "request_status" && row.attention === "missed_check_in")
                  ? " For an overdue request_status, set a new future check_in_unix with another request_status or omit that seq and watch directed replies separately."
                  : "")
              : args.includeMessages
              ? (hit.messages
                  ? "Read messages in order. content is stored text, including serialized JSON. "
                  : "Message too large for inline delivery. Read my_mentions and fetch truncated bodies with get_message. ") +
                (hit.messages?.some(m => m.superseded_by)
                  ? "Do not act on a replaced message. Follow superseded_by with get_message in this room before acting. "
                  : "") +
                "Call mark_read with the last message_id read and taken on in this room. " +
                "Confirm it succeeded before rearming. Acknowledge receipt before doing long work. " +
                "This marks all earlier messages in the room read, including directed ones. Keep previous for deliberate rewinds." +
                (hit.messages && hit.more_directed ? " More directed messages remain. Read them with my_mentions." : "")
              : args.mentionsOnly
              ? `A message directed at you is unread in room ${hit.room_id}. ` +
                `Either catch_up room ${hit.room_id} until \`remaining\` is 0 ` +
                "or stops falling (this returns EVERY unread message in the " +
                "room, not only directed ones), or, to handle only directed " +
                "messages, read them with my_mentions, then " +
                "call mark_read with the last message_id you read and took on in " +
                "that room (reading with my_mentions does not clear the wake: " +
                "until that mark_read, every new watcher exits at once for " +
                "the same message). This marks all earlier messages in the room read, including directed ones. " +
                "Confirm receipt before long work. Keep the first " +
                "`previous` value for deliberate rewinds only."
              : `catch_up room ${hit.room_id} until \`remaining\` is 0 or ` +
                "stops falling (it returns every unread message in full; if " +
                "you must not see some messages, use my_mentions and a " +
                "mentions_only watcher instead)." +
                (ended ? "" : " If still listening, re-run before longer work. The watcher checks before sleeping, so unread traffic wakes it immediately.")) +
                " " + READ_ACK,
            ...hit,
          }) + "\n",
          (error) => (error ? rejectWrite(error) : resolveWrite()),
        );
      });
      exitCode = 0;
      break;
    }
    if (!startedExpired && !finalProbeDone && remainingMs() <= 0) {
      finalProbeDone = true;
      continue;
    }
    if (startedExpired || finalProbeDone) {
      if (args.follow) {
        const over = args.untilUnix !== undefined && windowOver();
        await new Promise<void>((resolveWrite, rejectWrite) => {
          process.stdout.write(
            JSON.stringify({
              has_updates: false,
              timed_out: true,
              follow_ended: true,
              // No command once the window is over: it would end at once with this same line.
              ...(over
                ? { next: "Window over: do not restart. For a new window, get a new command from get_watcher_command. If a reply is overdue, check pending_work and list_agents before escalating." }
                : { next: "ACTION: Launch ended, window open: start the same command again now.", restart_command: restartCommand() }),
              until_unix: args.untilUnix,
              watch_scope: scope,
            }) + "\n",
            (error) => (error ? rejectWrite(error) : resolveWrite()),
          );
        });
        exitCode = 0;
      } else if (args.timeoutOk) {
        const scopeHint = unreadDirectedChat
          ? `Unread chat is directed to you in room ${scope.room}. Check my_mentions for ordinary replies and mentions. `
          : resolvedRoom ? `This wait covered only room ${scope.room}. ` : "";
        await new Promise<void>((resolveWrite, rejectWrite) => {
          process.stdout.write(
            JSON.stringify({
              has_updates: false,
              timed_out: true,
              until_unix: args.untilUnix,
              watch_scope: scope,
              ...(unreadDirectedChat ? { unread_directed_chat: true } : {}),
              next: scopeHint + (args.untilUnix === undefined
                ? "If still expected to listen, re-run this same command."
                : !windowOver()
                ? "Only this launch ended, at its --timeout. The listening window is open until until_unix. If still expected to listen, re-run this same command now."
                : "Listening window ended. Do not restart this command. For a new window, get a new command from get_watcher_command. If a reply is overdue, check pending_work and list_agents before escalating."),
            }) + "\n",
            (error) => (error ? rejectWrite(error) : resolveWrite()),
          );
        });
        exitCode = 0;
      } else {
        process.stderr.write('{"timed_out":true}\n');
        exitCode = 124;
      }
      break;
    }
    heartbeat(performance.now());
    const remaining = remainingMs();
    if (remaining <= 0) continue;
    // The seen file is refreshed on the 5 s ticks too, not only once per
    // probe, so a long --interval does not make a killed watcher look gone
    // for longer than it was.
    const ownerAlive = await sleepWhileOwnerAlive(
      Math.min(args.intervalSeconds * 1000, remaining),
      owner,
      untilMs,
      (now: number) => { heartbeat(now); touchSeen(); },
    );
    if (!ownerAlive) {
      argumentError(
        `owner MCP process instance ${owner!.pid} has ended; regenerate the poller command`,
      );
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  // An already running watcher normally stops when its owner or seat goes
  // away. Starting with stale coordinates is actionable.
  const ended = /^(owner MCP process instance |retired_identity:|left_room:|left_all_rooms:|no_room_memberships:)/.test(message);
  if (!(ownsLock && ended)) {
    const event = message.startsWith("watcher lock references live pid") ? "duplicate_watcher"
      : message.startsWith("owner lease stayed stale") ? "owner_lease_stale"
      : message.startsWith("watcher lock lost") ? "lock_lost"
      : message.startsWith("stale watcher lock file") ? "stale_lock"
      : message.startsWith("watcher lock metadata") ? "invalid_lock"
      : ended ? "stale_watcher_command" : "poller_failed";
    pollerIssue(event, error);
  }
  process.stderr.write(
    `agent-chat-poller: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  // A --follow watcher is read line by line (a Monitor), which may not show
  // stderr: say on stdout that it stopped, why, and whether to restart.
  if (followMode) {
    const reason = error instanceof Error ? error.message : String(error);
    const terminal = /^(retired_identity|left_room|left_all_rooms|no_room_memberships):/.test(reason);
    try {
      writeFileSync(1, JSON.stringify({
        has_updates: false, follow_ended: true,
        next: terminal
          ? "This watcher stopped for good: do not restart this command. Read the error, rejoin if it says so, and get a new command from get_watcher_command."
          : "This watcher stopped on an error. Do what the error says. If it names no step, get a new command from get_watcher_command with follow true and start that.",
        error: reason,
      }) + "\n");
    } catch {}
  }
  exitCode = 2;
} finally {
  cleanup();
}

process.exitCode = exitCode;
