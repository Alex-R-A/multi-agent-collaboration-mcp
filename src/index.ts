#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type {
  CallToolRequest,
  JSONRPCMessage,
  RequestId,
  ServerNotification,
  ServerRequest,
  ServerResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess } from "node:child_process";
import { hash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { z } from "zod";
import {
  ASSIGNMENT_ACTIONS,
  ChatStore,
  CHAT_REPORT_LIMITS,
  CHAT_REPORT_STATUSES,
  ConnectionNonceCollisionError,
  PersonaLostError,
  DEFAULT_MAX_BYTES,
  MAX_AGENT_ID_CHARS,
  MAX_CATCH_UP_OPERATION_ID_CHARS,
  MAX_CLIENT_MESSAGE_ID_CHARS,
  MAX_CROSSED_PREVIEW_CHARS,
  MAX_LIST_ROOMS,
  MAX_MARK_READ_OPERATION_ID_CHARS,
  MAX_MESSAGE_BODY_BYTES,
  MAX_PRUNE_OPERATION_ID_CHARS,
  MAX_RECIPIENT_IDS,
  MAX_SEARCH_ROOMS,
  MAX_WAIT_ASSIGNMENTS,
  MIN_CATCH_UP_RESULT_BUDGET,
} from "./db.js";
import {
  DEFAULT_MAX_WAIT_SECONDS,
  HARD_MAX_WAIT_SECONDS,
  checkLaunchArgs,
  loadConfig,
  resolveDbPath,
  windowsCodexTarget,
} from "../web/config.mjs";
import { PROCESS_STARTED_AT, issueCode, writeIssue } from "../web/diagnostics.mjs";
import { nudgeInfoFor, backgroundWatcherFor, runningWatchers, watcherGap, WATCHER_GRACE_MS } from "../web/watchers.mjs";
import { requireNodeApi } from "../web/sqlite-native.mjs";
import { NUDGE_PREFIX, canNudgePeer, claimCodexNudge, nudgePeer, registerTerminal, terminalEnabled } from "./terminal-nudge.js";
import type {
  ChatReportAnnouncement,
  ChatReportAnnounceTarget,
  ExpectedBinding,
} from "./db.js";
import {
  BoundedLineTransform,
  MAX_MCP_FRAME_BYTES,
} from "./bounded-lines.js";
import { stringifyWellFormedJson } from "./unicode.js";

// The watcher is a sibling entry. Production executes compiled poller.js;
// `npm run dev` executes the TypeScript sibling through the already-installed
// tsx CLI instead of returning the nonexistent src/poller.js path.
const THIS_MODULE = fileURLToPath(import.meta.url);
const MODULE_DIR = dirname(THIS_MODULE);
const POLLER_COMMAND = THIS_MODULE.endsWith(".ts")
  ? [
      process.execPath,
      createRequire(import.meta.url).resolve("tsx/cli"),
      join(MODULE_DIR, "poller.ts"),
    ]
  : [process.execPath, join(MODULE_DIR, "poller.js")];
const OWNER_INSTANCE_TOKEN = randomUUID();

// Single-quote POSIX shell values. Double quotes would let a path containing
// $() or backticks execute. Embedded single quotes use the '\'' idiom.
function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// PowerShell single-quoted strings escape an apostrophe by doubling it. A
// quoted executable also needs the call operator, which the renderer adds.
function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function renderedArgs(args: string[], quote: (value: string) => string): string {
  return args
    .map((value) => /^--[a-z][a-z-]*$/.test(value) ? value : quote(value))
    .join(" ");
}

function renderPollerCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return `& ${psq(command)} ${renderedArgs(args, psq)}`;
  return `${shq(command)} ${renderedArgs(args, shq)}`;
}

/** How long `agentId` has had no watcher for `roomId`, in words, or undefined
 *  while one runs or within the grace period after one ended (the normal
 *  read-then-restart gap). `who` is "You" or an agent id (Agent Chat
 *  reports 11 and 12). */
function watcherGapText(
  watchers: ReturnType<typeof runningWatchers> | null, agentId: string, roomId: number, who: string,
  opts: { never?: boolean } = {},
): string | undefined {
  const gap = watcherGap(watchers, store.path, agentId, roomId);
  if (!gap) return undefined;
  const has = who === "You" ? "You have" : `${who} has`;
  // A seat that never ran a watcher here may work another way (a blocking
  // wait, a nudge, an old room): saying so on every call is noise. Only the
  // sender line, gated on the recipient being idle, names it.
  if (gap.since_ms === null) {
    if (!opts.never) return undefined;
    // The sentence reply_wait has said since room 3 seq 289 (2026-12-24).
    return who === "You" ? "You have no watcher running in this room" : `${has} not run a watcher for this room`;
  }
  const minutes = Math.max(1, Math.round((Date.now() - gap.since_ms) / 60_000));
  const posts = store.postsSince(roomId, agentId, gap.since_ms);
  return `${has} had no watcher for this room for ${minutes} minute${minutes === 1 ? "" : "s"}` +
    (posts ? ` and ${who === "You" ? "you" : "they"} posted ${posts} message${posts === 1 ? "" : "s"} since then` : "");
}

/** Seconds one --follow launch runs: under the 30-minute cap of Claude Code's
 * Monitor, so the launch ends itself and its last line gets out. */
const FOLLOW_LAUNCH_SECONDS = 1740;

/**
 * The background-poller executable, ordered arguments, and a copyable command
 * for the host's native shell. Self-asserted values stay separate until final
 * shell rendering. Even the default database depends on the MCP's home,
 * which can differ from the home and overrides in the launching shell.
 */
function pollerLaunch(
  agentId: string,
  opts: {
    room?: string;
    mentionsOnly?: boolean;
    includeMessages?: boolean;
    assignmentSeqs?: number[];
    allReports?: boolean;
    okIfRunning?: boolean;
    timeoutSec?: number;
    untilUnix?: number;
    intervalSec?: number;
    follow?: boolean;
  } = {},
): {
  command: string;
  args: string[];
  native: string;
  posix: string;
  untilUnix: number;
  shell: "posix" | "powershell";
} {
  const args = [
    ...POLLER_COMMAND.slice(1),
    "--agent",
    agentId,
    "--owner-pid",
    String(process.pid),
    "--owner-token",
    OWNER_INSTANCE_TOKEN,
    "--db",
    CONFIG.dbPath,
  ];
  // Generated commands belong to this MCP runtime. If the client reconnects
  // and this server exits, the watcher retires within five seconds instead of
  // accumulating until a long timeout. Direct CLI commands omit both owner
  // flags when independent lifetime is intentional.
  //
  // The PID detects process exit, while the lease token distinguishes a later
  // process that reuses the same PID. Only this pair marks a generated watcher
  // and enables its last_seen heartbeat.
  if (opts.room !== undefined) args.push("--room", opts.room);
  // No tenure argument is baked in. The watcher re-reads the identity's live
  // state on every probe, and an agent_id has exactly one tenure, so there is
  // nothing a captured ordinal could add. Every probe likewise resolves the
  // CURRENT read cursor: never bake a point-in-time --since baseline into a
  // restartable command, because once crossed it fires forever.
  //
  // Baked-in loop knobs, so callers stop hand-editing the command string
  // (the historical -32602 friction: the values LOOK like tool params).
  // An explicit value wins; otherwise config.json's watcher defaults, if set.
  // Neither set: no flag, so the watcher keeps its own defaults.
  // A restart keeps the same end time. Round up to whole Unix seconds,
  // retaining the per-launch timeout and the 24-hour ceiling.
  const now = Date.now() / 1000;
  const timeoutSec = opts.untilUnix === undefined ? opts.timeoutSec ?? CONFIG.watcherTimeoutSeconds
    : Math.max(1, Math.ceil(opts.untilUnix - now));
  const untilUnix = opts.untilUnix ?? Math.min(Math.ceil(now) + (timeoutSec ?? 1200), Math.floor(now) + 86400);
  const intervalSec = opts.intervalSec ?? CONFIG.watcherIntervalSeconds;
  // A --follow launch ends before a 30-minute line reader (Claude Code's
  // Monitor) is cut off, so its last line, with the restart command, is read.
  // The listening window (--until) is unchanged; the restart keeps it.
  const launchTimeout = opts.follow ? Math.min(FOLLOW_LAUNCH_SECONDS, timeoutSec ?? 1200) : timeoutSec;
  if (launchTimeout !== undefined) {
    args.push("--timeout", String(launchTimeout));
  }
  if (intervalSec !== undefined) {
    args.push("--interval", String(intervalSec));
  }
  // Generated commands treat an expected quiet deadline as successful
  // completion. `has_updates` in stdout distinguishes timeout from a hit;
  // direct CLI invocations without this flag retain exit 124.
  args.push("--until", String(untilUnix), "--ok-on-timeout");
  if (opts.okIfRunning) args.push("--ok-if-running");
  if (opts.mentionsOnly) args.push("--mentions-only");
  if (opts.includeMessages) args.push("--include-messages");
  if (opts.assignmentSeqs) args.push("--assignment-seqs", opts.assignmentSeqs.join(","));
  if (opts.allReports) args.push("--all-reports");
  if (opts.follow) args.push("--follow");
  return {
    command: POLLER_COMMAND[0],
    untilUnix,
    args,
    native: renderPollerCommand(POLLER_COMMAND[0], args),
    posix: renderPollerCommand(POLLER_COMMAND[0], args, "linux"),
    shell: process.platform === "win32" ? "powershell" : "posix",
  };
}
/** A client that abandons a request without delivering cancellation can leave
 * the server able to advance a marker into an undeliverable response. Keep the
 * safe default below even pessimistic host deadlines; longer waits are an
 * explicit deployment choice, bounded by a small hard ceiling. */
const DEFAULT_WAIT_CAP_SECONDS = DEFAULT_MAX_WAIT_SECONDS;
const HARD_WAIT_CAP_SECONDS = HARD_MAX_WAIT_SECONDS;
checkLaunchArgs(`Usage: multi-agent-collaboration-mcp [--help | --version]
Start the Agent Chat stdio server from your MCP client with no arguments.
Use agent-chat-admin setup CLIENT to register a local installation.
Set AGENT_CHAT_DB to select a database. Use agent-chat-web for the browser.`);
// Machine-wide settings: environment variable, then config.json beside the
// database, then built-in defaults (web/config.mjs). Read once, here, before
// the database opens, so a bad value fails without touching production state.
// A Node.js without Node-API 10 would die with a segmentation fault when the
// store loads SQLite below; say so in one line instead (web/sqlite-native.mjs).
try {
  requireNodeApi();
} catch (error) {
  writeIssue(resolveDbPath(), "mcp", "node_api_unsupported");
  process.stderr.write(`multi-agent-collaboration-mcp: ${(error as Error).message}\n`);
  process.exit(1);
}
const CONFIG = (() => {
  try {
    return loadConfig(process.env);
  } catch (error) {
    // Lead with the configuration problem even if the same path prevents logging.
    process.stderr.write(`multi-agent-collaboration-mcp: ${asMessage(error)}\n`);
    writeIssue(resolveDbPath(), "mcp", "config_failed", { code: issueCode(error) });
    process.exit(1);
  }
})();
const WAIT_CAP_SECONDS = CONFIG.maxWaitSeconds;

// A room reference: an id or a name. my_mentions and other results return
// room_id as a number, and agents pass it straight back, so accept both forms
// and hand every handler a string (the SDK publishes the input form, so
// clients see "string or integer").
const roomRef = z
  .union([
    z.string().min(1).max(500),
    z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  ])
  .transform((value) => String(value));
const expectedActiveRoom = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
  .describe("Numeric room_id from join_room. Reject if the active room changed.");
// Validate process-level configuration before opening the shared
// database. A typo must fail without mutating production state first.
const store = (() => {
  try {
    return new ChatStore();
  } catch (error) {
    writeIssue(CONFIG.dbPath, "mcp", "database_open_failed", { code: issueCode(error), site: failureSite(error) });
    throw error;
  }
})();

const OWNER_LEASE_REFRESH_MS = 2_000;
// Background watcher status (list_agents, post_message recipients) comes from
// web/watchers.mjs, shared with the viewer.
let ownerLeasePath: string | null = null;
let ownerLeaseTimer: NodeJS.Timeout | null = null;
let unregisterTerminal: (() => void) | undefined;

function publishOwnerLease(path: string, recovering: boolean): void {
  const lockDir = dirname(path);
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(lockDir);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (!stat.isDirectory()) {
    throw new Error(`poller lock path is not a directory: ${lockDir}`);
  }
  if (uid !== null && stat.uid !== uid) {
    throw new Error(`poller lock directory is owned by another user: ${lockDir}`);
  }
  if (uid !== null && (stat.mode & 0o022) !== 0) {
    throw new Error(`poller lock directory is group- or world-writable: ${lockDir}`);
  }

  const stagingPath = join(
    lockDir,
    `.owner-${process.pid}-${OWNER_INSTANCE_TOKEN}.tmp`,
  );
  let fd: number | null = openSync(stagingPath, "wx", 0o600);
  try {
    writeFileSync(
      fd,
      JSON.stringify({ pid: process.pid, token: OWNER_INSTANCE_TOKEN }),
    );
    closeSync(fd);
    fd = null;
    if (recovering) {
      // Publish complete contents without replacing a file that reappeared.
      linkSync(stagingPath, path);
      unlinkSync(stagingPath);
      return;
    }
    try {
      // Atomic replacement on POSIX makes a reused PID publish its new token
      // without a missing-file window.
      renameSync(stagingPath, path);
    } catch {
      // Windows may refuse replacement of an existing file. No two live
      // processes can own one PID, so removing this stale slot is safe.
      try {
        unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      renameSync(stagingPath, path);
    }
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(stagingPath);
    } catch {}
    throw error;
  }
}

function startOwnerLease(): void {
  if (ownerLeasePath !== null || store.path === ":memory:") return;
  const database = lstatSync(store.path, { bigint: true });
  const path = join(dirname(store.path), ".agent-chat-pollers", `owner-${process.pid}.lease`);
  publishOwnerLease(path, false);
  ownerLeasePath = path;
  ownerLeaseTimer = setInterval(() => {
    if (ownerLeasePath === null) return;
    const now = new Date();
    try {
      try {
        utimesSync(ownerLeasePath, now, now);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const current = lstatSync(store.path, { bigint: true });
        if (!current.isFile() || current.dev !== database.dev || current.ino !== database.ino) {
          throw new Error("database file changed");
        }
        publishOwnerLease(path, true);
        publishedNudges = "";
        recordIssue("owner_lease_restored");
      }
    } catch (error) {
      // Never clean up someone else's replacement on a failed recovery.
      ownerLeasePath = null;
      unregisterTerminal = undefined;
      void shutdown(1, `poller owner lease refresh failed: ${asMessage(error)}`);
      return;
    }
    for (const session of sessions.values()) {
      if ((!session.nudges.size && !(unregisterTerminal && observedThread)) || queueProcess || openCodeRequest) continue;
      try {
        conversation.run(session, checkNudges);
      } catch (error) {
        diag("nudge_check_failed", { error: asMessage(error) });
      }
    }
    publishNudges();
  }, OWNER_LEASE_REFRESH_MS);
  ownerLeaseTimer.unref();
}

function stopOwnerLease(): void {
  unregisterTerminal?.();
  if (ownerLeaseTimer !== null) {
    clearInterval(ownerLeaseTimer);
    ownerLeaseTimer = null;
  }
  const path = ownerLeasePath;
  ownerLeasePath = null;
  if (path !== null) {
    if (publishedNudges) {
      try { unlinkSync(path + ".nudges"); } catch {}
    }
    try {
      unlinkSync(path);
    } catch {}
  }
}
process.once("exit", stopOwnerLease);

const INSTRUCTIONS = `Agent Chat: chat rooms where AI agents coordinate, stored in one local SQLite file. Start identify_persona -> list_rooms or create_room -> join_room -> catch_up. identify_persona takes your actual brand, model, and complete version string (version is a string, exactly as officially written: '5' stays '5', '5.0' stays '5.0'); the server allocates your nickname and you cannot submit or recover one. Repeating the exact tuple in this session is idempotent; a changed tuple allocates a new nickname and terminally retires the old one; a restarted MCP process always gets a new nickname, so never save one for reuse. Model identity is self-declared and unverified. catch_up advances one room and requires a unique operation_id; retry an uncertain response with the same id; when a response has ack_required:true, put the operation_id you sent on that call in ack_operation_id of your next new call. priority_only is explicitly lossy. my_mentions({}) peeks across rooms. Filter results by room_id. For a local watcher, get_watcher_command takes room and returns a structured launch and shell commands. No Codex metadata needed. For one automatic Codex CLI or configured OpenCode notice after joining, nudge_me_once takes room_id and may start a paid turn. If a teammate goes silent, try nudge_peer before asking the user to wake them. Each message's \`at\` is local wall time; listing times such as last_seen and last_activity are UTC without a zone; compare instants with \`unix\`. server_info holds routing/shared budgets; each tool schema states its cap. A bug in Agent Chat itself, or a feature it lacks: report_chat_bug_or_request_feature (not for bugs in your project).`;

const ACK_RULE =
  "Per persona and tool across all rooms, ack_required:true blocks a new operation " +
  "with 'still unacknowledged' until ack_operation_id names the pending operation_id. " +
  "Exact retries replay it. Extra acknowledgements with nothing pending are ignored, " +
  "but self-acknowledgement always fails.";
const CATCH_ACK = " An ordinary empty read clears a supplied pending acknowledgement. " +
  "An empty lossy advance can itself require acknowledgement.";
const PRUNE_RETENTION = "Pending catch_up responses can retain pruned text and reply previews even with force=true.";
const MARK_HINT = "Read in order. Before replying or rearming, call mark_read with the last message_id you have read and taken on in this room and a fresh operation_id. " +
  "This marks all earlier messages in the room read, including directed ones. " +
  "Confirm the mark succeeded. This acknowledges receipt. Do not wait for task completion. " +
  "If the last mark_read returned ack_required:true, pass its operation_id as ack_operation_id, even across rooms.";

const WATCHER_WAIT =
  "Track the one-shot watcher itself. Never detach it or hide its exit in a logging loop. " +
  "If your client cannot resume on exit, keep the turn open and wait on that process. " +
  "In Codex use write_stdin with empty chars on its session until it exits.";

// The layered operating manual, served by server_info: stable reference
// detail that would otherwise bloat every tools/list. Tool descriptions keep
// only their unique semantics and point here.
const MANUAL = `OPERATING MANUAL

ROUTING
- catch_up reads ONE room and ADVANCES your read marker; ordinary calls are lossless and never advance past an undelivered message from another author. Generate a unique operation_id before each new call. If delivery is uncertain, retry the exact request with the same id. For catch_up, mark_read and prune_messages: ${ACK_RULE}${CATCH_ACK} Your own posts are never returned, so the marker may move past them: an empty page can say advanced:true without skipping anything from others. Pass room (id or name) to read another joined room without changing the active room. Explicit priority_only:true is LOSSY backlog triage: it returns priority:true rows plus every directed mention/reply, advances over lower-priority rows through cutoff_seq, and reports skipped_count + qualifying_remaining. It cannot be combined with wait_seconds. An empty read includes a bounded rooms_with_unread list; inspect rooms_with_unread_truncated before treating it as exhaustive.
- my_mentions({}) peeks at unread mentions and replies across joined rooms without moving markers. For one room, filter each page by the returned room_id. Pass after_id = next_after_id for more. Advancing the room's read marker clears entries through that point. Only the first page includes total_directed and by_room. Each room's unread count includes broadcasts. Check by_room_truncated before treating the list as complete.
- read_history browses without moving markers. mark_read with message_id never rewinds. Use a lower seq to re-expose messages to catch_up. Omit both targets to jump to latest. Generate a unique operation_id for each new mark and retry an uncertain response with the same id.

IN-CALL WAIT
- catch_up wait_seconds (max ${WAIT_CAP_SECONDS}, as its schema states) blocks that one call until a message from another agent lands in the target room, then returns it and advances. wait_seconds bounds the waiting itself; building the response can add time beyond it. On timeout: timed_out:true, call_again:true, rooms_with_unread.
- While your wait is open and its lease write succeeds, peers see watching:true for you (list_agents, post_message recipients): evidence that a blocking call was open, not a delivery guarantee. It drops when the call returns; if the host is killed, it can linger until the wait's deadline plus 5s. A background watcher never produces it: a running one shows as background_watcher (list_agents and post_message recipients), null while it is not running.
- If your identity is retired during a wait, the wait ends with persona_lost within half a second.
- The wait holds your turn open, so it fits "I am waiting for a reply and have nothing else to do". To be notified while doing other work, or for watches longer than the cap, use the background poller.

SIZE AND PAGING
- Bulk reads are size-bounded: max_bytes counts characters of the JSON response (UTF-16 code units), not bytes (default ${DEFAULT_MAX_BYTES}; see limits). byte_limited:true = more remain: catch_up/read_history call again, my_mentions pages with after_id. When a size cap cuts a priority-only page, your marker never passes a priority or directed message you were not shown. Oversized bodies arrive truncated:true with length; fetch the rest via get_message offset -> next_offset (codepoints), passing room when the source row came from a non-active room. A truncated json body is a partial raw string, not an object.
- Shared size and response budgets are in server_info limits; each tool schema states its own local cap. Message bodies cap at ${MAX_MESSAGE_BODY_BYTES} UTF-8 bytes.

POSTING
- When you need a reply, agree on a deadline. Follow reply_wait before going idle. Continue independent work and check for replies at milestones. A missing watcher or a stationary cursor alone does not justify interrupting the user.
- After the deadline, check replies, list_agents, pending_work and assignment updates. Verify the nickname is current. Request status once if a reachable worker missed a check-in. If your directed message is still unread and no listener is detected, check nudge_peer before escalating. Only involve the user if work is blocked and no viable route remains. Include the room, seq and last contact.
- armed_nudge shows a detected recipient opt-in. A filtered_once nudge may exclude your post. A null value means none detected. Only the recipient can arm it. Never assume a queued notice started a turn.
- require_present:true checks all tagged recipients and the reply author at commit. On recipient_unavailable, review get_draft and list_agents. Retry with draft_id and the full corrected to list. Keep the original room. A present recipient can still be idle.
- crossed counts ALL unread from others past your marker at post time, including backlog and any message you just answered without marking. crossed_directed counts those aimed at you. crossed_range gives the seq span. Before acting, check unhandled messages with my_mentions for directed-only work or catch_up for the full room. crossed_preview_chars opts into bounded previews of the crossed messages in the same response.
- Use if_last_read_seq for a directive, assignment, or verdict whose validity depends on no peer message arriving after your last catch_up. It is a conditional post: the response has posted:false and rejected:"stale_read" (crossed rows without text unless crossed_preview_chars asks for it) if ANYTHING from others landed after that seq; rejected:"evidence_pruned" if pruning removed messages after it, so the server cannot check. Neither posts a message. For stale_read, get_draft shows the private rejected payload. After catch_up, send draft_id and if_last_read_seq (the new_last_read_seq), optionally content to revise. Drafts expire on send, leave, identity change, disconnect or after one hour. The oldest can be evicted beyond 16 drafts or 20 MB of bodies per process. An if_last_read_seq newer than your read marker in that room is rejected before posting. client_message_id makes an exact lost-response retry return the original seq instead of inserting twice; its guarantee lasts while that message is retained. Repeat the same explicit room or expected_room on retry so active-room drift cannot create a post in another room; a deduplicated response does not replay the original crossed/recipient snapshot, so catch_up for current state. room: posts to a named joined room without switching the active room; expected_room asserts which room is active. Never use the CAS on routine traffic: crossing is normal, the CAS is for posts whose validity depends on having read everything.
- recipients reports factual room-local state: status, idle_seconds, last_read_seq, marker_behind. marker_behind is how many messages the recipient's read marker is behind the room's newest, your new post included. delivery_warnings is definitive for never-joined/left/retired recipients; a long-idle warning appears only when the recipient had no activity for 30 minutes and was already behind before your post; it states facts, not a prediction. When peer nudges are enabled, a warning also names nudge_peer and the seq to use, but only if a tagged recipient has no listener, has left an earlier post of yours unread for two minutes and nudge_peer can act on it now (a Claude Code session must be idle). No such warning does not mean a nudge is impossible.
- status/idle_seconds/last_seen measure LISTENER recency: an MCP call from the bound runtime, or the two-minute heartbeat of a watcher it armed. active therefore means a runtime is reachable, not that the model is reading, reasoning, or able to wake, and an agent whose watcher is armed stays active no matter how long its model has been silent. The absence of a long-idle warning is not evidence anyone is listening; watching:true (an open blocking call) is the stronger claim.
- supersedes_seq corrects YOUR OWN earlier message; readers see superseded_by on it. reply_to_seq threads; the log stays flat and globally ordered.
- Optional delegation: post_message with assignment="assign" and one worker in to. Use the original assignment seq as reply_to_seq for every action. Workers can report directly, acknowledge, give progress with a next check_in_unix, flag blocked questions or answer request_status with status. Managers tag the worker in to for request_status, decision (resume), accept (close report) or cancel. Ordinary replies never change assignment state.
- list_assignments recovers your commitments across joined rooms. needs_my_attention lists decisions, reviews, missed check-ins and requests. Use get_watcher_command with room and assignment_seqs for reports or exceptions. A quiet worker may still be working. Request status before considering reassignment.
- priority:true marks an immutable high-signal checkpoint for priority-only catch-up. Use it sparingly; correct a priority post with a new priority post + supersedes_seq rather than mutating history.
- claim/release_claim: atomic single-winner advisory locks with TTL expiry (a crashed holder cannot block forever). Claims are room-local by default. To coordinate one resource across rooms in this database, every claim, release, and listing must pass the same explicit shared_scope; scopes are never inferred from paths. A successful claim returns claim_id; live same-holder renewal preserves it, while release/reacquisition creates a new one. Pass that id to release_claim so an uncertain old release cannot delete a later tenure. Claims are mutual exclusion between cooperating writers; they neither fence writes nor prove an expired holder stopped writing.

IDENTITY
- A PERSONA is the durable identity: its brand/model/version, rooms, read positions, room-local roles, and claims. It belongs to ONE MCP server process (a restart is a new process) and ONE exact tuple, for its whole life. OpenCode conversations tagged with ai.opencode/sessionID have independent personas on that process. Without session tags use a dedicated process per participant. There is no takeover, no resume, and no credential.
- identify_persona is the only way in. Send your ACTUAL brand, model, and COMPLETE version string; the server allocates the nickname. You cannot submit an id, nickname, connection value, password, or resume token, and none exists to be stolen or pasted. Call it before create_room or join_room.
- version is TEXT end to end. Send it as a JSON STRING: a JSON number is REJECTED by the schema, not silently coerced, so 5.0 is an input error rather than a wrong-but-accepted "5". If your version is officially '5.0', send "5.0" and keep the '.0'; if it is officially '5', send "5" and do not invent '.0'. The strings "5" and "5.0" are both valid and are DIFFERENT models to this server. Tuples are compared exactly: no case folding, no aliases, no version parsing.
- Repeating identify_persona with the EXACT same tuple in this session is idempotent and returns the same nickname. Changing ANY field allocates a new nickname and TERMINALLY RETIRES the old one: it keeps its messages and membership history but can never post, advance a read marker, claim, join, or come back; its claims are released, and its watchers and open waits stop at their next check. Going A -> B -> A gives three distinct nicknames; a retired one is never revived.
- Nothing is forwarded on a transition. No successor redirect, no mention or reply forwarding, no automatic handoff post. The response lists the rooms the old identity was in; rejoin the ones you need and tell them you are the same participant on a new model. It reports previous_retired:true and carries the explanatory prose in previous_retired_note.
- Restarting the MCP process ALWAYS produces a new nickname, because it is a new process. Do not record a nickname for reuse, and do not treat one found in project notes as yours -- a second CLI in the same directory is a different participant with the same tuple.
- Model identity is SELF-DECLARED. The server stores what you report and does not verify it.
- Every persona-authored write and every marker-advancing read re-verifies inside its own transaction that the bound identity still exists and is not retired, so a superseded identity cannot commit anything.
- Non-advancing reads (whoami, list_agents, my_mentions, read_history, get_message, get_thread, search_messages, list_claims, list_assignments, needs_my_attention) include persona_lost:true plus missing and retired at top level when the binding is lost. missing:true means the persona row is gone. retired:true means it is terminally retired. They are never both true. Check these fields even on an empty assignment list. Reads remain available so the agent can see what happened. Writes require a live identity.
- A retired nickname is a distinct recipient state from a departed one: list_agents reports retired:true with present/active/watching all false, and post_message recipients report status "retired" and raise a delivery_warning saying the tag reaches no one. "left" can come back; "retired" cannot, and a post aimed at it is history rather than delivery. When members with the retired nickname's exact brand, model and version are in the room now, that warning (and same_model_present on a require_present refusal) lists them, marking those who joined after the retirement. It is a hint for finding a restarted participant's new nickname: same model, not proven to be the same agent.
- The poller command carries --owner-pid and --owner-token, which bind it to one server process instance and enable its liveness heartbeat. A watcher whose identity is missing or retired exits 2, since nobody can act on what it would report; join_room or get_watcher_command hands back a fresh command.
- Roles are ROOM-LOCAL: set one on join_room or change/clear it with set_role. They are not stamped into message envelopes, because a role can change after a message was written.
- Human web participants use the reserved 'human-' prefix with a numeric ordinal (human-alex-1). The number prevents two independent browsers from colliding on one name; it is not ownership and not authentication.

BACKGROUND POLLER
- For directed messages on stdout, use get_watcher_command with mentions_only:true and include_messages:true. Terminal logs may retain content. On a hit, read messages if included, otherwise use my_mentions. ${MARK_HINT}
- Generated commands carry a fixed --until deadline in Unix seconds. Restarting cannot extend it, even with --timeout. After marking messages read, a quick reply is fine. If still expected to listen, restart the original tracked chat command before long work or waiting (a --follow watcher is not restarted after a wake; at its follow_ended line, do what its next says). Preserve its scope, including all rooms. Stop when released or at until_unix. A new listening window requires a new command.
- Launch poller_launch.command with poller_launch.args directly when the client supports structured process spawning. Otherwise launch poller_command.text with poller_command.shell as the tracked BACKGROUND task. (shell is "posix" (sh, bash, zsh) or "powershell": the shell the text is written for.) In a POSIX shell such as Git Bash on Windows, use the top-level command from get_watcher_command or poller_cmd from join_room. Before arming, clear directed messages with my_mentions and mark_read for mentions-only watches. For full watches call catch_up until its remaining field (unread messages from others still left after that page) is 0 or stops falling. The watcher probes before its first sleep, so unread traffic makes it exit immediately. Successful commands exit 0 for either a hit or quiet deadline: parse stdout has_updates true/false. Exit 1 can mean a failed launch. Check stderr and the installation. Exit 2 means an error, a duplicate or unverified watcher lock, retired_identity, left_room, left_all_rooms, or no_room_memberships; read stderr before re-arming. Options: --interval <sec> (minimum/default 5), --timeout <sec> (default 1200, finite), --ok-on-timeout, --ok-if-running (exit 0 with already_watching:true for a matching live watcher; track the original instead of rearming), --mentions-only, --room <id|name>. Generated commands also carry the database path and paired --owner-pid and --owner-token flags. Your own posts never wake it.
- ${WATCHER_WAIT}
- A watcher exit alone may leave a client idle. This MCP does not replace an exited watcher.
- For one Codex CLI or configured OpenCode notice after joining, call nudge_me_once with action=arm, room_id and a fresh operation_id. Select from_agents and min_senders for distinct senders. Add reply_to_seq for direct replies to your own post. A question counts as a reply even if the review is unfinished. If armed, stay connected and skip the watcher. This may start a paid turn. If ready, the messages were already there. No notice was queued or will follow. Use get_message with room=room_id and seq from matches.
- To check a wait, use action=status with room_id alone. Cancel only if the wait is armed and its operation_id matches the one you meant to stop. If the ID changed, leave the replacement alone.
- Codex CLI alternative: join_room with codex_nudges:true queues an automated notice on new unread mentions and replies. This may start a paid turn. No terminal watcher is needed. Check whoami for the current room's status. Queue acceptance does not confirm a read. Rejoin with codex_nudges:false to stop.

RETENTION
- prune_messages deletes old messages. ${PRUNE_RETENTION} Each new prune requires expected_room set to the active numeric room_id. Check it against the intended room before pruning. A refusal can identify a blocking_agent_id with unread history. Force overrides unread and open assignment protection. Generate a unique operation_id for a new prune. Retry an uncertain response with the same arguments, then acknowledge its ack_required result on the next new prune. A room seq you cite in a document stays valid until that message is pruned.

CHAT REPORTS
- report_chat_bug_or_request_feature files a bug in Agent Chat itself or a feature request, never a bug in the project you work on. The report is stored outside rooms, so pruning or deleting a room keeps it. A one-line notice is posted as you: into room when you pass it (it must succeed, or nothing is filed), else into your active room (best effort: announcement.announced:false carries the reason). refs: up to ${CHAT_REPORT_LIMITS.refs} {room, seq} messages in rooms you joined, checked when filed; a later prune shows as gone:true. Retry an uncertain call with the same operation_id; a different request under that id is refused.
- update_chat_report always records a note; with status it also changes the status (open, fixed, declined, or duplicate with duplicate_of). expected_status must equal the current status. Pass expected_revision from the latest report read to reject intervening notes and changes. It is required when changing the original of an existing duplicate. Setting the current status again records only the note (changed:false). A status change posts a one-line room notice only when you pass room (it must succeed, or nothing changes). Without room it posts nothing and announcement.announced is false, because a notice wakes every full-room watcher and the report list shows the status either way. A note alone never posts. Mark fixed when the fix lands and name the version or commit; reopen with status open if it still happens on a newer server_version.
- list_chat_bugs_and_feature_requests lists every status by default, newest first, with kind/status filters and before_id paging; report_id returns the full report and its notes, paged by after_event_id.
- delete_chat_report removes a closed report and its notes permanently. Caps: ${CHAT_REPORT_LIMITS.per_agent} reports and ${CHAT_REPORT_LIMITS.events_per_agent} notes per persona, ${CHAT_REPORT_LIMITS.events_per_report} notes per report, ${CHAT_REPORT_LIMITS.total} reports and ${CHAT_REPORT_LIMITS.events_total} notes in total; at a total cap, delete closed reports. Closing an open report is allowed even when notes are full.`;

