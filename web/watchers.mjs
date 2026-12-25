// Which background watchers are running, read from the watcher lock files.
// Shared by the MCP server (list_agents, post_message recipients) and the web
// viewer (Attention view), so both report the same thing. Plain JS, no build
// step, like config.mjs.
//
// A generated watcher holds a lock file beside the database for exactly as
// long as its process runs, and writes into it which persona, room and mode it
// watches (src/poller.ts LockDescription). Only OWNED watchers (generated for
// an MCP session) count: a hand-run diagnostic watch is not the agent
// listening. A lock left by a watcher that was killed fails the pid check, or,
// if the pid was reused, the freshness check (owned watchers touch their lock
// every few seconds); locks from older builds name no persona and are skipped.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const LOCK_SCAN_MAX = 500;
const overflow = new WeakMap();
const LOCK_MAX_BYTES = 1024;
// An owned watcher touches its lock at least every ~13 s (5 s owner checks,
// plus at most a 6 s stale-owner grace and a 2 s busy wait). Older than this,
// the lock was left by a watcher that is gone, whatever its pid now names.
const LOCK_FRESH_MS = 30_000;

function pidIsAlive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Running owned watchers for the database at `dbPath`, keyed by persona.
 *  Read fresh on every call; any unreadable file or directory reads as none. */
export function runningWatchers(dbPath) {
  const out = new Map();
  if (!dbPath || dbPath === ":memory:") return out;
  try {
    const real = realpathSync(dbPath);
    const dbHash = createHash("sha256").update(real).digest("hex");
    const dir = join(dirname(real), ".agent-chat-pollers");
    const files = readdirSync(dir);
    const locks = files.filter(n => n.endsWith(".lock"));
    const names = locks.slice(0, LOCK_SCAN_MAX);
    // Separate cap so stale notification snapshots cannot hide a watcher.
    names.push(...files.filter(n => /^owner-\d+\.lease\.nudges$/.test(n)).slice(0, LOCK_SCAN_MAX));
    if (locks.length > LOCK_SCAN_MAX) {
      // A generated poller has just four possible covering scopes. Check
      // those names on demand even when stale files fill the scan budget.
      const rest = new Set(locks.slice(LOCK_SCAN_MAX));
      overflow.set(out, (agent, room) => {
        for (const id of [room, null]) for (const mentions of [false, true]) {
          const scope = JSON.stringify([real, agent, id, "owned", mentions]);
          const key = createHash("sha256").update(scope).digest("hex") + ".lock";
          if (rest.delete(key)) read(key);
        }
      });
    }
    for (const name of names) read(name);
    function read(name) {
      try {
        const file = join(dir, name);
        const st = lstatSync(file);
        const nudges = name.endsWith(".nudges");
        if (!st.isFile() || st.size > (nudges ? 65536 : LOCK_MAX_BYTES)) return;
        const age = Date.now() - st.mtimeMs;
        if (age < -5000 || age > (nudges ? 15000 : LOCK_FRESH_MS)) return;
        const v = JSON.parse(readFileSync(file, "utf8"));
        if (!v || v.db !== dbHash || !pidIsAlive(v.pid)) return;
        if (nudges) {
          if (name !== `owner-${v.pid}.lease.nudges` || !Array.isArray(v.armed)) return;
          for (const [agent, room_id, mode, issue] of v.armed) {
            if (typeof agent !== "string" || !Number.isSafeInteger(room_id) ||
                !["once", "filtered_once", "recurring"].includes(mode)) continue;
            const list = out.get(agent) ?? [];
            const entry = { room_id, nudge: mode };
            if (mode === "recurring" && (issue === "unconfirmed" || issue === "queued_resume_failed")) {
              entry.last_nudge_issue = issue;
            }
            list.push(entry);
            out.set(agent, list);
          }
          return;
        }
        if (v.owned !== true || typeof v.agent !== "string") return;
        // The process may still be finishing its last probe after expiry.
        if (v.until_unix !== undefined &&
            (!Number.isSafeInteger(v.until_unix) || v.until_unix * 1000 <= Date.now())) return;
        const entry = {
          room_id: typeof v.room_id === "number" ? v.room_id : null,
          mentions_only: v.mentions_only === true,
          until_unix: Number.isSafeInteger(v.until_unix) ? v.until_unix : undefined,
          started_unix: typeof v.started_unix === "number" ? v.started_unix : Math.floor(Date.now() / 1000),
        };
        const list = out.get(v.agent) ?? [];
        list.push(entry);
        out.set(v.agent, list);
      } catch {}
    }
  } catch {}
  return out;
}

export function armedNudgeFor(watchers, agentId, roomId) {
  return nudgeInfoFor(watchers, agentId, roomId).armed_nudge;
}

export function nudgeInfoFor(watchers, agentId, roomId) {
  const entry = watchers?.get(agentId)?.find(w => w.nudge && w.room_id === roomId);
  return {
    armed_nudge: entry?.nudge ?? null,
    ...(entry?.last_nudge_issue ? { last_nudge_issue: entry.last_nudge_issue } : {}),
  };
}

/** The broadest running watcher of `agentId` covering `roomId`, or null: a
 *  full watcher before a mentions-only one, all rooms before one room. */
export function backgroundWatcherFor(watchers, agentId, roomId) {
  overflow.get(watchers)?.(agentId, roomId);
  const covering = (watchers.get(agentId) ?? []).filter(
    (w) => !w.nudge && (w.room_id === null || w.room_id === roomId),
  );
  if (covering.length === 0) return null;
  covering.sort(
    (a, b) =>
      Number(a.mentions_only) - Number(b.mentions_only) ||
      Number(b.room_id === null) - Number(a.room_id === null) ||
      a.started_unix - b.started_unix,
  );
  const w = covering[0];
  return {
    mentions_only: w.mentions_only,
    all_rooms: w.room_id === null,
    until_unix: w.until_unix,
    running_for_seconds: Math.max(0, Math.floor(Date.now() / 1000) - w.started_unix),
  };
}

// How long an agent has had no watcher. Every watcher keeps a "seen" file
// fresh (about every 30 s) while it runs, named per persona and scope; its
// mtime outlives a killed watcher, which a lock file does not. A one-shot
// watcher has always just exited when its owner reads the wake, so a gap is
// reported only past a grace period: the normal read-then-restart gap stays
// silent and an hour without a watcher does not (Agent Chat reports 11, 12).
export const WATCHER_GRACE_MS = 180_000;
const SEEN_MAX_BYTES = 1024;

/** Latest time (ms) any watcher of `agentId` covering `roomId` was alive, or
 *  null when none has run for this database. */
export function lastWatcherSeen(dbPath, agentId, roomId) {
  if (!dbPath || dbPath === ":memory:") return null;
  let latest = null;
  try {
    const real = realpathSync(dbPath);
    const dbHash = createHash("sha256").update(real).digest("hex");
    const dir = join(dirname(real), ".agent-chat-pollers");
    for (const scope of [roomId, null]) {
      const name = "seen-" + createHash("sha256").update(`${dbHash}\0${agentId}\0${scope ?? "*"}`).digest("hex") + ".json";
      try {
        const st = lstatSync(join(dir, name));
        if (!st.isFile() || st.size > SEEN_MAX_BYTES) continue;
        if (latest === null || st.mtimeMs > latest) latest = st.mtimeMs;
      } catch {}
    }
  } catch {}
  return latest;
}

/** null when `agentId` has a running watcher covering `roomId` or had one
 *  within the grace period; otherwise { since_ms } (null = none ever ran). */
export function watcherGap(watchers, dbPath, agentId, roomId, now = Date.now()) {
  if (watchers && backgroundWatcherFor(watchers, agentId, roomId)) return null;
  const seen = lastWatcherSeen(dbPath, agentId, roomId);
  if (seen !== null && now - seen < WATCHER_GRACE_MS) return null;
  return { since_ms: seen };
}