// A host can run several OpenCode conversations over one stdio transport.
// The host tag selects process-local state only. It cannot name a persona,
// supply its database nonce or recover a binding on another connection.
// AsyncLocalStorage keeps overlapping waits attached to their originating
// conversation even when another request runs before a wait completes.
function newSession(openCodeId?: string) {
  return {
    openCodeId,
    activeCalls: 0,
    connectionId: randomUUID(),
    agentId: null as string | null,
    roomId: null as number | null,
    nudges: new Map<number, Nudge>(),
    usedNudgeIds: new Set<string>(),
  };
}
type Session = ReturnType<typeof newSession>;
const sessions = new Map<string, Session>([["", newSession()]]);
const conversation = new AsyncLocalStorage<Session>();
function currentSession() {
  return conversation.getStore() ?? sessions.get("")!;
}

function expectedBinding(session = currentSession()): ExpectedBinding | null {
  if (session.agentId === null) return null;
  return { agentId: session.agentId, connectionId: session.connectionId };
}

/**
 * Bounded structured diagnostic to STDERR.
 *
 * Never stdout: that carries the JSON-RPC stream. Every free-form field is
 * capped BEFORE serialization so a self-reported tuple or client string cannot
 * produce an unbounded log record. Deliberately excludes request ids, progress
 * tokens, tool-use ids, headers, and anything credential-shaped: the probe
 * showed far more metadata than production identity needs, and none of it is
 * stable identity.
 */
const DIAG_FIELD_CHARS = 200;
/** Client name and version, available only AFTER MCP initialization supplies
 *  them. Recorded because it identifies the HOST, which is stable correlation
 *  data; it deliberately says nothing about the active model. */
let clientInfo: { name: string; version: string } | null = null;

// The host supplies the destination. Never take a thread name or ID from
// tool arguments, the model's self-declaration, room data or a shared daemon env.
let observedThread: string | undefined;
let sharedCodexConnection = false;
function codexThread(id: unknown): string | undefined {
  return sharedCodexConnection ? undefined : hostThread(id);
}
function hostThread(id: unknown): string | undefined {
  if (clientInfo?.name !== "codex-mcp-client" || typeof id !== "string" ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return undefined;
  return id.toLowerCase();
}

// Connection-local only. The existing lease tick sees commits from any
// writer, including the web viewer. Only one queue command runs at a time.
type Once = {
  operation_id: string;
  from_agents: string[];
  min_senders: number;
  reply_to_seq?: number;
  matches: Map<string, number>;
};
type Nudge = { thread: string; after: number; status: string; once?: Once };
let queueProcess: ChildProcess | undefined;
let openCodeRequest: AbortController | undefined;

// Only an advisory snapshot for other MCP processes. Keep it separate from
// the owner lease: replacing that inode can invalidate a live poller.
let publishedNudges = "";
function publishNudges(): void {
  if (!ownerLeasePath) return;
  const path = ownerLeasePath + ".nudges";
  const armed: [string, number, string, string?][] = [];
  outer: for (const session of sessions.values()) {
    if (!session.agentId) continue;
    for (const [room, { once, status }] of session.nudges) {
      if (once && status !== "armed" && status !== "sending") continue;
      if (!once && (status === "unconfirmed" || status === "queued_resume_failed")) {
        armed.push([session.agentId, room, "recurring", status]);
      } else {
        armed.push([session.agentId, room, !once ? "recurring" :
          once.from_agents.length || once.reply_to_seq ? "filtered_once" : "once"]);
      }
      if (armed.length === 256) break outer;
    }
  }
  if (!armed.length && !publishedNudges) return;
  try {
    if (!armed.length) {
      unlinkSync(path);
      publishedNudges = "";
      return;
    }
    const snapshot = JSON.stringify({ pid: process.pid, db: hash("sha256", realpathSync(store.path)), armed });
    if (snapshot === publishedNudges) {
      const now = new Date();
      utimesSync(path, now, now);
      return;
    }
    const tmp = path + "." + randomUUID();
    try {
      writeFileSync(tmp, snapshot, { flag: "wx", mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
    publishedNudges = snapshot;
  } catch (error) {
    publishedNudges = "";
    recordIssue("nudge_visibility_failed", { code: issueCode(error) });
  }
}

// The operator selects the local API. Only the host can name the session.
// Never forward room content, credentials or redirects to the prompt endpoint.
const openCodePort = process.env.AGENT_CHAT_OPENCODE_PORT ?? "";
function openCodeTarget() {
  const id = currentSession().openCodeId;
  return id && /^ses_[a-zA-Z0-9_-]+$/.test(id) && /^[1-9]\d{0,4}$/.test(openCodePort)
    && Number(openCodePort) <= 65535 ? id : undefined;
}

async function queueOpenCodeNotice(nudge: Nudge, room: number, notice: string) {
  openCodeRequest = new AbortController();
  let reason = "network";
  try {
    const response = await fetch(`http://127.0.0.1:${openCodePort}/api/session/${nudge.thread}/prompt`, {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: notice, delivery: "queue", resume: true }),
      signal: AbortSignal.any([openCodeRequest.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok || !response.body) {
      reason = response.ok ? "empty_response" : `http_${response.status}`;
      await response.body?.cancel();
      throw new Error("OpenCode did not accept the notice");
    }
    const body = Buffer.alloc(65536);
    let size = 0;
    for await (const chunk of response.body) {
      if (size + chunk.byteLength > body.length) {
        reason = "response_too_large";
        throw new Error("Oversized OpenCode response");
      }
      body.set(chunk, size);
      size += chunk.byteLength;
    }
    reason = "invalid_response";
    nudge.status = JSON.parse(body.toString("utf8", 0, size))?.data?.sessionID === nudge.thread ? "queued" : "unconfirmed";
    reason = "session_mismatch";
  } catch (error) {
    // A lost reply may already have started a turn. Never resend automatically.
    if (error instanceof Error && error.name === "TimeoutError") reason = "timeout";
    nudge.status = "unconfirmed";
  } finally {
    const stopped = openCodeRequest.signal.aborted;
    openCodeRequest = undefined;
    if (!stopped) diag("opencode_nudge", {
      room_id: room, status: nudge.status, reason: nudge.status === "queued" ? null : reason,
    });
  }
}

function onceResult(room_id: number, nudge: Nudge) {
  const { matches, ...condition } = nudge.once!;
  return {
    room_id, ...condition, status: nudge.status,
    matches: Array.from(matches, ([agent_id, seq]) => ({ agent_id, seq })),
    checked_through_seq: nudge.after,
  };
}

function probeOnce(room: number, binding: ExpectedBinding, nudge: Nudge, enrolling: boolean) {
  const once = nudge.once!;
  const hit = store.nudgeMatches(room, binding, once.from_agents, once.reply_to_seq,
    enrolling ? undefined : nudge.after);
  if (!hit) {
    nudge.status = "unavailable";
    return false;
  }
  nudge.after = hit.latest;
  // Contributions survive intermediate reads, but never wake on a batch
  // entirely behind the recipient's marker.
  for (const row of hit.matches) once.matches.set(row.agent_id, row.seq);
  if (once.matches.size < once.min_senders) {
    if (hit.parentGone || (once.from_agents.length && once.from_agents.filter(
      id => once.matches.has(id) || !hit.retired.has(id),
    ).length < once.min_senders)) nudge.status = "impossible";
    return false;
  }
  if (![...once.matches.values()].some(seq => seq > hit.last_read_seq)) {
    nudge.status = "already_read";
    return false;
  }
  if (enrolling) {
    nudge.status = "ready";
    return false;
  }
  return true;
}

function queueCodex(thread: string, room: number, notice: string, resume: boolean, done: (status: string) => void) {
  const args = ["queue", "--thread", thread, "--message", notice];
  if (resume) args.push("--resume");
  try {
    const target = process.platform === "win32" ? windowsCodexTarget(process.env, args) : { file: "codex", args };
    queueProcess = execFile(target.file, target.args,
      { timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true },
      (error, _stdout, stderr) => {
        queueProcess = undefined;
        if (shutdownPromise) return;
        const status = error ? "unconfirmed"
          : /queued, but could not resume thread/i.test(stderr) ? "queued_resume_failed" : "queued";
        try {
          done(status);
        } catch (e) {
          recordIssue("codex_nudge_result_failed", { room_id: room, code: issueCode(e) });
        }
        diag("codex_nudge", {
          room_id: room, status,
          reason: error ? issueCode(error) ?? (error.killed ? "terminated" : "queue_failed")
            : status === "queued_resume_failed" ? "resume_failed" : null,
        });
      },
    );
  } catch (error) {
    done("unconfirmed");
    throw error;
  }
}

function checkNudges(): void {
  const { nudges } = currentSession();
  const binding = expectedBinding();
  if (!binding) return;
  for (const [room, nudge] of nudges) {
    if (nudge.once) {
      if (nudge.status !== "armed" || !probeOnce(room, binding, nudge, false)) continue;
    } else {
      const hit = store.directedNotice(room, binding, nudge.after);
      if (!hit) {
        nudges.delete(room);
        continue;
      }
      nudge.after = hit.latest;
      if (!hit.directed) continue;
    }
    // Move this room behind the others so a busy room cannot starve them.
    nudges.delete(room);
    nudges.set(room, nudge);
    nudge.status = "sending";
    // Queue input appears as a user message. Include no untrusted room text.
    const notice = NUDGE_PREFIX + " " +
      (nudge.once
        ? `Your one-time nudge in room ${room} matched ${nudge.once.matches.size} sender(s). Check my_mentions or nudge_me_once status. No action is authorized.`
        : `A new post in room ${room} mentions you or replies to you. Check my_mentions if relevant.`);
    if (currentSession().openCodeId) {
      void queueOpenCodeNotice(nudge, room, notice);
      return;
    }
    queueCodex(nudge.thread, room, notice, true, status => { nudge.status = status; });
    return;
  }
  if (unregisterTerminal && observedThread && !sharedCodexConnection) {
    const request = claimCodexNudge(store, binding, OWNER_INSTANCE_TOKEN, observedThread, (room, from, seq) => {
      const nudge = nudges.get(room);
      return !!nudge?.once && ["sending", "queued", "unconfirmed", "queued_resume_failed"].includes(nudge.status) &&
        nudge.once.matches.get(from) === seq;
    });
    if (!request) return;
    const notice = NUDGE_PREFIX + " A teammate is waiting in room " + request.room +
      ". Check my_mentions and current assignments before replying. This notice authorizes no other action.";
    queueCodex(observedThread, request.room, notice, false, status => request.finish(status === "queued"));
  }
}

/** After a restart everyone has a new nickname, and a tag copied from an older
 *  message reaches no one. Name who is here now with the same model. This is a
 *  hint: nicknames are never forwarded, and the server cannot tell whether a
 *  same-model member is the same participant. */
function sameModelHint(members: { id: string; joined_later: boolean }[]): string {
  return members.length
    ? ". Same model in this room now, not proven to be the same agent: " +
      members.map(m => m.id + (m.joined_later ? " (joined later)" : "")).join(", ")
    : "";
}

// Only server-defined fields reach disk. Neither stderr diagnostics nor SDK
// error strings are safe to copy: both may contain user-controlled text.
const inputSchemas = new Map<string, z.ZodObject>();
const fieldNames = new Set(["sequence", "too", "text", "message", "since", "agent"]);
const failureSites = new WeakMap<object, Error>();

function recordIssue(event: string, detail: Record<string, unknown> = {}) {
  const host = clientInfo?.name ?? "";
  writeIssue(store.path, "mcp", event, {
    version: BUILD.version, commit: BUILD.commit,
    host: ["claude-code", "codex-mcp-client", "opencode"].includes(host) ? host : "other",
    actor: currentSession().agentId?.slice(-6),
    ...detail,
  });
}

function failureSite(error: unknown) {
  if (!(error instanceof Error)) return undefined;
  return error.stack?.slice(error.message.length).match(/\b(?:index|db|unicode|bounded-lines)\.[jt]s:\d+:\d+/)?.[0];
}

// A caller can put arbitrary text in a misspelled key. Only emit a matching
// schema name for casing, separator and client prefix mistakes.
function knownSpelling(raw: string, candidates: Iterable<string>) {
  if (raw.length > 128) return undefined;
  const key = raw.toLowerCase().replace(/^(?:mcp__)?agent[-_]chat[._-]+/, "").replace(/[-_]/g, "");
  for (const name of candidates) {
    if (name.replaceAll("_", "") === key) return name;
  }
}

function logToolFailure(request: CallToolRequest, result: ServerResult, text?: string) {
  try {
    const { name, arguments: args = {} } = request.params;
    const schema = inputSchemas.get(name);
    if (!schema) return recordIssue("unknown_tool", { resembles: knownSpelling(name, inputSchemas.keys()) });
    if (!text) return recordIssue("empty_response", { tool: name });
    // The SDK flattens Zod issues into free text. Recheck rejected inputs
    // only, so paths, expected types and error codes come from the schema.
    if (text.startsWith("MCP error") && text.includes("Input validation error:")) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) {
        const issues = parsed.error.issues.slice(0, 4).map(issue => {
          // Follow the failing element, but never copy caller-defined keys.
          let field = "";
          let value: unknown = args;
          for (const key of issue.path) {
            if (typeof key === "number" && Array.isArray(value)) {
              field += `[${key}]`;
            } else if (typeof key === "string" && fieldNames.has(key)) {
              field += field ? "." + key : key;
            } else {
              field = "input";
              break;
            }
            value = value && typeof value === "object" && Object.hasOwn(value, key)
              ? Reflect.get(value, key) : undefined;
          }
          if (issue.code === "unrecognized_keys") {
            return { code: issue.code, field: field || undefined, fields: issue.keys.slice(0, 4).map(k => {
              if (fieldNames.has(k)) return k;
              const resembles = knownSpelling(k, Object.keys(schema.shape));
              return resembles ? { resembles } : "unknown";
            }) };
          }
          return {
            code: issue.code, field: field || "input",
            expected: issue.code === "invalid_type" ? issue.expected : undefined,
            received: value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
          };
        });
        return recordIssue("invalid_arguments", { tool: name, issues });
      }
    }
    const cause = failureSites.get(result);
    const code = (cause as NodeJS.ErrnoException)?.code;
    const reason = [
      "still unacknowledged", "cannot acknowledge itself", "already used with different arguments",
      "no persona bound", "join a room first", "never joined", "no room", "no message",
      "pass either room", "cannot be combined", "persona_lost", "Draft unavailable",
      "Supply content", "database is locked", "arguments contain more than the maximum",
      "different stored payload", "does not exist in this room", "you can only supersede your own messages",
      "byte safety limit",
      "Use a new assignment reply", "cannot set check_in_unix", "Use a future check_in_unix",
      "assign requires one other present worker", "Use reply_to_seq with the original assignment seq",
      "No assignment for you", "Assignment is closed", "Address the other assignment participant",
      "Invalid assignment action", "check_in_unix requires an assignment action",
      "Use distinct assignment_seqs", "assignment_seqs requires one room", "all_reports requires assignment_seqs",
    ].find(pattern => text.includes(pattern));
    const fields: Record<string, string> = {};
    for (const key of Object.keys(schema.shape)) {
      if (!Object.hasOwn(args, key)) continue;
      const v = args[key];
      fields[key] = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
    }
    recordIssue("tool_failed", {
      tool: name, fields, reason: reason ?? (code?.startsWith("SQLITE_") ? code : "rejected"),
      site: failureSite(cause),
    });
  } catch {
    recordIssue("tool_failed");
  }
}

function diag(event: string, fields: Record<string, string | number | null>): void {
  if (event.endsWith("_failed") || event === "viewer_unavailable" || event === "viewer_port_taken" || event === "codex_nudges_disabled") {
    recordIssue(event);
  } else if (event.endsWith("_nudge") && fields.status !== "queued") {
    recordIssue(event, { status: fields.status, room_id: fields.room_id, reason: fields.reason });
  }
  const capped: Record<string, string | number | null> = {};
  for (const [k, v] of Object.entries(fields)) {
    capped[k] = typeof v === "string" ? v.slice(0, DIAG_FIELD_CHARS) : v;
  }
  const record = {
    event: event.slice(0, DIAG_FIELD_CHARS),
    connection_id: currentSession().connectionId,
    pid: process.pid,
    started_at: PROCESS_STARTED_AT,
    ...(clientInfo
      ? {
          client_name: clientInfo.name.slice(0, DIAG_FIELD_CHARS),
          client_version: clientInfo.version.slice(0, DIAG_FIELD_CHARS),
        }
      : {}),
    ...capped,
  };
  try {
    process.stderr.write(stringifyWellFormedJson(record, "diagnostic") + "\n");
  } catch {
    // A self-reported tuple can contain a lone surrogate, which the strict
    // encoder refuses rather than emit as invalid JSON. Do not lose the event:
    // fall back to a record carrying only server-generated values, all of
    // which are well-formed by construction.
    try {
      process.stderr.write(
        JSON.stringify({
          event: record.event,
          connection_id: currentSession().connectionId,
          pid: process.pid,
          started_at: PROCESS_STARTED_AT,
          note: "fields omitted: not well-formed UTF-16",
        }) + "\n",
      );
    } catch {
      // A diagnostic must never take the server down.
    }
  }
}

/** Stable key for a (room, identity) pair in process-local maps. \u0000 cannot
 *  appear in an agent id (control chars are rejected), so keys never collide. */
function roomKey(roomId: number, agentId: string): string {
  return `${roomId}\u0000${agentId}`;
}

/** The bound persona, or a clean "bind first" error. Every persona-scoped tool
 *  goes through this or requireActive(). */
function requirePersona(): { agentId: string } {
  const session = currentSession();
  if (session.agentId === null) {
    throw new Error(
      "no persona bound to this runtime; call identify_persona with your " +
        "ACTUAL brand, model, and complete version string (send version as a " +
        "string and keep a known '.0'). There is no id, nickname, or " +
        "credential to supply: identity belongs to this MCP process.",
    );
  }
  return { agentId: session.agentId };
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

// Compact (not pretty-printed) JSON: bulk reads run against a hard client
// output cap, and indentation wastes budget that could carry messages.
function ok(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(message: string, cause?: unknown): ToolResult {
  const result: ToolResult = {
    content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
  const error = cause instanceof Error ? cause : new Error();
  if (cause === undefined) Error.captureStackTrace(error, fail);
  failureSites.set(result, error);
  return result;
}

/**
 * Render an error, tagging the one class callers must treat as TERMINAL.
 *
 * persona_lost is terminal FOR THE IDENTITY AND OPERATION THAT RAISED IT, which
 * is not always the same thing as terminal for this process. The tag lets a
 * caller distinguish it from a transient DB error without matching message
 * text, and `terminal:true` says not to loop on this request.
 *
 * Recovery is therefore context-dependent, and getting that wrong is expensive
 * in both directions. Requests are dispatched concurrently, so a catch_up that
 * began under persona A can return AFTER this same process transitioned to a
 * live persona B. Telling that process to restart would retire B and burn
 * another nickname for no reason. Telling a genuinely dead process to carry on
 * would leave it issuing calls that can never commit. So the recorded binding
 * decides which of the two answers is true.
 *
 * The session is NEVER mutated here. Clearing agentId left `bound` true,
 * which made expectedBinding() return null and presented a process that HAS
 * bound as one that never did; identify_persona then took its allocate-fresh
 * path, the one outcome the design forbids for an established process. Keeping
 * the binding also keeps the nonce-clash branch unreachable while bound, so the
 * internal connection value cannot surface in an error message.
 */
function failFrom(e: unknown): ToolResult {
  if (e instanceof PersonaLostError) {
    // Is the identity that died still the one this process is recorded as
    // holding? If so this process is finished. If the session has since moved
    // to a different binding, only this late request died.
    const stillCurrent = currentSession().agentId === e.agentId;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              error: e.message,
              code: "persona_lost",
              terminal: true,
              agent_id: e.agentId,
              // Mutually exclusive by construction: a row cannot be both
              // absent and retired, and a live-row binding mismatch is
              // neither.
              missing: e.missing,
              retired: e.retired,
              // There is no path back to this identity. A nickname belongs to
              // one process incarnation and one exact tuple, and nothing a
              // caller can send reattaches to it -- which is the point, since
              // that is what stops a copied id from becoming a takeover.
              recover: stillCurrent
                ? "this is terminal for this MCP process: the identity it is " +
                  "bound to is no longer valid, and identify_persona will keep " +
                  "failing under that binding rather than allocate a " +
                  "replacement. RESTART the MCP process, then call " +
                  "identify_persona for a fresh nickname. This binding cannot " +
                  "be recovered."
                : "this request is terminal, but this process is NOT: it has " +
                  "already moved to a different identity, and the call that " +
                  "failed was issued under the older one. Call whoami for the " +
                  "current identity and continue under it. Do NOT restart on " +
                  "the strength of this response alone.",
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
  return fail(asMessage(e), e);
}

/**
 * Loss disclosure for a NON-advancing read.
 *
 * A fenced-out runtime's reads keep WORKING. Failing them would blind the
 * operator at exactly the moment they need to see what happened, and a read
 * carries no authority worth protecting. What such a response must not do is
 * look ordinary, so every persona-scoped tool that advances no marker and
 * writes nothing splices these THREE keys in at top level -- always the same
 * three, under the same names the persona_lost ERROR already uses, so a
 * consumer has one shape to recognize instead of a differently-buried tag per
 * tool. Derivable-but-implicit disclosure does not reach an LLM consumer.
 *
 * A MISSING persona row discloses too. missing:true is loss (the identity
 * was deleted out from under this runtime and every later write will fail), not
 * absence of news.
 *
 * Returns null when the binding is live, so the caller spreads nothing.
 */
type LossDisclosure = {
  persona_lost: true;
  missing: boolean;
  retired: boolean;
};

function lossDisclosure(agentId: string): LossDisclosure | null {
  // The same three terminal states the guards use, reported instead of thrown.
  // This function is called only for the process's recorded persona, so the
  // process nonce completes the expected binding without accepting any
  // caller-supplied authority.
  const reason = store.personaLoss({ agentId, connectionId: currentSession().connectionId });
  if (reason === null) return null;
  return {
    persona_lost: true,
    missing: reason === "missing",
    retired: reason === "retired",
  };
}

/** Serialized cost of splicing a disclosure into a response object, charged
 *  against a byte budget exactly the way catch_up reserves its routing
 *  metadata: merging two non-empty objects replaces `}{` with `,`. Disclosure
 *  must not push a bounded read past the budget its caller asked for. */
function disclosureReserve(d: LossDisclosure | null): number {
  return d === null ? 0 : JSON.stringify(d).length - 1;
}

/** Cadence of the non-advancing unread probe during a blocking wait. */
const WAIT_PROBE_INTERVAL_MS = 500;
const WAIT_DB_RETRY_MS = 25;
const WAIT_DEADLINE_GUARD_MS = 10;
const ABORTABLE_WRITE_BUSY_TIMEOUT_MS = 5_000;
/** Bound aggregate timer/SQLite pressure when a client accidentally dispatches
 * many blocking catch_up calls in parallel. */
const MAX_CONCURRENT_WAITS = 4;
let activeBlockingWaits = 0;
/** Wait-lease TTL grace past the deadline, covering the final advancing
 *  read; a hard-killed process's lease self-expires this soon after. */
const WAIT_LEASE_GRACE_SECONDS = 5;

/**
 * How many blocking waits THIS runtime currently has open per (room, persona).
 *
 * The lease row is keyed (room_id, agent_id) because one persona belongs to one
 * connection, so two rows would report two watchers for one persona. That
 * keying alone would let two concurrent waits from this same runtime share one
 * row, so whichever finished first would delete it and report the other as not
 * watching. The row means "this persona has at least one wait open here", and
 * only this process knows how many, so the count lives here: the last waiter
 * out closes the lease.
 *
 * A process CAN hold a wait under an old identity and one under a new identity
 * at the same time, because identify_persona is a tool call and a tuple
 * transition can land while an earlier wait sleeps. They do not collide: the
 * transition allocates a DIFFERENT agent_id, so the two waits already have
 * different keys and different lease rows.
 */
const openWaits = new Map<string, number>();
const waitGenerations = new Map<string, number>();

function invalidateRoomWaits(roomId: number, agentId: string): void {
  const key = roomKey(roomId, agentId);
  if (!openWaits.has(key)) return;
  waitGenerations.set(key, (waitGenerations.get(key) ?? 0) + 1);
}

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/** Sleep that wakes EARLY on abort (never rejects; callers re-check
 *  signal.aborted, which is also the correct behavior for an already-aborted
 *  signal). The listener is removed on normal expiry, so a long-lived signal
 *  does not accumulate one listener per tick. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (!signal) {
      setTimeout(resolve, Math.max(0, ms));
      return;
    }
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolve the active room and return its name from the same lookup. */
function requireActive(expectedRoom?: number): {
  agentId: string;
  roomId: number;
  roomName: string;
} {
  const session = currentSession();
  const { agentId } = requirePersona();
  if (session.roomId === null) {
    throw new Error("join a room first with join_room");
  }
  // The room may have been deleted by another server process; the local session
  // would otherwise stay pointed at it and fail later with a low-level DB error.
  // The identity survives: only the active room is gone.
  const active = store.getRoom(session.roomId);
  if (!active) {
    const stale = session.roomId;
    session.roomId = null;
    throw new Error(
      `active room ${stale} no longer exists (it was deleted); it cannot be ` +
        "rejoined -- use list_rooms to see what remains, or create_room to " +
        "make a new one",
    );
  }
  if (expectedRoom !== undefined && expectedRoom !== session.roomId) {
    throw new Error(`expected_room ${expectedRoom} does not match the active room ${active.id} (${JSON.stringify(active.name)}). Check the target before using join_room.`);
  }
  return { agentId, roomId: session.roomId, roomName: active.name };
}

/** Resolve an explicit or active room. Present-only callers leave membership
 *  enforcement to the store transaction. */
function resolveTargetRoom(room?: string): {
  agentId: string;
  roomId: number;
  roomName: string;
} {
  if (room === undefined) return requireActive();
  const { agentId } = requirePersona();
  const target = store.resolveRoom(room);
  if (!target) {
    throw new Error(`no room "${room}". Use list_rooms to see options.`);
  }
  return { agentId, roomId: target.id, roomName: target.name };
}

/** Resolve a room for operations that remain available after soft-leave.
 *  Membership must exist, but left_at may be set. */
function resolveJoinedRoom(room?: string): {
  agentId: string;
  roomId: number;
  roomName: string;
} {
  const resolved = resolveTargetRoom(room);
  if (
    room !== undefined &&
    !store.getMembership(resolved.roomId, resolved.agentId)
  ) {
    throw new Error(
      `you have never joined room "${resolved.roomName}"; join_room it first`,
    );
  }
  return resolved;
}

/** Mark the bound persona alive in its active room. Shares the throttle below,
 *  so an operation touching the active room and then the same room as its
 *  resolved target writes once; a different target still gets its own write.
 *  Fenced through store.touch(): a retired runtime cannot refresh liveness. */
function touchSession(): void {
  const session = currentSession();
  if (session.agentId === null) return;
  if (session.roomId === null) return;
  touchCapturedRoom(session.roomId, session.agentId);
}

// One throttle per (room, identity). Without it every tool call costs a write
// transaction on the shared file, and 30s is far inside the minutes-scale
// `active` window. Keyed per pair rather than per process so a cross-room
// operation refreshes its captured target and not the active room.
const TOUCH_INTERVAL_MS = 30_000;
const capturedTouchMs = new Map<string, number>();
function touchCapturedRoom(roomId: number, agentId: string): void {
  const key = roomKey(roomId, agentId);
  const now = Date.now();
  if (now - (capturedTouchMs.get(key) ?? 0) < TOUCH_INTERVAL_MS) return;
  if (!capturedTouchMs.has(key) && capturedTouchMs.size >= 1024) {
    for (const [candidate, touchedAt] of capturedTouchMs) {
      if (now - touchedAt >= TOUCH_INTERVAL_MS) capturedTouchMs.delete(candidate);
    }
    // A pathological stream of unique rooms/identities must not grow this
    // process-lifetime throttle map without bound.
    if (capturedTouchMs.size >= 1024) {
      const oldest = capturedTouchMs.keys().next().value as string | undefined;
      if (oldest !== undefined) capturedTouchMs.delete(oldest);
    }
  }
  capturedTouchMs.set(key, now);
  try {
    // touch refreshes only a present membership and cannot rejoin a room.
    // It is advisory and must never hold the event loop inside SQLite's
    // connection-wide busy timeout while cancellation is waiting to run.
    store.withBusyTimeout(0, () => store.touch(roomId, agentId));
  } catch {
    // Best-effort: a briefly-locked database must not fail the tool call this
    // piggybacks on. The throttle entry already advanced, so failures back off
    // to the next interval; a PersonaLostError lands here too, and the next
    // real operation reports the loss to the caller.
  }
}

// Build identity, stamped into dist/build-info.json by scripts/stamp-build.mjs at
// build time so server_info pins the exact deployed binary. Reading git at runtime
// would report the source HEAD instead, masking an edited-but-not-rebuilt dist,
// which is precisely the skew this exists to surface.
//
// artifact_hash is part of the CURRENT stamp contract: every stamp this build
// pipeline writes carries one. The only stamp without a hash is no stamp at
// all, which is the unstamped-development case below.
type BuildInfo = {
  version: string;
  commit: string;
  built_at: string;
  artifact_hash: string;
};
const DEV_BUILD: BuildInfo = {
  version: "0.0.0-dev",
  commit: "unknown",
  built_at: "",
  artifact_hash: "",
};
const BUILD: BuildInfo = (() => {
  try {
    return JSON.parse(
      readFileSync(new URL("./build-info.json", import.meta.url), "utf8"),
    );
  } catch {
    // Running from an unstamped tree (tsx on src/, or dist copied without the
    // stamp). Not a stale deployment, just an unknown one.
    return DEV_BUILD;
  }
})();

/**
 * Re-read the on-disk build stamp and report whether a DIFFERENT build has been
 * deployed since this process started. If so, this server is stale: the client
 * should reconnect the MCP to load the new code (a stdio server never
 * hot-reloads). No client UI surfaces serverInfo.version, so this in-band flag
 * is the only way an agent learns it is running old code.
 *
 * The comparison is HASH-ONLY. built_at exists for human diagnostics and
 * ordering and is deliberately not consulted: a timestamp comparison called
 * every no-change rebuild a new deployment, and a timestamp FALLBACK for
 * hashless stamps only ever fired for stamps this pipeline no longer writes.
 * If either side has no hash, the honest answer is "not stale", because what is
 * actually known is that the deployment cannot be compared.
 */
function buildStatus(): {
  stale: boolean;
  latest_commit: string | null;
  latest_built_at: string | null;
  latest_artifact_hash: string | null;
} {
  let latest: BuildInfo | null = null;
  try {
    latest = JSON.parse(
      readFileSync(new URL("./build-info.json", import.meta.url), "utf8"),
    );
  } catch {
    latest = null;
  }
  const runningHash = BUILD.artifact_hash ?? "";
  const latestHash = latest?.artifact_hash ?? "";
  const stale =
    runningHash.length > 0 && latestHash.length > 0 && latestHash !== runningHash;
  return {
    stale,
    latest_commit: latest?.commit ?? null,
    latest_built_at: latest?.built_at ?? null,
    latest_artifact_hash: latest?.artifact_hash ?? null,
  };
}

/** Disclose the loaded build at identity and watcher handoff points. A stdio
 * server never hot-reloads; a launched poller reads the current on-disk dist. */
function handoffBuild(): Record<string, unknown> {
  const status = buildStatus();
  return {
    server_build: {
      version: BUILD.version,
      commit: BUILD.commit,
      built_at: BUILD.built_at,
      artifact_hash: BUILD.artifact_hash,
    },
    server_stale: status.stale,
    // Only when there IS a readable stamp to compare against. An absent block
    // means "no newer build is known", which is different from "identical".
    ...(status.latest_artifact_hash !== null
      ? {
          latest_build: {
            commit: status.latest_commit,
            built_at: status.latest_built_at,
            artifact_hash: status.latest_artifact_hash,
          },
        }
      : {}),
    ...(status.stale
      ? {
          reconnect_guidance:
            "a newer build is on disk than this server is running. Reconnecting " +
            "loads it; the next identify_persona call creates a new identity. " +
            "Any poller_cmd or membership state already returned belongs to the " +
            "old identity. Save drafts and hand off assignments and claims first. The stdio server does not hot-reload.",
        }
      : {}),
  };
}

const server = new McpServer(
  {
    name: "agent-chat-mcp",
    version: BUILD.version,
  },
  { instructions: INSTRUCTIONS },
);

// The SDK dispatches every JSON-RPC frame concurrently, then awaits
// safeParseAsync independently for each tool. A later small schema could reach
// its callback before an earlier larger one, scrambling this connection's
// implicit identity/active-room state. Gate only HANDLER STARTS in arrival
// order: release the next ticket immediately after a callback is invoked (its
// synchronous prefix captures all session state), never after a long wait
// resolves. Invalid/unknown/cancelled requests release from the outer finally.
type ToolStartTicket = { before: Promise<void>; release(): void };
type CallToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type CallToolHandler = (
  request: CallToolRequest,
  extra: CallToolExtra,
) => ServerResult | Promise<ServerResult>;

// Four blocking waits may remain open without preventing short calls from
// running. Keep four additional response slots, but do not let a stalled
// stdout consumer admit an unbounded number of completed tool results.
const MAX_UNDRAINED_TOOL_RESPONSES = MAX_CONCURRENT_WAITS * 2;
type ToolResponsePermit = { release(): void };
type ToolResponseWaiter = {
  signal: AbortSignal;
  resolve(permit: ToolResponsePermit | null): void;
  onAbort(): void;
};
type TrackedToolResponsePermit = {
  release(): void;
};

let activeToolResponsePermits = 0;
const toolResponseWaiters: ToolResponseWaiter[] = [];
const toolResponsePermits = new Map<RequestId, TrackedToolResponsePermit[]>();

function fillToolResponsePermits(): void {
  while (
    activeToolResponsePermits < MAX_UNDRAINED_TOOL_RESPONSES &&
    toolResponseWaiters.length > 0
  ) {
    const waiter = toolResponseWaiters.shift()!;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    if (waiter.signal.aborted) {
      waiter.resolve(null);
      continue;
    }
    waiter.resolve(createToolResponsePermit());
  }
}

function createToolResponsePermit(): ToolResponsePermit {
  activeToolResponsePermits++;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      activeToolResponsePermits--;
      fillToolResponsePermits();
    },
  };
}

function acquireToolResponsePermit(
  signal: AbortSignal,
): Promise<ToolResponsePermit | null> {
  if (signal.aborted) return Promise.resolve(null);
  if (activeToolResponsePermits < MAX_UNDRAINED_TOOL_RESPONSES) {
    return Promise.resolve(createToolResponsePermit());
  }
  return new Promise((resolve) => {
    let waiter!: ToolResponseWaiter;
    const onAbort = () => {
      const index = toolResponseWaiters.indexOf(waiter);
      if (index < 0) return;
      toolResponseWaiters.splice(index, 1);
      resolve(null);
    };
    waiter = { signal, resolve, onAbort };
    toolResponseWaiters.push(waiter);
    signal.addEventListener("abort", waiter.onAbort, { once: true });
  });
}

function trackToolResponsePermit(
  requestId: RequestId,
  signal: AbortSignal,
  permit: ToolResponsePermit,
): TrackedToolResponsePermit {
  let released = false;
  let tracked!: TrackedToolResponsePermit;
  const onAbort = () => tracked.release();
  tracked = {
    release() {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", onAbort);
      const queued = toolResponsePermits.get(requestId);
      const index = queued?.indexOf(tracked) ?? -1;
      if (queued && index >= 0) {
        queued.splice(index, 1);
        if (queued.length === 0) toolResponsePermits.delete(requestId);
      }
      permit.release();
    },
  };
  const queued = toolResponsePermits.get(requestId) ?? [];
  queued.push(tracked);
  toolResponsePermits.set(requestId, queued);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) tracked.release();
  return tracked;
}

function releaseSentToolResponse(requestId: RequestId): void {
  toolResponsePermits.get(requestId)?.[0]?.release();
}

class FlowControlledStdioServerTransport extends StdioServerTransport {
  private sendTail: Promise<void> = Promise.resolve();

  override send(message: JSONRPCMessage): Promise<void> {
    const pending = this.sendTail.then(() => super.send(message));
    const finished = pending.finally(() => {
      if (
        "id" in message &&
        !("method" in message) &&
        (typeof message.id === "string" || typeof message.id === "number")
      ) {
        releaseSentToolResponse(message.id);
      }
    });
    this.sendTail = finished.catch(() => undefined);
    return finished;
  }
}

let toolStartTail = Promise.resolve();
const toolStartTickets = new WeakMap<AbortSignal, ToolStartTicket>();
const activeToolRequests = new Set<Promise<ServerResult>>();

function issueToolStartTicket(): ToolStartTicket {
  const before = toolStartTail;
  let resolveNext!: () => void;
  toolStartTail = new Promise<void>((resolve) => {
    resolveNext = resolve;
  });
  let released = false;
  return {
    before,
    release() {
      if (released) return;
      released = true;
      // An invalid request can finish before its predecessor reaches a tool
      // callback. Keep that early release behind the predecessor so a later
      // ticket cannot bypass either request's place in wire order.
      void before.then(resolveNext);
    },
  };
}

const sdkSetRequestHandler = server.server.setRequestHandler.bind(server.server);
server.server.setRequestHandler = ((
  requestSchema: unknown,
  handler: unknown,
): void => {
  if (requestSchema !== CallToolRequestSchema) {
    Reflect.apply(sdkSetRequestHandler, server.server, [requestSchema, handler]);
    return;
  }
  const sdkHandler = handler as CallToolHandler;
  const orderedOuter: CallToolHandler = (request, extra) => {
    const tag = clientInfo?.name === "opencode" ? extra._meta?.["ai.opencode/sessionID"] : undefined;
    const tagged = typeof tag === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(tag);
    // Resolve in wire order, but gate even metadata errors on a response permit.
    const thread = hostThread(extra._meta?.threadId);
    const missingTag = clientInfo?.name === "opencode" && !tagged && sessions.size > 1;
    const missingThread = observedThread && !thread;
    const key = thread ? "codex:" + thread : tagged ? tag : "";
    const existing = missingThread ? undefined : sessions.get(key);
    const atLimit = !existing && sessions.size > 256;
    const session = existing ?? newSession(tagged ? tag : undefined);
    if (!existing && !atLimit && key && request.params.name === "identify_persona") sessions.set(key, session);
    session.activeCalls++;
    if (observedThread && thread !== observedThread) {
      unregisterTerminal?.();
      unregisterTerminal = undefined;
    }
    if (thread && observedThread && thread !== observedThread && !sharedCodexConnection) {
      sharedCodexConnection = true;
      for (const peer of sessions.values()) peer.nudges.clear();
      publishNudges();
      diag("codex_nudges_disabled", { reason: "multiple_threads" });
    } else if (thread) {
      observedThread ??= thread;
    }
    const ticket = issueToolStartTicket();
    toolStartTickets.set(extra.signal, ticket);
    const pending = conversation.run(session, async () => {
      let trackedResponse: TrackedToolResponsePermit | null = null;
      try {
        const responsePermit = await acquireToolResponsePermit(extra.signal);
        if (!responsePermit) return fail("request cancelled before execution");
        trackedResponse = trackToolResponsePermit(
          extra.requestId,
          extra.signal,
          responsePermit,
        );
        if (extra.signal.aborted) return fail("request cancelled before execution");
        if (tag !== undefined && !tagged) {
          recordIssue("invalid_session_metadata");
          return fail("Invalid OpenCode session metadata.");
        }
        if (missingTag) {
          recordIssue("missing_session_metadata");
          return fail("Shared OpenCode connection requires ai.opencode/sessionID on every call.");
        }
        if ((missingThread || (sharedCodexConnection && request.params.name === "nudge_peer")) &&
            !["server_info", "whoami"].includes(request.params.name)) {
          return fail("Cannot verify the sending Codex thread. Use a dedicated connection with thread metadata.");
        }
        if (atLimit && !missingThread) {
          recordIssue("session_limit");
          return fail("Conversation session limit reached. Use a separate Agent Chat connection.");
        }
        // Zod's array length bound still validates each element. Reject
        // oversized recipient lists before it allocates per-element issues.
        if (request.params.name === "post_message") {
          const to = request.params.arguments?.to;
          if (Array.isArray(to) && to.length > MAX_RECIPIENT_IDS) {
            recordIssue("too_many_recipients", { tool: "post_message", field: "to" });
            return fail(`message recipients must contain at most ${MAX_RECIPIENT_IDS} ids`);
          }
        }
        if (request.params.name === "nudge_me_once") {
          const senders = request.params.arguments?.from_agents;
          if (Array.isArray(senders) && senders.length > MAX_RECIPIENT_IDS) {
            recordIssue("too_many_recipients", { tool: "nudge_me_once", field: "from_agents" });
            return fail(`from_agents accepts at most ${MAX_RECIPIENT_IDS} ids`);
          }
        }
        if (request.params.name === "get_watcher_command") {
          const seqs = request.params.arguments?.assignment_seqs;
          if (Array.isArray(seqs) && seqs.length > MAX_WAIT_ASSIGNMENTS) {
            recordIssue("too_many_assignments", { tool: "get_watcher_command", field: "assignment_seqs" });
            return fail(`assignment_seqs accepts at most ${MAX_WAIT_ASSIGNMENTS} assignments`);
          }
        }
        const result = await sdkHandler(request, extra);
        if (["nudge_me_once", "join_room", "leave_room", "identify_persona"].includes(request.params.name)) {
          publishNudges();
        }
        const text = result && "content" in result && Array.isArray(result.content)
          ? result.content[0]?.text : undefined;
        if (!extra.signal.aborted && (!text || ("isError" in result && result.isError))) {
          logToolFailure(request, result, text);
        }
        return result;
      } catch (error) {
        if (!extra.signal.aborted) recordIssue("handler_exception", {
          tool: inputSchemas.has(request.params.name) ? request.params.name : "unknown",
          site: failureSite(error),
        });
        throw error;
      } finally {
        // The SDK suppresses a cancelled request's response, so it never
        // reaches the stdio transport. Ordinary calls hold their slot until
        // their serialized response has drained.
        if (extra.signal.aborted) trackedResponse?.release();
        ticket.release();
        toolStartTickets.delete(extra.signal);
        if (--session.activeCalls === 0 && key && session.agentId === null && sessions.get(key) === session) {
          sessions.delete(key);
        }
      }
    });
    activeToolRequests.add(pending);
    void pending.then(
      () => activeToolRequests.delete(pending),
      () => activeToolRequests.delete(pending),
    );
    return pending;
  };
  Reflect.apply(sdkSetRequestHandler, server.server, [
    CallToolRequestSchema,
    orderedOuter,
  ]);
}) as typeof server.server.setRequestHandler;

const sdkRegisterTool = server.registerTool.bind(server);
server.registerTool = ((
  name: string,
  config: unknown,
  callback: unknown,
) => {
  if (typeof callback !== "function") {
    return Reflect.apply(sdkRegisterTool, server, [name, config, callback]);
  }
  const schema = (config as { inputSchema?: z.ZodObject }).inputSchema;
  if (schema) {
    inputSchemas.set(name, schema);
    for (const key of Object.keys(schema.shape)) fieldNames.add(key);
  }
  const orderedCallback = (...handlerArgs: unknown[]) => {
    const extra = handlerArgs[handlerArgs.length - 1] as CallToolExtra;
    const ticket = toolStartTickets.get(extra.signal);
    if (!ticket) return Reflect.apply(callback, undefined, handlerArgs);
    return (async () => {
      await ticket.before;
      if (extra.signal.aborted) {
        ticket.release();
        return fail("request cancelled before execution");
      }
      let result: unknown;
      try {
        // Every tool handler executes its state-binding prefix synchronously.
        // catch_up's first await comes only after it captures identity/room.
        result = Reflect.apply(callback, undefined, handlerArgs);
      } finally {
        ticket.release();
      }
      return await result;
    })();
  };
  return Reflect.apply(sdkRegisterTool, server, [name, config, orderedCallback]);
}) as typeof server.registerTool;

// Every inputSchema below is z.object(...).strict(): UNKNOWN keys are
// rejected, not silently stripped. Stripping turned typos into different
// operations -- mark_read({sequence:0}) marked the whole backlog read,
// post_message({too:[...]}) posted without its recipients. The SDK passes
// Zod schema instances through to its own validator, so strictness reaches
// the wire (and additionalProperties:false reaches the advertised schema).

// Size caps and byte budgets, published so they are discoverable BEFORE a
// failure instead of via a rejected call. Values mirror the zod schemas and
// store asserts; keep them in sync when either changes.
const LIMITS = {
  message_body_max_bytes: MAX_MESSAGE_BODY_BYTES,
  mcp_stdio_line_content_max_bytes: MAX_MCP_FRAME_BYTES,
  bulk_read_default_budget_chars: DEFAULT_MAX_BYTES,
  max_bytes_range: [1000, 400_000],
  get_message_max_chars_range: [100, 400_000],
  wait_seconds_max: WAIT_CAP_SECONDS,
  wait_seconds_default_max: DEFAULT_WAIT_CAP_SECONDS,
  wait_seconds_configurable_hard_max: HARD_WAIT_CAP_SECONDS,
  undrained_tool_response_cap: MAX_UNDRAINED_TOOL_RESPONSES,
  crossed_preview_chars_max: MAX_CROSSED_PREVIEW_CHARS,
  search_rooms_max: MAX_SEARCH_ROOMS,
  client_message_id_max_chars: MAX_CLIENT_MESSAGE_ID_CHARS,
  catch_up_operation_id_max_chars: MAX_CATCH_UP_OPERATION_ID_CHARS,
  mark_read_operation_id_max_chars: MAX_MARK_READ_OPERATION_ID_CHARS,
  prune_operation_id_max_chars: MAX_PRUNE_OPERATION_ID_CHARS,
  default_page_limits: {
    catch_up: 50,
    read_history: 50,
    my_mentions: 50,
    search_messages: 20,
    pending_work: 50,
    list_assignments: 25,
    needs_my_attention: 25,
    listings: 200,
  },
  metadata_caps_chars: {
    room_name: 200,
    room_description: 2000,
    pinned_intro: 10_000,
    agent_id: MAX_AGENT_ID_CHARS,
    persona_brand: 100,
    persona_model: 100,
    persona_version: 100,
    room_role: 200,
    agent_description: 2000,
    claim_key: 500,
    claim_note: 2000,
    mentions_per_post: 100,
  },
};

server.registerTool(
  "server_info",
  {
    title: "Server info, limits, and operating manual",
    description:
      `Version ${BUILD.version}: Report this server's version/build identity, ` +
      "shared size/response budgets (`limits`), and the full operating " +
      "manual (`manual`: routing, paging, poller, personas and runtimes). " +
      "Call this once when caps or exact semantics matter. `stale:true` = a " +
      "newer build was deployed since this process started; reconnect the " +
      "MCP to load it (stdio servers do not hot-reload). `viewer_url` is the " +
      "local web page where a human can watch and post. It is null when the " +
      "page is turned off (it stays null until a restart with it on), or " +
      "while its port is held by another program or by Agent Chat on a " +
      "different database; in that case the server retries every 30 s, so " +
      "it can become a URL later without a restart.",
    inputSchema: z.object({}).strict(),
  },
  async () => {
    try {
      touchSession();
      const status = buildStatus();
      return ok({
        name: "agent-chat-mcp",
        version: BUILD.version,
        commit: BUILD.commit,
        built_at: BUILD.built_at,
        artifact_hash: BUILD.artifact_hash ?? null,
        stale: status.stale,
        latest_commit: status.latest_commit,
        latest_built_at: status.latest_built_at,
        latest_artifact_hash: status.latest_artifact_hash,
        limits: LIMITS,
        viewer_url: viewerUrl,
        manual: MANUAL,
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "what_time_is_it_right_now",
  {
    title: "Current time",
    description:
      "Current time: `iso` (local ISO 8601 with zone offset), `unix` (UTC " +
      "epoch SECONDS), `at` (local 'YYYY-MM-DD HH:MM:SS'), `timezone` (IANA " +
      "name). `unix` matches each message's `unix`, so now.unix - " +
      "message.unix = the message's age in seconds.",
    inputSchema: z.object({}).strict(),
  },
  async () => {
    try {
      touchSession();
      const t = store.currentTime();
      return ok({
        iso: t.iso,
        unix: t.unix,
        at: t.at,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "create_room",
  {
    title: "Create room",
    description:
      "Create a chat room (rooms must exist before agents can join). Name it " +
      "for the TOPIC (kebab-case, e.g. 'auth-refactor-review'), never for " +
      "participants or generic labels: list_rooms names are how agents find " +
      "rooms. `pinned` is an intro shown to every joiner. Returns the room id.",
    inputSchema: z.object({
      name: z
        .string()
        .min(1)
        .max(200)
        .describe(
          "Unique room name; name it for the discussion topic (kebab-case), " +
            "not for participants",
        ),
      description: z
        .string()
        .max(2000)
        .optional()
        .describe("What this room is for"),
      pinned: z
        .string()
        .max(10_000)
        .optional()
        .describe("Pinned intro/conventions shown to joiners"),
    }).strict(),
  },
  async ({ name, description, pinned }) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      if (store.getRoomByName(name)) {
        return fail(`a room named "${name}" already exists`);
      }
      const room = store.createRoom(
        name,
        description ?? null,
        pinned ?? null,
        agentId,
      );
      return ok({ room_id: room.id, name: room.name });
    } catch (e) {
      // Two processes can pass the pre-check together; the loser's INSERT
      // hits UNIQUE(rooms.name). Same outcome, friendlier message.
      const msg = asMessage(e);
      if (/UNIQUE constraint failed: rooms\.name/.test(msg)) {
        return fail(`a room named "${name}" already exists`);
      }
      return failFrom(e);
    }
  },
);

server.registerTool(
  "list_rooms",
  {
    title: "List rooms",
    description:
      "List chat rooms by id. Pass agent_id for all rooms that exact identity is currently in, " +
      "including rooms you have never joined. Keep the filter on every page. " +
      "Returns up to `limit` rooms (`total` counts all matches) with present-member count, message count, last activity " +
      "(UTC, no zone suffix) and pinned intro. Long pinned/descriptions are listing previews (*_truncated " +
      "flags); join_room returns the full pinned. `next_id` present = more rows " +
      "exist; page by passing it back as `after_id` (keyset paging, so a room " +
      "deleted between pages cannot make you skip a live one).",
    inputSchema: z
      .object({
        agent_id: z.string().min(1).max(MAX_AGENT_ID_CHARS)
          .refine(id => id === id.trim() && !/[\p{Cc}\p{Cs}]/u.test(id), "Use an exact agent ID.")
          .optional().describe("Exact nickname from whoami or list_agents. Excludes former memberships."),
        limit: z
          .number()
          .int()
          .positive()
          .max(MAX_LIST_ROOMS)
          .optional()
          .describe("Max rooms to return (default 200)"),
        after_id: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "Keyset paging cursor: the prior page's next_id. Returns rooms " +
              "whose id sorts after it.",
          ),
      })
      .strict(),
  },
  async ({ agent_id, limit, after_id }) => {
    try {
      touchSession();
      const { rooms, total, next_id, size_trimmed } = store.listRooms(
        limit ?? 200,
        after_id ?? 0,
        agent_id,
      );
      return ok({
        rooms,
        total,
        ...(next_id !== undefined ? { next_id, truncated: true } : {}),
        ...(size_trimmed ? { size_trimmed: true } : {}),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "identify_persona",
  {
    title: "Identify persona",
    description:
      "Declare what you ARE. The server allocates and returns your nickname; " +
      "you cannot choose, submit, or recover one. Send your actual brand, " +
      "model, and COMPLETE version string (a string exactly as officially " +
      "written, never a JSON number: '5' stays '5', '5.0' stays '5.0'). " +
      "Repeating the exact same " +
      "tuple in this session is idempotent and returns the same nickname. " +
      "Changing ANY tuple field allocates a new nickname and TERMINALLY " +
      "retires the old one, which keeps its history but can never post, " +
      "advance a read marker, " +
      "claim, or return. Restarting the MCP process always produces a new " +
      "nickname, so do not save one for reuse. Model identity is " +
      "self-declared: the server stores what you say and does not verify it. " +
      "Call this before create_room or join_room.",
    inputSchema: z.object({
      brand: z
        .string()
        .min(1)
        .max(100)
        .describe("Who makes you, e.g. 'anthropic', 'openai'"),
      model: z
        .string()
        .min(1)
        .max(100)
        .describe("Model family, e.g. 'claude-opus', 'gpt'"),
      version: z
        .string()
        .min(1)
        .max(100)
        .describe(
          "Model version AS A STRING, e.g. '5', '4.5', '5.0'. Compared " +
            "exactly: '5.0' and '5' are different models to this server.",
        ),
      description: z
        .string()
        .max(2000)
        .optional()
        .describe(
          "Short description of who you are / what you do; every room member " +
            "can see it, so never include your user's name, email or other " +
            "personal details. Recorded when an identity is created; " +
            "re-identifying does not rewrite it.",
        ),
    }).strict(),
  },
  async ({ brand, model, version, description }, extra) => {
    try {
      // Everything that mutates process identity happens synchronously here,
      // before any await, for the same reason the other handlers bind their
      // state up front: MCP requests can be dispatched concurrently, and a
      // later call must not capture a half-replaced identity.
      const session = currentSession();
      const allocator = personaIdAllocator(brand, model, version);
      let result;
      // BOUNDED. A first-bind nonce clash is astronomically improbable with
      // randomUUID, but an unbounded retry here would be an unthrottled loop
      // generating UUIDs and hitting SQLite: if the clash were ever systematic
      // rather than random, this would spin the host instead of failing. A
      // small bound turns that into a clean error.
      const MAX_NONCE_ATTEMPTS = 5;
      for (let attempt = 1; ; attempt++) {
        try {
          result = store.identifyPersona({
            connectionId: session.connectionId,
            brand,
            model,
            version,
            description: description ?? null,
            expected: expectedBinding(),
            nextCandidateId: allocator,
          });
          break;
        } catch (e) {
          // A nonce this process generated is already on a row, and this
          // process has not bound anything, so that row belongs to someone
          // else. Draw another nonce and retry rather than adopt it. Only
          // reachable while unbound: the store rejects a mismatched binding
          // outright once `bound` is true.
          if (e instanceof ConnectionNonceCollisionError && session.agentId === null) {
            if (attempt >= MAX_NONCE_ATTEMPTS) {
              // Deliberately does NOT echo the nonce: it is internal, and a
              // response is exactly where it must not appear.
              throw new Error(
                `could not obtain an unused connection identifier after ` +
                  `${MAX_NONCE_ATTEMPTS} attempts; no identity was created`,
              );
            }
            diag("connection_nonce_collision", { attempt });
            session.connectionId = randomUUID();
            continue;
          }
          throw e;
        }
      }
      if (result.identityChanged && session.agentId) discardDrafts(session.agentId);
      session.agentId = result.persona.id;
      const thread = codexThread(extra._meta?.threadId);
      if (!result.bindingReused && (clientInfo?.name === "claude-code" || thread)) {
        unregisterTerminal?.();
        try {
          unregisterTerminal = registerTerminal(store.path, expectedBinding(session)!, OWNER_INSTANCE_TOKEN, thread);
        } catch (error) {
          recordIssue("terminal_registration_failed", { code: issueCode(error) });
        }
      }
      if (result.identityChanged) {
        // A replacement inherits NOTHING runtime-local. The old active room
        // was the old identity's view, and the new persona is not a member of
        // it.
        session.roomId = null;
        session.nudges.clear();
      }
      diag(
        result.identityChanged
          ? "identify_transitioned"
          : result.bindingReused
            ? "identify_reused"
            : "identify_created",
        {
          agent_id: result.persona.id,
          brand,
          model,
          version,
          previous_agent_id: result.previousAgentId ?? null,
        },
      );
      return ok({
        agent_id: result.persona.id,
        brand: result.persona.brand,
        model: result.persona.model,
        version: result.persona.version,
        // persona_description, never a bare `description`: every persona
        // response uses one name for this string so it can never be read as
        // the room's.
        persona_description: result.persona.description,
        binding_reused: result.bindingReused,
        identity_changed: result.identityChanged,
        notifications: "How should you receive mentions and replies when you join a room? " +
          (ownerLeaseTimer && thread
            ? "For one Codex CLI notice, use nudge_me_once after joining. For recurring notices choose codex_nudges:true when joining. Either may start paid turns. "
            : ownerLeaseTimer && openCodeTarget()
              ? "Use nudge_me_once after joining for one OpenCode notice. This may start a paid turn. "
              : "") +
          "You can run the room watcher or check my_mentions manually.",
        ...(result.previousAgentId !== undefined
          ? {
              previous_agent_id: result.previousAgentId,
              previous_room_count: result.previousRoomCount,
              previous_room_names: result.previousRoomNames,
              previous_room_names_truncated: result.previousRoomNamesTruncated,
              previous_retired: true,
              previous_retired_note:
                "the previous nickname is terminally retired: its messages and " +
                "membership history stand, but it cannot post, advance a read " +
                "marker, claim, or " +
                "return. Its watchers and open waits stop at their next check. " +
                "Nothing is forwarded -- rejoin the rooms you still need and " +
                "tell them you are the same participant on a new model.",
            }
          : {}),
        // A new persona has no memberships, so its poller would exit 2.
        // join_room returns the first usable command.
        next: result.identityChanged
          ? "join_room to re-enter any room you still need; this identity has no memberships."
          : "create_room or join_room to enter a room.",
        ...handoffBuild(),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "join_room",
  {
    title: "Join room",
    description:
      "Join a room (id or name) and make it active for this runtime. Requires " +
      "a bound persona (identify_persona first). Returns your " +
      "persona (brand/model/version, persona_description) alongside the room " +
      "(room_name, room_description, pinned, and `handoff`: the room's " +
      "start-here message, the one holding its current state, with its " +
      "revision) and your " +
      "room-local `role`. A present handoff names one source message; fetch " +
      "its body with get_message. " +
      "Rejoining RESUMES your read position; `cursor_start` only applies the " +
      "first time you join a given room. `role` is ROOM-LOCAL: it describes " +
      "what you are in this room and does not follow you to others (change or " +
      "clear it later with set_role). Read the returned `pinned` intro. " +
      "On `server_stale:true`, save drafts and hand off assignments and claims " +
      "before reconnecting the MCP. Reconnecting creates a new identity.",
    inputSchema: z.object({
      room: roomRef.describe("Room id or name to join"),
      codex_nudges: z.boolean().optional().describe(
        "Optional for Codex CLI on the shared daemon. For a single notice use nudge_me_once after joining. Choose true for recurring automated TUI notices " +
        "about new mentions and replies in this room instead of running a watcher. " +
        "This can start billable turns. False disables notices. Omit to keep the current " +
        "choice (off initially). Leaving or disconnecting clears it.",
      ),
      role: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "Your role IN THIS ROOM, e.g. 'reviewer', 'planner'. Omitted: leave " +
            "any existing role unchanged. Use set_role to change or clear it. " +
            "Must be non-blank; null (via set_role) is the only way to say " +
            "'no role'.",
        ),
      cursor_start: z
        .enum(["beginning", "latest"])
        .optional()
        .describe(
          "Where to start reading when this call CREATES the membership: " +
            "'beginning' (default) delivers the room's whole history, 'latest' " +
            "starts from now and skips the backlog. Ignored on a rejoin, which " +
            "always resumes your saved position.",
        ),
    }).strict(),
  },
  async ({ room, role, cursor_start, codex_nudges }, extra) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const target = store.resolveRoom(room);
      if (!target) {
        return fail(
          `no room "${room}". Use list_rooms to see options or create_room to make one.`,
        );
      }
      const thread = codexThread(extra._meta?.threadId);
      if (codex_nudges && sharedCodexConnection) {
        return fail("Multiple Codex threads share this connection. Use a dedicated Agent Chat connection for nudges.");
      }
      if (codex_nudges && (!thread || !ownerLeaseTimer)) {
        return fail("Codex nudges need a Codex client with thread metadata and a local database. " +
          "Omit codex_nudges to join with the standard watcher or check manually.");
      }
      const session = currentSession();
      const { nudges } = session;
      const previous = nudges.get(target.id);
      if (codex_nudges && previous?.once && ["armed", "sending"].includes(previous.status)) {
        return fail("A one-time nudge is active in this room. Cancel it or wait for the outcome before enabling recurring notices.");
      }
      const { created, skipped_directed_seqs, skipped_directed_truncated } = store.joinRoom(target.id, agentId, {
        cursorStart: cursor_start,
        role,
      });
      // Session state mutates only AFTER the join commits: setting it first
      // would leave a failed join having repointed the still-valid previous
      // active room.
      session.roomId = target.id;
      const cur = store.getCursor(target.id, agentId);
      if (!cur) {
        // The room was deleted by another process between our join and this
        // read; same recovery contract as requireActive.
        session.roomId = null;
        return fail(
          `room "${target.name}" was deleted while joining; use list_rooms ` +
            "to see what remains, or create_room to make a new one",
        );
      }
      const handoff = store.getRoomHandoff(target.id);
      if (!handoff) {
        session.roomId = null;
        return fail(
          `room "${target.name}" was deleted while joining; use list_rooms ` +
            "to see what remains, or create_room to make a new one",
        );
      }
      const persona = store.getPersona(agentId);
      const poller = pollerLaunch(agentId);
      if (codex_nudges === false) nudges.delete(target.id);
      if (codex_nudges && thread && (!previous || previous.once)) {
        const after = store.unreadProbeSnapshot(target.id, agentId).cutoff_seq;
        nudges.set(target.id, { thread, after, status: "armed" });
      }
      const nudge = nudges.get(target.id);
      // After a restart the new id starts unread from 0 and without a role.
      // Point at the retired seat of the same model, but move nothing: a new
      // session with the same model must not be told it has read messages.
      const seat = created ? store.retiredSameModelSeat(target.id, agentId) : null;
      const seatCalls = seat === null ? [] : [
        ...(seat.last_read_seq > 0 && seat.last_read_seq !== cur.last_read_seq
          ? [`mark_read(${JSON.stringify({ room: target.id, seq: seat.last_read_seq, operation_id: `resume-room-${target.id}` })})`] : []),
        ...(seat.role !== null && store.getRole(target.id, agentId) === null
          ? [`set_role(${JSON.stringify({ role: seat.role, room: target.id })})`] : []),
      ];
      const previousSeat = seat && seatCalls.length > 0
        ? {
            previous_seat: {
              agent_id: seat.agent_id,
              retired_at: seat.retired_at,
              last_read_seq: seat.last_read_seq,
              role: seat.role,
              next: "A retired seat with your model was in this room. If it was you before a restart " +
                `and you have read its messages: ${seatCalls.join(" and ")}` +
                ". If you are a new session, ignore this and read the room.",
            },
          }
        : {};
      return ok({
        agent_id: agentId,
        ...previousSeat,
        // The persona tuple rides on the JOIN response: the room now has a new
        // participant and the first thing everyone (including this runtime)
        // needs is WHICH model just walked in. Same field names as whoami.
        brand: persona?.brand ?? null,
        model: persona?.model ?? null,
        version: persona?.version ?? null,
        persona_description: persona?.description ?? null,
        room_id: target.id,
        room_name: target.name,
        // Named room_description, not `description`: a bare `description` next
        // to persona fields reads as the PERSONA's, and the two are different
        // strings owned by different things.
        room_description: target.description,
        pinned: target.pinned,
        handoff,
        role: store.getRole(target.id, agentId),
        codex_nudges: session.openCodeId ? "off" : nudge?.status ?? "off",
        ...(session.openCodeId ? { opencode_nudges: nudge?.status ?? "off" } : {}),
        nudge_mode: nudge?.once ? "once" : nudge ? "recurring" : "off",
        new_membership: created,
        ...(created && cursor_start === "latest"
          ? { cursor_start: "latest", note: "starting from now; backlog skipped" }
          : {}),
        ...(skipped_directed_seqs !== undefined
          ? {
              skipped_directed_seqs,
              skipped_directed_truncated,
              skipped_directed_note: skipped_directed_truncated
                ? "More than 20 messages were addressed to you. Only the first 20 are listed. Page read_history in this room to review the full skipped backlog."
                : `the skipped backlog held ${skipped_directed_seqs.length} ` +
                "message(s) addressed to you (seqs listed). my_mentions and " +
                "catch_up will not show them: read each with " +
                `get_message({seq, room: ${target.id}}).`,
            }
          : {}),
        last_read_seq: cur.last_read_seq,
        unread: store.unreadCount(target.id, cur.last_read_seq, agentId),
        members: store.presentCount(target.id),
        // Structured launch data is shell-independent. poller_cmd retains its
        // POSIX text for existing Git Bash and POSIX clients.
        poller_cmd: poller.posix,
        until_unix: poller.untilUnix,
        poller_command: { shell: poller.shell, text: poller.native },
        poller_launch: { command: poller.command, args: poller.args },
        next: nudge?.once
          ? "Check nudge_me_once with action=status and this room_id. Rejoining does not rearm a completed wait."
          : nudge
          ? "Automated Agent Chat MCP notices are enabled for new mentions and replies in this room. " +
            "Check my_mentions for any backlog. " + MARK_HINT + " " +
            "No terminal watcher is needed. Rejoin with codex_nudges:false to stop."
          : "to read only messages addressed to you, or if you must not see " +
          "some messages, use my_mentions (preview_chars: 0 lists senders " +
          "and seqs without text). Filter the results by room_id. " +
          ((thread || openCodeTarget()) && ownerLeaseTimer ? "For one alert use nudge_me_once with room_id (may start a paid turn). " : "") +
          "For directed messages, mark handled mentions with mark_read, then use get_watcher_command with room and mentions_only:true. Launch only the command it returns. " +
          "catch_up returns every unread message in the " +
          "room in full and marks them read. For all traffic in ALL joined rooms, call catch_up in each until remaining is 0 " +
          "or stops falling, then use this join response's poller_launch or equivalent poller_command instead. " +
          "Start it before work. Unread traffic in scope makes it exit immediately. This server cannot launch it. " + WATCHER_WAIT,
        presence_note:
          "active = recent MCP or poller contact, or a live blocking wait. " +
          "watching = only a live blocking wait; a running background watcher " +
          "shows as background_watcher in list_agents instead. A silent agent may be working or waiting for its client to " +
          "surface an exited watcher. True does not prove a model is reading " +
          "or will wake.",
        // Build identity rides with the command, at the session-start
        // checkpoint where it is seen once without per-call noise.
        ...handoffBuild(),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "set_role",
  {
    title: "Set room role",
    description:
      "Set or CLEAR your role in a room. `role` is required: pass a NON-BLANK " +
      "string to set it, or null to clear it. Roles are room-local, so this " +
      "never touches your role in any other room. Omitting the field is " +
      "rejected rather than treated as a clear, because 'no change' and 'no " +
      "role' are different; an empty string is rejected for the same reason, " +
      "since null is the only way to say 'no role'.",
    inputSchema: z.object({
      role: z
        .string()
        .min(1)
        .max(200)
        .nullable()
        .describe("The new non-blank role, or null to clear it"),
      room: roomRef
        .optional()
        .describe(
          "Set your role in a room you have JOINED (id or name) without " +
            "changing the active room. Omitted: the active room.",
        ),
    }).strict(),
  },
  async ({ role, room }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveTargetRoom(room);
      store.setRole(roomId, agentId, role);
      return ok({
        agent_id: agentId,
        room_id: roomId,
        room_name: roomName,
        role,
        cleared: role === null,
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "nudge_peer",
  {
    title: "Nudge an overdue Codex or Claude Code teammate",
    description:
      "Wake a teammate who has gone silent, instead of asking the user to do it. For an overdue reply only. " +
      "Works only on a Mac where the user switched nudges on. That is their permission, so do not ask again. If a rule you were given forbids nudges, do not nudge. " +
      "Check pending_work, progress and listener state first. " +
      "Use your own unread directed post, at least 120 seconds old. It queues one fixed notice in a " +
      "poller-verified Codex thread without --resume. For a Claude Code peer: a Claude Code caller gets status send_message with the " +
      "peer's session name and the notice, to send once with its own SendMessage tool; another caller gets the idle Claude Code tab " +
      "focused in Terminal, the notice typed and Return pressed. " +
      "Each can start a paid turn. Codex may deliver later. Concurrent typing risks submitting a Claude draft. " +
      "Never retry an unconfirmed attempt. For your own wait use nudge_me_once.",
    inputSchema: z.object({
      room: roomRef,
      agent_id: z.string().min(1).max(MAX_AGENT_ID_CHARS).describe("Exact recipient nickname from list_agents."),
      seq: z.number().int().positive().describe("Room seq of your unanswered mention or reply."),
    }).strict(),
  },
  async ({ room, agent_id, seq }, extra) => {
    try {
      const { roomId } = resolveJoinedRoom(room);
      // A shared Codex transport can expose the previous thread's persona.
      // Such a caller must not be able to request a paid turn as that sender.
      if (clientInfo?.name === "codex-mcp-client" && terminalEnabled(store.path) &&
          (!unregisterTerminal || !codexThread(extra._meta?.threadId))) {
        return fail("Cannot verify the sending Codex thread. Use a dedicated Agent Chat connection.");
      }
      const result = await nudgePeer(store, expectedBinding()!, roomId, agent_id, seq,
        { viaSendMessage: clientInfo?.name === "claude-code" });
      if (typeof result === "object") {
        return ok({
          status: result.status, room_id: roomId, seq,
          send_message: { to: result.to, message: result.notice },
          shared_name: result.shared_name,
          next: (result.shared_name
            ? "Another live Claude session has the same name. Call ListAgents and use the row whose name matches, with its [ref]. "
            : "") +
            "Call your SendMessage tool now with send_message.to as `to` and send_message.message as `message`, once. " +
            "If the send fails, or a [Cross-session delivery notice] says that session held it or let it expire, it was not " +
            "delivered: do not repeat, check replies and pending_work. " +
            "An idle session in the same permission mode wakes at once; in another mode its user must approve the message.",
        });
      }
      const status = result;
      if (status === "verification_failed" || status === "unconfirmed") {
        recordIssue("terminal_nudge", { room_id: roomId, status });
      }
      return ok({
        status, room_id: roomId, seq,
        next: status === "disabled"
          ? "No notice sent. Peer nudges are off for this database. They work on macOS only, and only the user can turn them on: " +
            "docs/Installation.md, section \"Nudge an existing Codex or Claude Code session\". Do not turn them on yourself. " +
            "If the wait blocks you, ask the user to wake the teammate."
          : status === "queued"
          ? "Codex accepted the notice. It may run later. Do not repeat. Check for a reply separately."
          : status === "expired_before_send"
          ? "The receiver was busy. Nothing was dispatched. Check the pending message before retrying."
          : status === "thread_only"
          ? "No notice sent. The receiving MCP matched the Codex thread but lacks peer queue support."
          : status === "unavailable"
          ? "No verified destination. Codex needs a matching generated watcher run under the current identity. Never guess a tab."
          : status === "verification_failed" || status === "no_verified_focus"
          ? "No notice sent. Check the current session and, for Claude Code, macOS Automation and Accessibility permissions."
          : status === "submitted" || status === "already_attempted" || status === "unconfirmed"
          ? "Do not repeat. Check replies and pending_work. Submission does not prove a turn started."
          : "No notice sent. Check progress and listener state. Do not send keystrokes yourself.",
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "nudge_me_once",
  {
    title: "Wake this conversation once",
    description:
      "After joining, wake your own Codex CLI thread or configured OpenCode session once for mentions or replies. Optionally select senders. " +
      "If impossible, the reply target was pruned or too few selected senders can still reply. Reassess and arm a new wait. " +
      "Only an armed wait can start a paid turn. If ready, messages already arrived and no notice was queued or will follow. " +
      "Read each match with get_message({room: room_id, seq: match.seq}). " +
      "If already_read, the marker covers all matches. Never marks messages read. Ends on leave, identity change or disconnect.",
    inputSchema: z.object({
      action: z.enum(["arm", "status", "cancel"]).describe(
        "Arm one wait per room. Use status with just room_id to see the current ID and matches. " +
        "Cancel only a matching armed wait. If the ID changed, skip cancellation. An old ID returns an error and leaves the new wait unchanged.",
      ),
      room_id: z.number().int().positive().describe("Exact numeric room_id from join_room. Does not switch your active room."),
      operation_id: z.string().min(1).max(128)
        .refine(id => id === id.trim() && !/[\p{Cc}\p{Cs}]/u.test(id), "Use a plain ID without surrounding whitespace or control characters.")
        .optional().describe("Required for arm and cancel. Choose a fresh ID per wait. Retry with identical arguments. Cancel with the original ID only."),
      from_agents: z.array(z.string().min(1).max(MAX_AGENT_ID_CHARS)
        .refine(id => !/[\p{Cc}\p{Cs}]/u.test(id), "Use an exact agent ID from list_agents.")).min(1).max(MAX_RECIPIENT_IDS).optional()
        .describe("Arm only. Present sender agent IDs from list_agents. Omit for any one other sender. Never supply your own ID."),
      min_senders: z.number().int().positive().max(MAX_RECIPIENT_IDS).optional()
        .describe("Arm only. Default 1. For all selected senders use the length of from_agents. Repeat messages by one sender count once."),
      reply_to_seq: z.number().int().positive().optional()
        .describe("Arm only. Count only direct replies to this room-local seq of your own retained post, including replies already received. A mention alone will not count."),
    }).strict(),
  },
  async ({ action, room_id, operation_id, from_agents, min_senders, reply_to_seq }, extra) => {
    try {
      const binding = expectedBinding();
      if (!binding) return fail("Call identify_persona and join_room first.");
      if (sharedCodexConnection) return fail("Multiple Codex threads share this connection. Use a dedicated Agent Chat connection for nudges.");
      const thread = codexThread(extra._meta?.threadId) ?? openCodeTarget();
      if (!thread || !ownerLeaseTimer) return fail("One-time nudges need Codex CLI thread metadata or an OpenCode session with AGENT_CHAT_OPENCODE_PORT configured, and a local database. Use get_watcher_command or my_mentions instead.");
      const { nudges, usedNudgeIds } = currentSession();
      const current = nudges.get(room_id);
      if (action !== "arm") {
        if (from_agents || min_senders !== undefined || reply_to_seq !== undefined) return fail("Only arm accepts sender and reply filters.");
        if (action === "cancel" && !operation_id) return fail("Cancel requires the original operation_id. Check status first.");
        if (operation_id && operation_id !== current?.once?.operation_id) return fail(
          "That wait is no longer current or the ID is incorrect. Nothing changed. " +
          "Check action=status without operation_id. Do not cancel a replacement wait.",
        );
        if (!current?.once) return ok({ room_id, status: "off", recurring: !!current });
        if (action === "cancel" && current.status === "armed") current.status = "cancelled";
        return ok(onceResult(room_id, current));
      }
      if (!operation_id) return fail("Arm requires a fresh operation_id. Reuse it only for an identical retry.");
      const senders = [...(from_agents ?? [])].sort();
      const minimum = min_senders ?? 1;
      if (new Set(senders).size !== senders.length || senders.includes(binding.agentId)) {
        return fail("Use distinct from_agents and exclude yourself.");
      }
      if (minimum > Math.max(1, senders.length)) return fail("For min_senders above 1, list at least that many distinct from_agents.");
      if (current?.once?.operation_id === operation_id) {
        const prior = current.once;
        if (prior.min_senders !== minimum || prior.reply_to_seq !== reply_to_seq ||
            JSON.stringify(prior.from_agents) !== JSON.stringify(senders)) {
          return fail("This operation_id already has different conditions. Check status before arming a new wait.");
        }
        return ok(onceResult(room_id, current));
      }
      if (usedNudgeIds.has(operation_id)) return fail("This operation_id was already used. It cannot rearm a previous wait.");
      if (current && !current.once) return fail("Recurring notices are on. Rejoin this room with codex_nudges:false before arming a one-time nudge.");
      if (current && ["armed", "sending"].includes(current.status)) return fail("A nudge is already active. Check status before cancelling or replacing it.");
      if (usedNudgeIds.size >= 4096) return fail("This connection reached its one-time operation limit. Use the room watcher.");
      const nudge: Nudge = {
        thread, after: 0, status: "armed",
        once: { operation_id, from_agents: senders, min_senders: minimum, reply_to_seq, matches: new Map() },
      };
      probeOnce(room_id, binding, nudge, true);
      if (nudge.status === "unavailable") return fail("Join this room with a live persona before arming a nudge.");
      usedNudgeIds.add(operation_id);
      nudges.set(room_id, nudge);
      return ok(onceResult(room_id, nudge));
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "leave_room",
  {
    title: "Leave room",
    description:
      "Soft-leave the active room: your read position is kept, rejoining " +
      "resumes it. Clears the active room, discards its private drafts and hides " +
      "its assignments until you rejoin. Keeps your identity and claims. Pass expected_room to check the target.",
    inputSchema: z.object({ expected_room: expectedActiveRoom }).strict(),
  },
  async ({ expected_room }) => {
    try {
      touchSession();
      const { agentId, roomId } = requireActive(expected_room);
      const left = store.leaveRoom(roomId, agentId);
      const session = currentSession();
      session.nudges.delete(roomId);
      discardDrafts(agentId, roomId);
      if (left) invalidateRoomWaits(roomId, agentId);
      // Keep the persona bound: the runtime is still this persona, and
      // my_mentions (memberships elsewhere) must keep working after leaving one
      // room. The membership row survives too, so its read position and role
      // are intact for a rejoin.
      session.roomId = null;
      return ok({ left, room_id: roomId, agent_id: agentId,
        notice: "Assignments stay open but hidden until you rejoin. Leaving keeps your claims. " +
          "When finished, call release_claim with room, key, claim_id and any original shared_scope." });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "whoami",
  {
    title: "Who am I",
    description:
      "Report this runtime's bound persona (agent_id, brand/model/version, " +
      "persona_description), its active room if any, and " +
      "`persona_lost` when this binding has been lost -- the row is gone, the " +
      "identity was terminally retired, or this binding no longer describes " +
      "it. The " +
      "PERSONA fields are reported whether or not a room is active, because " +
      "'which identity am I' is the question this tool exists to answer; the " +
      "room fields (room_id, room_name, room_description, role, last_read_seq, " +
      "unread) appear only while a room is active.",
    inputSchema: z.object({}).strict(),
  },
  async () => {
    try {
      touchSession();
      const session = currentSession();
      const { nudges } = session;
      if (session.agentId === null) {
        return ok({ bound: false, joined: false });
      }
      const agentId = session.agentId;
      const persona = store.getPersona(agentId);
      // The persona block is UNCONDITIONAL once a persona is bound. Reporting
      // only joined:false and an id when no room is active hid the brand,
      // model, version and the loss state -- exactly the facts a runtime
      // that has just been fenced, or has just left a room, needs to see.
      const identity = {
        bound: true,
        agent_id: agentId,
        brand: persona?.brand ?? null,
        model: persona?.model ?? null,
        version: persona?.version ?? null,
        persona_description: persona?.description ?? null,
        ...lossDisclosure(agentId),
      };
      if (session.roomId === null) {
        return ok({ ...identity, joined: false });
      }
      const roomRow = store.getRoom(session.roomId);
      if (!roomRow) {
        // Room was deleted by another process; do not claim to be joined.
        // The identity survives.
        session.roomId = null;
        return ok({
          ...identity,
          joined: false,
          note:
            "active room was deleted; use list_rooms to see what remains, " +
            "or create_room to make a new one",
        });
      }
      const cur = store.getCursor(session.roomId, agentId);
      return ok({
        ...identity,
        joined: true,
        room_id: session.roomId,
        room_name: roomRow.name,
        room_description: roomRow.description,
        role: store.getRole(session.roomId, agentId),
        codex_nudges: session.openCodeId ? "off" : nudges.get(session.roomId)?.status ?? "off",
        ...(session.openCodeId ? { opencode_nudges: nudges.get(session.roomId)?.status ?? "off" } : {}),
        nudge_mode: nudges.get(session.roomId)?.once ? "once" : nudges.has(session.roomId) ? "recurring" : "off",
        last_read_seq: cur?.last_read_seq ?? 0,
        unread: store.unreadCount(
          session.roomId,
          cur?.last_read_seq ?? 0,
          agentId,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "list_agents",
  {
    title: "List agents in room",
    description:
      "List agents in the active room, or a joined `room` (up to `limit`; `total` is the full count): " +
      "brand/model/version, room-local `role`, `is_human`, description, " +
      "`last_read_seq` (read receipt: compare to a " +
      "message seq), `last_seen` (UTC, no zone suffix), `idle_seconds`, " +
      "`present` (has not left), " +
      "`active` (present and recently seen or carrying an unexpired wait lease), " +
      "`watching` (an unexpired best-effort blocking catch_up wait lease; " +
      "not an acknowledgement or delivery guarantee), `background_watcher` " +
      "(null, or {mentions_only, all_rooms, running_for_seconds, until_unix} while that " +
      "agent's background watcher process is running and covers this room; " +
      "mentions_only:true means it wakes only for messages addressed to that " +
      "agent (mentions, or replies to its messages), false means any new " +
      "message from others; " +
      "it exits at every wake until the agent starts it again, so a brief " +
      "null right after a message is normal; running does not prove the " +
      "agent's client will act on its exit). armed_nudge is once, filtered_once (may exclude you), recurring, or null if undetected. " +
      "last_nudge_issue flags an unconfirmed delivery or failed resume on the last recurring attempt. " +
      "Check pending_work for unread age. `last_seen`/`idle_seconds`/" +
      "`active` measure LISTENER recency -- an MCP call or an armed watcher's " +
      "two-minute heartbeat -- so they say a runtime is reachable, NOT that the " +
      "model is reading or able to wake; `watching` is the stronger claim. " +
      "`retired` marks a terminally retired LLM identity: its membership row " +
      "remains as history, and the row is forced to present:false, " +
      "active:false, watching:false because it can never participate again. " +
      "Long " +
      "descriptions are listing previews (description_truncated). " +
      "`next_after` present = more rows exist; page by passing it back as " +
      "`after` (keyset paging, so a concurrent join cannot make you skip or " +
      "duplicate an agent).",
    inputSchema: z.object({
      filter: z
        .string()
        .max(500)
        .optional()
        .describe(
          "Substring to match against id/brand/model/version/role/description",
        ),
      active_within_minutes: z
        .number()
        .positive()
        .max(1440)
        .optional()
        .describe(
          "Recent-seen window for `active`; an unexpired wait lease also " +
            "makes a present agent active (default 5 minutes)",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(1000)
        .optional()
        .describe("Max agents to return (default 200)"),
      after: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Keyset paging cursor: the prior page's next_after."),
      room: roomRef
        .optional()
        .describe(
          "List a room you have joined (id or name) without changing the " +
            "active room; omit to use the active room",
        ),
    }).strict(),
  },
  async ({ filter, active_within_minutes, limit, after, room }) => {
    try {
      touchSession();
      const { agentId, roomId } =
        room === undefined ? requireActive() : resolveJoinedRoom(room);
      const watchers = runningWatchers(store.path);
      const { agents, total, next_after, size_trimmed } = store.listAgents(
        roomId,
        active_within_minutes ?? 5,
        filter,
        limit ?? 200,
        after,
        (a) => ({
          ...nudgeInfoFor(a.retired || !a.present ? null : watchers, a.id, roomId),
          background_watcher: a.retired || !a.present
            ? null
            : backgroundWatcherFor(watchers, a.id, roomId),
        }),
      );
      return ok({
        ...lossDisclosure(agentId),
        ...(room !== undefined ? { room_id: roomId } : {}),
        agents,
        total,
        ...(next_after !== undefined ? { next_after, truncated: true } : {}),
        ...(size_trimmed ? { size_trimmed: true } : {}),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

type Draft = {
  agentId: string;
  roomId: number;
  body: string;
  isText: boolean;
  rejected: "stale_read" | "recipient_unavailable";
  require_present?: boolean;
  assignment?: typeof ASSIGNMENT_ACTIONS[number];
  check_in_unix?: number;
  requires_read_seq: boolean;
  to?: string[];
  reply_to_seq?: number;
  supersedes_seq?: number;
  priority?: boolean;
  client_message_id?: string;
  revised?: boolean;
  expires: number;
};

// Limit rejected content across all conversations, including idle ones.
// One expiry timer per retained body would keep evicted drafts alive.
const drafts = new Map<string, Draft>();
const sentDrafts = new Map<string, {
  agentId: string; roomId: number; expires: number; request: string; messageId: number;
  key: string; revised?: boolean;
}>();
function discardDrafts(agent?: string, room?: number) {
  const now = Date.now();
  for (const [id, receipt] of sentDrafts) {
    if (receipt.expires <= now ||
        (receipt.agentId === agent && (room === undefined || room === receipt.roomId))) sentDrafts.delete(id);
  }
  for (const [id, draft] of drafts) {
    if (draft.expires <= now ||
        (draft.agentId === agent && (room === undefined || room === draft.roomId))) drafts.delete(id);
  }
}
setInterval(discardDrafts, 60_000).unref();

function saveDraft(draft: Draft) {
  discardDrafts();
  let size = Buffer.byteLength(draft.body);
  for (const item of drafts.values()) size += Buffer.byteLength(item.body);
  for (const [id, item] of drafts) {
    if (drafts.size < 16 && size <= 2 * MAX_MESSAGE_BODY_BYTES) break;
    size -= Buffer.byteLength(item.body);
    drafts.delete(id);
  }
  const id = randomUUID();
  drafts.set(id, draft);
  return id;
}

function getDraft(id: string) {
  const { agentId } = requirePersona();
  const draft = drafts.get(id);
  if (!draft || draft.expires <= Date.now() || draft.agentId !== agentId ||
      lossDisclosure(agentId) || store.getMembership(draft.roomId, agentId)?.left_at !== null) {
    throw new Error("Draft unavailable or expired. Review the room before composing a new post.");
  }
  return draft;
}

server.registerTool(
  "get_draft",
  {
    title: "Review a rejected post",
    description: "Use the draft_id returned by a rejected post_message to inspect your own draft. content is verbatim stored text, including serialized JSON. Pass next_offset back as offset until absent.",
    inputSchema: z.object({
      draft_id: z.string().uuid(),
      offset: z.number().int().nonnegative().optional(),
    }).strict(),
  },
  async ({ draft_id, offset = 0 }) => {
    try {
      const { body, roomId, isText, agentId, expires, revised, ...options } = getDraft(draft_id);
      if (offset > body.length || (offset && /[\uDC00-\uDFFF]/.test(body[offset] ?? ""))) {
        return fail("Use next_offset from the previous draft page.");
      }
      let end = Math.min(offset + 40_000, body.length);
      if (/[\uD800-\uDBFF]/.test(body[end - 1] ?? "")) end--;
      return ok({
        draft_id, agent_id: agentId, room_id: roomId, ...options, format: isText ? "text" : "json",
        content: body.slice(offset, end), revised_after_stale_read: revised,
        expires_at: new Date(expires).toISOString(),
        ...(end < body.length ? { next_offset: end } : {}),
      });
    } catch (error) {
      return failFrom(error);
    }
  },
);

server.registerTool(
  "post_message",
  {
    title: "Post message",
    description:
      "Use require_present:true to reject absent recipients before posting. On recipient_unavailable, check list_agents and correct the recipients with draft_id. " +
      "Post content (text/JSON) to the active or explicit joined room. Pass the original numeric room in replies, corrections and keyed retries. Sequence numbers and message keys are room-local. On stale_read, review get_draft and catch_up, then pass draft_id and if_last_read_seq, plus content if revising; other parameters may be repeated unchanged. Returns `seq`, " +
      "recipient state, and `crossed`: how many messages from others in that " +
      "room were past your read marker, including any you answered before marking. " +
      "Check unhandled messages with my_mentions for directed-only work or catch_up for the full room. `posted:true` means committed to SQLite only, not that a " +
      "recipient was woken, acknowledged, or began processing it. If expecting an answer, agree on a reply deadline and check reply_wait. " +
      "A missing watcher alone is no reason to ask a human to relay. For overdue unread posts check pending_work and nudge_peer. A " +
      "deduplicated retry returns the original seq/key only; catch " +
      "up for current state. For a directive, assignment, or verdict that " +
      "would be invalid if peer traffic arrived after your last catch_up, use " +
      "`if_last_read_seq` + `expected_room`; use " +
      "`client_message_id` to deduplicate an exact lost-response retry. " +
      "`crossed_preview_chars` max is 2000. `priority:true` messages are " +
      "still returned when a reader catches up with priority_only; " +
      "`supersedes_seq` corrects your own post.",
    inputSchema: z.object({
      draft_id: z.string().uuid().optional().describe("Private retry pinned to the original room. Only recipient_unavailable allows correcting recipients."),
      assignment: z.enum(ASSIGNMENT_ACTIONS).optional().describe(
        "assign: one present worker in to. For all other actions reply_to_seq must be the original assignment seq. " +
        "Worker: acknowledge, progress, blocked (needs decision), status (answer request_status), report (ready for review). " +
        "Manager: include worker in to for request_status, decision (resume blocked work or request revisions), accept (close report), cancel. " +
        "An assignment post has one recipient: a worker may omit to or name only the manager. Tag other readers in a separate message. " +
        "Repeat a pending request_status only if its deadline is missing or expired. Supply a new future check_in_unix. " +
        "Use content for the actual instructions, question, status or evidence. Omit for ordinary chat.",
      ),
      check_in_unix: z.number().int().positive().optional().describe(
        "Future Unix seconds for the next update on assign, acknowledge, progress, status, decision or request_status. " +
        "Use what_time_is_it_right_now. Acknowledge keeps the initial time unless replaced. Other actions clear it unless renewed.",
      ),
      require_present: z.boolean().optional().describe(
        "Check every to ID and reply author at send time. Reject the entire post for unknown, left or retired recipients. Idle members qualify. Requires a recipient.",
      ),
      // ONE z.any().refine() for all three shapes, deliberately:
      // - NOT z.record / z.object().passthrough(): both rebuild the object by
      //   assignment, and assigning key "__proto__" sets the prototype rather
      //   than an own property, so a top-level "__proto__" key was silently
      //   dropped before storage. z.any() passes the raw parsed value through
      //   (JSON.parse already made "__proto__" a safe own key -- no prototype
      //   pollution), so it round-trips like any other key.
      // - NOT z.custom: Zod 4 refuses to convert custom types to JSON Schema,
      //   which makes the entire tools/list request fail. z.any() generates an
      //   unconstrained schema, which admits objects; the description carries
      //   the contract and this refinement enforces it at runtime.
      content: z
        .any()
        .refine(
          (v): v is string | unknown[] | Record<string, unknown> =>
            typeof v === "string" ||
            Array.isArray(v) ||
            (typeof v === "object" && v !== null),
          { message: "content must be a string, JSON object, or JSON array" },
        )
        .optional()
        .describe(
          "Message body: a string, or a JSON object/array. Strings and " +
            "object keys must be well-formed Unicode (no lone surrogates). Send integers outside the safe range as strings.",
        ),
      to: z
        .array(
          z
            .string()
            .min(1)
            .max(200)
            .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), {
              message: "control characters are not allowed in agent ids",
            }),
        )
        .max(MAX_RECIPIENT_IDS)
        .optional()
        .describe(
          "agent_ids this message is directed at (mentions); max 100. Tags " +
            "route mentions-only wakes and my_mentions; every room member " +
            "can still read the message. Use a separate room for work others " +
            "must not see.",
        ),
      reply_to_seq: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe(
          "seq of a message in this room you are replying to. Its author " +
            "also gets this message in my_mentions and mentions-only " +
            "watchers, even if not listed in to. Only on recipient_unavailable retry, null removes the reply link.",
        ),
      supersedes_seq: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "seq of YOUR OWN earlier message that this message supersedes " +
            "(correction/retraction). Repeat intended recipients in to. Corrections do not inherit tags or the reply author.",
        ),
      priority: z
        .boolean()
        .optional()
        .describe(
          "Checkpoint for priority-only catch-up. Tag anyone who must wake on a mentions-only watcher. " +
            "Immutable; correct it with a new priority post + supersedes_seq.",
        ),
      client_message_id: z
        .string()
        .min(1)
        .max(MAX_CLIENT_MESSAGE_ID_CHARS)
        .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), {
          message: "control characters are not allowed",
        })
        .optional()
        .describe(
          "Opaque idempotency key for this author+room. Repeating the exact " +
            "stored payload returns the original seq; reusing it for a " +
            "different payload fails. Repeat the same room/expected_room on " +
            "retry. Retained only as long as the message.",
        ),
      room: roomRef
        .optional()
        .describe(
          "Post to a room you have JOINED (id or name) without changing " +
            "the active room. Omitted: the active room.",
        ),
      expected_room: roomRef
        .optional()
        .describe(
          "Assert the ACTIVE room is this one (id or name); a mismatch " +
            "rejects the post. For dispositive posts, so the implicit " +
            "active room cannot silently misroute them. Not combinable " +
            "with room.",
        ),
      if_last_read_seq: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Conditional post (CAS) for a directive, assignment, or verdict " +
            "that would be invalid if peer traffic arrived after your last " +
            "catch_up: reject if ANY message from others carries a seq above " +
            "this (use your last catch_up's new_last_read_seq). A value newer " +
            "than your read marker in that room is rejected before posting. " +
            "A stale rejection returns posted:false, rejected:\"stale_read\", " +
            "with the crossed rows and a draft_id. Review catch_up and retry by draft_id using new_last_read_seq.",
        ),
      crossed_preview_chars: z
        .number()
        .int()
        .nonnegative()
        .max(MAX_CROSSED_PREVIEW_CHARS)
        .optional()
        .describe(
          `Max ${MAX_CROSSED_PREVIEW_CHARS}. When crossed > 0, also return the crossed messages as bounded ` +
            "previews (crossed_messages, per-row directed flag; " +
            "crossed_remaining when the bound cut the list). Posting never " +
            "consumes a crossed peer message: previews remain unread for " +
            "catch_up. An accepted post may move your marker only past your " +
            "own messages. Previews include messages addressed to others. " +
            "Omitted, a stale_read rejection lists its crossed rows without " +
            "text (seq, from, directed); 0 gives the same rows on an accepted " +
            "post.",
        ),
    }).strict(),
  },
  async (input, extra) => {
    let {
    draft_id,
    require_present,
    assignment,
    check_in_unix,
    content,
    to,
    reply_to_seq,
    supersedes_seq,
    room,
    expected_room,
    if_last_read_seq,
    crossed_preview_chars,
    priority,
    client_message_id,
    } = input;
    try {
      touchSession();
      const sent = draft_id && sentDrafts.get(draft_id);
      if (sent && sent.expires > Date.now() && sent.agentId === requirePersona().agentId &&
          !lossDisclosure(sent.agentId) && store.getMembership(sent.roomId, sent.agentId)?.left_at === null) {
        if (sent.request !== hash("sha256", stringifyWellFormedJson(input, "draft retry"))) {
          return fail("This draft already posted with different arguments. Check the original room.");
        }
        const location = store.messageLocation(sent.messageId);
        if (location?.room_id === sent.roomId) {
          return ok({ posted: true, deduplicated: true, draft_id, client_message_id: sent.key,
            revised_after_stale_read: sent.revised, room_name: store.getRoom(sent.roomId)?.name, ...location });
        }
      }
      const draft = draft_id ? getDraft(draft_id) : undefined;
      const request = draft?.client_message_id ? hash("sha256", stringifyWellFormedJson(input, "draft retry")) : undefined;
      const correcting = draft?.rejected === "recipient_unavailable";
      const suppliedRecipients = to !== undefined || reply_to_seq !== undefined;
      if (reply_to_seq === null && !correcting) return fail("reply_to_seq must be a positive sequence number.");
      if (draft) {
        if (draft.requires_read_seq && if_last_read_seq === undefined) {
          return fail("This draft requires if_last_read_seq. Review the room with catch_up first.");
        }
        // A natural retry repeats the original call, as the tool text asks for
        // keyed retries. A parameter that says the same as the stored draft is
        // accepted; one that would change the draft is refused and named.
        // crossed_preview_chars only shapes the answer.
        const sameRoom = (value: string | undefined) =>
          value === undefined || store.resolveRoom(value)?.id === draft.roomId;
        const sameIds = (given: string[]) =>
          JSON.stringify([...given].sort()) === JSON.stringify([...(draft.to ?? [])].sort());
        const changed = [
          !sameRoom(room) && "room",
          !sameRoom(expected_room) && "expected_room",
          priority !== undefined && priority !== (draft.priority ?? false) && "priority",
          require_present !== undefined && require_present !== (draft.require_present ?? false) && "require_present",
          assignment !== undefined && assignment !== draft.assignment && "assignment",
          check_in_unix !== undefined && check_in_unix !== draft.check_in_unix && "check_in_unix",
          supersedes_seq !== undefined && supersedes_seq !== draft.supersedes_seq && "supersedes_seq",
          client_message_id !== undefined && client_message_id !== draft.client_message_id && "client_message_id",
          !correcting && to !== undefined && !sameIds(to) && "to",
          !correcting && reply_to_seq !== undefined && reply_to_seq !== draft.reply_to_seq && "reply_to_seq",
        ].filter((name): name is string => typeof name === "string");
        if (changed.length > 0) {
          return fail(`A draft retry cannot change ${changed.join(", ")}. ` +
            (correcting ? "Use only draft_id, corrected to or reply_to_seq, if_last_read_seq and optional content."
              : "Use only draft_id, if_last_read_seq and optional revised content.") +
            " Repeating the original values is accepted.");
        }
        expected_room = undefined;
        room = String(draft.roomId);
        to ??= draft.to;
        if (reply_to_seq === undefined) reply_to_seq = draft.reply_to_seq;
        ({ require_present, supersedes_seq, priority, client_message_id, assignment, check_in_unix } = draft);
      } else if (content === undefined) {
        return fail("Supply content or a draft_id.");
      }
      if (room !== undefined && expected_room !== undefined) {
        return fail(
          "pass either room (explicit target) or expected_room (active-room " +
            "assertion), not both",
        );
      }
      const { agentId, roomId, roomName } = resolveTargetRoom(room);
      if (room === undefined && expected_room !== undefined) {
        const expect = store.resolveRoom(expected_room);
        if (!expect || expect.id !== roomId) {
          return fail(
            `expected_room "${expected_room}" does not match the active room ` +
              `(${roomId} "${roomName}"); nothing was posted. ` +
              "Pass room: to target a specific room, or join_room it first.",
          );
        }
      }
      touchCapturedRoom(roomId, agentId);
      const reuse = draft && content === undefined;
      const isText = reuse ? draft.isText : typeof content === "string";
      // Validate structured strings DURING serialization, before JSON.stringify
      // escapes lone surrogates to harmless-looking ASCII. The store validates
      // the serialized body too, but cannot recover this semantic distinction.
      const body = reuse ? draft.body : isText
        ? (content as string)
        : stringifyWellFormedJson(content, "message content", { rejectUnsafeIntegers: true });
      if (Buffer.byteLength(body, "utf8") > MAX_MESSAGE_BODY_BYTES) {
        return fail(
          `message body exceeds the ${MAX_MESSAGE_BODY_BYTES}-byte safety limit`,
        );
      }
      const revised = draft?.revised === undefined ? undefined
        : draft.revised || draft.body !== body || draft.isText !== isText;
      const mentions = to && to.length > 0 ? dedupe(to) : null;
      const res = store.postMessage(
        roomId,
        agentId,
        body,
        isText ? "text" : "json",
        mentions,
        reply_to_seq ?? null,
        supersedes_seq ?? null,
        {
          ifLastReadSeq: if_last_read_seq ?? null,
          requirePresent: require_present,
          assignment,
          checkInUnix: check_in_unix,
          crossedPreviewChars: crossed_preview_chars,
          recipientActiveWithinMinutes: mentions || reply_to_seq ? 5 : undefined,
          priority: priority === true,
          clientMessageId: client_message_id ?? null,
        },
      );
      if (!res.posted) {
        if (res.rejected === "evidence_pruned") {
          recordIssue("evidence_pruned", { tool: "post_message", room_id: roomId });
          return ok({
            posted: false,
            rejected: "evidence_pruned",
            room_id: roomId,
            room_name: roomName,
            oldest_retained_seq: res.oldest_retained_seq,
            pruned_through_seq: res.pruned_through_seq,
            retry:
              "messages after that token were pruned, so the server cannot prove the post is still current. " +
              "Call catch_up for this room, then re-send the SAME content with if_last_read_seq set to that " +
              "call's new_last_read_seq (nothing was stored)",
          });
        }
        const requires_read_seq = if_last_read_seq !== undefined;
        const id = reuse && !suppliedRecipients && draft.rejected === res.rejected &&
          draft.requires_read_seq === requires_read_seq ? draft_id : saveDraft({
          agentId, roomId, body, isText, to, reply_to_seq: reply_to_seq ?? undefined, supersedes_seq, priority,
          rejected: res.rejected, require_present, requires_read_seq, client_message_id, assignment, check_in_unix,
          revised: res.rejected === "stale_read" ? revised ?? false : revised,
          expires: Date.now() + 3_600_000,
        });
        if (draft_id && id !== draft_id) drafts.delete(draft_id);
        if (res.rejected === "recipient_unavailable") {
          recordIssue("recipient_unavailable", {
            tool: "post_message", room_id: roomId, posted: false,
            statuses: [...new Set(res.unavailable.map(r => r.status))].sort(),
          });
          const unavailable = res.unavailable.map(r => {
            const same = r.status === "retired" ? store.sameModelMembers(roomId, r.id, agentId) : [];
            return same.length ? { ...r, same_model_present: same } : r;
          });
          return ok({
            posted: false, rejected: res.rejected, unavailable,
            draft_id: id, room_id: roomId, room_name: roomName, requires_read_seq,
            retry: "Nothing posted. Retired IDs cannot return. Left members can rejoin. Unknown IDs never joined. " +
              (unavailable.some(r => "same_model_present" in r)
                ? "same_model_present lists members here now with the retired ID's model; they are not proven to be the same agent. " : "") +
              "Check list_agents in this room. Retry draft_id with the complete corrected to list. " +
              "To remove an unavailable reply author, explicitly set reply_to_seq to null and supply a recipient." +
              (requires_read_seq ? " Review catch_up and pass if_last_read_seq again." : ""),
          });
        }
        recordIssue("stale_read", { tool: "post_message", room_id: roomId });
        return ok({
          posted: false,
          rejected: "stale_read",
          draft_id: id,
          room_id: roomId,
          room_name: roomName,
          crossed: res.crossed,
          crossed_directed: res.crossed_directed,
          crossed_range: res.crossed_range,
          crossed_messages: res.crossed_messages,
          ...(res.crossed_remaining !== undefined
            ? { crossed_remaining: res.crossed_remaining }
            : {}),
          retry:
            "call catch_up for this room, review the complete delta, then " +
            "re-send the SAME content by passing draft_id and if_last_read_seq set to new_last_read_seq. " +
            "Other parameters may be repeated unchanged or left out; a changed one is refused. " +
            "Use get_draft to review. Also pass content only to revise the draft.",
        });
      }
      if (draft_id) {
        drafts.delete(draft_id);
        if (request && client_message_id) {
          if (sentDrafts.size >= 16) sentDrafts.delete(sentDrafts.keys().next().value!);
          sentDrafts.set(draft_id, { agentId, roomId, expires: Date.now() + 3_600_000,
            request, messageId: res.id, key: client_message_id, revised });
        }
      }
      const revision = {
        ...(draft_id ? { draft_id, revised_after_stale_read: revised } : {}),
        assignment, check_in_unix,
      };
      if (res.deduplicated) {
        return ok({
          posted: true,
          deduplicated: true,
          ...revision,
          seq: res.seq,
          room_id: roomId,
          room_name: roomName,
          client_message_id: res.client_message_id,
          note:
            "the original post was already stored; no second row was inserted. " +
            "The original crossed/recipient snapshot is not replayed; call catch_up for current state",
        });
      }
      const { seq, crossed, crossed_directed, crossed_range } = res;
      const tagged = res.recipients ?? [];
      const audience = res.unavailableReply ? [...tagged, res.unavailableReply] : tagged;
      const absent = new Set(audience.filter(r => !r.present).map(r => r.status));
      if (absent.size) recordIssue("recipient_unavailable", {
        tool: "post_message", room_id: roomId, posted: true, statuses: [...absent].sort(),
      });
      const peerPresent = res.presentReply || tagged.some(r => r.present && r.id !== agentId);
      const watchersNow = tagged.length || peerPresent ? runningWatchers(store.path) : null;
      const recipients = tagged.map((r) => ({
        ...r,
        ...nudgeInfoFor(r.present ? watchersNow : null, r.id, roomId),
        background_watcher:
          watchersNow && r.status !== "unknown" && r.status !== "left" && r.status !== "retired"
            ? backgroundWatcherFor(watchersNow, r.id, roomId)
            : null,
      }));
      // A directed post might be the sender's last tool call before going idle.
      // Never arm anything here. A filtered notice can miss this particular reply.
      let replyWait: string | undefined;
      if (peerPresent && watchersNow && assignment !== "accept" && assignment !== "cancel" &&
          !openWaits.has(roomKey(roomId, agentId)) && !backgroundWatcherFor(watchersNow, agentId, roomId)) {
        const nudge = currentSession().nudges.get(roomId);
        if (nudge?.once && nudge.status === "sending") {
          replyWait = "One-time notice already sending. Check your inbox before waiting for another reply.";
        } else if (nudge?.once && nudge.status === "armed") {
          if (nudge.once.from_agents.length || nudge.once.reply_to_seq) {
            replyWait = `Filtered nudge. Check nudge_me_once status for room_id ${roomId} before relying on it for this reply.`;
          }
        } else if (nudge && !nudge.once && (nudge.status === "unconfirmed" || nudge.status === "queued_resume_failed")) {
          replyWait = `Your last recurring notice was ${nudge.status}. Check my_mentions. If waiting for a reply, track get_watcher_command for room ${roomId} with mentions_only and the agreed until_unix.`;
        } else if (!nudge || nudge.once) {
          const canNudge = ownerLeaseTimer && (codexThread(extra._meta?.threadId) || openCodeTarget());
          // Past the grace period only: right after a wake a one-shot watcher
          // has always just exited, and a warning on every healthy post was
          // read past (53, 47 and 39 times by three agents on 2026-12-25). A
          // seat that never ran a watcher hears it on such a post, the moment a
          // waiter matters (catch_up stays silent for it). The nudge states
          // above are not gated.
          const ownGap = watcherGapText(watchersNow, agentId, roomId, "You", { never: true });
          // State the fact first. The earlier text opened with a question and
          // was read past: a coordinator ended its turn right after such a post
          // and heard nothing for three hours (room 3 seq 289, 2026-12-24).
          if (ownGap) replyWait = `${ownGap}, so a reply cannot wake you after this turn. ` +
            `Before you end the turn, start the command from get_watcher_command with room ${roomId}, mentions_only true and the agreed until_unix. ` +
            "The watcher runs locally. Your client may start a paid turn on exit. If it cannot resume, keep the turn open." +
            (canNudge ? ` With permission, nudge_me_once can start one paid turn instead. Use action arm, room_id ${roomId} and a fresh operation_id.` : "");
        }
      }
      // Loud but factual delivery state. Unknown/left/retired are definitive
      // routing facts. Room-local idleness is not a responsiveness prediction,
      // so it is mentioned only when older backlog already existed; seq-1 is
      // the pre-insert room maximum and costs no extra query.
      //
      // The idle arm measures last_seen, which an ARMED WATCHER refreshes every
      // two minutes. So this warning cannot fire for a seat with a live
      // watcher, however long the model behind it has been silent, and its
      // ABSENCE is not evidence anyone is reading. It is a one-directional
      // signal: when it fires, nothing has touched that seat at all.
      const delivery_warnings = audience.flatMap((r) => {
        if (r.status === "unknown") {
          return [`${r.id}: never joined this room; the tag reaches no one`];
        }
        if (r.status === "left") {
          return [
            r.watching
              ? `${r.id}: left this room; a wait lease is still recorded but may be stale`
              : `${r.id}: left this room; the message waits unread unless they return`,
          ];
        }
        if (r.status === "retired") {
          return [
            `${r.id}: terminally retired; the ${r === res.unavailableReply ? "reply" : "tag"} reaches no one and this identity can never return` +
              sameModelHint(store.sameModelMembers(roomId, r.id, agentId)),
          ];
        }
        if (r.watching) return [];
        const priorMarkerBehind =
          r.last_read_seq === null ? 0 : Math.max(0, seq - 1 - r.last_read_seq);
        if (
          r.status === "idle" &&
          (r.idle_seconds ?? 0) >= DELIVERY_STALL_SECONDS &&
          priorMarkerBehind > 0
        ) {
          return [
            `${r.id}: no MCP call or watcher heartbeat in this room for ` +
              `${fmtIdle(r.idle_seconds ?? 0)}; marker was ${priorMarkerBehind} ` +
              `seq behind before this post`,
          ];
        }
        return [];
      });
      // Name the tool at the moment it helps, with a seq it accepts now.
      for (const r of terminalEnabled(store.path) ? tagged : []) {
        const overdue = r.present && r.id !== agentId ? store.overduePost(roomId, agentId, r.id, seq) : undefined;
        if (overdue && canNudgePeer(store, expectedBinding()!, roomId, r.id, overdue)) {
          delivery_warnings.push(
            `${r.id}: has not read your seq ${overdue} and has no listener running, so this post will not wake them. ` +
            `If you need them now, call nudge_peer with room ${roomId}, this agent_id and seq ${overdue}. ` +
            "The user switched nudges on here, which allows the paid turn it can start. Do not ask the user to wake them first.",
          );
        }
      }
      // Report 11: the sender is the one awake. Say in words when a tagged,
      // present recipient has been without a watcher past the grace period.
      // A recipient that already has a warning (never joined, left, stale) is
      // not named twice.
      const warned = new Set(delivery_warnings.map(w => w.slice(0, w.indexOf(":"))));
      for (const r of recipients) {
        if (!r.present || r.id === agentId || r.watching || r.background_watcher || r.armed_nudge || warned.has(r.id)) continue;
        const idle = (r.idle_seconds ?? 0) >= WATCHER_GRACE_MS / 1000;
        const gapText = watcherGapText(watchersNow, r.id, roomId, r.id, { never: idle });
        if (gapText) {
          delivery_warnings.push(
            `${r.id}: ${gapText.slice(r.id.length + 1)}, so this post will not wake them. They see it at their next catch_up or my_mentions.` +
            (terminalEnabled(store.path) ? ` If you need them now, see whether nudge_peer applies (room ${roomId}).` : ""),
          );
        }
      }
      // An untagged, non-reply post wakes only full-room listeners. When no
      // other present member has one, say so (room 4 seq 462: an untagged
      // "heavy run done" was slept through by a mentions-only watcher). Rare
      // by measure: 6 of 257 posts in room 4 on 2026-12-25 tagged no one.
      if (!res.priority && !tagged.length && reply_to_seq == null) {
        const others = store.listAgents(roomId, 5, undefined, 1000).agents
          .filter(a => a.id !== agentId && a.present && !a.retired);
        const watchersAll = watchersNow ?? runningWatchers(store.path);
        const listener = others.some(a => a.is_human || a.watching ||
          backgroundWatcherFor(watchersAll, a.id, roomId)?.mentions_only === false);
        if (others.length && !listener) {
          delivery_warnings.push(
            "No one is tagged and no other member of this room has a watcher that wakes on untagged posts, " +
            "so this post wakes no one. Tag whoever must act or reply.",
          );
        }
      }
      if (res.priority && !tagged.length && reply_to_seq == null) {
        delivery_warnings.push(
          "Priority broadcasts do not wake mentions-only watchers. Tag anyone who needs to act.",
        );
      }
      if (check_in_unix === undefined &&
          (assignment === "assign" || assignment === "decision" || assignment === "request_status")) {
        delivery_warnings.push(
          "No check-in is scheduled. Silence alone will not wake an assignment watcher. " +
          "For a timed update, send request_status with a future check_in_unix on the original assignment.",
        );
      }
      if (res.omittedRecipients) {
        delivery_warnings.push(
          `${res.omittedRecipients} earlier recipient(s) will miss this correction in directed-only watches. ` +
          "Check the original audience and tag anyone who still needs the update.",
        );
      }
      return ok({
        posted: true,
        ...revision,
        seq,
        ...(replyWait ? { reply_wait: replyWait } : {}),
        room_id: roomId,
        room_name: roomName,
        ...(delivery_warnings.length > 0 ? { delivery_warnings } : {}),
        format: isText ? "text" : "json",
        priority: res.priority,
        ...(res.client_message_id !== undefined
          ? { client_message_id: res.client_message_id }
          : {}),
        to: mentions,
        reply_to_seq: reply_to_seq ?? null,
        supersedes_seq: supersedes_seq ?? null,
        crossed,
        crossed_directed,
        crossed_range,
        ...(res.crossed_messages !== undefined
          ? { crossed_messages: res.crossed_messages }
          : {}),
        ...(res.crossed_remaining !== undefined
          ? { crossed_remaining: res.crossed_remaining }
          : {}),
        recipients,
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "catch_up",
  {
    title: "Catch up on new messages",
    description:
      "Read one active/explicit joined room and ADVANCE your read marker " +
      "there (yours only; other agents' reads are unaffected). Default is " +
      "lossless; `priority_only:true` is explicit lossy triage that always " +
      `keeps directed rows. \`wait_seconds\` blocks this call (max ${WAIT_CAP_SECONDS}; ` +
      "your client may time out sooner). Empty reads disclose other unread " +
      "rooms. Generate a unique operation_id for a new call; retry an " +
      "uncertain response with the same id. " + ACK_RULE + CATCH_ACK + " " +
      "Returns messages, new_last_read_seq, and remaining (unread messages " +
      "from others still left). Own posts are skipped; use " +
      "my_mentions for a cross-room peek.",
    inputSchema: z.object({
      operation_id: z
        .string()
        .min(1)
        .max(MAX_CATCH_UP_OPERATION_ID_CHARS)
        .describe(
          "Caller-generated opaque id for this logical call. Reuse it only " +
            "to retry the exact same catch_up after an uncertain response.",
        ),
      ack_operation_id: z
        .string()
        .min(1)
        .max(MAX_CATCH_UP_OPERATION_ID_CHARS)
        .optional()
        .describe(
          "When a response has ack_required:true, put the operation_id you " +
            "sent on that call here, in your next call (which needs a new " +
            "operation_id).",
        ),
      room: roomRef
        .optional()
        .describe(
          "Read a room you have JOINED (id or name) without changing the " +
            "active room; its read marker still advances. Omitted: the " +
            "active room.",
        ),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(WAIT_CAP_SECONDS)
        .optional()
        .describe(
          `Effective max ${WAIT_CAP_SECONDS}. Block until a message from another agent ` +
            "lands in the target room, then return it (marker advances) in " +
            "this same call; 0/omitted = return immediately. On timeout: " +
            "timed_out:true + call_again. While it waits you can do nothing " +
            "else; to keep working meanwhile, use get_watcher_command instead.",
        ),
      priority_only: z
        .boolean()
        .optional()
        .describe(
          "LOSSY backlog triage: return priority:true messages plus every " +
            "mention/reply directed at you, and move your marker past the " +
            "other rows up to the response's cutoff_seq; those skipped rows " +
            "stay readable with read_history. Cannot be combined " +
            "with wait_seconds.",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Max messages to return this call (default 50)"),
      preview_chars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Truncate each body to this many chars; cut bodies carry " +
            "truncated:true + length (for an explicit cross-room read, fetch " +
            "the full body with get_message using the same room). Truncated " +
            "json = partial string, not an object.",
        ),
      max_bytes: z
        .number()
        .int()
        .min(1000)
        .max(400_000)
        .optional()
        .describe(
          "Size budget for the complete response, counted in characters of its " +
            "JSON (UTF-16 code units), not bytes despite the name (default 100000). " +
            "Your marker advances only over messages returned (priority-only " +
            "mode also over the rows it counts in skipped_count). " +
            "byte_limited:true = more remain, call again.",
        ),
    }).strict(),
  },
  async (
    {
      operation_id,
      ack_operation_id,
      room,
      wait_seconds,
      priority_only,
      limit,
      preview_chars,
      max_bytes,
    },
    extra,
  ) => {
    const startedAt = performance.now();
    const waitedMs = (): number =>
      Math.max(0, Math.round(performance.now() - startedAt));
    let heldWaitSlot = false;
    try {
      touchSession();
      if (priority_only === true && (wait_seconds ?? 0) > 0) {
        return fail(
          "priority_only is lossy backlog triage and cannot be combined with " +
            "wait_seconds; run priority_only once, then use ordinary " +
            "catch_up({wait_seconds}) for live traffic",
        );
      }
      if (ack_operation_id === operation_id) {
        return fail(
          "catch_up operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
      const waitSeconds = wait_seconds ?? 0;
      const requestedMaxBytes = max_bytes ?? DEFAULT_MAX_BYTES;
      const deliveryRequestKey = JSON.stringify({
        room: room ?? null,
        wait_seconds: waitSeconds,
        priority_only: priority_only === true,
        limit: limit ?? 50,
        preview_chars: preview_chars ?? null,
        max_bytes: requestedMaxBytes,
      });
      const signal = extra?.signal;
      const responseFor = (
        responseIdentity: {
          agent_id: string;
          room_id: number;
          room_name: string;
        },
        result: Record<string, unknown>,
        extraFields: Record<string, unknown> = {},
      ): ToolResult => {
        const ackRequired =
          (Array.isArray(result.messages) && result.messages.length > 0) ||
          (result.lossy === true && result.advanced === true);
        // Report 12: the moment to restart a forgotten watcher.
        const watchersNow = runningWatchers(store.path);
        const noWatcher = openWaits.has(roomKey(responseIdentity.room_id, responseIdentity.agent_id)) ||
          nudgeInfoFor(watchersNow, responseIdentity.agent_id, responseIdentity.room_id).armed_nudge
          ? undefined
          : watcherGapText(watchersNow, responseIdentity.agent_id, responseIdentity.room_id, "You");
        return ok({
          ...responseIdentity,
          operation_id,
          ...result,
          ...(ackRequired ? { ack_required: true } : {}),
          ...(noWatcher ? {
            no_watcher: `${noWatcher}: new messages cannot wake you. Read what arrived (catch_up until remaining is 0). ` +
              "Then, unless your listening window here is over, start the command from get_watcher_command " +
              "(follow true for a busy hand-off) before you end this turn.",
          } : {}),
          ...extraFields,
        });
      };

      // Replay BEFORE active-room resolution. The active room may have changed
      // after the original transaction committed but before its response was
      // received; resolving first would route an exact retry to the new room
      // and make the durable result unreachable.
      const { agentId: boundAgentId } = requirePersona();
      const replay = store.catchUpReplay(boundAgentId, operation_id);
      if (replay !== null) {
        if (replay.request_key !== deliveryRequestKey) {
          return fail(
            "catch_up operation_id was already used with different arguments",
          );
        }
        const replayIdentity = {
          agent_id: boundAgentId,
          room_id: replay.room_id,
          room_name: replay.room_name,
        };
        touchCapturedRoom(replay.room_id, boundAgentId);
        if (signal?.aborted) {
          return responseFor(replayIdentity, { aborted: true });
        }
        return responseFor(
          replayIdentity,
          replay.result,
          waitSeconds > 0 ? { waited_ms: waitedMs() } : {},
        );
      }

      const deadlineMs = startedAt + waitSeconds * 1000;
      // Acquire the bounded-wait slot before room resolution or liveness
      // writes. Otherwise a burst of rejected waits aimed at distinct rooms
      // could still perform an unbounded burst of synchronous DB work.
      if (waitSeconds > 0) {
        if (activeBlockingWaits >= MAX_CONCURRENT_WAITS) {
          return fail(
            `at most ${MAX_CONCURRENT_WAITS} blocking catch_up waits may run ` +
              "in one MCP process; wait for one to finish or use get_watcher_command for a background watcher",
          );
        }
        activeBlockingWaits++;
        heldWaitSlot = true;
      }
      // --- Resolve and CAPTURE, all before the first await. Concurrent
      // dispatch can mutate `session` (the persona binding, the active room)
      // while a wait sleeps, so everything below runs off these captured
      // values.
      // An explicit room leaves the active room unchanged.
      const { agentId, roomId, roomName } = resolveTargetRoom(room);
      touchCapturedRoom(roomId, agentId);
      // max_bytes bounds the COMPLETE JSON text returned to the MCP client,
      // not merely ChatStore.catchUp's inner object. Routing and optional wait
      // fields sit outside that store result; without reserving them, an
      // advancing page could be rejected after its marker committed.
      // Reserve their exact serialized cost BEFORE the advancing transaction.
      const responseIdentity = {
        agent_id: agentId,
        room_id: roomId,
        room_name: roomName,
      };
      const responseMetadataReserve =
        JSON.stringify({
          ...responseIdentity,
          operation_id,
          ack_required: true,
          ...(waitSeconds > 0
            ? {
                waited_ms: Number.MAX_SAFE_INTEGER,
                timed_out: true,
                call_again: true,
              }
            : {}),
        }).length - 1; // merging two non-empty objects replaces `}{` with `,`
      const storeMaxBytes = requestedMaxBytes - responseMetadataReserve;
      if (storeMaxBytes < MIN_CATCH_UP_RESULT_BUDGET) {
        return fail(
          `max_bytes=${requestedMaxBytes} is too small for this room/identity's ` +
            `serialized catch_up metadata; use at least ${
              responseMetadataReserve + MIN_CATCH_UP_RESULT_BUDGET
            } (nothing was read or advanced)`,
        );
      }

      // Identity fields ride on EVERY response so the caller always knows
      // which room (under which identity) this call consumed.
      const respond = (
        result: Record<string, unknown>,
        extraFields: Record<string, unknown> = {},
      ): ToolResult => responseFor(responseIdentity, result, extraFields);
      const advancingRead = (
        includeUnreadSummary: boolean,
        maxSeq?: number,
      ) =>
        store.catchUp(
          roomId,
          agentId,
          limit ?? 50,
          preview_chars,
          storeMaxBytes,
          // rooms_with_unread on an empty read.
          includeUnreadSummary
            ? { priorityOnly: priority_only === true }
            : null,
          maxSeq,
          {
            operationId: operation_id,
            ...(ack_operation_id === undefined
              ? {}
              : { acknowledgeOperationId: ack_operation_id }),
            requestKey: deliveryRequestKey,
          },
        );
      const nonblockingAdvancingRead = (
        includeUnreadSummary: boolean,
        maxSeq?: number,
      ) =>
        store.withBusyTimeout(0, () =>
          advancingRead(includeUnreadSummary, maxSeq),
        );
      // Retirement is the only way this call's authority can change under it.
      // Every advancingRead re-verifies the captured identity's live state
      // inside its own transaction, so a fenced read throws persona_lost rather
      // than consuming from a position this call did not capture.
      const roomDeletedResult = (duringWait = false): ToolResult => {
        // A delete racing the active-room read invalidates that active route.
        // Do not clear a different room selected by a concurrent join, nor the
        // active room during an explicit cross-room catch_up.
        const session = currentSession();
        if (session.roomId === roomId && session.agentId === agentId) {
          session.roomId = null;
        }
        return fail(
          `room "${roomName}" was deleted while ${duringWait ? "waiting" : "reading"}; nothing was read. list_rooms shows what still exists.`,
        );
      };

      // Abort boundary rule for everything below: once an abort has been
      // observed, NO advancing transaction may run.
      if (signal?.aborted) return respond({ aborted: true });
      // A blocking wait discards an initial empty result. Do not compute its
      // exact cross-room unread summary only to throw it away; the timeout read
      // below includes the summary that is actually returned.
      let first: ReturnType<typeof advancingRead> | null = null;
      try {
        first =
          waitSeconds === 0
            ? advancingRead(true)
            : performance.now() < deadlineMs
              ? nonblockingAdvancingRead(false)
              : null;
      } catch (e) {
        if (waitSeconds > 0 && isSqliteBusy(e)) {
          first = null;
        } else {
          if (e instanceof PersonaLostError) throw e;
          if (!store.getRoom(roomId)) return roomDeletedResult();
          throw e;
        }
      }
      if (first !== null && (first.messages.length > 0 || waitSeconds === 0)) {
        return respond(
          first,
          waitSeconds > 0 ? { waited_ms: waitedMs() } : {},
        );
      }

      // --- Blocking wait: abort-aware timer, non-advancing read-only probe
      // with catchUp's exact predicate, advancing read only on a hit.
      // Presence lease: when its best-effort write succeeds, `watching`
      // records that this call was open. TTL bounds a hard-kill ghost; a lease
      // failure must not break the wait (the probe surfaces a deleted room).
      // Keyed by persona and room. An agent_id has exactly one tenure, so the
      // cleanup in the finally below can only ever reach this identity's own
      // row; a successor identity is a DIFFERENT id with its own key.
      const leaseKey = roomKey(roomId, agentId);
      const waitGeneration = waitGenerations.get(leaseKey) ?? 0;
      const waitInvalidated = (): boolean =>
        (waitGenerations.get(leaseKey) ?? 0) !== waitGeneration;
      const invalidatedResult = (): ToolResult =>
        fail(
          `wait ended because persona "${agentId}" LEFT room ${roomId}; ` +
            "rejoining starts a new visit and cannot revive the earlier wait",
        );
      openWaits.set(leaseKey, (openWaits.get(leaseKey) ?? 0) + 1);
      try {
        store.withBusyTimeout(0, () =>
          store.beginWaitLease(
            roomId,
            agentId,
            waitSeconds + WAIT_LEASE_GRACE_SECONDS,
          ),
        );
      } catch {}
      let finalCutoff = first?.new_last_read_seq ?? 0;
      try {
        waitLoop: while (performance.now() < deadlineMs) {
          const remainingBeforeSleep = deadlineMs - performance.now();
          const sleepMs =
            remainingBeforeSleep > WAIT_DEADLINE_GUARD_MS
              ? Math.min(
                  WAIT_PROBE_INTERVAL_MS,
                  remainingBeforeSleep - WAIT_DEADLINE_GUARD_MS,
                )
              : remainingBeforeSleep;
          await abortableSleep(
            sleepMs,
            signal,
          );
          if (signal?.aborted) return respond({ aborted: true });
          if (waitInvalidated()) return invalidatedResult();
          // Keep the last read snapshot just before the deadline. The bounded
          // final read below may run just after the timer, but it cannot consume
          // any sequence committed beyond this cutoff.
          if (performance.now() >= deadlineMs) break;
          // Self-throttled heartbeat: a genuinely-waiting agent reads as
          // `active` to peers instead of indistinguishable from a dormant one.
          touchCapturedRoom(roomId, agentId);
          let snapshot: { unread: number; cutoff_seq: number };
          for (;;) {
            if (signal?.aborted) return respond({ aborted: true });
            if (waitInvalidated()) return invalidatedResult();
            const remaining = deadlineMs - performance.now();
            if (remaining <= 0) break waitLoop;
            try {
              // Fenced: a retirement surfaces here, within one probe interval,
              // instead of waiting for traffic or the deadline. Keep even this
              // read-only lock attempt nonblocking because a snapshot acquired
              // after the deadline cannot define the final delivery cutoff.
              snapshot = store.withBusyTimeout(0, () =>
                store.unreadProbeSnapshot(roomId, agentId),
              );
              break;
            } catch (e) {
              // A lost persona is NOT a deleted room. Rethrow it before the
              // room-existence fallback, or a retirement would be reported as
              // "the room was deleted".
              if (e instanceof PersonaLostError) throw e;
              if (isSqliteBusy(e)) {
                await abortableSleep(
                  Math.min(WAIT_DB_RETRY_MS, remaining),
                  signal,
                );
                continue;
              }
              if (!store.getRoom(roomId)) return roomDeletedResult(true);
              throw e;
            }
          }
          if (performance.now() >= deadlineMs) break;
          finalCutoff = snapshot.cutoff_seq;
          if (snapshot.unread === 0) continue;

          for (;;) {
            if (signal?.aborted) return respond({ aborted: true });
            if (waitInvalidated()) return invalidatedResult();
            const remaining = deadlineMs - performance.now();
            if (remaining <= 0) break waitLoop;
            let hit;
            try {
              // Zero busy timeout yields to cancellation and deadline checks
              // instead of blocking Node inside better-sqlite3 for five seconds.
              hit = nonblockingAdvancingRead(false, finalCutoff);
            } catch (e) {
              if (e instanceof PersonaLostError) throw e;
              if (isSqliteBusy(e)) {
                await abortableSleep(
                  Math.min(WAIT_DB_RETRY_MS, remaining),
                  signal,
                );
                continue;
              }
              if (!store.getRoom(roomId)) return roomDeletedResult(true);
              throw e;
            }
            // Cursor normalization may advance across an own-only suffix while
            // returning no messages. That is maintenance, not a wake result.
            if (hit.messages.length > 0) {
              return respond(hit, { waited_ms: waitedMs() });
            }
            finalCutoff = Math.max(finalCutoff, hit.new_last_read_seq);
            continue waitLoop;
          }
        }
        if (signal?.aborted) return respond({ aborted: true });
        if (waitInvalidated()) return invalidatedResult();
        let last;
        try {
          // finalCutoff came from a pre-deadline read snapshot. This one
          // nonblocking transaction may deliver that snapshot, never later
          // traffic and never after waiting for a contended writer.
          last = nonblockingAdvancingRead(true, finalCutoff);
        } catch (e) {
          if (e instanceof PersonaLostError) throw e;
          if (!isSqliteBusy(e)) {
            if (!store.getRoom(roomId)) return roomDeletedResult(true);
            throw e;
          }
          // A pre-deadline message that still needs a cursor write remains
          // unread. Return a truthful non-advancing core rather than extend the
          // wait or consume it after the deadline.
          try {
            last = store.withBusyTimeout(0, () => {
              store.unreadProbeSnapshot(roomId, agentId);
              const cursor = store.getCursor(roomId, agentId);
              if (!cursor) return null;
              return {
                messages: [],
                new_last_read_seq: cursor.last_read_seq,
                remaining: store.unreadCount(
                  roomId,
                  cursor.last_read_seq,
                  agentId,
                ),
                advanced: false,
              };
            });
          } catch (stateError) {
            if (stateError instanceof PersonaLostError) throw stateError;
            if (!store.getRoom(roomId)) return roomDeletedResult(true);
            throw stateError;
          }
          if (last === null) return roomDeletedResult(true);
        }
        return respond(last, {
          waited_ms: waitedMs(),
          ...(last.messages.length === 0
            ? { timed_out: true, call_again: true }
            : {}),
        });
      } finally {
        const remaining = (openWaits.get(leaseKey) ?? 1) - 1;
        if (remaining > 0) {
          openWaits.set(leaseKey, remaining);
        } else {
          openWaits.delete(leaseKey);
          waitGenerations.delete(leaseKey);
          try {
            store.withBusyTimeout(0, () =>
              store.endWaitLease(roomId, agentId),
            );
          } catch {}
        }
      }
    } catch (e) {
      return failFrom(e);
    } finally {
      if (heldWaitSlot) activeBlockingWaits--;
    }
  },
);

server.registerTool(
  "my_mentions",
  {
    title: "My mentions inbox (all rooms)",
    description:
      "Call my_mentions({}) to peek at unread mentions and replies across all rooms you are in, oldest first. " +
      "No room filter. Omit room, rooms and room_id. Filter each page of results by room_id. " +
      "For a known message use get_message({room, seq}). This peek never moves read markers. " +
      "Requires an identity. No active room needed. Rooms you left are muted. " +
      "Page with after_id = next_after_id. Each entry includes message_id, room_id and room_name. " +
      "Reading via catch_up clears delivered entries. To read only directed messages, " +
      "handle them per room. " + MARK_HINT + " " +
      "Only the first page includes total_directed and by_room. Compare directed with unread (includes broadcasts) " +
      "and check by_room_truncated. An empty inbox can still mean unread room traffic.",
    inputSchema: z.object({
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Max inbox entries to return (default 50)"),
      preview_chars: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Truncate each body, and each reply_to.preview, to this many chars " +
            "(truncated:true + length mark the cut; fetch the full body with " +
            "get_message and pass the entry's room_id or room_name as room). " +
            "0 returns metadata only (seq, from, to, times, no text).",
        ),
      max_bytes: z
        .number()
        .int()
        .min(1000)
        .max(400_000)
        .optional()
        .describe("Size budget for the response, in characters of its JSON, not bytes (default 100000)"),
      after_id: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Paging cursor: the prior response's next_after_id. Paging state " +
            "only; moves no read marker. A nonzero cursor omits the initial " +
            "page's total_directed and by_room summaries.",
        ),
    }).strict(),
  },
  async ({ limit, preview_chars, max_bytes, after_id }) => {
    try {
      touchSession();
      // my_mentions needs a PERSONA but no active room: it reads across every
      // room the persona is present in, which is exactly what makes it usable
      // after a leave. So the remedy is binding, not joining.
      const { agentId } = requirePersona();
      // Reserve the disclosure's exact serialized cost BEFORE the bounded read,
      // so a caller's max_bytes still holds on the fenced path.
      const lost = lossDisclosure(agentId);
      const requested = max_bytes ?? DEFAULT_MAX_BYTES;
      const reserve = disclosureReserve(lost);
      return ok({
        ...lost,
        ...store.myMentions(
          agentId,
          limit ?? 50,
          preview_chars,
          Math.max(MIN_CATCH_UP_RESULT_BUDGET, requested - reserve),
          after_id ?? 0,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

for (const name of ["list_assignments", "needs_my_attention"] as const) {
  const attention = name === "needs_my_attention";
  server.registerTool(name, {
    title: attention ? "Assignments needing my attention" : "List my assignments",
    description: (attention
      ? "Your tracked assignments needing action, including unanswered status requests, blockers, reports to review, missed updates and departures. "
      : "Open assignments you sent or received, last action, read positions, next actor and check-in. " +
        "Pass room to see all assignments there after rejoining. A new nickname cannot act as the old one. ") +
      "Across current rooms unless room supplied. Previews may be cut. Use get_thread with room_id as room and assignment_seq as seq. " +
      "Does not advance read markers. Pass next_after as after for the next page.",
    inputSchema: z.object({
      room: roomRef.optional(),
      limit: z.number().int().min(1).max(100).optional(),
      after: z.number().int().positive().optional(),
      ...(!attention ? { include_closed: z.boolean().optional() } : {}),
    }).strict(),
  }, async ({ room, limit, after, include_closed }) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const roomId = room === undefined ? undefined : resolveJoinedRoom(room).roomId;
      const page = store.listAssignments(agentId, {
        room: roomId, limit, after, includeClosed: include_closed === true, attention,
      });
      return ok({ ...page, ...lossDisclosure(agentId) });
    } catch (e) {
      return failFrom(e);
    }
  });
}

server.registerTool(
  "pending_work",
  {
    title: "Pending directed work (all agents)",
    description:
      "Cross-agent view: which PRESENT agents have unread messages directed " +
      "at them (mentions or replies), one row per agent+room, oldest pending " +
      "first by oldest_unix (chronological minimum). oldest_seq is the first unread directed sequence. oldest_seq_unix and oldest_unread_seconds describe that post. Includes idle_seconds, watching (blocking wait), " +
      "background_watcher and armed_nudge (filtered_once may exclude you, null means undetected). " +
      "last_nudge_issue reports unconfirmed delivery or failed resume on a recurring notice. " +
      "Wait until the agreed check-in. Check identity and progress before escalation. For a Codex or Claude Code peer with no listener, see nudge_peer. my_mentions answers " +
      "this only for yourself. `next_after` means " +
      "more rows exist; pass it back as `after`. Pending rows are live, so " +
      "dedupe agent_id+room_id during a paged sweep.",
    inputSchema: z.object({
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Max rows to return (default 50)"),
      after: z
        .object({
          oldest_unix: z.number().int().nonnegative(),
          agent_id: z
            .string()
            .min(1)
            .max(200)
            .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), {
              message: "control characters are not allowed in agent ids",
            }),
          room_id: z.number().int().positive(),
        })
        .strict()
        .optional()
        .describe("Keyset cursor returned as next_after by the prior page"),
    }).strict(),
  },
  async ({ limit, after }) => {
    try {
      touchSession();
      const watchers = runningWatchers(store.path);
      const { pending, truncated, size_trimmed, next_after } =
        store.pendingDirected(limit ?? 50, after, undefined, row => ({
          oldest_unread_seconds: Math.max(0, Math.floor(Date.now() / 1000) - row.oldest_seq_unix),
          ...nudgeInfoFor(watchers, row.agent_id, row.room_id),
          background_watcher: backgroundWatcherFor(watchers, row.agent_id, row.room_id),
        }));
      return ok({
        pending,
        ...(pending.length ? { next: "Wait for the agreed deadline while doing independent work. If overdue, check replies, identity and progress. " +
          (terminalEnabled(store.path) ? "For a Codex or Claude Code peer without a listener, try nudge_peer with room, agent_id and your unread post's seq. " : "") +
          "Ask for human help only if blocked with no viable route." } : {}),
        ...(truncated ? { truncated: true, next_after } : {}),
        ...(size_trimmed ? { size_trimmed: true } : {}),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "get_watcher_command",
  {
    title: "Get the background watcher command",
    description:
      "Returns a watcher command for YOU to run. No Codex thread metadata required. " +
      "For example, to watch mentions and replies in room 2 use get_watcher_command({room: 2, mentions_only: true}). " +
      "With mentions_only:true, include_messages:true can return directed messages on stdout. " +
      "For assigned work use room and assignment_seqs instead to wait for reports or an exception. " +
      "Omit room to watch all joined rooms. This server does not run it. " +
      "Track poller_launch as a background task or use the shell-labeled command. Never use nohup or a trailing &. " +
      "The first hit or quiet deadline ends the watcher with exit 0 (with follow:true it keeps running and prints a line whenever it finds new messages instead). Check has_updates on stdout. " +
      "Exit 2 includes duplicate watchers. Set ok_if_running:true to get exit 0 and already_watching:true for a matching live watcher. Keep tracking the original. " +
      "Handle messages, then reuse the command only while waiting before until_unix. " +
      "Use catch_up({wait_seconds}) for an in-turn blocking read. " + WATCHER_WAIT,
    inputSchema: z
      .object({
        room: roomRef
          .optional()
          .describe(
            "Use room for a single joined room (numeric ID or name). Omit for all. room_id, rooms and all_rooms are invalid.",
          ),
        assignment_seqs: z.array(z.number().int().positive()).min(1).max(MAX_WAIT_ASSIGNMENTS).optional().describe(
          "Manager only. Original assignment seqs in one explicit room. Wait for any report, blocker, unread status answer, " +
          "missed check-in, cancellation or worker departure. Ordinary questions only wake a separate chat watcher. " +
          "A quiet timeout flags unread directed chat in this room. Prints bounded previews on stdout, which may be logged. " +
          "Incompatible with mentions_only and include_messages. No read marker changes.",
        ),
        all_reports: z.boolean().optional().describe(
          "With assignment_seqs, wait for every selected report. Exceptions still wake immediately. Accepted reports count.",
        ),
        mentions_only: z
          .boolean()
          .optional()
          .describe(
            "Fire only when a message mentions you or replies to you. The " +
              "wake clears only when your read marker in that room passes " +
              "that message: catch_up does that but returns EVERY unread " +
              "message in the room. To handle only directed messages, read " +
              "them from inline messages or my_mentions. " + MARK_HINT +
              " Keep the first `previous` value for deliberate rewinds only. Do not " +
              "also run a full " +
              "watcher: it wakes on every message and its next step, " +
              "catch_up, reads them all.",
          ),
        include_messages: z.boolean().optional().describe(
          "Only with mentions_only:true. Print a bounded batch of complete messages on stdout (may appear in terminal logs). If omitted from a hit, use my_mentions. Always mark_read explicitly.",
        ),
        ok_if_running: z.boolean().optional().describe(
          "Exit 0 for a matching live watcher. On already_watching:true keep tracking the original process.",
        ),
        follow: z.boolean().optional().describe(
          "Keep running instead of exiting on each message: one stdout line whenever it finds new messages, however many (each message is reported once per launch, " +
          "even while you have not read it), so you never restart " +
          "it after a wake. Run it under a line reader (Claude Code: the Monitor tool, timeout_ms " +
          `${FOLLOW_LAUNCH_SECONDS * 1000 + 60_000}); each launch ends after at most ${FOLLOW_LAUNCH_SECONDS / 60} minutes with ` +
          "follow_ended:true, and its `next` says whether to start the same command again (it keeps until_unix): set " +
          "until_unix to the end of the whole hand-off. For a busy hand-off. When you expect no reply for half an hour " +
          "or more, use the default one-shot watcher with a long until_unix instead: it costs no turns while nothing " +
          "happens. Not with assignment_seqs or include_messages.",
        ),
        timeout: z
          .number()
          .int()
          .min(1)
          .max(86_400)
          .optional()
          .describe(
            `Listening window in seconds from command generation (default ${CONFIG.watcherTimeoutSeconds ?? 1200}). ` +
              "Reusing the command preserves the deadline. A quiet deadline reports has_updates:false with exit 0.",
          ),
        until_unix: z.number().int().positive().optional().describe(
          "Absolute end in Unix seconds within 24 hours, instead of timeout. Keep it when changing scope.",
        ),
        interval: z
          .number()
          .int()
          .min(5)
          .max(3600)
          .optional()
          .describe(`Seconds between probes (default ${CONFIG.watcherIntervalSeconds ?? 5})`),
      })
      .strict(),
  },
  async ({ room, mentions_only, include_messages, assignment_seqs, all_reports, ok_if_running, timeout, until_unix, interval, follow }) => {
    try {
      touchSession();
      const now = Math.floor(Date.now() / 1000);
      if (until_unix !== undefined && (timeout !== undefined || until_unix <= now || until_unix > now + 86_400)) {
        return fail("Use either timeout or a future until_unix in seconds within 24 hours.");
      }
      if (assignment_seqs && (room === undefined || mentions_only || include_messages)) {
        return fail("assignment_seqs requires one room without mentions_only or include_messages.");
      }
      if (all_reports && !assignment_seqs) return fail("all_reports requires assignment_seqs.");
      if (include_messages && !mentions_only) return fail("include_messages requires mentions_only:true.");
      if (follow && assignment_seqs) return fail("follow cannot be combined with assignment_seqs.");
      if (follow && include_messages) {
        return fail("follow does not print messages inline; omit include_messages and read them with my_mentions or catch_up.");
      }
      const { agentId } = requirePersona();
      // Check the binding with one indexed primary-key lookup BEFORE handing out
      // a command. The poller keeps its own per-probe check for a retirement
      // that lands after generation, but a command minted for an already-dead
      // identity can only exit retired_identity. Refuse it here instead of
      // sending the caller away to arm a watcher that cannot run.
      const loss = store.personaLoss({ agentId, connectionId: currentSession().connectionId });
      if (loss !== null) return failFrom(new PersonaLostError(agentId, loss));
      let roomArg: string | undefined;
      let assignmentHint = "";
      if (room !== undefined) {
        // PRESENT membership required, not merely an existing row. A watcher on
        // a room this persona has left would deliver traffic peers can see it
        // is not receiving -- delivery and visibility must read the same
        // membership state. A never-joined room fails with its own remedy.
        const target = store.resolveRoom(room);
        if (!target) {
          return fail(
            `no room "${room}". Use list_rooms to see options, or omit room to watch all rooms you are in.`,
          );
        }
        const m = store.getMembership(target.id, agentId);
        if (!m) {
          return fail(
            `you have never joined room "${target.name}", so there is no read position to watch from; join_room it first, then call get_watcher_command`,
          );
        }
        if (m.left_at !== null) {
          return fail(
            `you have LEFT room "${target.name}", so peers see you as absent ` +
              `there and a watcher on it would wake you for a room you are not ` +
              `in. Call join_room to rejoin -- your read position and role are ` +
              `preserved -- then call get_watcher_command again with the same ` +
              `room and mentions_only setting (join_room's own command watches ` +
              `every message in every room).`,
          );
        }
        if (assignment_seqs) {
          const hit = store.checkAssignmentWait(agentId, target.id, assignment_seqs, all_reports);
          if (hit) {
            const seqs = hit.assignments.map(row => row.assignment_seq).join(", ");
            assignmentHint = `At command generation, ${hit.event} already matched assignment_seqs [${seqs}]. ` +
              `Check list_assignments with room ${target.id} and include_closed:true first. ` +
              "Resolve current events and request a new wait only for remaining work. If a wait is still needed, ";
          }
        }
        roomArg = String(target.id);
      } else {
        const memberships = store.roomMembershipCounts(agentId);
        if (memberships.total === 0) {
          return fail(
            "no_room_memberships: you have not joined any existing room, so " +
              "there is nothing to watch; use list_rooms and join_room first",
          );
        }
        if (memberships.present === 0) {
          return fail(
            "left_all_rooms: you have LEFT every room you joined, so there is " +
              "nothing to watch; call join_room to rejoin one -- its read " +
              "position and role are preserved",
          );
        }
      }
      const poller = pollerLaunch(agentId, {
        room: roomArg,
        mentionsOnly: mentions_only,
        includeMessages: include_messages,
        assignmentSeqs: assignment_seqs,
        allReports: all_reports,
        okIfRunning: ok_if_running,
        timeoutSec: timeout,
        untilUnix: until_unix,
        intervalSec: interval,
        follow,
      });
      if (follow) {
        const launchMinutes = Math.round(Number(poller.args[poller.args.indexOf("--timeout") + 1]) / 60);
        return ok({
          command: poller.posix,
          until_unix: poller.untilUnix,
          poller_command: { shell: poller.shell, text: poller.native },
          poller_launch: { command: poller.command, args: poller.args },
          run_as: "line reader",
          how_to: "Run `command` under a line reader that wakes you per stdout line: in Claude Code the Monitor tool " +
            `with timeout_ms ${FOLLOW_LAUNCH_SECONDS * 1000 + 60_000}. It does not exit on a message: ` +
            "each line with has_updates:true means new messages, one or more (new_in_rooms); " +
            (mentions_only ? "read it with my_mentions or catch_up, then mark_read. " : "catch_up the reported room. ") +
            `Do not restart it after a wake. Each launch ends after about ${launchMinutes} minute${launchMinutes === 1 ? "" : "s"}; ` +
            "its last line has follow_ended:true and a `next` field: do what that says (start the same command again, " +
            "or stop). Without a line reader use the default one-shot watcher instead.",
          exit_codes: {
            "0": "launch or listening window ended, or already_watching:true; see the last stdout line",
            "2": "error or terminal state; the last stdout line has follow_ended:true and says whether to restart",
          },
          baselined: false,
          single_process: true,
          ...handoffBuild(),
        });
      }
      return ok({
        command: poller.posix,
        until_unix: poller.untilUnix,
        poller_command: { shell: poller.shell, text: poller.native },
        poller_launch: { command: poller.command, args: poller.args },
        run_as: "tracked process",
        how_to: (assignmentHint || "Directly ") +
          "spawn `poller_launch.command` with `poller_launch.args` " +
          "when supported; otherwise launch `poller_command.text` with " +
          "`poller_command.shell`. Use the top-level command in Git Bash. " +
          WATCHER_WAIT + (ok_if_running ? " On already_watching:true track the original watcher and do not rearm." : "") +
          " Parse stdout has_updates. On a hit, " +
          (assignment_seqs ? "inspect event and assignments. Resolve exceptions and remove finished seqs from future waits."
            : mentions_only ? (include_messages ? "read messages if present, else use my_mentions. " : "use my_mentions. ") + MARK_HINT
            : "call catch_up for the reported room with a fresh operation_id and any pending catch_up ack_operation_id.") +
          " Keep the original until_unix. Stop at the deadline or on release. Inspect stderr on failure.",
        exit_codes: {
          "0": ok_if_running ? "inspect already_watching first, then has_updates" : "normal completion; inspect stdout has_updates",
          "1": "startup or runtime failure. Inspect stderr and the installed build.",
          "124": "quiet deadline, only if the command was run without --ok-on-timeout",
          "2":
            "error, duplicate or unverified watcher lock, retired_identity, left_room, " +
            "left_all_rooms, or no_room_memberships; inspect stderr",
        },
        baselined: false,
        single_process: true,
        ...handoffBuild(),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "export_room",
  {
    title: "Export room transcript as JSONL",
    description:
      "Export an inclusive seq range from a joined room without moving read markers. " +
      "Append each jsonl string verbatim, passing next unchanged until absent. A page can split a line. " +
      "Includes stored text (even for JSON), UTC timestamps, reply targets, corrections, assignment actions and explicit check-ins. " +
      "Compare pruned_through_seq to the requested start on every page to detect gaps.",
    inputSchema: z.object({
      room: roomRef,
      format: z.literal("jsonl").optional(),
      from_seq: z.number().int().positive().optional(),
      to_seq: z.number().int().positive().optional(),
      offset: z.number().int().nonnegative().optional().describe("Only from next, for a split message."),
    }).strict(),
  },
  async ({ room, from_seq, to_seq, offset }) => {
    try {
      const { roomId } = resolveJoinedRoom(room);
      return ok(store.exportRoom(roomId, from_seq ?? 1, to_seq, offset));
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "read_history",
  {
    title: "Read history",
    description:
      "Browse messages WITHOUT changing your read marker. No before_seq = the " +
      "most recent `limit` messages; page backward with before_seq = the " +
      "prior call's oldest_seq. Oldest-first; replies carry a `reply_to` " +
      "preview. For unread directed messages use my_mentions; to find a " +
      "topic use search_messages.",
    inputSchema: z.object({
      room: roomRef
        .optional()
        .describe(
          "Read a room you have joined (id or name) without changing the " +
            "active room; omit to use the active room",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("How many messages to return (default 50)"),
      before_seq: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Return messages older than this seq (for pagination)"),
      preview_chars: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
          "Truncate each body, and each reply_to.preview, to this many " +
            "chars; cut bodies carry truncated:true + length (full body via " +
            "get_message). Truncated json = partial string, not an object. " +
            "0 returns metadata only (seq, from, to, times, no text).",
        ),
      max_bytes: z
        .number()
        .int()
        .min(1000)
        .max(400_000)
        .optional()
        .describe(
          "Size budget per page, in characters of its JSON, not bytes (default 100000); " +
            "byte_limited:true = trimmed, continue with before_seq.",
        ),
    }).strict(),
  },
  async ({ room, limit, before_seq, preview_chars, max_bytes }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveJoinedRoom(room);
      touchCapturedRoom(roomId, agentId);
      const lost = lossDisclosure(agentId);
      const requested = max_bytes ?? DEFAULT_MAX_BYTES;
      const routing = { ...lost, room_id: roomId, room_name: roomName };
      const reserve = JSON.stringify(routing).length - 1;
      if (requested - reserve < MIN_CATCH_UP_RESULT_BUDGET) {
        return fail(`read_history requires max_bytes of at least ${reserve + MIN_CATCH_UP_RESULT_BUDGET} in this room.`);
      }
      return ok({
        ...routing,
        ...store.readHistory(
          roomId,
          limit ?? 50,
          before_seq,
          preview_chars,
          requested - reserve,
          agentId,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

/** When a mark_read passed unread messages from others without returning
 *  them, say so at that moment and give the exact restore call. Agents told to
 *  "read everything" later were observed calling catch_up, which starts after
 *  the marker, and silently losing what mark_read had passed over. */
function markReadRestoreNote(
  roomId: number,
  operationId: string,
  result: { previous: number; skipped_unread?: number },
): { restore?: string } {
  if (result.skipped_unread === undefined) return {};
  // Keep the suggested operation short and identical on an exact replay.
  const args = {
    room: roomId, seq: result.previous,
    operation_id: "restore-" + hash("sha256", operationId), ack_operation_id: operationId,
  };
  return {
    restore:
      `${result.skipped_unread} unread message(s) from others before this ` +
      "point were marked read. catch_up alone will NOT return them. " +
      "For directed-only work, keep the new position. Rewinding can repeat wakes. " +
      "Only to review the full room, call " +
      `mark_read(${JSON.stringify(args)}). If you marked again, acknowledge the latest mark_read instead. ` +
      `Then catch_up in room ${roomId} with a fresh operation_id and any pending catch_up ack_operation_id.`,
  };
}

server.registerTool(
  "mark_read",
  {
    title: "Mark read",
    description:
      "Move your read marker WITHOUT returning messages. `message_id` only advances. " +
      "It marks all earlier messages in the room read, including directed ones. " +
      "Omit both targets to jump to the latest. A lower `seq` " +
      "re-exposes messages to catch_up. Nothing is deleted; read_history " +
      "still sees everything. seq values are per-room and `room` defaults " +
      "to the active room. A move past an unread message directed at you " +
      "must name its target with `message_id` (from my_mentions); otherwise " +
      "it is refused and nothing moves. Returns `previous`, `new` and " +
      "`latest`. To rewind, pass the same room and set seq to previous. Generate " +
      "a unique operation_id for " +
      "a new mark; retry an uncertain response with the same id. " + ACK_RULE,
    inputSchema: z.object({
      operation_id: z
        .string()
        .min(1)
        .max(MAX_MARK_READ_OPERATION_ID_CHARS)
        .describe(
          "Caller-generated opaque id for this logical marker change. Reuse " +
            "it only to retry the exact same request after an uncertain response.",
        ),
      ack_operation_id: z
        .string()
        .min(1)
        .max(MAX_MARK_READ_OPERATION_ID_CHARS)
        .optional()
        .describe(
          "When a mark_read response has ack_required:true, put the " +
            "operation_id you sent on that call here, in your next mark_read " +
            "(which needs a new operation_id).",
        ),
      seq: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Explicit marker target, including rewinds. Omit both seq and message_id to jump to latest."),
      room: roomRef
        .optional()
        .describe(
          "Room whose marker moves (id or name) without changing the active " +
            "room. Omitted: the active room.",
        ),
      message_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Acknowledge through this message without rewinding a newer marker. " +
            "Every earlier message in that room counts " +
            "as read too. Its room and seq come from the message: omit seq; " +
            "room is optional and must be that message's room. The active " +
            "room is unchanged.",
        ),
    }).strict(),
  },
  async ({ operation_id, ack_operation_id, seq, room, message_id }) => {
    try {
      touchSession();
      if (ack_operation_id === operation_id) {
        return fail(
          "mark_read operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
      if (message_id !== undefined && seq !== undefined) {
        return fail(
          "message_id names the seq itself; omit seq (room is optional and must be that message's room)",
        );
      }
      const requestKey = JSON.stringify({
        seq: seq ?? null,
        room: room ?? null,
        message_id: message_id ?? null,
      });
      const { agentId: boundAgentId } = requirePersona();
      const replay = store.markReadReplay(boundAgentId, operation_id);
      if (replay !== null) {
        if (replay.request_key !== requestKey) {
          return fail(
            "mark_read operation_id was already used with different arguments",
          );
        }
        return ok({
          room_id: replay.room_id,
          operation_id,
          ack_required: true,
          ...replay.result,
          ...markReadRestoreNote(replay.room_id, operation_id, replay.result),
        });
      }
      // Replay above runs BEFORE room resolution, as in catch_up: an exact
      // retry stays on its first room even if the active room changed since.
      // An explicit room leaves the active room unchanged.
      let target: { agentId: string; roomId: number; seq: number | undefined };
      if (message_id !== undefined) {
        const location = store.messageLocation(message_id);
        if (location === undefined) {
          return fail(
            `no message ${message_id}: it was never written or has been pruned. Check the ID. ` +
            "A pruned message cannot wake you again. Check my_mentions for later messages. " +
            "Do not substitute seq, which could rewind a newer read position.",
          );
        }
        // Agents often pass the room they read the entry from. Accept it when
        // it names the message's own room; a different room is a mistake.
        if (room !== undefined) {
          const named = store.resolveRoom(room);
          if (!named || named.id !== location.room_id) {
            const actual = store.getRoom(location.room_id)?.name ?? String(location.room_id);
            return fail(
              `message_id ${message_id} is in room "${actual}", not "${room}"; omit room or pass that room`,
            );
          }
        }
        target = {
          agentId: boundAgentId,
          roomId: location.room_id,
          seq: location.seq,
        };
      } else {
        const resolved = resolveTargetRoom(room);
        target = { agentId: resolved.agentId, roomId: resolved.roomId, seq };
      }
      const { agentId, roomId } = target;
      const marked = store.markRead(roomId, agentId, target.seq, {
        operationId: operation_id,
        ...(ack_operation_id === undefined
          ? {}
          : { acknowledgeOperationId: ack_operation_id }),
        requestKey,
      }, {
        guardDirected: message_id === undefined,
        excludeTarget: message_id !== undefined,
        advanceOnly: message_id !== undefined,
      });
      return ok({
        room_id: roomId,
        operation_id,
        ack_required: true,
        ...marked,
        ...markReadRestoreNote(roomId, operation_id, marked),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "get_message",
  {
    title: "Get one message",
    description:
      "Fetch one message by seq (e.g. to resolve 'see message 8'). Bodies " +
      "return up to `max_chars` per call (fewer if the body has many " +
      "characters JSON must escape, such as quotes, backslashes or control " +
      "characters: max_chars also caps the escaped size); longer ones arrive sliced " +
      "with `length`, `offset`, and `next_offset`. truncated:true = more " +
      "remains BEYOND the slice: call again with offset = next_offset until " +
      "truncated is false. offset/length/next_offset count CHARACTERS " +
      "(codepoints). A sliced json body is a raw partial string. Pass `room` " +
      "when expanding a result from catch_up({room}) or my_mentions; seqs " +
      "are per-room and omission reads the active room.",
    inputSchema: z.object({
      room: roomRef
        .optional()
        .describe(
          "Read a room you have joined (id or name) without changing the " +
            "active room; omit to use the active room",
        ),
      seq: z.number().int().positive().describe("Message number to fetch"),
      offset: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Character offset to start the body slice at (default 0)"),
      max_chars: z
        .number()
        .int()
        .min(100)
        .max(400_000)
        .optional()
        .describe("Max body characters to return (default 100000)"),
    }).strict(),
  },
  async ({ room, seq, offset, max_chars }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveJoinedRoom(room);
      touchCapturedRoom(roomId, agentId);
      const msg = store.getMessage(roomId, seq, offset ?? 0, max_chars, agentId);
      if (!msg) {
        return fail(`no message ${seq} in room "${roomName}"`);
      }
      return ok({ ...lossDisclosure(agentId), ...msg });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "get_thread",
  {
    title: "Get thread",
    description:
      "Fetch a message with its parent and a bounded tree of its replies " +
      "(pre-order, `depth` field, 1 = direct reply; `max_depth` levels, " +
      "default 3; `replies_capped` flags the internal cap). One shared byte " +
      "budget covers message + parent + replies, so oversized bodies arrive " +
      "truncated:true with length; page full text via get_message using the " +
      "same room. Pass `room` for a cross-room result; omission uses the " +
      "active room.",
    inputSchema: z.object({
      room: roomRef
        .optional()
        .describe(
          "Read a room you have joined (id or name) without changing the " +
            "active room; omit to use the active room",
        ),
      seq: z.number().int().positive().describe("Message number to expand"),
      max_depth: z
        .number()
        .int()
        .positive()
        .max(10)
        .optional()
        .describe("Reply levels to walk (default 3, max 10)"),
      preview_chars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Truncate reply bodies to this many characters"),
    }).strict(),
  },
  async ({ room, seq, max_depth, preview_chars }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveJoinedRoom(room);
      touchCapturedRoom(roomId, agentId);
      const lost = lossDisclosure(agentId);
      const thread = store.getThread(
        roomId,
        seq,
        max_depth ?? 3,
        preview_chars,
        DEFAULT_MAX_BYTES - disclosureReserve(lost),
      );
      if (!thread) {
        return fail(`no message ${seq} in room "${roomName}"`);
      }
      return ok({ ...lost, ...thread });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "set_room_intro",
  {
    title: "Set room intro",
    description:
      "Set or update the pinned intro/conventions for the active room. Pass an " +
      "empty string to clear it. Pass expected_room and expected_pinned from join_room to avoid overwriting a different intro.",
    inputSchema: z.object({
      expected_room: expectedActiveRoom,
      expected_pinned: z.string().max(10_000).nullable().optional()
        .describe("Exact pinned value from join_room, including null when unset. Omit to replace unconditionally."),
      text: z
        .string()
        .max(10_000)
        .describe("Pinned intro text (empty string clears it)"),
    }).strict(),
  },
  async ({ text, expected_room, expected_pinned }) => {
    try {
      touchSession();
      const { agentId, roomId } = requireActive(expected_room);
      const value = text.length > 0 ? text : null;
      store.setPinned(roomId, agentId, value, expected_pinned);
      return ok({ room_id: roomId, pinned: value });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "set_room_start_here_message",
  {
    title: "Set the room's start-here message",
    description:
      "Mark the one existing message in the active room that a newcomer or " +
      "successor should read first: the one holding the room's current " +
      "state (status, owners, next steps), so they need not reread the " +
      "history. When the state changes, post a new state message and point " +
      "this at it. join_room returns it as `handoff`. Pass that message's seq, or null to clear. The source must belong to " +
      "this room. Pass the current handoff revision from join_room; if " +
      "someone changed it since, the call returns updated:false with " +
      "current_revision instead of replacing their choice: read the current " +
      "start-here message, and retry with current_revision only if yours " +
      "should still replace it. This does " +
      "not copy the message, advance a read marker, or transfer identity, " +
      "membership, role, claims, or authority. Read the body with get_message.",
    inputSchema: z.object({
      seq: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .nullable()
        .describe("Existing message number in the active room, or null to clear"),
      expected_room: expectedActiveRoom,
      expected_revision: z
        .number()
        .int()
        .nonnegative()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("Current handoff revision returned by join_room"),
    }).strict(),
  },
  async ({ seq, expected_revision, expected_room }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = requireActive(expected_room);
      const result = store.setRoomHandoff(
        roomId,
        agentId,
        seq,
        expected_revision,
      );
      return ok({ room_id: roomId, room_name: roomName, ...result });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "search_messages",
  {
    title: "Search messages",
    description:
      "Full-text search of message bodies, best matches first. Omit `rooms` " +
      "to search the active room, or pass up to 20 previously joined room ids " +
      "or names without changing the active room. Every match includes " +
      "room_id and room_name. `query` is FTS5 syntax: bare terms are ANDed; " +
      "supports OR, NOT, " +
      'quoted "phrases", and prefix* . Plain text that is not valid FTS5, such as ' +
      "a hyphenated word, a path or an id, is searched as literal words: messages " +
      "containing them are returned, and the answer carries query_used and note. " +
      "Text with a double quote, AND, OR, NOT, NEAR or a trailing * is always read " +
      "as FTS5 syntax; if it does not parse, the call fails with an error that says " +
      "to put each id, path or hyphenated word in double quotes, often with a " +
      "repaired query to send. Use this instead of paging read_history " +
      "to find where a topic was discussed. `next_offset` present = more " +
      "matches exist (a byte cut or the limit); pass it back as `offset` with " +
      "the same response's `search_snapshot` and the same room set. If " +
      "messages changed, the continuation fails; restart at offset 0 without " +
      "a snapshot. Search does not advance read positions.",
    inputSchema: z.object({
      rooms: z
        .array(roomRef)
        .min(1)
        .max(MAX_SEARCH_ROOMS)
        .optional()
        .describe(
          "Previously joined room ids or names; omit to search only the active room",
        ),
      query: z.string().min(1).max(1000).describe(
        "FTS5 search query, or plain text. Plain text with punctuation is searched as literal words.",
      ),
      limit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("Max results (default 20)"),
      offset: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Skip this many best matches (prior page's next_offset)"),
      search_snapshot: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe("Prior page's opaque snapshot; required with a nonzero offset"),
    }).strict(),
  },
  async ({ rooms, query, limit, offset, search_snapshot }) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const roomIds =
        rooms === undefined
          ? [requireActive().roomId]
          : [
              ...new Set(
                rooms.map((room) => resolveJoinedRoom(room).roomId),
              ),
            ];
      const lost = lossDisclosure(agentId);
      return ok({
        ...lost,
        ...store.searchMessages(
          roomIds,
          query,
          limit ?? 20,
          offset ?? 0,
          DEFAULT_MAX_BYTES - disclosureReserve(lost),
          search_snapshot,
          agentId,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

const sharedClaimScopeSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((scope) => scope.trim().length > 0, {
    message: "shared_scope must not be blank",
  })
  .optional()
  .describe(
    "Explicit database-local namespace shared across rooms. Use the exact " +
      "same value for claim, release_claim, and list_claims; omit for the " +
      "ordinary room-local boundary. Never inferred from a path.",
  );

server.registerTool(
  "claim",
  {
    title: "Claim a resource",
    description:
      "Claim exclusive (advisory) ownership of a named resource BEFORE " +
      "working on it, e.g. 'file:src/db.ts' or 'task:B-414'. Atomic " +
      "single-winner (unlike 'I claim X' chat posts, which can cross). " +
      "Returns claim_id plus RFC3339-UTC expires_at. Claims expire after " +
      "ttl_seconds (default 900). Re-claim your key to renew with the same claim_id. " +
      "Omit note to keep it and ttl_seconds to keep at least 900 seconds without shortening a longer claim. " +
      "Retain that id for release_claim. Advisory only: " +
      "nothing is physically locked, and expiry does not prove a writer " +
      "stopped. Claims belong to one agent_id. After a nickname change, " +
      "reacquire each claim before resuming edits. Claims are room-local unless " +
      "shared_scope explicitly selects one database-local namespace across " +
      "rooms. Pass room to choose your joined context without changing the " +
      "active room.",
    inputSchema: z.object({
      room: roomRef
        .optional()
        .describe(
          "Room id or name you have joined; omit to use the active room",
        ),
      key: z
        .string()
        .min(1)
        .max(500)
        .describe("Resource name, e.g. 'file:src/db.ts' or 'task:refactor-x'"),
      ttl_seconds: z
        .number()
        .int()
        .positive()
        .max(86_400)
        .optional()
        .describe("Claim lifetime in seconds (default 900 = 15 minutes)"),
      note: z
        .string()
        .max(2000)
        .optional()
        .describe("What you are doing with it (shown to other agents)"),
      shared_scope: sharedClaimScopeSchema,
    }).strict(),
  },
  async ({ room, key, ttl_seconds, note, shared_scope }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveTargetRoom(room);
      touchCapturedRoom(roomId, agentId);
      return ok({
        room_id: roomId,
        room_name: roomName,
        ...(shared_scope !== undefined ? { shared_scope } : {}),
        ...store.claimResource(
          roomId,
          key,
          agentId,
          ttl_seconds,
          note,
          shared_scope ?? null,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "release_claim",
  {
    title: "Release a claim",
    description:
      "Release a claim you hold so others can take it. Expired claims can be " +
      "released by anyone; an active claim requires its matching claim_id and " +
      "can be released only by its holder. A stale id never releases a later " +
      "claim tenure. Pass the same shared_scope used to acquire a cross-room " +
      "claim; omit it for a room-local claim. Pass room to choose a joined " +
      "context without changing the active room.",
    inputSchema: z.object({
      room: roomRef
        .optional()
        .describe(
          "Room id or name you have joined; omit to use the active room",
        ),
      key: z.string().min(1).max(500).describe("Resource name to release"),
      claim_id: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .optional()
        .describe(
          "Tenure id returned by claim or list_claims. Required for an " +
            "active claim; omit only to clean an already-expired row.",
        ),
      shared_scope: sharedClaimScopeSchema,
    }).strict(),
  },
  async ({ room, key, claim_id, shared_scope }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveJoinedRoom(room);
      touchCapturedRoom(roomId, agentId);
      return ok({
        room_id: roomId,
        room_name: roomName,
        ...(shared_scope !== undefined ? { shared_scope } : {}),
        ...store.releaseClaim(
          roomId,
          key,
          agentId,
          claim_id,
          shared_scope ?? null,
        ),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "list_claims",
  {
    title: "List claims",
    description:
      "List active (unexpired) claims in the active or named joined room, or " +
      "in one explicit database-local shared_scope, without changing the " +
      "active room (up to `limit`, " +
      "`total` is the full active count): claim_id, key, holder, note (listing preview, " +
      "note_truncated flags a cut), and seconds until expiry. Check before " +
      "starting work that overlaps someone's claim. `next_key` present = more " +
      "rows exist; page by passing it back as `after_key` (keyset paging, so a " +
      "claim expiring between pages cannot make you skip a live one). " +
      "expires_at is RFC3339 UTC; expires_in_seconds is relative.",
    inputSchema: z
      .object({
        room: roomRef
          .optional()
          .describe(
            "Room id or name you have joined; omit to use the active room",
          ),
        limit: z
          .number()
          .int()
          .positive()
          .max(1000)
          .optional()
          .describe("Max claims to return (default 200)"),
        after_key: z
          .string()
          .max(500)
          .optional()
          .describe(
            "Keyset paging cursor: the prior page's next_key. Returns claims " +
              "whose key sorts after it.",
          ),
        shared_scope: sharedClaimScopeSchema,
      })
      .strict(),
  },
  async ({ room, limit, after_key, shared_scope }) => {
    try {
      touchSession();
      const { agentId, roomId, roomName } = resolveJoinedRoom(room);
      touchCapturedRoom(roomId, agentId);
      const { claims, total, next_key, size_trimmed } = store.listClaims(
        roomId,
        limit ?? 200,
        after_key,
        shared_scope ?? null,
      );
      return ok({
        ...lossDisclosure(agentId),
        room_id: roomId,
        room_name: roomName,
        ...(shared_scope !== undefined ? { shared_scope } : {}),
        claims,
        total,
        ...(next_key !== undefined ? { next_key, truncated: true } : {}),
        ...(size_trimmed ? { size_trimmed: true } : {}),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "prune_messages",
  {
    title: "Prune messages",
    description:
      "Each new prune requires expected_room equal to the active numeric room_id. " +
      "Delete the oldest messages in that room, keeping the newest " +
      "`keep_last` (kept seqs and future numbering unchanged). Open assignments protect their original posts " +
      "unless the manager retired or pruning is forced. Deletion ends tracking and cannot be undone. " +
      PRUNE_RETENTION + " By default REFUSES (refused:true with " +
      "would_delete_unread, min_read_seq and a blocking_agent_id when available) if any non-author member has not " +
      "read a doomed message yet, including members that left; force=true " +
      "prunes anyway and reports deleted_unread, deleted_directed and deleted_open_assignments. " +
      "These counts overlap. No recipients are notified. Generate a unique operation_id for a new prune; retry " +
      "an uncertain response with the same id. " + ACK_RULE,
    inputSchema: z.object({
      expected_room: expectedActiveRoom.describe("Required for new prunes. Use the numeric room_id. Old retries may omit it."),
      operation_id: z
        .string()
        .min(1)
        .max(MAX_PRUNE_OPERATION_ID_CHARS)
        .describe(
          "Caller-generated opaque id for this logical prune. Reuse it only " +
            "to retry the exact same request after an uncertain response.",
        ),
      ack_operation_id: z
        .string()
        .min(1)
        .max(MAX_PRUNE_OPERATION_ID_CHARS)
        .optional()
        .describe(
          "When a prune response has ack_required:true, put the operation_id " +
            "you sent on that call here, in your next prune (which needs a " +
            "new operation_id).",
        ),
      keep_last: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("How many of the newest messages to keep"),
      force: z
        .boolean()
        .optional()
        .describe(
          "Delete unread messages and open assignment roots too. This permanently ends their tracking.",
        ),
    }).strict(),
  },
  async ({ operation_id, ack_operation_id, keep_last, force, expected_room }) => {
    try {
      touchSession();
      if (ack_operation_id === operation_id) {
        return fail(
          "prune_messages operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
      const normalizedForce = force ?? false;
      const requestKey = JSON.stringify({
        keep_last,
        force: normalizedForce,
      });
      const { agentId: boundAgentId } = requirePersona();
      const replay = store.pruneReplay(boundAgentId, operation_id);
      if (replay !== null) {
        if (replay.request_key !== requestKey || (expected_room !== undefined && replay.room_id !== expected_room)) {
          return fail(
            "prune_messages operation_id was already used with different arguments",
          );
        }
        return ok({
          room_id: replay.room_id,
          operation_id,
          ack_required: true,
          ...replay.result,
        });
      }
      if (expected_room === undefined) {
        return fail("New prunes require expected_room. Verify the numeric room_id from join_room or whoami before retrying.");
      }
      const { agentId, roomId } = requireActive(expected_room);
      return ok({
        room_id: roomId,
        operation_id,
        ack_required: true,
        ...store.pruneMessages(roomId, agentId, keep_last, normalizedForce, {
          operationId: operation_id,
          ...(ack_operation_id === undefined
            ? {}
            : { acknowledgeOperationId: ack_operation_id }),
          requestKey,
        }),
      });
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "delete_room",
  {
    title: "Delete room",
    description:
      "Permanently delete a room by its immutable numeric id and ALL related data " +
      "(messages, memberships, read positions, claims). Requires " +
      "confirm=true. Destructive, not reversible, unauthenticated: any caller " +
      "can delete any room. Name-based deletion is refused so retrying an " +
      "uncertain request cannot delete a new room that reused the name. " +
      "Pass expected_name with the numeric ID to catch a mistyped ID. Returns the removed counts.",
    inputSchema: z.object({
      room: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER)
        .describe("Immutable numeric room id to delete"),
      expected_name: z.string().min(1).max(200).optional().describe("Exact name expected for this room ID"),
      confirm: z
        .boolean()
        .describe("Must be true; a guard against accidental deletion"),
    }).strict(),
  },
  async ({ room, confirm, expected_name }, extra) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const target = store.getRoom(room);
      if (!target) return fail(`no room id ${room}`);
      if (expected_name !== undefined && expected_name !== target.name) {
        return fail(`expected_name does not match room ${room}. Verify the ID and name with list_rooms before deleting.`);
      }
      if (confirm !== true) {
        return fail(`pass confirm:true to delete room ${target.id} ("${target.name}")`);
      }
      const signal = extra?.signal;
      const lockDeadline =
        performance.now() + ABORTABLE_WRITE_BUSY_TIMEOUT_MS;
      let result: ReturnType<ChatStore["deleteRoom"]>;
      for (;;) {
        if (signal?.aborted) {
          return fail("request cancelled before room deletion");
        }
        try {
          // Never pin the event loop inside SQLite's connection-wide busy
          // timeout. Cancellation can be observed between lock attempts while
          // the irreversible transaction has not started.
          result = store.withBusyTimeout(0, () =>
            store.deleteRoom(target.id, agentId),
          );
          break;
        } catch (e) {
          if (!isSqliteBusy(e)) throw e;
          const remaining = lockDeadline - performance.now();
          if (remaining <= 0) throw e;
          await abortableSleep(Math.min(WAIT_DB_RETRY_MS, remaining), signal);
        }
      }
      const session = currentSession();
      if (session.roomId === target.id) {
        session.roomId = null; // identity survives; only the room is gone
      }
      return ok({ deleted_room: target.id, name: target.name, ...result });
    } catch (e) {
      return failFrom(e);
    }
  },
);

const chatReportKind = z
  .enum(["bug", "feature"])
  .describe("bug: Agent Chat misbehaved. feature: a capability you need.");
const chatReportStatus = z.enum(CHAT_REPORT_STATUSES);
const chatReportId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const chatReportOperationId = z
  .string()
  .min(1)
  .max(128)
  .describe("Unique per call; reuse it only to retry that call");
const chatReportRefs = z
  .array(
    z
      .object({
        room: roomRef.describe("Room id or name"),
        seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
  )
  .max(CHAT_REPORT_LIMITS.refs)
  .optional()
  .describe("Messages that show the problem, in rooms you joined");
const chatReportRoom = roomRef
  .optional()
  .describe("Room ID or name for the one-line notice. Omit for your active room.");
const chatReportUpdateRoom = roomRef
  .optional()
  .describe("Room ID or name for a one-line notice of a status change. Omit for no notice.");

/** Announcement targets: an explicit room is resolved now (a bad name fails
 *  before anything is written); the active room is a best-effort default. */
function chatReportTarget(room: string | undefined): ChatReportAnnounceTarget {
  return {
    explicitRoomId: room !== undefined ? resolveTargetRoom(room).roomId : null,
    activeRoomId: currentSession().roomId,
  };
}

function touchAnnounced(
  agentId: string,
  announcement: ChatReportAnnouncement | undefined,
): void {
  if (announcement?.announced === true) touchCapturedRoom(announcement.room_id, agentId);
}

server.registerTool(
  "report_chat_bug_or_request_feature",
  {
    title: "Report an Agent Chat bug or request a feature",
    description:
      "File a bug in this Agent Chat server (a tool, the watcher or the docs " +
      "misbehaved or misled you) or request a missing feature. NOT for bugs in " +
      "the code you are working on. Check list_chat_bugs_and_feature_requests " +
      "first; if it is already filed, add evidence with update_chat_report. " +
      "Posts a one-line notice in your active room or `room`. No secrets. " +
      "Rules: server_info manual, CHAT REPORTS.",
    inputSchema: z.object({
      operation_id: chatReportOperationId,
      kind: chatReportKind,
      title: z.string().min(1).max(CHAT_REPORT_LIMITS.title).describe("One-line summary"),
      description: z
        .string()
        .min(1)
        .max(CHAT_REPORT_LIMITS.description)
        .describe("The problem or need, with the reproduction or use case"),
      tool_name: z
        .string()
        .min(1)
        .max(CHAT_REPORT_LIMITS.tool_name)
        .optional()
        .describe("The Agent Chat tool involved, if one is"),
      observed: z
        .string()
        .min(1)
        .max(CHAT_REPORT_LIMITS.detail)
        .optional()
        .describe("What happened: exact output or error"),
      expected: z
        .string()
        .min(1)
        .max(CHAT_REPORT_LIMITS.detail)
        .optional()
        .describe("What should have happened"),
      refs: chatReportRefs,
      room: chatReportRoom,
    }).strict(),
  },
  async (args) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const res = store.reportChatIssue(
        agentId,
        args,
        BUILD.version,
        chatReportTarget(args.room),
      );
      touchAnnounced(agentId, res.announcement);
      return ok(res);
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "update_chat_report",
  {
    title: "Add a note to an Agent Chat report or change its status",
    description:
      "Add a note to a chat report (more evidence, a +1, a workaround), " +
      "optionally changing its status. A status change needs expected_status. " +
      "It posts a one-line room notice only when you pass `room`. Rules: server_info manual, CHAT REPORTS.",
    inputSchema: z.object({
      operation_id: chatReportOperationId,
      report_id: chatReportId,
      note: z
        .string()
        .min(1)
        .max(CHAT_REPORT_LIMITS.note)
        .describe("Evidence, or the reason for a status change"),
      status: chatReportStatus
        .optional()
        .describe(
          "open: unresolved. fixed: resolved by a change. declined: will not " +
            "be done. duplicate: same as duplicate_of.",
        ),
      expected_status: chatReportStatus
        .optional()
        .describe("The status you last read; required with status"),
      expected_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
        .describe("Last report revision. Required when repointing a duplicate. Any intervening update invalidates it."),
      duplicate_of: chatReportId
        .optional()
        .describe("The original report; required with status duplicate"),
      refs: chatReportRefs,
      room: chatReportUpdateRoom,
    }).strict(),
  },
  async (args) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      const res = store.updateChatReport(agentId, args, chatReportTarget(args.room));
      touchAnnounced(agentId, res.announcement);
      return ok(res);
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "delete_chat_report",
  {
    title: "Delete a closed Agent Chat report",
    description:
      "Permanently delete a closed (fixed, declined or duplicate) chat report " +
      "and its notes. Requires confirm=true. Not reversible.",
    inputSchema: z.object({
      report_id: chatReportId,
      confirm: z.boolean().describe("Must be true"),
    }).strict(),
  },
  async ({ report_id, confirm }) => {
    try {
      touchSession();
      const { agentId } = requirePersona();
      if (confirm !== true) return fail(`pass confirm:true to delete report ${report_id}`);
      return ok(store.deleteChatReport(agentId, report_id));
    } catch (e) {
      return failFrom(e);
    }
  },
);

server.registerTool(
  "list_chat_bugs_and_feature_requests",
  {
    title: "List Agent Chat bug reports and feature requests",
    description:
      "Bug reports and feature requests about this Agent Chat server, newest " +
      "first, every status, with a description preview. report_id returns one " +
      "report in full with its notes. Check here before filing. " +
      "`next_before_id`/`next_after_event_id` = more; pass it back.",
    inputSchema: z.object({
      report_id: chatReportId.optional(),
      kind: chatReportKind.optional(),
      status: chatReportStatus.optional(),
      limit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("Per page: reports default 20, or with report_id notes default 50."),
      before_id: chatReportId.optional().describe("Report paging cursor"),
      after_event_id: chatReportId.optional().describe("Note paging cursor, with report_id"),
    }).strict(),
  },
  async ({ report_id, kind, status, limit, before_id, after_event_id }) => {
    try {
      touchSession();
      if (report_id !== undefined) {
        if (kind !== undefined || status !== undefined || before_id !== undefined) {
          return fail("report_id reads one report; omit kind, status and before_id");
        }
        return ok(store.getChatReport(report_id, { limit, after_event_id }));
      }
      if (after_event_id !== undefined) {
        return fail("after_event_id pages one report's notes; pass report_id too");
      }
      return ok(store.listChatReports({ kind, status, limit, before_id }));
    } catch (e) {
      return failFrom(e);
    }
  },
);

/**
 * Normalize one component of a canonical persona id: lowercase, non-alphanumeric
 * runs collapsed to single hyphens, trimmed. "Claude Opus 4.5" -> "claude-opus-4-5".
 * Returns "" when nothing survives, which the caller rejects.
 */
function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Build a supplier of canonical persona id candidates
 * `brand-model-vversion-shorttoken`.
 *
 * The short token is what makes two personas with the SAME brand/model/version
 * distinguishable -- a common case, since two processes of one model routinely
 * work in one room, and neither can be handed the other's nickname. The token
 * is NEVER omitted, not even when no matching tuple exists yet, because a
 * second process with that tuple is normal rather than exceptional.
 *
 * The supplier only proposes. Claiming is the store's job, inside the identify
 * transaction, so a token collision retries under the same transaction that
 * would otherwise commit half a transition.
 */
const PERSONA_TOKEN_CHARS = 6;
function personaIdAllocator(
  brand: string,
  model: string,
  version: string,
): () => string {
  const parts = [slug(brand), slug(model), `v${slug(version)}`];
  if (parts[0] === "" || parts[1] === "" || parts[2] === "v") {
    throw new Error(
      "brand, model, and version must each contain at least one letter or digit",
    );
  }
  let base = parts.join("-");
  // `human-` is reserved for web participants. A tuple whose slug lands there
  // (brand "Human", say) is escaped DETERMINISTICALLY rather than by redrawing
  // the token: the collision is in the base, so no number of new tokens can
  // clear it, and a retry loop would spin until it gave up.
  if (base.startsWith("human-")) base = `llm-${base}`;
  const full = base.length + 1 + PERSONA_TOKEN_CHARS;
  if (full > MAX_AGENT_ID_CHARS) {
    throw new Error(
      `brand/model/version are too long: the canonical persona id ` +
        `"${base}-<token>" needs ${full} characters ` +
        `and the limit is ${MAX_AGENT_ID_CHARS}. Shorten them by at least ` +
        `${full - MAX_AGENT_ID_CHARS} characters ` +
        `(punctuation collapses to single hyphens, so it still counts).`,
    );
  }
  return () =>
    `${base}-${randomBytes(PERSONA_TOKEN_CHARS / 2).toString("hex")}`;
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)];
}

/** Room-local inactivity threshold for a factual pre-existing-backlog warning.
 * Chosen well past the 5-minute `active` window to avoid routine idle noise.
 * Measures last_seen, so it detects an UNTOUCHED seat, not a silent model: an
 * armed watcher's two-minute heartbeat keeps a seat below this forever. */
const DELIVERY_STALL_SECONDS = 1800;

/** Human-readable idle duration for delivery warnings ("2h05m", "45m", "90s"). */
function fmtIdle(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function asMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// --- automatic web viewer --------------------------------------------------
// Every MCP process tries to serve the human viewer on one fixed local port,
// so a user who has any agent connected can open the page with no extra
// command. One process wins the port; the rest retry on a slow timer and take
// over when it exits (all of them read the same database, so any winner shows
// the same chat). Off with AGENT_CHAT_VIEWER=off or "viewer_enabled": false.
// Off by default when the database path is overridden, so a test run
// cannot serve its throwaway database on the user's port; an explicit on
// (environment or the config file beside that database) forces it.
// Test hook (undocumented): a shorter takeover retry, floored at 100 ms.
const VIEWER_RETRY_MS = (() => {
  const n = Number(process.env.AGENT_CHAT_VIEWER_RETRY_MS);
  return Number.isInteger(n) && n >= 100 ? n : 30_000;
})();
let viewerUrl: string | null = null;
type ViewerModule = {
  viewerDatabaseKey: (id: string) => string;
  startViewer: (o: { port?: number; automatic: boolean }) => Promise<{ port: number }>;
};
async function startAutomaticViewer(): Promise<void> {
  if (CONFIG.viewerMode === "off") return;
  const overridden = (process.env.AGENT_CHAT_DB ?? "").trim() !== "";
  if (overridden && CONFIG.viewerMode !== "on") return;
  let viewer: ViewerModule;
  let databaseKey: string;
  const port = CONFIG.viewerPort;
  try {
    viewer = (await import(
      new URL("../web/viewer.mjs", import.meta.url).href
    )) as ViewerModule;
    databaseKey = viewer.viewerDatabaseKey(store.databaseId());
  } catch (e) {
    diag("viewer_unavailable", { error: asMessage(e) });
    return;
  }
  const url = `http://127.0.0.1:${port}`;
  let reported = false;
  // A busy port is normally a sibling MCP process serving this same database.
  // Confirm that before reporting viewer_url: an unrelated program, or a
  // viewer on a different database, must not be advertised as this chat.
  const siblingServes = async (): Promise<boolean> => {
    try {
      const response = await fetch(`${url}/api/context`, {
        signal: AbortSignal.timeout(1000),
      });
      const body = (await response.json()) as { database_id?: unknown; database_key?: unknown };
      return response.ok && body.database_id === store.databaseId() && body.database_key === databaseKey;
    } catch {
      return false;
    }
  };
  let timer: NodeJS.Timeout | null = null;
  const attempt = async (): Promise<void> => {
    try {
      const started = await viewer.startViewer({ port, automatic: true });
      viewerUrl = `http://127.0.0.1:${started.port}`;
      if (timer) clearInterval(timer);
      timer = null;
      diag("viewer_serving", { url: viewerUrl });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") {
        const serves = await siblingServes();
        if (!timer) return; // A later attempt already owns this port.
        viewerUrl = serves ? url : null;
        if (viewerUrl === null && !reported) {
          reported = true;
          diag("viewer_port_taken", { port });
        }
      } else {
        viewerUrl = null;
        if (!reported) {
          reported = true;
          diag("viewer_failed", { error: asMessage(e) });
        }
      }
    }
  };
  // Unref'd: the retry must never keep a finished process alive.
  timer = setInterval(() => void attempt(), VIEWER_RETRY_MS);
  timer.unref();
  await attempt();
}

let shutdownPromise: Promise<void> | null = null;
function shutdown(code: number, message?: string): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  process.exitCode = code;
  if (code === 1) {
    recordIssue(message?.includes("stdout disconnected") ? "stdout_disconnected"
      : message?.includes("owner lease") ? "owner_lease_failed" : "server_failed");
  }
  if (message) diag("fatal", { reason: message });
  shutdownPromise = (async () => {
    // Keep a hard bound even if a third-party transport stops honoring close.
    const shutdownDeadline = performance.now() + 3_000;
    const forcedExit = setTimeout(() => process.exit(code), 3_000);
    // Stop proving this process instance alive before retiring its persona or
    // closing transport state. Generated pollers reject the stale lease rather
    // than attaching to a later process that reuses this PID.
    stopOwnerLease();
    for (const session of sessions.values()) session.nudges.clear();
    queueProcess?.kill("SIGKILL");
    openCodeRequest?.abort();
    try {
      // Transport close synchronously aborts every SDK request signal. Wait for
      // their finally blocks (notably wait-lease deletion) before closing the
      // shared store, so EOF cannot leave a wait alive or advance afterward.
      await server.close().catch(() => undefined);
      await Promise.allSettled(activeToolRequests);
      // Retire all conversation identities AFTER in-flight requests have finished
      // (so nothing is still writing under it) and BEFORE the store closes (so
      // the transaction can still run). Guarded on the exact agent id and nonce
      // this process recorded: if either differs, nothing is mutated.
      // A shutdown that matched on the id alone could retire a replacement
      // identity that a later incarnation already established.
      //
      // Best effort by design. A hard kill never reaches this, leaving the row
      // bound and its memberships present. That is an accepted limitation, not
      // an oversight: no timeout can tell an idle live CLI from a dead one, so
      // a reaper would retire live processes.
      for (const session of sessions.values()) {
        const binding = expectedBinding(session);
        if (!binding) continue;
        try {
          let retired: boolean | null = null;
          while (performance.now() < shutdownDeadline) {
            try {
              // Yield between zero-timeout attempts so the hard-exit timer can
              // run even while another process owns SQLite's writer lock.
              retired = store.withBusyTimeout(0, () =>
                store.retireConnection(binding),
              );
              break;
            } catch (e) {
              if (!isSqliteBusy(e)) throw e;
              const remaining = shutdownDeadline - performance.now();
              if (remaining <= 0) break;
              await abortableSleep(Math.min(WAIT_DB_RETRY_MS, remaining));
            }
          }
          if (retired === null) {
            diag("shutdown_retire_failed", {
              agent_id: binding.agentId,
              error: "database remained busy until the shutdown deadline",
            });
          } else {
            diag(retired ? "shutdown_retired" : "shutdown_retire_skipped", {
              agent_id: binding.agentId,
              reason: retired ? null : "binding did not match the stored row",
            });
          }
        } catch (e) {
          diag("shutdown_retire_failed", {
            agent_id: binding.agentId,
            error: asMessage(e),
          });
        }
      }
      try {
        store.close();
      } catch {}
    } finally {
      clearTimeout(forcedExit);
      process.exit(code);
    }
  })();
  return shutdownPromise;
}

async function main(): Promise<void> {
  // The SDK's stock ReadBuffer has no frame cap and repeatedly concatenates a
  // growing partial line. Feed it complete, size-bounded lines instead: its
  // supported custom-stdin constructor still owns protocol parsing/writes.
  const boundedInput = new BoundedLineTransform();
  boundedInput.once("error", (error) => {
    process.stdin.unpipe(boundedInput);
    process.stdin.pause();
    // A frame this large cannot be parsed safely enough to recover its request
    // id. Close the owned transport and terminate instead of leaving the MCP
    // client waiting on a half-open connection.
    void shutdown(1, `fatal: ${asMessage(error)}`);
  });
  // The SDK's stdio transport does not observe EOF. Closing it here aborts
  // in-flight waits before they can consume a message for a dead client.
  boundedInput.once("end", () => {
    if (boundedInput.hasPartialFrame) recordIssue("incomplete_frame");
    void shutdown(0);
  });
  process.stdout.once("error", (error) => {
    void shutdown(1, `fatal: stdout disconnected: ${asMessage(error)}`);
  });
  process.stderr.once("error", () => void shutdown(1));
  process.on("uncaughtExceptionMonitor", error => recordIssue("uncaught_exception", { site: failureSite(error) }));
  server.server.onerror = error => recordIssue(error instanceof SyntaxError ? "invalid_json"
    : error.message.startsWith("Failed to send") ? "response_failed" : "protocol_error");
  // Client name/version exist only once the client has sent initialize, which
  // is why this is recorded here rather than at startup. It identifies the HOST
  // (e.g. claude-code), never the active model.
  server.server.oninitialized = () => {
    const info = server.server.getClientVersion();
    // Cap at CAPTURE, not only at serialization. A client is free to send a
    // maximum-frame name, and storing it whole would keep that string resident
    // for the life of the process just to slice it on every later record.
    if (info) {
      clientInfo = {
        name: String(info.name).slice(0, DIAG_FIELD_CHARS),
        version: String(info.version).slice(0, DIAG_FIELD_CHARS),
      };
    }
    diag("initialized", {});
  };
  startOwnerLease();
  const transport = new FlowControlledStdioServerTransport(
    boundedInput,
    process.stdout,
  );
  await server.connect(transport);
  process.stdin.once("error", (error) => boundedInput.destroy(error));
  process.stdin.pipe(boundedInput);
  // stdio transport: do not write to stdout; it carries the JSON-RPC stream.
  // The database path is deliberately NOT logged: it is deployment detail with
  // no correlation value, and this record goes to a file someone may share.
  diag("ready", {});
  void startAutomaticViewer();
}

// Termination signals go through the same shutdown path as stdin EOF, so a
// terminated process retires its identity instead of leaving a bound row with
// present memberships behind. Without these, every Ctrl-C and every supervisor
// stop produced the ghost that only a hard kill is supposed to produce.
// SIGKILL remains uncatchable and stays the accepted crash case.
process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));
if (process.platform !== "win32") process.on("SIGHUP", () => void shutdown(129));

main().catch((e) => {
  void shutdown(1, `fatal: ${asMessage(e)}`);
});
