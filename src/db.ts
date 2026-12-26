import type Database from "better-sqlite3";
import { AGENT_CHAT_APPLICATION_ID, checkDbFiles, openDatabase, recoveryFile } from "../web/sqlite-native.mjs";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { assertWellFormedUtf16, assertWellFormedJsonValue } from "./unicode.js";

/**
 * Resolve the shared database file. All agents on a machine talk through one
 * file by default; override with AGENT_CHAT_DB for isolated rooms / testing.
 * Always ABSOLUTE: a relative override would point tools launched from other
 * working directories (the poller, most commonly) at a different file.
 */
function resolveDbPath(): string {
  const override = process.env.AGENT_CHAT_DB;
  if (override && override.trim().length > 0) {
    const t = override.trim();
    // The ":memory:" sentinel is not a filesystem path. (SQLite "file:" URIs
    // are NOT special-cased: this open does not enable URI parsing, so they
    // are literal filenames and get resolved like any other path.)
    if (t === ":memory:") return t;
    return resolve(t);
  }
  return join(homedir(), ".agent-chat-mcp", "chat.db");
}

/** Application safety cap. SQLite's ~1 GB theoretical ceiling is not a safe
 * API limit: JSON parsing, validation, binding, WAL, and FTS can hold several
 * copies of one body at once. */
export const MAX_MESSAGE_BODY_BYTES = 10_000_000;
/** Crossed-message previews ride inside a post response rather than a paged
 * read, so keep each body small and the aggregate response separately capped. */
export const MAX_CROSSED_PREVIEW_CHARS = 2_000;
/** Public MCP/store caps used to keep direct callers from bypassing bounded
 * reads with values the tool schemas would reject. */
const MAX_BULK_RESULT_CHARS = 400_000;
const MIN_NONADVANCING_RESULT_CHARS = 1_000;
const MAX_BULK_READ_ROWS = 500;
const MAX_GET_MESSAGE_CHARS = 400_000;
const MESSAGE_BODY_CHUNK_CODEPOINTS = 768;
export const MAX_RECIPIENT_IDS = 100;
export const MAX_LIST_ROOMS = 1_000;
/** A cross-room FTS query expands one bound value per selected room. */
export const MAX_SEARCH_ROOMS = 20;
/** Caller-supplied post idempotency keys are opaque, room/author scoped, and
 * intentionally small enough to keep the sparse unique index cheap. */
export const MAX_CLIENT_MESSAGE_ID_CHARS = 200;
/** A catch-up operation id is caller-generated and opaque. It only needs to
 * be large enough for a UUID plus a short caller prefix. */
export const MAX_CATCH_UP_OPERATION_ID_CHARS = 128;
/** Internal normalized request fingerprint stored beside one pending result. */
const MAX_CATCH_UP_REQUEST_KEY_CHARS = 4_000;
/** Prune retries use the same opaque-id sizing rule as catch_up, but keep a
 * separate constant because the two public protocols can evolve independently. */
export const MAX_PRUNE_OPERATION_ID_CHARS = 128;
const MAX_PRUNE_REQUEST_KEY_CHARS = 1_000;
const MAX_PRUNE_RESULT_CHARS = 1_000;
export const MAX_MARK_READ_OPERATION_ID_CHARS = 128;
const MAX_MARK_READ_REQUEST_KEY_CHARS = 1_000;
const MAX_MARK_READ_RESULT_CHARS = 1_000;

function requireIntegerInRange(
  value: number,
  name: string,
  min: number,
  max: number,
): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** Persona/human id cap. Exported because the server SIZES the canonical id it
 * generates against it before allocating, rather than discovering the overflow
 * as a store assertion after the fact. */
export const MAX_AGENT_ID_CHARS = 200;

/**
 * Longest human BASE name, derived from MAX_AGENT_ID_CHARS rather than chosen:
 * the canonical id is `human-` + base + `-` + ordinal, and the widest ordinal
 * is Number.MAX_SAFE_INTEGER at 16 digits.
 *
 *   6 ("human-") + 177 (base) + 1 ("-") + 16 (ordinal) = 200
 *
 * The complete candidate is still validated before insertion; this bound only
 * guarantees no VALID base can be rejected later by the id cap.
 */
export const MAX_HUMAN_BASE_CHARS = 177;

/** Above this body length the store's json well-formedness re-validation is
 *  skipped: parsing a ~GB body into memory to walk it would defeat the
 *  memory-bounded read design, and such a caller owns validation (the MCP
 *  handler validates pre-serialization, independent of size). */
const JSON_VALIDATE_MAX_CHARS = 1_000_000;

/**
 * Default serialized-size budget for bulk message reads (catch_up,
 * read_history, get_thread replies, search_messages). Count UTF-16 code
 * units of JSON.stringify(x), independent of wire bytes and client token
 * limits. A client can still hide a large result after catch_up commits.
 * Keep the replay and its sequence range available until acknowledgement.
 */
export const DEFAULT_MAX_BYTES = 100_000;

// EXACT worst-case envelopes: the serialized size of each bulk-read response
// with an empty messages array and every scalar at its widest legal value
// (MAX_SAFE_INTEGER = 16 digits, wider than any real seq/count; "false" is
// wider than "true"). max_bytes minus the envelope is the budget handed to
// boundByBytes, which itself charges the array brackets and commas, so the
// WHOLE response honors max_bytes -- approximate reserves kept leaking
// single-digit overruns (50 rows = 51 uncounted separator chars).
const WIDE = Number.MAX_SAFE_INTEGER;
// "[]" subtracted where boundByBytes charges the brackets itself.
const CATCH_UP_ENVELOPE =
  JSON.stringify({
    messages: [],
    new_last_read_seq: WIDE,
    remaining: WIDE,
    advanced: false,
    byte_limited: true,
  }).length - 2;
const CATCH_UP_SUMMARY_ENVELOPE =
  JSON.stringify({
    messages: [],
    new_last_read_seq: WIDE,
    remaining: WIDE,
    advanced: false,
    byte_limited: true,
    rooms_with_unread: [],
    rooms_with_unread_truncated: true,
  }).length - 2;
const PRIORITY_CATCH_UP_ENVELOPE =
  JSON.stringify({
    messages: [],
    new_last_read_seq: WIDE,
    remaining: WIDE,
    advanced: false,
    byte_limited: true,
    lossy: false,
    priority_only: false,
    skipped_count: WIDE,
    qualifying_remaining: WIDE,
    cutoff_seq: WIDE,
  }).length - 2;
const PRIORITY_CATCH_UP_SUMMARY_ENVELOPE =
  JSON.stringify({
    messages: [],
    new_last_read_seq: WIDE,
    remaining: WIDE,
    advanced: false,
    byte_limited: true,
    lossy: false,
    priority_only: false,
    skipped_count: WIDE,
    qualifying_remaining: WIDE,
    cutoff_seq: WIDE,
    rooms_with_unread: [],
    rooms_with_unread_truncated: true,
  }).length - 2;
const HISTORY_ENVELOPE =
  JSON.stringify({
    messages: [],
    oldest_seq: WIDE,
    has_more: false,
    byte_limited: true,
  }).length - 2;
const SEARCH_ENVELOPE =
  JSON.stringify({
    matches: [],
    byte_limited: true,
    next_offset: WIDE,
    search_snapshot: "f".repeat(64),
  }).length - 2;
const SEARCH_SNAPSHOT_RE = /^[0-9a-f]{64}$/;
// by_room's placeholder 0 (1 char) is subtracted; its real serialized length
// (brackets included) is measured and charged at call time.
const MENTIONS_ENVELOPE =
  JSON.stringify({
    messages: [],
    total_directed: WIDE,
    next_after_id: WIDE,
    by_room: 0,
    by_room_truncated: true,
    byte_limited: true,
  }).length -
  2 -
  1;
const THREAD_ENVELOPE =
  JSON.stringify({
    message: 0,
    parent: 0,
    replies: [],
    replies_capped: false,
    byte_limited: true,
  }).length -
  2 -
  2;
/** Serialized array allowance within which boundByBytes can fit any legal
 *  first row as a stub. It includes the array's two brackets, so boundByBytes
 *  passes STUB_ALLOWANCE - 2 as the row budget (fixed fields ~430 worst case). */
const STUB_ALLOWANCE = 500;

/** Smallest budget that can safely carry catch_up's fixed fields plus one
 *  shrunk message stub. The MCP wrapper subtracts its own routing/wait
 *  metadata before entering the advancing transaction; if less than this
 *  remains it must reject the call rather than advance past an undeliverable
 *  page. */
export const MIN_CATCH_UP_RESULT_BUDGET =
  Math.max(CATCH_UP_ENVELOPE, PRIORITY_CATCH_UP_ENVELOPE) + STUB_ALLOWANCE;

/**
 * A persona-authored operation was refused because the authority it captured is
 * no longer valid. Terminal by contract for THAT operation: retrying it cannot
 * succeed. A distinct class (not a bare Error) so the MCP layer can render it
 * as `persona_lost` without string-matching a message.
 *
 * Three distinguishable states reach this, and they are not the same thing:
 *
 *  - the agents row is GONE (`missing` true). Nothing to act as.
 *  - the row is TERMINALLY RETIRED (`retired` true). It keeps its history and
 *    its non-advancing reads, but it can never act again.
 *  - the row is live but the caller's recorded BINDING does not describe it
 *    (both booleans false). The identity exists and is not retired; this
 *    particular captured binding is simply not the one that owns it.
 *
 * This class deliberately carries NO process-recovery advice. Whether a caller
 * should restart depends on session state only the MCP layer can see -- a late
 * request from a superseded identity can arrive at a process that is perfectly
 * healthy under a newer one.
 */
export type PersonaLossReason = "missing" | "retired" | "binding_mismatch";

export class PersonaLostError extends Error {
  readonly agentId: string;
  readonly reason: PersonaLossReason;
  /** The agents row is gone entirely. */
  readonly missing: boolean;
  /** The row exists and is terminally retired. */
  readonly retired: boolean;
  constructor(agentId: string, reason: PersonaLossReason) {
    super(
      // Describes ONLY the lost identity and the operation that failed. It
      // deliberately gives no process-recovery advice: whether the caller
      // should restart depends on session state this layer cannot see, and an
      // unconditional "call identify_persona" would contradict the fact that a
      // process still holding this dead binding is exactly the case where
      // identify_persona must fail.
      reason === "missing"
        ? `persona "${agentId}" no longer exists, so this operation cannot proceed`
        : reason === "retired"
          ? `persona "${agentId}" was terminally retired and can never act ` +
            `again; its history stands, but it cannot post, advance a read ` +
            `marker, claim, or join`
          : `persona "${agentId}" exists and is live, but it is not the ` +
            `identity this operation was issued under; that authority is gone ` +
            `and retrying this operation cannot restore it`,
    );
    this.name = "PersonaLostError";
    this.agentId = agentId;
    this.reason = reason;
    // Derived here rather than passed, so the two can never both be true: a
    // row cannot be simultaneously absent and retired, and a live-row binding
    // mismatch is neither.
    this.missing = reason === "missing";
    this.retired = reason === "retired";
  }
}

/**
 * This process generated a connection nonce that some row already carries,
 * BEFORE it had bound anything.
 *
 * Thrown, not silently resolved, because the only correct response lives in the
 * process that owns the nonce: generate another one and identify again. The
 * store must never attach to a row merely because its nonce matches, which is
 * exactly what a "reuse the matching row" fallback would do -- and that row
 * belongs to a different process incarnation. Reachable only while unbound; a
 * bound process compares against the binding it recorded.
 */
export class ConnectionNonceCollisionError extends Error {
  readonly connectionId: string;
  constructor(connectionId: string) {
    super(
      `connection nonce ${connectionId} is already recorded against another ` +
        `persona row; regenerate it and identify again`,
    );
    this.name = "ConnectionNonceCollisionError";
    this.connectionId = connectionId;
  }
}

/**
 * Nickname allocation exhausted its candidates inside the identify transaction.
 *
 * The six-hex token is only 24 bits, so a collision is a normal event and the
 * caller retries with a fresh candidate. Running out means the id space for
 * this tuple is genuinely saturated (or the candidate supplier is broken), and
 * the transaction rolls back rather than committing a half-transition.
 */
export class NicknameExhaustedError extends Error {
  constructor(attempts: number) {
    super(
      `could not allocate a free persona nickname after ${attempts} attempts; ` +
        `no identity was created and any prior binding is unchanged`,
    );
    this.name = "NicknameExhaustedError";
  }
}

/** Serialized-size budget for a metadata listing's row ARRAY, leaving room for
 *  the response envelope (total, truncated/size_trimmed flags) AND the keyset
 *  paging cursor, so the WHOLE response stays under DEFAULT_MAX_BYTES. The
 *  reserve covers a worst-case cursor: list_claims' next_key is a claim key up
 *  to 500 chars, which JSON-escaping can inflate ~6x on control-heavy input. */
const LIST_ROW_BUDGET = DEFAULT_MAX_BYTES - 4000;

/** Field and growth caps for chat reports, shared with the tool schemas.
 *  Per-persona caps reset when a process takes a new persona; the totals are
 *  the real bound, and delete_chat_report on closed reports is the exit. */
export const CHAT_REPORT_LIMITS = {
  title: 200,
  description: 8000,
  detail: 4000,
  tool_name: 64,
  note: 4000,
  refs: 8,
  preview: 300,
  per_agent: 50,
  total: 10_000,
  events_per_report: 200,
  events_per_agent: 200,
  events_total: 100_000,
} as const;
export const CHAT_REPORT_STATUSES = ["open", "fixed", "declined", "duplicate"] as const;
export type ChatReportKind = "bug" | "feature";
export type ChatReportStatus = (typeof CHAT_REPORT_STATUSES)[number];
/** A message the report points at, named the way agents see messages. */
export type ChatReportRefInput = { room: string; seq: number };
/** Where an announcement may go. explicitRoomId is the caller's `room`: it
 *  must succeed or nothing is written. activeRoomId is a best-effort
 *  default; a failure there is reported, not thrown. */
export type ChatReportAnnounceTarget = {
  explicitRoomId: number | null;
  activeRoomId: number | null;
};
export type ChatReportAnnouncement =
  | { announced: true; room_id: number; room_name: string | null; seq: number | null; gone?: true }
  | { announced: false; reason?: string };
export type ChatReportInput = {
  operation_id: string;
  kind: ChatReportKind;
  title: string;
  description: string;
  tool_name?: string;
  observed?: string;
  expected?: string;
  refs?: ChatReportRefInput[];
  room?: string;
};
export type ChatReportUpdateInput = {
  operation_id: string;
  report_id: number;
  note: string;
  status?: ChatReportStatus;
  expected_status?: ChatReportStatus;
  expected_revision?: number;
  duplicate_of?: number;
  refs?: ChatReportRefInput[];
  room?: string;
};
export type ChatReportRef = { room_id: number; seq: number; gone?: true };
export type ChatReportSummary = {
  report_id: number;
  revision: number;
  kind: ChatReportKind;
  status: ChatReportStatus;
  duplicate_of?: number;
  title: string;
  description: string;
  description_truncated?: true;
  tool_name: string | null;
  reporter: string;
  brand: string | null;
  model: string | null;
  version: string | null;
  server_version: string;
  note_count: number;
  created_at: string;
  last_activity_at: string;
};
export type ChatReportEvent = {
  event_id: number;
  by: string;
  brand: string | null;
  model: string | null;
  version: string | null;
  note: string;
  old_status?: ChatReportStatus;
  new_status?: ChatReportStatus;
  duplicate_of?: number;
  refs?: ChatReportRef[];
  created_at: string;
};

/**
 * Slice s to at most `end` UTF-16 code units, backing off one unit when the
 * cut would split a surrogate pair: a lone surrogate is not valid Unicode,
 * renders as U+FFFD, and non-JS clients (Python most commonly) can crash
 * re-encoding it. Applies to every preview/shrink cut; get_message offset
 * walks keep their own boundary logic (the caller's offset is a contract).
 */
function safeCut(s: string, end: number): string {
  if (end <= 0) return "";
  if (end >= s.length) return s;
  const c = s.charCodeAt(end - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? end - 1 : end);
}

/**
 * Slice s to its first `n` CODEPOINTS (characters), the unit get_message and the
 * reported `length` field use. preview_chars is a codepoint budget, so cutting
 * in codepoints keeps preview length and reported length in the same unit (an
 * emoji counts once, not twice). Iterating by codepoint never splits a surrogate
 * pair, and it stops after n codepoints, so cost is O(n) not O(|s|) -- safe on a
 * body up to the fetch cap.
 */
function cutToCodepoints(s: string, n: number): string {
  if (n <= 0) return "";
  let count = 0;
  let units = 0;
  for (const ch of s) {
    if (count >= n) break;
    units += ch.length;
    count++;
  }
  return units >= s.length ? s : s.slice(0, units);
}

/** Extract a bounded codepoint window without constructing an Array from the
 *  whole string. Callers pass either one small body or a bounded run of body
 *  chunks, so this never scans an unbounded prefix. */
function sliceCodepoints(s: string, start: number, count: number): string {
  if (count <= 0) return "";
  let codepoints = 0;
  let units = 0;
  let fromUnits = start === 0 ? 0 : -1;
  let toUnits = s.length;
  for (const ch of s) {
    if (codepoints === start) fromUnits = units;
    if (codepoints === start + count) {
      toUnits = units;
      break;
    }
    units += ch.length;
    codepoints++;
  }
  if (fromUnits < 0 && codepoints === start) fromUnits = units;
  return fromUnits < 0 ? "" : s.slice(fromUnits, toUnits);
}

function needsMessageBodyChunks(body: string): boolean {
  let codepoints = 0;
  for (const _ of body) {
    codepoints++;
    if (codepoints > MESSAGE_BODY_CHUNK_CODEPOINTS) return true;
  }
  return false;
}

/** Store fixed-codepoint chunks after the owning message insert, inside the
 *  same transaction. Only bodies larger than one chunk call this helper. */
function insertMessageBodyChunks(
  db: Database.Database,
  messageId: number,
  body: string,
): void {
  const insert = db.prepare(
    `INSERT INTO message_body_chunks (message_id, chunk_no, body)
     VALUES (?, ?, ?)`,
  );
  let chunkNo = 0;
  let chunkStart = 0;
  let chunkEnd = 0;
  let codepoints = 0;
  for (const ch of body) {
    chunkEnd += ch.length;
    codepoints++;
    if (codepoints === MESSAGE_BODY_CHUNK_CODEPOINTS) {
      insert.run(messageId, chunkNo++, body.slice(chunkStart, chunkEnd));
      chunkStart = chunkEnd;
      codepoints = 0;
    }
  }
  if (chunkStart < body.length) {
    insert.run(messageId, chunkNo, body.slice(chunkStart));
  }
}

/**
 * Reject text SQLite cannot round-trip losslessly, at WRITE time, so a read
 * never silently loses data:
 *  - U+0000 (NUL): SQLite's string functions are C NUL-terminated, so
 *    substr()/length() stop at the first NUL. A body "abc\0def" reads back as
 *    "abc" with no truncation flag, and catch_up advances the marker past it,
 *    so "def" is unrecoverable. Every capped reader has this hazard.
 *  - lone surrogate: not valid Unicode; SQLite renormalizes it to the
 *    replacement character, so the stored value's length diverges from the
 *    JS length we stamped, corrupting truncation/paging math.
 * Failing loud at write is the only safe option: stripping mutates the
 * caller's content, and there is no faithful storage for these.
 */
function assertStorable(value: string | null, field: string): void {
  if (value === null) return;
  if (value.indexOf("\u0000") !== -1) {
    throw new Error(
      `${field} contains a NUL character (U+0000), which SQLite cannot store without silently truncating; remove it`,
    );
  }
  assertWellFormedUtf16(value, field);
}

/**
 * Enforce the MCP layer's metadata length caps in the store too (character =
 * UTF-16 units, the same unit zod's .max counts): the listing byte budgets
 * assume them. fitRows always keeps at least one row (paging must progress)
 * and LIST_ROW_BUDGET's cursor reserve assumes a claim key <= 500 chars, so a
 * direct store caller (web viewer, tests) writing a 120k-char key shipped an
 * over-budget listing no MCP input could ever produce. Message bodies use the
 * separate MAX_MESSAGE_BODY_BYTES safety cap and are shrunk at read time.
 */
function assertMaxLen(value: string | null, field: string, max: number): void {
  if (value !== null && value.length > max) {
    throw new Error(`${field} exceeds ${max} characters`);
  }
}

function assertSharedClaimScope(scope: string | null): void {
  assertStorable(scope, "shared claim scope");
  assertMaxLen(scope, "shared claim scope", 200);
  if (scope !== null && scope.trim() === "") {
    throw new Error("shared claim scope must not be blank");
  }
}

/**
 * NULL is the only way to say "no role". An empty or whitespace-only string is
 * a third state that renders as no role while still being a set value, so the
 * membership row would report a role that no listing can show and no filter can
 * match. Rejected at the store, not just at the tool schema, so a direct-store
 * caller cannot create the state either.
 */
function assertRole(role: string | null): void {
  if (role !== null && role.trim() === "") {
    throw new Error("role must be a non-blank string, or null to clear it");
  }
}

/**
 * Trim a metadata listing to a serialized-size budget, dropping WHOLE rows off
 * the end (still reachable via offset paging). The per-row preview caps bound
 * one row, but control-heavy metadata serializes ~6x, so 200 rows could still
 * blow past any client output cap; this caps the response itself. Keeps at
 * least one row so a page is never empty.
 *
 * Linear: each row is serialized ONCE and its size accumulated (brackets +
 * per-element comma charged like boundByBytes), instead of re-serializing the
 * whole shrinking array on every pop -- the quadratic version took ~1.3s to
 * trim 1000 control-heavy rooms.
 */
function fitRows<T>(rows: T[], budget: number): { rows: T[]; sizeTrimmed: boolean } {
  const kept: T[] = [];
  let used = 2; // the array's own brackets
  let sizeTrimmed = false;
  for (const r of rows) {
    const size = JSON.stringify(r).length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && used + size > budget) {
      sizeTrimmed = true;
      break; // rows are appended in order, so the rest are droppable/pageable
    }
    kept.push(r);
    used += size;
  }
  return { rows: kept, sizeTrimmed };
}

/**
 * Fit an unread-room summary to a byte budget: drop whole rows with fitRows,
 * then, because fitRows always keeps one, halve a lone survivor's `name` until
 * the MEASURED serialized size fits. A fixed code-unit cut under-counts JSON
 * escaping, so a control-heavy name slipped past it; room_id stays the stable
 * key, and the caller keeps its own reason-for-truncation flag separate.
 */
function fitRoomSummary<T extends { name: string }>(
  rooms: T[],
  budget: number,
): { rooms: T[]; sizeTrimmed: boolean } {
  const fitted = fitRows(rooms, budget);
  const kept = fitted.rows;
  if (kept.length === 1 && JSON.stringify(kept).length > budget) {
    let entry = { ...kept[0] };
    while (JSON.stringify([entry]).length > budget && entry.name.length > 0) {
      entry = {
        ...entry,
        name: safeCut(entry.name, Math.floor(entry.name.length / 2)),
      };
    }
    kept[0] = entry;
    return { rooms: kept, sizeTrimmed: true };
  }
  return { rooms: kept, sizeTrimmed: fitted.sizeTrimmed };
}

export type RoomRow = {
  id: number;
  name: string;
  description: string | null;
  pinned: string | null;
  handoff_seq: number | null;
  handoff_source_author: string | null;
  handoff_revision: number;
  handoff_updated_by: string | null;
  handoff_updated_at: string | null;
  created_at: string;
};

export type RoomSummary = Pick<
  RoomRow,
  "id" | "name" | "description" | "pinned" | "created_at"
> & {
  members: number;
  messages: number;
  last_activity: string | null;
  /** Present when the listing preview cut a long pinned/description; the
   *  full text is returned by join_room. */
  pinned_truncated?: boolean;
  description_truncated?: boolean;
};

export type RoomHandoff = {
  revision: number;
  updated_by: string | null;
  updated_at: string | null;
  source: {
    room_id: number;
    room_name: string;
    seq: number;
    from: string;
    available: boolean;
    author_retired: boolean;
    author_missing: boolean;
  } | null;
};

export type SetRoomHandoffResult =
  | { updated: true; handoff: RoomHandoff }
  | {
      updated: false;
      conflict: "stale_revision";
      current_revision: number;
    };

/** A row of the agents table: one PERSONA, LLM or human. */
export type PersonaRow = {
  id: string;
  /** 1 for a web participant. Humans carry the base/ordinal pair and no LLM
   *  tuple, connection, or retirement; the table CHECK enforces that all three
   *  legal shapes stay whole. */
  is_human: number;
  brand: string | null;
  model: string | null;
  version: string | null;
  /** The MCP stdio server PROCESS INCARNATION that currently holds this LLM
   *  identity. Internal: never rendered into a tool response, viewer payload,
   *  message column, or listing. Non-null does NOT mean the process is alive --
   *  a hard kill leaves the value behind, and nothing may read it as liveness
   *  or as authority (no caller can submit one). */
  connection_id: string | null;
  /** Human rows only: the base name the viewer submitted, case preserved. */
  human_base: string | null;
  /** Human rows only: the allocated ordinal. `id` is base + ordinal. */
  human_ordinal: number | null;
  /** LLM rows only: set once, terminally. A retired identity can never post,
   *  advance a read marker, claim, join, or bind again, and is never revived. */
  retired_at: string | null;
  description: string | null;
  created_at: string;
};

/** The process-recorded binding an identify call is asserting. Null before this
 *  process has ever bound. BOTH fields must match the stored row: a nonce match
 *  alone is not proof this process owns the row, and neither is an id match.
 *
 *  An agent_id is allocated once, never deleted, never reinserted, and never
 *  rebound, so it has exactly one tenure for the life of the database. The
 *  stale-operation fence is therefore the id itself plus the row's live state:
 *  a superseded operation carries an id that is now retired. */
export type ExpectedBinding = {
  agentId: string;
  connectionId: string;
};

/** What `identifyPersona` did. `identityChanged` distinguishes a transition
 *  (old nickname retired, new one allocated) from plain idempotent reuse. */
export type IdentifyResult = {
  persona: PersonaRow;
  bindingReused: boolean;
  identityChanged: boolean;
  previousAgentId?: string;
  previousRoomCount?: number;
  previousRoomNames?: string[];
  previousRoomNamesTruncated?: boolean;
};

/** Bounded list of a retired identity's former rooms carried in the transition
 *  response. The cap exists because a persona can be present in an unbounded
 *  number of rooms and the response must stay inside the client output cap. */
export const MAX_PREVIOUS_ROOM_NAMES = 200;

export type AgentRow = {
  id: string;
  brand: string | null;
  model: string | null;
  version: string | null;
  is_human: boolean;
  /** ROOM-LOCAL: this persona's role in the listed room, not a global one. */
  role: string | null;
  /** Listing preview (cut at 300 chars, flagged below). */
  description: string | null;
  description_truncated?: boolean;
  joined_at: string;
  last_read_seq: number;
  last_seen: string | null;
  idle_seconds: number | null;
  present: boolean;
  active: boolean;
  /** True while an unexpired best-effort blocking catch_up wait lease exists
   *  in this room (see RecipientStatus.watching). */
  watching: boolean;
  /** This LLM identity was terminally retired. Its membership row is retained
   *  as history (joined_at, role, final cursor), so it still appears here, but
   *  a retired row is always present:false, active:false, watching:false. */
  retired: boolean;
};

export type RecipientStatus = {
  id: string;
  /** unknown = never joined, left = joined then left, idle = present but not
   *  seen recently, active = present and recently seen OR carrying an
   *  unexpired best-effort wait lease.
   *
   *  "Seen recently" is LISTENER recency, not model activity: an MCP call from
   *  the bound runtime sets it, and so does the two-minute heartbeat of an
   *  armed watcher. So `active` means a runtime exists and is reachable. It is
   *  not evidence that the model is reasoning, reading, or able to wake, and a
   *  seat with a live watcher reads `active` no matter how long the model
   *  behind it has been silent. `watching` is the stronger claim.
   *
   *  retired is TERMINAL and distinct from both: `unknown` means no such
   *  identity or no participation here, `left` means it can come back, and
   *  `retired` means the nickname is real, its history stands, and it can
   *  never receive work again. Collapsing retired into left would tell a
   *  poster to wait for a reader that cannot return. */
  status: "active" | "idle" | "left" | "retired" | "unknown";
  present: boolean;
  idle_seconds: number | null;
  last_read_seq: number | null;
  /** Room messages already past this recipient's read marker (0 = fully
   *  caught up). Computed at call time; post_message samples it after its new
   *  row is inserted, inside that same transaction. null for unknown. */
  marker_behind: number | null;
  /** True while the recipient has an unexpired best-effort blocking catch_up
   *  wait lease in this room. It is not an acknowledgement or delivery
   *  guarantee and may briefly outlive cancellation or hard termination.
   *  Never produced by detached pollers. */
  watching: boolean;
};

export type PendingCursor = {
  oldest_unix: number;
  agent_id: string;
  room_id: number;
};

type PendingDirectedRow = {
  agent_id: string;
  room_id: number;
  room_name: string;
  directed_unread: number;
  oldest_seq: number;
  oldest_seq_unix: number;
  oldest_unix: number;
  idle_seconds: number | null;
  last_read_seq: number;
};

export type ReplyRef = {
  seq: number;
  from: string | null;
  preview: string;
  /** Present when preview is empty because the parent was addressed to other
   *  people; says how to read it. */
  preview_withheld?: string;
};

export const ASSIGNMENT_ACTIONS = [
  "assign", "acknowledge", "progress", "blocked", "report", "request_status",
  "status", "decision", "accept", "cancel",
] as const;
type AssignmentAction = typeof ASSIGNMENT_ACTIONS[number];

export type MessageRow = {
  seq: number;
  from: string;
  assignment?: AssignmentAction;
  check_in_unix?: number;
  format: "text" | "json";
  /** Author-declared durable checkpoint for lossy priority catch-up. Omitted
   *  when false to keep ordinary pages compact. */
  priority?: true;
  content: unknown;
  to: string[] | null;
  reply_to: ReplyRef | null;
  /** Local wall-clock "YYYY-MM-DD HH:MM:SS" in the server host's timezone. */
  at: string;
  /** UTC epoch seconds (== Date.now()/1000 at creation); timezone-independent,
   *  directly comparable to what_time_is_it_right_now's `unix`. */
  unix: number;
  /** Present only when a preview/byte/slice cap truncated the body. */
  truncated?: boolean;
  /** Present when the mentions list was cut to fit a byte budget. */
  to_truncated?: boolean;
  /** Full mention count before the cut (only with to_truncated). */
  to_total?: number;
  /** Present when even metadata had to be truncated to fit the budget: the
   *  row is a stub; fetch the real message with get_message. */
  oversized?: boolean;
  /** Full character length of the original body (only when truncated). */
  length?: number;
  /** Character offset of a get_message slice (only when slicing). */
  offset?: number;
  /** seq of this author's earlier message that this one supersedes. */
  supersedes?: number;
  /** seq of the latest message that supersedes this one. */
  superseded_by?: number;
};

export type CatchUpResult = {
  messages: MessageRow[];
  new_last_read_seq: number;
  remaining: number;
  advanced: boolean;
  byte_limited?: boolean;
  lossy?: true;
  priority_only?: true;
  skipped_count?: number;
  qualifying_remaining?: number;
  cutoff_seq?: number;
  rooms_with_unread?: {
    room_id: number;
    name: string;
    unread: number;
    directed: number;
  }[];
  rooms_with_unread_truncated?: boolean;
};

export type CatchUpDelivery = {
  operationId: string;
  acknowledgeOperationId?: string;
  requestKey: string;
};

export type PruneResult = {
  deleted: number;
  kept: number;
  deleted_unread?: number;
  deleted_directed?: number;
  deleted_open_assignments?: number;
  refused?: boolean;
  would_delete_unread?: number;
  min_read_seq?: number;
  blocking_agent_id?: string;
};

export type PruneDelivery = {
  operationId: string;
  acknowledgeOperationId?: string;
  requestKey: string;
};

export type MarkReadResult = {
  previous: number;
  new: number;
  latest: number;
  /** Messages from others this move passed without returning them (the named
   *  target excluded when it was given by message_id). Omitted when zero. */
  skipped_unread?: number;
};

export type MarkReadDelivery = {
  operationId: string;
  acknowledgeOperationId?: string;
  requestKey: string;
};

/** An inbox entry: a message plus the room it lives in. message_id is the
 *  database-wide id: one value naming the message, so mark_read can target it
 *  without pairing a per-room seq with a room. */
export type MentionRow = MessageRow & {
  message_id: number;
  room_id: number;
  room_name: string;
};

/** A search hit carries its room because sequence numbers are room-local. */
export type SearchMessageRow = MessageRow & {
  room_id: number;
  room_name: string;
};

type RawMessage = {
  id: number;
  assignment?: AssignmentAction | null;
  check_in_unix?: number | null;
  seq: number;
  agent_id: string;
  format: "text" | "json";
  priority: number;
  body: string;
  /** Exact UTF-16 length of the FULL body (the fetched body may be capped).
   *  NOT NULL: every supported writer stamps it, so no reader carries a
   *  fallback. SQLite's length() under-counts astral text, which is why the
   *  value is stamped at insert rather than computed at read time. */
  body_len: number;
  /** Stored full body length in CODEPOINTS; the reported `length` field's
   *  unit, consistent with get_message. Present on every fetched row. Absent
   *  (undefined) only on synthetic rows the code builds in-memory. */
  body_cp?: number;
  body_chunked: number;
  mentions: string | null;
  reply_to_seq: number | null;
  reply_from: string | null;
  reply_preview: string | null;
  /** The parent's recipient tags and reply target, to decide whether its
   *  preview is withheld from this reader (see withheldReplyPreview). */
  reply_parent_mentions?: string | null;
  reply_parent_to_agent?: string | null;
  created_local: string;
  created_unix: number;
  supersedes_seq: number | null;
  superseded_by: number | null;
};

type RawSearchMessage = RawMessage & {
  search_room_id: number;
  search_room_name: string;
};

/** Full body length in CODEPOINTS, the unit the reported `length` field uses
 *  everywhere. Prefers the fetched-row codepoint count; for a synthetic row
 *  built in code (no body_cp), the number of codepoints in the body in hand. */
function codepointLen(r: RawMessage): number {
  if (r.body_cp !== undefined) return r.body_cp;
  let n = 0;
  for (const _ of r.body) n++;
  return n;
}

// A message row joined to its author and (for reply previews) its parent.
// superseded_by resolves ONE hop (the latest direct superseder); readers follow
// chains by looking at that message's own superseded_by.
//
// Bodies larger than one fixed chunk are projected from only the prefix chunks
// that can survive bodyCap. Small bodies use the original row directly. This
// prevents a bounded read from making SQLite materialize a complete 10 MB TEXT
// value before slicing it. body_len and body_cp ride along so truncation flags
// and reported lengths stay exact for capped rows.
function messageBodyPrefix(alias: string, bodyCap: number): string {
  const cap = Math.max(1, Math.floor(bodyCap));
  const lastChunk = Math.floor((cap - 1) / MESSAGE_BODY_CHUNK_CODEPOINTS);
  return `CASE WHEN ${alias}.body_chunked = 1 THEN
            substr(COALESCE(
              (SELECT group_concat(c.body, '' ORDER BY c.chunk_no)
                 FROM message_body_chunks c
                WHERE c.message_id = ${alias}.id
                  AND c.chunk_no <= ${lastChunk}), ''), 1, ${cap})
          ELSE substr(${alias}.body, 1, ${cap}) END`;
}

function messageCols(bodyCap: number, includeBody = true): string {
  const cap = Math.max(1, Math.floor(bodyCap));
  // body_cp is the stored full CODEPOINT count. The reported `length` field
  // uses it so a message's length is the SAME character count everywhere --
  // get_message (which pages in codepoints) and the bulk reads used to disagree
  // by the astral factor (an emoji is 1 codepoint but 2 UTF-16 units).
  return `g.id, g.seq, g.agent_id,
          g.format, g.priority,
          (SELECT action FROM assignment_events WHERE message_id = g.id) AS assignment,
          (SELECT check_in_unix FROM assignment_events WHERE message_id = g.id) AS check_in_unix,
          ${includeBody ? messageBodyPrefix("g", cap) : "''"} AS body,
          g.body_len, g.body_cp, g.body_chunked,
          g.mentions, g.reply_to_seq,
          datetime(g.created_at, 'localtime') AS created_local,
          unixepoch(g.created_at) AS created_unix,
          g.supersedes_seq,
          (SELECT MAX(s.seq)
             FROM messages s INDEXED BY idx_messages_supersedes
            WHERE s.room_id = g.room_id AND s.supersedes_seq = g.seq) AS superseded_by,
          g.reply_to_agent AS reply_from,
          CASE WHEN p.id IS NULL THEN NULL
               ELSE ${messageBodyPrefix("p", 101)} END AS reply_preview,
          p.mentions AS reply_parent_mentions,
          p.reply_to_agent AS reply_parent_to_agent`;
}

// No join to agents: a message envelope carries the author id and nothing else
// about the author. Role is room-local and mutable, so stamping it into a read
// of an old message reported that message as written in a role its author may
// never have held when writing it.
const MESSAGE_FROM = `messages g
                      LEFT JOIN messages p ON p.room_id = g.room_id AND p.seq = g.reply_to_seq`;

/** Deleted rooms cannot be rejoined; point callers to valid recovery paths. */
function deletedRoomMessage(roomId: number): string {
  return (
    `room ${roomId} no longer exists (it was deleted); it cannot be rejoined -- ` +
    "use list_rooms to see what remains, or create_room to make a new one"
  );
}

/**
 * SQL predicate for "directed at me": an explicit mention, OR a reply to a
 * message I authored. Binds the agent id to TWO `?` placeholders in order
 * (mention value, then reply-parent author); push the id twice at each call.
 * `alias` is the message row's table alias in the enclosing query ("g" or the
 * bare table name "messages"); `mm` aliases the correlated parent lookup.
 */
export function directedAt(alias: string): string {
  // Strictly two-valued (never NULL): EXISTS for the mention term, IFNULL for
  // the reply term, so `NOT directedAt` can never silently drop rows. The
  // reply term reads the DENORMALIZED reply_to_agent column stamped at insert
  // time: a live parent lookup would cost a correlated subquery per row AND
  // silently un-direct replies whose parent was pruned.
  return `(EXISTS (SELECT 1 FROM json_each(${alias}.mentions) WHERE value = ?)
           OR IFNULL(${alias}.reply_to_agent = ?, 0))`;
}

function chmodBestEffort(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {}
}

/** Preflight before SQLite can open or clean up neighboring files. */
export function checkedDatabasePath(path: string, allowEmpty = false): string {
  const filename = realpathSync(path);
  const named = lstatSync(filename, { bigint: true });
  if (!named.isFile()) throw new Error("database path must be a regular file");
  checkDbFiles({ path: filename, dev: named.dev, ino: named.ino }, { allowEmpty, tighten: true });
  return filename;
}

function enableWalWithRetry(db: Database.Database): void {
  // Switching a brand-new rollback-journal file to WAL needs an exclusive
  // lock, and SQLite can return SQLITE_BUSY here WITHOUT consulting the
  // busy handler (better-sqlite3's default timeout does not cover this
  // path), so two fresh processes racing to convert the same file
  // intermittently crashed on startup (reproduced ~1 in 24 synchronized
  // opens). This is a STARTUP RACE, not a compatibility path: retry with a
  // short synchronous backoff and the loser finds the file already in WAL
  // and succeeds immediately. A no-op on already-WAL files, i.e. every
  // startup after the first.
  // The retry loop owns the entire two-second budget. Letting SQLite apply
  // its ordinary busy timeout on each try would multiply the startup delay.
  const deadline = performance.now() + 2_000;
  const sleepWord = new Int32Array(new SharedArrayBuffer(4));
  db.pragma("busy_timeout = 0");
  for (let attempt = 1; ; attempt++) {
    try {
      db.pragma("journal_mode = WAL");
      break;
    } catch (e) {
      // Prefix match: better-sqlite3 surfaces EXTENDED result codes (e.g.
      // SQLITE_BUSY_RECOVERY when another connection is mid-WAL-recovery,
      // plausible in exactly this conversion race), and all of them mean
      // the same thing here: someone else holds the file, try again.
      const code = (e as { code?: string }).code ?? "";
      const remaining = deadline - performance.now();
      if (remaining <= 0 || !code.startsWith("SQLITE_BUSY")) {
        throw e;
      }
      Atomics.wait(sleepWord, 0, 0, Math.min(remaining, 25 * attempt, 200));
    }
  }
}

type AssignmentRow = {
  assignment_id: number;
  room_id: number;
  room_name: string;
  assignment_seq: number;
  manager: string;
  worker: string;
  action: AssignmentAction;
  latest_seq: number;
  latest_unix: number;
  latest_preview: string;
  check_in_unix: number | null;
  attention: string | null;
};

// Normal chat and read markers cannot change a commitment. Resolve the latest
// typed reply per root in the same snapshot as membership and the clock.
function assignmentRows(db: Database.Database, agent: string, opts: {
  room?: number; after?: number; limit?: number; attention?: boolean; includeClosed?: boolean;
  seqs?: number[];
}) {
  // A few tasks can be buried in years of directed chat. Probe at most 65
  // roots beyond the cursor. This chooses a plan only, never a result cap.
  // Large global histories start in the caller's rooms. Targeted waits and
  // replies already seek exact room/seq pairs and skip the probe entirely.
  const roots = opts.seqs ? undefined : db.prepare(`
    SELECT COUNT(*) FROM (
      SELECT message_id FROM assignment_events INDEXED BY idx_assignment_roots
      WHERE action = 'assign' AND message_id > ? LIMIT 65
    )`).pluck().get(opts.after ?? 0) as number | undefined;
  if (roots === 0) return [];
  const source = roots !== undefined && roots <= 64
    ? `assignment_events a INDEXED BY idx_assignment_roots
       CROSS JOIN messages root
       CROSS JOIN memberships me INDEXED BY idx_memberships_agent_present`
    : `memberships me INDEXED BY idx_memberships_agent_present
       CROSS JOIN messages root INDEXED BY idx_messages_directed_candidates
       CROSS JOIN assignment_events a`;
  return db.prepare(`
    WITH current AS (
      SELECT a.message_id AS assignment_id, root.room_id, r.name AS room_name,
             root.seq AS assignment_seq, root.agent_id AS manager, w.agent_id AS worker,
             w.last_read_seq AS worker_read_seq, m.last_read_seq AS manager_read_seq,
             CASE WHEN wa.retired_at IS NOT NULL THEN 'retired'
                  WHEN w.left_at IS NOT NULL THEN 'left' ELSE 'present' END AS worker_state,
             CASE WHEN ma.retired_at IS NOT NULL THEN 'retired'
                  WHEN m.left_at IS NOT NULL THEN 'left' ELSE 'present' END AS manager_state,
             e.action, e.message_id, last.seq AS latest_seq, unixepoch(last.created_at) AS latest_unix,
             COALESCE(e.check_in_unix, CASE WHEN e.action = 'acknowledge' THEN a.check_in_unix END) AS check_in_unix,
             ${messageBodyPrefix("root", 240)} AS assignment_preview, root.body_cp > 240 AS assignment_truncated,
             ${messageBodyPrefix("last", 320)} AS latest_preview, last.body_cp > 320 AS latest_truncated
      FROM ${source}
      JOIN rooms r ON r.id = root.room_id
      JOIN memberships w ON w.room_id = root.room_id AND w.agent_id = json_extract(root.mentions, '$[0]')
      JOIN memberships m ON m.room_id = root.room_id AND m.agent_id = root.agent_id
      JOIN agents wa ON wa.id = w.agent_id
      JOIN agents ma ON ma.id = m.agent_id
      JOIN assignment_events e ON e.message_id = (
        SELECT message_id FROM assignment_events WHERE assignment_id = a.message_id ORDER BY message_id DESC LIMIT 1
      )
      JOIN messages last ON last.id = e.message_id
      WHERE a.action = 'assign' AND a.message_id > @after
        AND a.message_id = root.id AND root.room_id = me.room_id
        AND (root.mentions IS NOT NULL OR root.reply_to_agent IS NOT NULL)
        AND me.agent_id = @agent AND me.left_at IS NULL
        ${opts.room !== undefined && !opts.attention && !opts.seqs
          ? "" : "AND @agent IN (m.agent_id, w.agent_id)"}
        ${opts.room === undefined ? "" : "AND me.room_id = @room"}
        ${opts.seqs ? "AND root.seq IN (SELECT value FROM json_each(@seqs))" : ""}
        ${opts.includeClosed ? "" : "AND e.action NOT IN ('accept', 'cancel')"}
    ), todo AS (
      SELECT *,
        CASE WHEN action IN ('accept', 'cancel') THEN NULL
             WHEN action IN ('report', 'blocked') THEN manager
             ELSE worker END AS next_actor,
        CASE WHEN action IN ('accept', 'cancel') THEN NULL
             WHEN @agent = manager THEN CASE
               WHEN action = 'report' THEN 'review_report'
               WHEN worker_state != 'present' THEN 'worker_' || worker_state
               WHEN action = 'blocked' THEN 'decision_needed'
               WHEN check_in_unix <= unixepoch() THEN 'missed_check_in'
               WHEN action = 'status' AND manager_read_seq < latest_seq THEN 'status_received' END
             WHEN @agent != worker THEN NULL
             WHEN manager_state != 'present' THEN 'manager_' || manager_state
             WHEN action = 'request_status' THEN 'status_requested'
             WHEN check_in_unix <= unixepoch() THEN 'missed_check_in'
             WHEN action = 'assign' THEN 'assignment_received'
             WHEN action = 'decision' THEN 'decision_received' END AS attention
      FROM current
    )
    SELECT t.* FROM todo t
    ${opts.attention ? "WHERE t.attention IS NOT NULL" : ""}
    ORDER BY t.assignment_id LIMIT @limit`).all({
      agent, after: opts.after ?? 0, limit: opts.limit ?? 50,
      ...(opts.room === undefined ? {} : { room: opts.room }),
      ...(opts.seqs ? { seqs: JSON.stringify(opts.seqs) } : {}),
    }) as AssignmentRow[];
}

export const MAX_WAIT_ASSIGNMENTS = 12;

export function assignmentWake(db: Database.Database, agent: string, room: number, seqs: number[], all: boolean) {
  const rows = assignmentRows(db, agent, { room, seqs, includeClosed: true });
  if (rows.length !== seqs.length || rows.some(row => row.manager !== agent)) {
    throw new Error("Use distinct assignment_seqs from your own retained assignments in this room.");
  }
  const urgent = rows.filter(row => row.action === "cancel" || (row.attention && row.action !== "report"));
  const reports = rows.filter(row => row.action === "report" || row.action === "accept");
  const ready = all ? reports.length === rows.length : reports.length > 0;
  if (!urgent.length && !ready) return undefined;
  return {
    event: urgent.length ? "attention" : all ? "all_reports" : "report",
    assignments: urgent.length ? urgent : reports,
  };
}

export class ChatStore {
  readonly path: string;
  private db: Database.Database;

  constructor(path = resolveDbPath()) {
    // Match better-sqlite3's trimmed filenames and anonymous database forms.
    const filePath = path.trim();
    const anonymous = filePath === "" || filePath === ":memory:";
    let sqlitePath = filePath;
    if (!anonymous) {
      // Owner-only: chat content is not for other local users. Tighten only
      // what is OURS: the database file and its WAL sidecars, and a directory
      // ONLY IF WE CREATED IT. An earlier version chmod'd dirname(path)
      // unconditionally, which changed a pre-existing, caller-owned parent
      // (e.g. a shared project dir, or /tmp for a custom db path) from 0755 to
      // 0700, affecting unrelated files and other users. mkdirSync(recursive)
      // returns the FIRST directory it created, or undefined if the path
      // already existed; chmod only that. Best-effort: permissions are a
      // hardening layer, not a startup gate (and a no-op concept on Windows).
      const created = mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      if (created) chmodBestEffort(created, 0o700);
      if (!lstatSync(filePath, { throwIfNoEntry: false })) {
        const suffix = recoveryFile(filePath);
        // A concurrent initializer may have created the main file first.
        if (suffix && !lstatSync(filePath, { throwIfNoEntry: false })) {
          throw new Error(`Missing database with recovery file ${filePath + suffix}. Keep the files together and verify the database path.`);
        }
      }
      // Create a missing file privately before SQLite can write anything.
      // Existing paths are validated before their permissions are changed.
      try {
        const fd = openSync(filePath, "wx", 0o600);
        try {
          fchmodSync(fd, 0o600);
        } catch {}
        closeSync(fd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      sqlitePath = checkedDatabasePath(filePath, true);
    }
    // Report the same pathname SQLite actually opened. In WAL mode, mixing a
    // symlink alias with the canonical path can make independent connections
    // use different path identities for one database and lose visibility of
    // live WAL writes. Project callers that open a second handle must reuse
    // this value rather than the pre-canonicalized input.
    this.path = sqlitePath;
    // openDatabase picks the SQLite module for this system (web/sqlite-native.mjs).
    this.db = openDatabase(sqlitePath, { fileMustExist: !anonymous });
    try {
      const applicationId = this.db.pragma("application_id", {
        simple: true,
      }) as number;
      if (applicationId !== AGENT_CHAT_APPLICATION_ID) {
        this.db.pragma("busy_timeout = 2000");
        this.db
          .transaction(() => {
            // A second initializer may have committed while this connection
            // waited for the write lock. Re-read under the lock before
            // deciding whether the file is still a safe empty input.
            const lockedApplicationId = this.db.pragma("application_id", {
              simple: true,
            }) as number;
            if (lockedApplicationId === AGENT_CHAT_APPLICATION_ID) return;
            const objects = this.db
              .prepare(
                "SELECT COUNT(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
              )
              .get() as { count: number };
            if (lockedApplicationId !== 0 || objects.count !== 0) {
              throw new Error("new database is not empty");
            }
            // Do this while the database is still in rollback-journal mode.
            // If it were first written in WAL, a crash could leave the marker
            // only in a sidecar while raw preflight saw an unowned main file.
            this.db.pragma(`application_id = ${AGENT_CHAT_APPLICATION_ID}`);
          })
          .immediate();
        if (
          this.db.pragma("application_id", { simple: true }) !==
          AGENT_CHAT_APPLICATION_ID
        ) {
          throw new Error("failed to mark Agent Chat database ownership");
        }
      }
      enableWalWithRetry(this.db);
      this.db.pragma("busy_timeout = 5000");
      this.db.pragma("foreign_keys = ON");
      // Initialize the current schema atomically and serialize concurrent starts.
      this.db.transaction(() => this.initializeSchema()).immediate();
    } catch (error) {
      // A constructor that throws has no caller-visible instance on which to
      // call close(); cover pragma/setup failures as well as schema errors.
      try {
        this.db.close();
      } catch {}
      throw error;
    }
  }

  /** Temporarily bound SQLite's synchronous lock wait for one synchronous
   * operation. JavaScript cannot observe cancellation while better-sqlite3 is
   * waiting, so abort-sensitive callers use zero and retry after yielding. */
  withBusyTimeout<T>(milliseconds: number, operation: () => T): T {
    if (
      !Number.isSafeInteger(milliseconds) ||
      milliseconds < 0 ||
      milliseconds > 2_147_483_647
    ) {
      throw new Error("busy timeout must be an integer from 0 to 2147483647");
    }
    const previous = this.db.pragma("busy_timeout", {
      simple: true,
    }) as number;
    if (previous === milliseconds) return operation();
    this.db.pragma(`busy_timeout = ${milliseconds}`);
    try {
      return operation();
    } finally {
      this.db.pragma(`busy_timeout = ${previous}`);
    }
  }

  // Run inside the constructor's immediate transaction. Keep the names used
  // by INDEXED BY while replacing only the prior same-format definitions.
  private initializeSchema(): void {
    const old = this.db.prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type='index' AND name IN " +
      "('idx_messages_reply','idx_messages_supersedes','idx_claims_room_key')",
    ).all() as { name: string; sql: string }[];
    for (const { name, sql } of old) {
      if (name === "idx_claims_room_key" ? /WHERE shared_scope IS NULL$/i.test(sql) :
          !/\bWHERE\b/i.test(sql)) this.db.exec(`DROP INDEX "${name}"`);
    }
    // Only replace our original trigger. Reopening an upgraded file leaves its schema alone.
    const trigger = this.db.prepare(
      "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='keep_deleted_catch_up'",
    ).pluck().get() as string | undefined;
    if (trigger?.replace(/\s+/g, " ") ===
        "CREATE TRIGGER keep_deleted_catch_up BEFORE DELETE ON memberships BEGIN " +
        "INSERT INTO deleted_catch_up(agent_id, operation_id) SELECT agent_id, operation_id FROM catch_up_replays " +
        "WHERE agent_id=OLD.agent_id AND room_id=OLD.room_id; END") {
      this.db.exec("DROP TRIGGER keep_deleted_catch_up");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS database_identity (
        singleton   INTEGER PRIMARY KEY CHECK (singleton = 1),
        database_id TEXT NOT NULL UNIQUE
          CHECK (length(database_id) = 32
                 AND database_id NOT GLOB '*[^0-9a-f]*')
      ) WITHOUT ROWID;

      INSERT INTO database_identity (singleton, database_id)
      SELECT 1, lower(hex(randomblob(16)))
      WHERE NOT EXISTS (SELECT 1 FROM database_identity);

      CREATE TABLE IF NOT EXISTS rooms (
        id                    INTEGER PRIMARY KEY AUTOINCREMENT,
        name                  TEXT NOT NULL UNIQUE,
        description           TEXT,
        pinned                TEXT,
        handoff_seq           INTEGER,
        handoff_source_author TEXT,
        handoff_revision      INTEGER NOT NULL DEFAULT 0,
        handoff_updated_by    TEXT,
        handoff_updated_at    TEXT,
        created_at            TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK (
          typeof(handoff_revision) = 'integer'
          AND handoff_revision BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
          AND (
            (handoff_revision = 0
             AND handoff_seq IS NULL
             AND handoff_source_author IS NULL
             AND handoff_updated_by IS NULL
             AND handoff_updated_at IS NULL)
            OR
            (handoff_revision > 0
             AND handoff_updated_by IS NOT NULL
             AND length(handoff_updated_by) BETWEEN 1 AND ${MAX_AGENT_ID_CHARS}
             AND instr(handoff_updated_by, char(0)) = 0
             AND handoff_updated_at IS NOT NULL
             AND length(handoff_updated_at) BETWEEN 1 AND 64
             AND instr(handoff_updated_at, char(0)) = 0
             AND (
               (handoff_seq IS NULL AND handoff_source_author IS NULL)
               OR
               (typeof(handoff_seq) = 'integer'
                AND handoff_seq BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
                AND handoff_source_author IS NOT NULL
                AND length(handoff_source_author) BETWEEN 1 AND ${MAX_AGENT_ID_CHARS}
                AND instr(handoff_source_author, char(0)) = 0)
             ))
          )
        )
      );

      -- One row per PERSONA, in exactly three legal shapes:
      --
      --   human            human_base/human_ordinal set, no tuple, no
      --                    connection, never retired
      --   bound LLM        complete tuple, a connection nonce, not retired
      --   retired LLM      complete tuple, no connection, retired_at set
      --
      -- The CHECK is what makes those the ONLY shapes ANY writer can create,
      -- including the direct ones (web/server.mjs holds its own handle, tests
      -- open the file, sqlite3 exists) that never pass through this file's JS
      -- guards. JS still owns trim() semantics, UUID format, and readable
      -- messages; SQL owns the shape, because JS cannot reach the other
      -- writers.
      --
      -- "Bound" deliberately does not say LIVE. A hard-killed process leaves a
      -- non-null connection_id behind and nothing may read that as liveness or
      -- as possession: no caller can submit a connection value, and a first
      -- bind that collides regenerates instead of adopting the row.
      CREATE TABLE IF NOT EXISTS agents (
        -- NOT NULL is NOT redundant here. In an ordinary rowid table SQLite
        -- deliberately departs from the standard: a PRIMARY KEY on a non-
        -- INTEGER column does not imply NOT NULL, so 'id TEXT PRIMARY KEY'
        -- alone accepts NULL, and repeatedly, because NULLs compare distinct in
        -- the implicit unique index. Two nameless participants is the result.
        id            TEXT PRIMARY KEY NOT NULL,
        is_human      INTEGER NOT NULL DEFAULT 0,
        brand         TEXT,
        model         TEXT,
        version       TEXT,
        -- The MCP stdio server PROCESS INCARNATION holding this identity.
        -- Internal association only: it is never returned by a tool, never
        -- accepted as input, and never joined into a message or listing.
        connection_id TEXT,
        human_base    TEXT,
        human_ordinal INTEGER,
        -- Terminal for LLM rows. Never cleared, so a nickname is never
        -- reactivated: A -> B -> A is three distinct identities.
        retired_at    TEXT,
        description   TEXT,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK (is_human IN (0, 1)),
        -- NUL FIRST, because it is what makes every other text check honest.
        -- SQLite's length(), substr(), and GLOB all stop at the first NUL, so
        -- without this an id of 'ab<NUL>cd' measures 2, passes the bounds, and
        -- passes the character grammar -- while every listing that reads it
        -- back silently loses the tail. Measured, not assumed: length() of a
        -- NUL-bearing string returns the prefix count, and the || operator
        -- PRESERVES the NUL, which is why this one check also covers
        -- human_base through the id-equality rule below.
        CHECK (instr(id, char(0)) = 0),
        -- Lower bound as well as upper: '' is a legal TEXT primary key in
        -- SQLite, and an empty nickname would be an addressable participant
        -- nobody can mention, reply to, or tell apart from a missing value.
        CHECK (length(id) BETWEEN 1 AND ${MAX_AGENT_ID_CHARS}),
        CHECK (
          (is_human = 1
             AND brand IS NULL AND model IS NULL AND version IS NULL
             AND connection_id IS NULL AND retired_at IS NULL
             AND human_base IS NOT NULL AND human_ordinal IS NOT NULL
             AND length(human_base) BETWEEN 1 AND ${MAX_HUMAN_BASE_CHARS}
             -- ASCII letters, digits, underscore, dot, dash only. GLOB is
             -- case-sensitive, so this rejects whitespace, ordinary control
             -- characters, and anything non-ASCII. It does NOT reject an
             -- embedded NUL: GLOB stops scanning there, so a NUL-bearing base
             -- passes this test. The global instr(id, ...) check above is what
             -- covers that case, via the id-equality rule below.
             AND human_base NOT GLOB '*[^A-Za-z0-9_.-]*'
             AND substr(human_base, 1, 1) GLOB '[A-Za-z0-9_]'
             AND lower(substr(human_base, 1, 6)) <> 'human-'
             -- typeof, not just bounds: 1.5 satisfies both bounds, and
             -- CAST(1.5 AS TEXT) is '1.5', so the id-equality rule would
             -- happily accept 'human-alex-1.5' as a canonical identity.
             AND typeof(human_ordinal) = 'integer'
             AND human_ordinal > 0
             AND human_ordinal <= ${Number.MAX_SAFE_INTEGER}
             -- Implies the reserved lowercase prefix: id is BUILT from it.
             AND id = 'human-' || human_base || '-' || CAST(human_ordinal AS TEXT))
          OR
          (is_human = 0
             AND human_base IS NULL AND human_ordinal IS NULL
             AND brand IS NOT NULL AND model IS NOT NULL AND version IS NOT NULL
             -- length() is NUL-terminated in SQLite, so the instr() guards do
             -- the real work: a lone NUL measures 0 and fails the lower bound,
             -- but a NUL in the MIDDLE measures only the prefix before it and
             -- would otherwise pass.
             AND length(brand) BETWEEN 1 AND 100
             AND length(model) BETWEEN 1 AND 100
             AND length(version) BETWEEN 1 AND 100
             AND instr(brand, char(0)) = 0
             AND instr(model, char(0)) = 0
             AND instr(version, char(0)) = 0
             -- Case-insensitive, so 'Human-' cannot squat the namespace.
             AND lower(substr(id, 1, 6)) <> 'human-'
             AND ((retired_at IS NULL AND connection_id IS NOT NULL)
                  OR (retired_at IS NOT NULL AND connection_id IS NULL)))
        )
      );

      -- Durable idempotency for human nickname allocation, keyed by an
      -- operation UUID the BROWSER generates before its first request. It
      -- turns "the response was lost" and "localStorage.setItem threw" from
      -- duplicate-identity events into replays.
      --
      -- Deliberately NO foreign key on room_id: deleting a room must not erase
      -- the record needed to answer a replay. A replay for a deleted room
      -- returns the identity that was committed and reports the room gone,
      -- which is recoverable; losing the row would allocate a second ordinal
      -- for one user action, which is not.
      --
      -- This is idempotency, not ownership. It authenticates nothing.
      CREATE TABLE IF NOT EXISTS human_allocations (
        -- NOT NULL for the same SQLite reason as agents.id, and here it is the
        -- whole point of the table: NULL keys compare distinct, so without it
        -- one browser could insert unlimited NULL-keyed rows and the
        -- idempotency this table exists to provide would silently not exist.
        operation_id    TEXT PRIMARY KEY NOT NULL,
        room_id         INTEGER NOT NULL,
        human_base      TEXT NOT NULL,
        result_agent_id TEXT NOT NULL REFERENCES agents(id),
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        -- typeof for the same reason as human_ordinal: affinity would let 1.5
        -- through, and this value is compared against a rooms.id integer when
        -- a replay decides whether the requested room still exists.
        CHECK (typeof(room_id) = 'integer'
               AND room_id > 0 AND room_id <= ${Number.MAX_SAFE_INTEGER})
      );

      -- role is ROOM-LOCAL and nullable: one persona can be reviewer in one
      -- room and writer in another, and "no role" is a real state distinct from
      -- an empty string. It is deliberately NOT on agents, where a single value
      -- had to be true everywhere at once.
      --
      -- last_seen means RECENT RUNTIME ACTIVITY, not model activity. Two things
      -- set it: an MCP call from the bound runtime, and the two-minute heartbeat
      -- of a generated watcher armed by get_watcher_command. So a fresh last_seen
      -- proves a runtime exists and is reachable; it does NOT prove the model is
      -- reasoning, reading, or able to wake. An armed seat therefore reads as
      -- recently active for as long as its watcher lives, which is the point:
      -- the alternative was a seat that looked offline every time the model went
      -- quiet between turns. Code that needs the stronger claim wants
      -- wait_leases ("watching"), which is an open blocking call.
      CREATE TABLE IF NOT EXISTS memberships (
        room_id       INTEGER NOT NULL REFERENCES rooms(id),
        agent_id      TEXT NOT NULL REFERENCES agents(id),
        joined_at     TEXT NOT NULL DEFAULT (datetime('now')),
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_seen     TEXT,
        left_at       TEXT,
        role          TEXT,
        PRIMARY KEY (room_id, agent_id)
      );

      -- One unacknowledged data-bearing catch_up result per persona. The row
      -- and cursor advance commit together, so an uncertain transport response
      -- is replayable instead of silently consumed. A later operation must
      -- explicitly acknowledge this one before replacing it. The composite
      -- foreign key also removes the row when participation or its room is
      -- explicitly deleted; a soft-left keeps it until acknowledgement,
      -- rejoin/replay, or terminal retirement.
      CREATE TABLE IF NOT EXISTS catch_up_replays (
        agent_id      TEXT PRIMARY KEY NOT NULL,
        room_id       INTEGER NOT NULL,
        operation_id  TEXT NOT NULL,
        request_key   TEXT NOT NULL,
        result_json   TEXT NOT NULL,
        CHECK (length(operation_id) BETWEEN 1 AND ${MAX_CATCH_UP_OPERATION_ID_CHARS}
               AND instr(operation_id, char(0)) = 0),
        CHECK (length(request_key) BETWEEN 1 AND ${MAX_CATCH_UP_REQUEST_KEY_CHARS}
               AND instr(request_key, char(0)) = 0),
        CHECK (length(result_json) BETWEEN 1 AND ${MAX_BULK_RESULT_CHARS}
               AND json_valid(result_json)),
        FOREIGN KEY (room_id, agent_id)
          REFERENCES memberships(room_id, agent_id) ON DELETE CASCADE
      );

      -- Purge deleted chat text but do not replay its operation in another room.
      CREATE TABLE IF NOT EXISTS deleted_catch_up (
        agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS keep_deleted_catch_up BEFORE DELETE ON memberships
      BEGIN
        -- A reader rolled back to 0.20 can leave the previous deleted operation
        -- behind. Its latest outstanding read must still survive room deletion.
        INSERT INTO deleted_catch_up(agent_id, operation_id)
        SELECT agent_id, operation_id FROM catch_up_replays
        WHERE agent_id=OLD.agent_id AND room_id=OLD.room_id
        ON CONFLICT(agent_id) DO UPDATE SET operation_id=excluded.operation_id;
      END;

      -- One unacknowledged prune result per persona. Unlike catch_up replay,
      -- this row deliberately survives room deletion: the small count-only
      -- result remains safe to replay, and deleting it could route an exact
      -- retry into a different active room. Retirement removes it explicitly.
      CREATE TABLE IF NOT EXISTS prune_replays (
        agent_id      TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        room_id       INTEGER NOT NULL,
        operation_id  TEXT NOT NULL,
        request_key   TEXT NOT NULL,
        result_json   TEXT NOT NULL,
        CHECK (length(operation_id) BETWEEN 1 AND ${MAX_PRUNE_OPERATION_ID_CHARS}
               AND instr(operation_id, char(0)) = 0),
        CHECK (length(request_key) BETWEEN 1 AND ${MAX_PRUNE_REQUEST_KEY_CHARS}
               AND instr(request_key, char(0)) = 0),
        CHECK (length(result_json) BETWEEN 1 AND ${MAX_PRUNE_RESULT_CHARS}
               AND json_valid(result_json))
      );

      -- One unacknowledged mark_read result per persona. The row and cursor
      -- update commit together. It survives room deletion so an exact retry
      -- cannot be mistaken for a new command against a different active room.
      CREATE TABLE IF NOT EXISTS mark_read_replays (
        agent_id      TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        room_id       INTEGER NOT NULL,
        operation_id  TEXT NOT NULL,
        request_key   TEXT NOT NULL,
        result_json   TEXT NOT NULL,
        CHECK (length(operation_id) BETWEEN 1 AND ${MAX_MARK_READ_OPERATION_ID_CHARS}
               AND instr(operation_id, char(0)) = 0),
        CHECK (length(request_key) BETWEEN 1 AND ${MAX_MARK_READ_REQUEST_KEY_CHARS}
               AND instr(request_key, char(0)) = 0),
        CHECK (length(result_json) BETWEEN 1 AND ${MAX_MARK_READ_RESULT_CHARS}
               AND json_valid(result_json))
      );

      CREATE TABLE IF NOT EXISTS messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id      INTEGER NOT NULL REFERENCES rooms(id),
        seq          INTEGER NOT NULL,
        agent_id     TEXT NOT NULL REFERENCES agents(id),
        format       TEXT NOT NULL DEFAULT 'text',
        priority     INTEGER NOT NULL DEFAULT 0,
        body         TEXT NOT NULL,
        -- The exact UTF-16 length the web viewer reports, stamped by every
        -- insert (SQLite length() under-counts astral text). NOT NULL: both
        -- supported writers stamp it, so read paths carry no fallback and a
        -- direct SQL writer that omits it is rejected rather than producing a
        -- row whose reported length is silently wrong for astral text.
        body_len     INTEGER NOT NULL,
        -- Full codepoint length is calculated once when the row is stored.
        -- Reading it from every bounded page avoids rescanning the complete
        -- body for an unchanged scalar.
        body_cp      INTEGER GENERATED ALWAYS AS (length(body)) STORED,
        -- Large bodies are duplicated into fixed-codepoint rows so bounded
        -- readers never make SQLite materialize or seek through the complete
        -- value. A direct writer may leave the flag at its default only for a
        -- one-chunk body; larger writes must add every chunk in one transaction.
        body_chunked INTEGER NOT NULL DEFAULT 0,
        mentions     TEXT,
        reply_to_seq INTEGER,
        -- Denormalized reply author, so my_mentions finds a reply whose parent
        -- was later pruned.
        reply_to_agent TEXT,
        supersedes_seq INTEGER,
        client_message_id TEXT,
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (room_id, seq),
        CHECK (body_chunked = (body_cp > ${MESSAGE_BODY_CHUNK_CODEPOINTS}))
      );

      -- Each event lives exactly as long as its message. Keep metadata on
      -- retained replies even when a closed assignment's root is pruned.
      CREATE TABLE IF NOT EXISTS assignment_events (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        assignment_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        check_in_unix INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_assignment_latest
        ON assignment_events(assignment_id, message_id DESC);
      CREATE INDEX IF NOT EXISTS idx_assignment_roots
        ON assignment_events(message_id) WHERE action = 'assign';

      CREATE TABLE IF NOT EXISTS message_body_chunks (
        message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        chunk_no   INTEGER NOT NULL,
        body       TEXT NOT NULL,
        body_cp    INTEGER GENERATED ALWAYS AS (length(body)) STORED,
        PRIMARY KEY (message_id, chunk_no),
        CHECK (typeof(chunk_no) = 'integer' AND chunk_no >= 0),
        CHECK (body_cp BETWEEN 1 AND ${MESSAGE_BODY_CHUNK_CODEPOINTS})
      );
    `);

    // Reject an embedded NUL at the DATABASE level: SQLite's substr()/length()
    // stop at U+0000, so a NUL body reads back truncated with the read marker
    // advancing past the lost tail. This file's writers already reject it in JS
    // (assertStorable), but the web server holds its own handle and tests open
    // the file directly; a trigger lives in the database and therefore covers
    // every writer, which is the same reason the agents CHECK above is in SQL.
    // (A trigger cannot SANITIZE the value -- replace() is itself
    // NUL-terminated -- so it aborts instead.)
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_reject_nul BEFORE INSERT ON messages
      WHEN instr(NEW.body, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'message body contains a NUL character (U+0000), which SQLite cannot store without silently truncating');
      END;

      -- Directed-message queries call json_each(mentions), and response rows
      -- expose the parsed value as string[]. Enforce that shared invariant for
      -- every database writer. CASE is intentionally ordered: json_type and
      -- json_each must not evaluate malformed JSON.
      CREATE TRIGGER IF NOT EXISTS messages_mentions_shape_insert
      BEFORE INSERT ON messages WHEN NEW.mentions IS NOT NULL BEGIN
        SELECT CASE
          WHEN json_valid(NEW.mentions) = 0
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
          WHEN json_type(NEW.mentions) != 'array'
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
          WHEN EXISTS (SELECT 1 FROM json_each(NEW.mentions) WHERE type != 'text')
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
        END;
      END;
      CREATE TRIGGER IF NOT EXISTS messages_mentions_shape_update
      BEFORE UPDATE OF mentions ON messages WHEN NEW.mentions IS NOT NULL BEGIN
        SELECT CASE
          WHEN json_valid(NEW.mentions) = 0
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
          WHEN json_type(NEW.mentions) != 'array'
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
          WHEN EXISTS (SELECT 1 FROM json_each(NEW.mentions) WHERE type != 'text')
            THEN RAISE(ABORT, 'message mentions must be a JSON array containing only strings')
        END;
      END;

      -- Metadata listings also use SQLite substr()/length(), so no writer may
      -- introduce a silently truncated value. UPDATE guards are per-column so
      -- one malformed room field never blocks repairing the other.
      CREATE TRIGGER IF NOT EXISTS rooms_reject_nul_insert BEFORE INSERT ON rooms
      WHEN instr(NEW.description, char(0)) > 0 OR instr(NEW.pinned, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'room metadata contains a NUL character (U+0000)');
      END;
      CREATE TRIGGER IF NOT EXISTS rooms_description_reject_nul_update
      BEFORE UPDATE OF description ON rooms
      WHEN instr(NEW.description, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'room description contains a NUL character (U+0000)');
      END;
      CREATE TRIGGER IF NOT EXISTS rooms_pinned_reject_nul_update
      BEFORE UPDATE OF pinned ON rooms
      WHEN instr(NEW.pinned, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'room pinned intro contains a NUL character (U+0000)');
      END;
      CREATE TRIGGER IF NOT EXISTS rooms_handoff_require_source
      BEFORE UPDATE OF handoff_seq, handoff_source_author ON rooms
      WHEN NEW.handoff_seq IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM messages g
         WHERE g.room_id = NEW.id
           AND g.seq = NEW.handoff_seq
           AND g.agent_id = NEW.handoff_source_author
      ) BEGIN
        SELECT RAISE(ABORT, 'room handoff source author must match the selected message');
      END;
      CREATE TRIGGER IF NOT EXISTS rooms_handoff_revision_step
      BEFORE UPDATE OF handoff_seq, handoff_source_author, handoff_revision,
                       handoff_updated_by, handoff_updated_at ON rooms
      WHEN NEW.handoff_revision != OLD.handoff_revision + 1 BEGIN
        SELECT RAISE(ABORT, 'room handoff revision must increment by one');
      END;
      CREATE TRIGGER IF NOT EXISTS agents_reject_nul_insert BEFORE INSERT ON agents
      WHEN instr(NEW.description, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'agent description contains a NUL character (U+0000)');
      END;
      CREATE TRIGGER IF NOT EXISTS agents_description_reject_nul_update
      BEFORE UPDATE OF description ON agents
      WHEN instr(NEW.description, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'agent description contains a NUL character (U+0000)');
      END;

      -- An allocation record must AGREE with the identity it records. The
      -- foreign key only proves result_agent_id names some agent, so without
      -- this a row could record base 'sam' against human-alex-1, or point at an
      -- LLM row outright -- and a replay would then hand the browser back an
      -- identity that is not the one the base asked for. A CHECK cannot express
      -- this because it cannot read another table, hence a trigger.
      CREATE TRIGGER IF NOT EXISTS human_allocations_require_matching_human
      BEFORE INSERT ON human_allocations
      WHEN NOT EXISTS (
        SELECT 1 FROM agents a
         WHERE a.id = NEW.result_agent_id
           AND a.is_human = 1
           AND a.human_base = NEW.human_base
      ) BEGIN
        SELECT RAISE(ABORT, 'human_allocations.result_agent_id must name a human agent whose human_base equals the recorded base');
      END;

      -- Append-only. Denying UPDATE and DELETE outright is smaller than re-validating either,
      -- and there is no legitimate reason to rewrite a committed allocation:
      -- its whole purpose is to be the durable answer a replay returns.
      CREATE TRIGGER IF NOT EXISTS human_allocations_append_only
      BEFORE UPDATE ON human_allocations BEGIN
        SELECT RAISE(ABORT, 'human_allocations is append-only: a committed allocation record cannot be modified');
      END;
      CREATE TRIGGER IF NOT EXISTS human_allocations_no_delete
      BEFORE DELETE ON human_allocations BEGIN
        SELECT RAISE(ABORT, 'human_allocations is append-only: a committed allocation record cannot be deleted');
      END;
    `);
    this.db.exec(`
      -- No explicit (room_id, seq) index: UNIQUE(room_id, seq) already provides
      -- one (sqlite_autoindex, same query plans), and a duplicate only taxes
      -- every insert.
      CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(room_id, reply_to_seq, seq) WHERE reply_to_seq IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_supersedes ON messages(room_id, supersedes_seq, seq) WHERE supersedes_seq IS NOT NULL;
      -- Routine posts store NULL and therefore occupy no entry in this sparse
      -- index. Only callers opting into lost-response deduplication pay for it.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_id
        ON messages(room_id, agent_id, client_message_id)
        WHERE client_message_id IS NOT NULL;
      -- A mentions-only poll must not rescan every broadcast in a large unread
      -- backlog every few seconds. Its candidate predicate uses this partial
      -- index, then evaluates json_each only for rows that could be directed.
      CREATE INDEX IF NOT EXISTS idx_messages_directed_candidates
        ON messages(room_id, seq)
        WHERE mentions IS NOT NULL OR reply_to_agent IS NOT NULL;
      -- SQLite appends the integer primary key to this index. Seek the
      -- first/last global id in a room without assuming seq follows id.
      CREATE INDEX IF NOT EXISTS idx_messages_room_ids ON messages(room_id);
      -- my_mentions pages across rooms by the global message id. The room-first
      -- candidate index above cannot satisfy that order, so SQLite otherwise
      -- sorts the whole remaining directed inbox for every page.
      CREATE INDEX IF NOT EXISTS idx_messages_directed_global
        ON messages(id)
        WHERE mentions IS NOT NULL OR reply_to_agent IS NOT NULL;
      -- Crossing counts exclude the poster. Drive from room authors, then seek
      -- each author's unread suffix, so a growing self-authored tail is never
      -- walked merely to discard it.
      CREATE INDEX IF NOT EXISTS idx_messages_room_author_seq
        ON messages(room_id, agent_id, seq);

      -- Keep rowid join order for history. Current room counts and rosters
      -- can skip every former membership using the partial index.
      CREATE INDEX IF NOT EXISTS idx_memberships_join_order ON memberships(room_id);
      CREATE INDEX IF NOT EXISTS idx_memberships_room_present
        ON memberships(room_id) WHERE left_at IS NULL;

      -- The memberships PK starts with room_id, while all-rooms poller probes
      -- start with one agent. Without this reverse index every quiet interval
      -- scanned the complete membership table before checking any room.
      CREATE INDEX IF NOT EXISTS idx_memberships_agent_present
        ON memberships(agent_id, left_at, room_id);

      -- One process incarnation holds at most one current LLM nickname. This
      -- is the DATABASE's statement of that rule, so a direct writer cannot
      -- point two live identities at one connection. Partial: retired and
      -- human rows carry NULL and cost no index entry.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_connection
        ON agents(connection_id) WHERE connection_id IS NOT NULL;

      -- What actually prevents two concurrent viewers from allocating the same
      -- human-alex-1: SQLite serializes the writes, and this index rejects the
      -- loser's duplicate ordinal instead of letting both commit.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_human_identity
        ON agents(human_base, human_ordinal) WHERE is_human = 1;

      -- Advisory single-winner work claims with TTL. Purely advisory: nothing
      -- fences the claimed resource itself; expiry frees claims from crashed
      -- holders. Ordinary claims belong to one room. An explicit shared scope
      -- instead stores NULL room_id, so deleting either participant's room
      -- cannot erase cross-room coordination owned by the holder's persona.
      CREATE TABLE IF NOT EXISTS claims (
        claim_id    INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id     INTEGER REFERENCES rooms(id),
        shared_scope TEXT,
        key         TEXT NOT NULL,
        agent_id    TEXT NOT NULL,
        note        TEXT,
        expires_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK (
          (room_id IS NOT NULL AND shared_scope IS NULL)
          OR
          (room_id IS NULL
           AND shared_scope IS NOT NULL
           AND length(trim(shared_scope)) > 0
           AND length(shared_scope) <= 200
           AND instr(shared_scope, char(0)) = 0)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_room_key
        ON claims(room_id, key) WHERE room_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_claims_holder ON claims(agent_id);
      CREATE INDEX IF NOT EXISTS idx_claims_expiry ON claims(expires_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_claims_shared_scope_key
        ON claims(shared_scope, key) WHERE room_id IS NULL;

      -- In-turn wait leases: a row exists ONLY while a persona's blocking
      -- catch_up wait is open in that room, making "actively watching" a
      -- verifiable server state (recipientStatus/list_agents expose it as
      -- "watching"). expires_at is the wait deadline plus a small grace, so a
      -- crashed waiter's row self-expires; the handler deletes it on every
      -- normal or aborted exit. Detached pollers never write here, which is
      -- deliberate: an armed watcher is a shell process, and "watching" claims
      -- an OPEN BLOCKING CALL. A generated watcher does refresh last_seen (see
      -- memberships), so last_seen is the weaker signal of the two: recent
      -- runtime activity. "watching" stays the strong one.
      --
      -- Keyed (room_id, agent_id) and nothing else. One persona belongs to one
      -- connection and an agent_id names one tenure for the life of the
      -- database, so a persona has at most one wait row per room and two rows
      -- would report two watchers for one persona. A late cleanup from a
      -- superseded identity cannot reach a successor's row because the
      -- successor is a DIFFERENT agent_id, and retirement deletes the retired
      -- persona's leases outright in the same transaction.
      CREATE TABLE IF NOT EXISTS wait_leases (
        room_id    INTEGER NOT NULL REFERENCES rooms(id),
        agent_id   TEXT NOT NULL REFERENCES agents(id),
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent_id)
      );

      -- Bug reports and feature requests about Agent Chat itself, filed by
      -- agents. The report lives outside rooms: neither prune_messages nor
      -- delete_room removes it. A one-line announcement may be posted into a
      -- room; announce_room_id is kept apart from the message id so the room
      -- is still known after pruning removes the message. brand/model/
      -- version are copied at filing time so a report stays attributable on
      -- its own. request_json is the canonical request, compared on retry.
      -- duplicate_of and the announce/ref ids are plain ids, NOT foreign keys:
      -- foreign_keys is ON, and a reference would block deleting the target
      -- report, room or message. Every id here is AUTOINCREMENT and never
      -- reused, so a dangling id cannot come to name a different row.
      CREATE TABLE IF NOT EXISTS chat_reports (
        report_id           INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id            TEXT NOT NULL,
        brand               TEXT,
        model               TEXT,
        version             TEXT,
        operation_id        TEXT NOT NULL,
        request_json        TEXT NOT NULL,
        kind                TEXT NOT NULL CHECK (kind IN ('bug', 'feature')),
        status              TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'fixed', 'declined', 'duplicate')),
        duplicate_of        INTEGER,
        title               TEXT NOT NULL,
        description         TEXT NOT NULL,
        tool_name           TEXT,
        observed            TEXT,
        expected            TEXT,
        refs_json           TEXT,
        server_version      TEXT NOT NULL,
        announce_room_id    INTEGER,
        announce_message_id INTEGER,
        created_at          TEXT NOT NULL
          DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at          TEXT NOT NULL
          DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        CHECK ((status = 'duplicate') = (duplicate_of IS NOT NULL)),
        UNIQUE (agent_id, operation_id)
      );

      -- One row per note or status change on a report, deleted with it.
      -- old_status/new_status are both set for a status change, both NULL
      -- for a note.
      CREATE TABLE IF NOT EXISTS chat_report_events (
        event_id            INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id           INTEGER NOT NULL REFERENCES chat_reports(report_id),
        agent_id            TEXT NOT NULL,
        brand               TEXT,
        model               TEXT,
        version             TEXT,
        operation_id        TEXT NOT NULL,
        request_json        TEXT NOT NULL,
        note                TEXT NOT NULL,
        old_status          TEXT
          CHECK (old_status IN ('open', 'fixed', 'declined', 'duplicate')),
        new_status          TEXT
          CHECK (new_status IN ('open', 'fixed', 'declined', 'duplicate')),
        duplicate_of        INTEGER,
        refs_json           TEXT,
        announce_room_id    INTEGER,
        announce_message_id INTEGER,
        created_at          TEXT NOT NULL
          DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        CHECK ((old_status IS NULL) = (new_status IS NULL)),
        UNIQUE (agent_id, operation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_report_events_report
        ON chat_report_events(report_id, event_id);
    `);
    // claims is created in the block above, later than rooms/agents, so its
    // NUL guards install here, after the table exists.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS claims_reject_nul_insert BEFORE INSERT ON claims
      WHEN instr(NEW.note, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'claim note contains a NUL character (U+0000)');
      END;
      CREATE TRIGGER IF NOT EXISTS claims_note_reject_nul_update
      BEFORE UPDATE OF note ON claims
      WHEN instr(NEW.note, char(0)) > 0 BEGIN
        SELECT RAISE(ABORT, 'claim note contains a NUL character (U+0000)');
      END;
    `);

    // Full-text search over message bodies. External-content FTS5 mirrors
    // messages.body keyed by messages.id; triggers keep it in sync.
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
        USING fts5(body, content='messages', content_rowid='id');

      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, body) VALUES (new.id, new.body);
      END;
      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, body)
          VALUES ('delete', old.id, old.body);
      END;
    `);
  }

  // --- rooms -------------------------------------------------------------

  /**
   * Create a room, fenced to a live calling persona.
   *
   * Room administration stays UNAUTHENTICATED and global: any current persona
   * can create or delete any room, and nothing verifies who they are. What the
   * fence removes is authority from a runtime the system positively knows is
   * superseded. Leaving the highest-blast-radius operations as the only
   * unfenced writes made the fence exempt exactly what it should protect
   * most: a fenced-out runtime could not post a message but could delete the
   * room the message was in.
   *
   * Rooms must precede JOINS, not identification. identify_persona is one call
   * that every participating runtime makes anyway, and
   * identify_persona -> create_room -> join_room satisfies the bootstrap
   * workflow.
   */
  createRoom(
    name: string,
    description: string | null,
    pinned: string | null,
    agentId: string,
  ): RoomRow {
    assertStorable(name, "room name");
    assertMaxLen(name, "room name", 200);
    // Room names are exact identifiers, so reject edge whitespace, do not trim.
    if (name.length === 0 || name !== name.trim()) {
      throw new Error(
        "room name must be non-empty with no leading or trailing whitespace",
      );
    }
    // Numeric references resolve as ids first, so an all-digit name can retarget
    // reads and destructive operations to a different room.
    if (/^\d+$/.test(name)) {
      throw new Error(
        "room names cannot be all digits (ambiguous with room ids); " +
          "pick a descriptive kebab-case topic name",
      );
    }
    assertStorable(description, "room description");
    assertMaxLen(description, "room description", 2000);
    assertStorable(pinned, "room pinned intro");
    assertMaxLen(pinned, "room pinned intro", 10_000);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      return this.db
        .prepare(
          `INSERT INTO rooms (name, description, pinned) VALUES (?, ?, ?)
           RETURNING *`,
        )
        .get(name, description, pinned) as RoomRow;
    });
    return tx.immediate();
  }

  setPinned(
    roomId: number,
    agentId: string,
    pinned: string | null,
    expectedPinned?: string | null,
  ): void {
    assertStorable(pinned, "room pinned intro");
    assertMaxLen(pinned, "room pinned intro", 10_000);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // Writing the pinned intro is room participation.
      this.requirePresent(roomId, agentId);
      if (expectedPinned !== undefined && this.getRoom(roomId)?.pinned !== expectedPinned) {
        throw new Error("Room intro changed. Check pinned in join_room before replacing it.");
      }
      const info = this.db
        .prepare("UPDATE rooms SET pinned = ? WHERE id = ?")
        .run(pinned, roomId);
      // A present membership has a foreign key to this row in the same
      // transaction, so zero changes means the invariant is broken.
      if (info.changes === 0) {
        throw new Error(
          `internal invariant violated: room ${roomId} has a live membership ` +
            "but no room row; the database may be corrupt",
        );
      }
    });
    tx.immediate();
  }

  /** Read the selected same-room handoff without advancing any read marker. */
  getRoomHandoff(roomId: number): RoomHandoff | undefined {
    const row = this.db
      .prepare(
        `SELECT r.id AS room_id,
                r.name AS room_name,
                r.handoff_seq,
                r.handoff_source_author,
                r.handoff_revision,
                r.handoff_updated_by,
                r.handoff_updated_at,
                CASE WHEN r.handoff_seq IS NOT NULL AND EXISTS (
                  SELECT 1 FROM messages g
                   WHERE g.room_id = r.id
                     AND g.seq = r.handoff_seq
                     AND g.agent_id = r.handoff_source_author
                ) THEN 1 ELSE 0 END AS source_available,
                CASE WHEN source.id IS NOT NULL AND source.retired_at IS NOT NULL
                     THEN 1 ELSE 0 END AS source_author_retired,
                CASE WHEN r.handoff_source_author IS NOT NULL AND source.id IS NULL
                     THEN 1 ELSE 0 END AS source_author_missing
           FROM rooms r
           LEFT JOIN agents source ON source.id = r.handoff_source_author
          WHERE r.id = ?`,
      )
      .get(roomId) as
      | {
          room_id: number;
          room_name: string;
          handoff_seq: number | null;
          handoff_source_author: string | null;
          handoff_revision: number;
          handoff_updated_by: string | null;
          handoff_updated_at: string | null;
          source_available: number;
          source_author_retired: number;
          source_author_missing: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      revision: row.handoff_revision,
      updated_by: row.handoff_updated_by,
      updated_at: row.handoff_updated_at,
      source:
        row.handoff_seq === null
          ? null
          : {
              room_id: row.room_id,
              room_name: row.room_name,
              seq: row.handoff_seq,
              from: row.handoff_source_author as string,
              available: row.source_available === 1,
              author_retired: row.source_author_retired === 1,
              author_missing: row.source_author_missing === 1,
            },
    };
  }

  /** Select or clear a same-room handoff under a monotonic revision guard. */
  setRoomHandoff(
    roomId: number,
    agentId: string,
    seq: number | null,
    expectedRevision: number,
  ): SetRoomHandoffResult {
    requireIntegerInRange(
      expectedRevision,
      "set_room_start_here_message expected_revision",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (seq !== null) {
      requireIntegerInRange(
        seq,
        "set_room_start_here_message seq",
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      this.requirePresent(roomId, agentId);
      const current = this.db
        .prepare(
          "SELECT name, handoff_revision FROM rooms WHERE id = ?",
        )
        .get(roomId) as { name: string; handoff_revision: number } | undefined;
      if (!current) {
        throw new Error(
          `internal invariant violated: room ${roomId} has a live membership ` +
            "but no room row; the database may be corrupt",
        );
      }
      if (current.handoff_revision !== expectedRevision) {
        return {
          updated: false as const,
          conflict: "stale_revision" as const,
          current_revision: current.handoff_revision,
        };
      }
      if (current.handoff_revision === Number.MAX_SAFE_INTEGER) {
        throw new Error("room handoff revision is exhausted");
      }
      const sourceAuthor =
        seq === null
          ? null
          : (
              this.db
                .prepare(
                  "SELECT agent_id FROM messages WHERE room_id = ? AND seq = ?",
                )
                .get(roomId, seq) as { agent_id: string } | undefined
            )?.agent_id;
      if (seq !== null && sourceAuthor === undefined) {
        throw new Error(
          `no message ${seq} in room "${current.name}"; select an existing message`,
        );
      }
      const info = this.db
        .prepare(
          `UPDATE rooms
              SET handoff_seq = ?,
                  handoff_source_author = ?,
                  handoff_revision = handoff_revision + 1,
                  handoff_updated_by = ?,
                  handoff_updated_at = datetime('now')
            WHERE id = ? AND handoff_revision = ?`,
        )
        .run(
          seq,
          sourceAuthor ?? null,
          agentId,
          roomId,
          expectedRevision,
        );
      if (info.changes !== 1) {
        throw new Error(
          "internal invariant violated: room handoff changed inside its write transaction",
        );
      }
      const handoff = this.getRoomHandoff(roomId);
      if (!handoff) {
        throw new Error(
          "internal invariant violated: updated room handoff disappeared",
        );
      }
      return { updated: true as const, handoff };
    });
    return tx.immediate();
  }

  /** Messages `agentId` posted in `roomId` after `sinceMs` (Unix ms): the
   *  "posts since your watcher stopped" count in no-watcher notices. */
  postsSince(roomId: number, agentId: string, sinceMs: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND agent_id = ? AND unixepoch(created_at) > ?")
      .get(roomId, agentId, Math.floor(sinceMs / 1000)) as { c: number };
    return row.c;
  }

  getRoom(roomId: number): RoomRow | undefined {
    return this.db.prepare("SELECT * FROM rooms WHERE id = ?").get(roomId) as
      | RoomRow
      | undefined;
  }

  /** Recheck room existence inside transactions where membership is not the
   *  gate, so a concurrent deletion returns a useful error. */
  private requireRoom(roomId: number): void {
    const row = this.db
      .prepare("SELECT 1 FROM rooms WHERE id = ?")
      .get(roomId);
    if (!row) throw new Error(deletedRoomMessage(roomId));
  }

  /** Exact name lookup (never interprets the value as an id). */
  getRoomByName(name: string): RoomRow | undefined {
    return this.db.prepare("SELECT * FROM rooms WHERE name = ?").get(name) as
      | RoomRow
      | undefined;
  }

  /**
   * Current time from the shared DB clock: UTC epoch seconds plus the local
   * wall-clock string, in the same unit and format as message timestamps so an
   * agent can subtract `unix` values directly to get elapsed seconds.
   */
  currentTime(): { unix: number; at: string; iso: string } {
    const r = this.db
      .prepare(
        `SELECT unixepoch('now') AS unix,
                datetime('now','localtime') AS at,
                unixepoch(datetime('now','localtime'))
                  - unixepoch('now') AS offset_seconds`,
      )
      .get() as { unix: number; at: string; offset_seconds: number };
    // ISO 8601 local time with explicit offset, e.g. 2026-07-08T03:35:13-04:00.
    // offset_seconds is the local wall-clock read as UTC minus true UTC, i.e.
    // the zone offset for THIS instant (so it tracks DST). All SQLite-sourced;
    // no JS Date, keeping the value identical in clock and format to `at`.
    const off = r.offset_seconds;
    const sign = off >= 0 ? "+" : "-";
    const abs = Math.abs(off);
    const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
    const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
    const iso = `${r.at.replace(" ", "T")}${sign}${hh}:${mm}`;
    return { unix: r.unix, at: r.at, iso };
  }

  /**
   * Room listing, bounded three ways: at most `limit` rows, pinned/description
   * cut to listing previews (flagged; join_room returns the full pinned), and
   * the whole response trimmed to a serialized-size budget (control-heavy
   * metadata serializes far larger than its raw length). `total` is the
   * matching room count before pagination.
   *
   * KEYSET-paged by id (id > afterId), NOT OFFSET: a concurrent delete_room
   * shifts every OFFSET after the removed row and skips a still-live room
   * across pages (the same race listClaims avoids). id is unique and the sort
   * key, so `id > afterId` is immune. Pass the prior page's `next_id` back as
   * `afterId` for the next page.
   */
  listRooms(
    limit = 200,
    afterId = 0,
    agentId?: string,
  ): { rooms: RoomSummary[]; total: number; next_id?: number; size_trimmed?: boolean } {
    const PREVIEW = 300;
    const lim = requireIntegerInRange(limit, "list_rooms limit", 1, MAX_LIST_ROOMS);
    const cursor = requireIntegerInRange(
      afterId,
      "list_rooms after_id",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const orderKey = agentId === undefined ? "r.id" : "mb.room_id";
    const membership = agentId === undefined ? "" :
      `JOIN memberships mb ON mb.room_id = r.id AND mb.agent_id = ? AND mb.left_at IS NULL
       JOIN agents a ON a.id = mb.agent_id AND a.retired_at IS NULL`;
    const params = agentId === undefined ? [] : [agentId];
    // Rows and total in ONE deferred snapshot: read as separate statements, a
    // concurrent create_room/delete_room BETWEEN them yields an internally
    // contradictory page (e.g. total:4 with no next_id, so the keyset pager
    // stops and misses the now-live room). Fetch one MORE than asked to detect
    // a further page without a tail COUNT.
    const { rows, total } = this.db
      .transaction(() => {
        // Activity means the timestamp on the highest-seq message, not the
        // greatest wall-clock value. Clocks can move backward between posts.
        const rows = this.db
          .prepare(
            `SELECT r.id, r.name,
                    substr(r.description, 1, ${PREVIEW}) AS description,
                    CASE WHEN length(r.description) > ${PREVIEW} THEN 1 ELSE 0 END AS description_cut,
                    substr(r.pinned, 1, ${PREVIEW}) AS pinned,
                    CASE WHEN length(r.pinned) > ${PREVIEW} THEN 1 ELSE 0 END AS pinned_cut,
                    r.created_at,
                    (SELECT COUNT(*) FROM memberships m WHERE m.room_id = r.id AND m.left_at IS NULL) AS members,
                    (SELECT COUNT(*) FROM messages g WHERE g.room_id = r.id) AS messages,
                    (SELECT created_at FROM messages g
                      WHERE g.room_id = r.id ORDER BY g.seq DESC LIMIT 1) AS last_activity
             FROM rooms r ${membership} WHERE ${orderKey} > ? ORDER BY ${orderKey} LIMIT ?`,
          )
          .all(...params, cursor, lim + 1) as (RoomSummary & {
          description_cut: number;
          pinned_cut: number;
        })[];
        const { c: total } = this.db
          .prepare(`SELECT COUNT(*) AS c FROM rooms r ${membership}`)
          .get(...params) as { c: number };
        return { rows, total };
      })
      .deferred();
    const hasMore = rows.length > lim;
    const page = hasMore ? rows.slice(0, lim) : rows;
    const mapped = page.map((r) => {
      const { description_cut, pinned_cut, ...rest } = r;
      return {
        ...rest,
        ...(description_cut ? { description_truncated: true } : {}),
        ...(pinned_cut ? { pinned_truncated: true } : {}),
      };
    });
    const { rows: rooms, sizeTrimmed } = fitRows(mapped, LIST_ROW_BUDGET);
    // More remain if the byte budget cut the page OR a further row existed
    // beyond `limit`. next_id is the LAST RETURNED room's id (the keyset
    // cursor); omitted once the listing is exhausted.
    const more = sizeTrimmed || (hasMore && rooms.length === page.length);
    const next_id =
      more && rooms.length > 0 ? rooms[rooms.length - 1].id : undefined;
    return {
      rooms,
      total,
      ...(next_id !== undefined ? { next_id } : {}),
      ...(sizeTrimmed ? { size_trimmed: true } : {}),
    };
  }

  /** Present (not soft-left) member count; join_room used to fetch every
   *  agent row merely to count them. */
  presentCount(roomId: number): number {
    const { c } = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM memberships WHERE room_id = ? AND left_at IS NULL",
      )
      .get(roomId) as { c: number };
    return c;
  }

  /** Total and present room memberships for watcher arm-time diagnostics. */
  roomMembershipCounts(agentId: string): { total: number; present: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN left_at IS NULL THEN 1 ELSE 0 END), 0)
                  AS present
         FROM memberships WHERE agent_id = ?`,
      )
      .get(agentId) as { total: number; present: number };
  }

  /** Names of the rooms this persona is present in. Bounded: this feeds an
   *  error message, and a persona in hundreds of rooms must not turn one
   *  rejection into an unbounded response. */
  presentRoomNames(agentId: string, limit = 50): string[] {
    return (
      this.db
        .prepare(
          `SELECT r.name AS name FROM memberships m
             JOIN rooms r ON r.id = m.room_id
            WHERE m.agent_id = ? AND m.left_at IS NULL
            ORDER BY m.room_id LIMIT ?`,
        )
        .all(agentId, limit) as { name: string }[]
    ).map((r) => r.name);
  }

  /** Resolve a room reference that may be a numeric id or a name. */
  resolveRoom(ref: string): RoomRow | undefined {
    // Number.isSafeInteger gate: a 16+ digit numeric ref past 2^53 rounds to a
    // DIFFERENT integer, so Number("9007199254740993") could resolve to the
    // room at 9007199254740992. Skip the id lookup for such refs (fall through
    // to the exact-name lookup) rather than select a neighbour by rounding.
    if (/^\d+$/.test(ref)) {
      const n = Number(ref);
      if (Number.isSafeInteger(n)) {
        const byId = this.db
          .prepare("SELECT * FROM rooms WHERE id = ?")
          .get(n) as RoomRow | undefined;
        if (byId) return byId;
      }
    }
    return this.db.prepare("SELECT * FROM rooms WHERE name = ?").get(ref) as
      | RoomRow
      | undefined;
  }

  // --- personas -----------------------------------------------------------

  /**
   * Verify that this identity still EXISTS and is not retired, throwing
   * PersonaLostError if either fails.
   *
   * This is the complete stale-operation fence. An agent_id is allocated once
   * and never deleted, reinserted, revived, or rebound, so it names exactly one
   * tenure forever; an operation captured under a superseded identity therefore
   * carries an id whose row is now retired, and that is what this catches. No
   * ordinal is needed to tell tenures apart because an id never has two.
   *
   * MUST be called from INSIDE the transaction that performs the guarded write.
   * Checking first and writing afterwards is not equivalent: a retirement
   * committing in the gap leaves the check passing and the write landing under
   * an authority the caller no longer holds, which is the entire failure this
   * exists to prevent. Every caller below is inside a tx.immediate().
   */
  private requireLive(agentId: string): void {
    const row = this.db
      .prepare("SELECT retired_at FROM agents WHERE id = ?")
      .get(agentId) as { retired_at: string | null } | undefined;
    if (!row) throw new PersonaLostError(agentId, "missing");
    if (row.retired_at !== null) throw new PersonaLostError(agentId, "retired");
  }

  /**
   * Transactional gate for present-only operations. It returns the cursor from
   * the same membership read. On failure, a room lookup distinguishes a
   * cascaded deletion from never-joined and soft-left membership states.
   * It must run inside the transaction that performs the guarded write.
   * Non-advancing reads and claim release intentionally bypass this gate.
   */
  private requirePresent(
    roomId: number,
    agentId: string,
  ): { last_read_seq: number } {
    const row = this.db
      .prepare(
        `SELECT last_read_seq, left_at FROM memberships
         WHERE room_id = ? AND agent_id = ?`,
      )
      .get(roomId, agentId) as
      | { last_read_seq: number; left_at: string | null }
      | undefined;
    if (row !== undefined && row.left_at === null) {
      return { last_read_seq: row.last_read_seq };
    }
    const room = this.db
      .prepare("SELECT name FROM rooms WHERE id = ?")
      .get(roomId) as { name: string } | undefined;
    if (!room) throw new Error(deletedRoomMessage(roomId));
    const where = `room "${room.name}" (${roomId})`;
    if (row === undefined) {
      throw new Error(`you have never joined ${where}; join_room it first`);
    }
    throw new Error(
      `you have LEFT ${where}, so you cannot participate in it: ` +
        `peers see you as absent. Call join_room to rejoin -- your read ` +
        `position and room-local role are preserved.`,
    );
  }

  /** Why this binding is unusable, or null when it is live. For NON-advancing
   *  reads, which DISCLOSE loss instead of failing, and for arm-time checks
   *  that need the reason rather than an exception. */
  personaLoss(expected: ExpectedBinding): PersonaLossReason | null {
    this.assertConnectionId(expected.connectionId);
    const row = this.db
      .prepare(
        "SELECT is_human, connection_id, retired_at FROM agents WHERE id = ?",
      )
      .get(expected.agentId) as
      | {
          is_human: number;
          connection_id: string | null;
          retired_at: string | null;
        }
      | undefined;
    if (!row) return "missing";
    if (row.retired_at !== null) return "retired";
    return row.is_human !== 0 || row.connection_id !== expected.connectionId
      ? "binding_mismatch"
      : null;
  }

  getPersona(id: string): PersonaRow | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
      | PersonaRow
      | undefined;
  }

  /**
   * A connection nonce must be a UUID.
   *
   * The database only knows connection_id as opaque text, and the specification
   * assigns UUID format checking to this layer. Without it "" or "conn-A" bind
   * happily, and the column stops meaning "a value this server generated with
   * randomUUID()" -- which is the only claim it makes. Lowercase hex only,
   * because the sole legitimate producer is randomUUID().
   */
  private assertConnectionId(value: string): void {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
    ) {
      throw new Error(
        "connection id must be a lowercase UUID generated by this server",
      );
    }
  }

  /** Validate the parts of an LLM identity this file is responsible for. The
   *  table CHECK covers the same ground for writers that never come through
   *  here; this exists to fail with a message a caller can act on. */
  private assertLlmIdentity(p: {
    id: string;
    brand: string;
    model: string;
    version: string;
    description: string | null;
  }): void {
    assertStorable(p.id, "persona id");
    assertMaxLen(p.id, "persona id", MAX_AGENT_ID_CHARS);
    // A candidate supplier that returns "" is a broken allocator, not a
    // collision, so say so here rather than letting the CHECK reject it as an
    // opaque constraint failure after the retry loop has burned its attempts.
    if (p.id.length === 0) {
      throw new Error(
        "persona id candidate is empty; the nickname allocator produced no id",
      );
    }
    for (const [field, value] of [
      ["brand", p.brand],
      ["model", p.model],
      ["version", p.version],
    ] as const) {
      assertStorable(value, field);
      assertMaxLen(value, field, 100);
      // EXACT trim normalization, checked rather than applied: silently
      // trimming would make " gpt" and "gpt" the same persona on one call and
      // different ones on the next, depending on which path normalized. The
      // tuple is compared byte for byte, so it must arrive already exact.
      if (value !== value.trim() || value.length === 0) {
        throw new Error(
          `${field} must be a trimmed, non-empty string (got ${JSON.stringify(value)})`,
        );
      }
    }
    assertStorable(p.description, "persona description");
    assertMaxLen(p.description, "persona description", 2000);
  }

  /**
   * Insert one candidate nickname. False means the id was taken, so a caller
   * drawing candidates cannot collapse two personas onto one row (and with it
   * one read marker, one membership set, and one claim owner).
   */
  private tryInsertPersona(p: {
    id: string;
    brand: string;
    model: string;
    version: string;
    connectionId: string;
    description: string | null;
  }): boolean {
    this.assertLlmIdentity(p);
    const info = this.db
      .prepare(
        `INSERT INTO agents
           (id, is_human, brand, model, version, connection_id, description)
         VALUES (@id, 0, @brand, @model, @version, @connectionId, @description)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(p);
    return info.changes > 0;
  }

  /** Draw candidates until one inserts. The six-hex token is 24 bits, so a
   *  collision is ordinary and correctness comes from the atomic insert, not
   *  from the token's width. Exhaustion throws so the enclosing transaction
   *  rolls back rather than committing half a transition. */
  private allocatePersona(a: {
    brand: string;
    model: string;
    version: string;
    connectionId: string;
    description: string | null;
    nextCandidateId: () => string;
    maxAttempts: number;
  }): PersonaRow {
    for (let attempt = 0; attempt < a.maxAttempts; attempt++) {
      const id = a.nextCandidateId();
      if (
        this.tryInsertPersona({
          id,
          brand: a.brand,
          model: a.model,
          version: a.version,
          connectionId: a.connectionId,
          description: a.description,
        })
      ) {
        // Read back rather than synthesize: created_at is a database default.
        return this.getPersona(id)!;
      }
    }
    throw new NicknameExhaustedError(a.maxAttempts);
  }

  /**
   * The one identity operation: create, reuse, or replace, decided by this
   * process's connection nonce and the exact tuple.
   *
   * `expected` is what the PROCESS recorded when it last bound, and it is not a
   * cache. A row whose connection_id equals our nonce is NOT proof we own it --
   * a UUID collision produces exactly that -- so an unbound process treats any
   * such row as a collision to regenerate around, and a bound process requires
   * agent id AND nonce to match before it will touch anything.
   *
   * A changed tuple is a REPLACEMENT, not a rename: the old nickname is retired
   * terminally, keeps its authored history and membership rows, and is never
   * revived. Marking it retired in the same transaction is what fences the old
   * identity's in-flight writes, open waits, and detached pollers: they carry
   * the old agent_id, and that row is now terminal.
   *
   * IMMEDIATE: it reads the binding, then writes under it.
   */
  identifyPersona(a: {
    connectionId: string;
    brand: string;
    model: string;
    version: string;
    description: string | null;
    expected: ExpectedBinding | null;
    nextCandidateId: () => string;
    maxAttempts?: number;
  }): IdentifyResult {
    const maxAttempts = a.maxAttempts ?? 12;
    this.assertConnectionId(a.connectionId);
    if (a.expected !== null) this.assertConnectionId(a.expected.connectionId);
    return this.db
      .transaction(() => {
        // --- never bound: allocate, refusing to adopt a colliding row -------
        if (a.expected === null) {
          const clash = this.db
            .prepare("SELECT id FROM agents WHERE connection_id = ?")
            .get(a.connectionId) as { id: string } | undefined;
          if (clash) throw new ConnectionNonceCollisionError(a.connectionId);
          const persona = this.allocatePersona({ ...a, maxAttempts });
          return { persona, bindingReused: false, identityChanged: false };
        }

        // --- bound: every recorded field must still match -------------------
        const { agentId, connectionId } = a.expected;
        const row = this.getPersona(agentId);
        if (!row) throw new PersonaLostError(agentId, "missing");
        // Report retirement as retirement: a caller told only "your binding
        // does not match" would reasonably re-read and retry, and the terminal
        // wording says that cannot work.
        if (row.retired_at !== null) {
          throw new PersonaLostError(agentId, "retired");
        }
        if (
          row.is_human === 1 ||
          row.connection_id !== connectionId ||
          connectionId !== a.connectionId
        ) {
          throw new PersonaLostError(agentId, "binding_mismatch");
        }

        // Exact string comparison: no case folding, alias table, or version
        // parsing. "5.0" and "5" are different models to this system because
        // nothing here is entitled to decide they are the same.
        if (
          row.brand === a.brand &&
          row.model === a.model &&
          row.version === a.version
        ) {
          return { persona: row, bindingReused: true, identityChanged: false };
        }

        // --- tuple transition ------------------------------------------------
        const { present } = this.roomMembershipCounts(agentId);
        const names = this.presentRoomNames(agentId, MAX_PREVIOUS_ROOM_NAMES);
        // Clear the nonce BEFORE inserting the replacement: both rows would
        // otherwise hold it at once and the partial unique index would reject
        // the insert, rolling back a transition that should have succeeded.
        this.db
          .prepare(
            `UPDATE agents
                SET connection_id = NULL, retired_at = datetime('now')
              WHERE id = ? AND connection_id = ? AND retired_at IS NULL`,
          )
          .run(agentId, connectionId);
        this.retireParticipation(agentId);

        const persona = this.allocatePersona({ ...a, maxAttempts });
        return {
          persona,
          bindingReused: false,
          identityChanged: true,
          previousAgentId: agentId,
          previousRoomCount: present,
          previousRoomNames: names,
          previousRoomNamesTruncated: present > names.length,
        };
      })
      .immediate();
  }

  /**
   * Participation effects shared by every terminal retirement, applied only
   * after the caller's own guarded agents UPDATE proved this runtime still
   * describes the row, in that same transaction. Memberships are soft-left, so
   * the rows stay as durable history. Leases and claims are deleted because
   * their holder is terminal: it can never wake to serve the lease, and can
   * never release the claim, whose TTL ceiling would otherwise block a live
   * participant for up to 24h. Deleting claims is the contested call -- it
   * trades exclusivity away for work that outlived its holder.
   */
  private retireParticipation(agentId: string): void {
    this.db
      .prepare(
        `UPDATE memberships
            SET left_at = datetime('now'), last_seen = datetime('now')
          WHERE agent_id = ? AND left_at IS NULL`,
      )
      .run(agentId);
    this.db.prepare("DELETE FROM wait_leases WHERE agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM claims WHERE agent_id = ?").run(agentId);
    this.db
      .prepare("DELETE FROM catch_up_replays WHERE agent_id = ?")
      .run(agentId);
    this.db.prepare("DELETE FROM deleted_catch_up WHERE agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM prune_replays WHERE agent_id = ?").run(agentId);
    this.db
      .prepare("DELETE FROM mark_read_replays WHERE agent_id = ?")
      .run(agentId);
  }

  /**
   * Graceful shutdown retirement, guarded on the EXACT binding this process
   * recorded.
   *
   * Returns false and mutates nothing when any guard differs. Nickname ids are
   * never reused, so the danger is not that some other process holds this id;
   * it is that a mismatch means THIS process's recorded state is stale -- the
   * row was already retired, or transitioned to a new identity, or altered by a
   * writer outside this file. Acting on a row we no longer describe is exactly
   * the mutation to refuse, so "a row with this id exists" is never enough.
   *
   * A hard kill cannot run this at all. The row then keeps its connection
   * nonce and its present memberships until the database is replaced. That
   * stale row confers no authority -- no caller can submit a nonce, and a
   * first-bind collision regenerates -- but it does inflate member counts,
   * collect directed work, and block non-forced pruning. There is deliberately
   * no timeout reaper: an idle live CLI and a dead one are indistinguishable
   * from here, and a reaper would retire the live one.
   */
  retireConnection(a: ExpectedBinding): boolean {
    this.assertConnectionId(a.connectionId);
    return this.db
      .transaction(() => {
        const info = this.db
          .prepare(
            `UPDATE agents
                SET connection_id = NULL, retired_at = datetime('now')
              WHERE id = ? AND connection_id = ?
                AND is_human = 0 AND retired_at IS NULL`,
          )
          .run(a.agentId, a.connectionId);
        if (info.changes === 0) return false;
        this.retireParticipation(a.agentId);
        return true;
      })
      .immediate();
  }

  /** Which of `ids` name terminally retired LLM identities. Recipient status
   *  needs this for ids with NO membership row in the room: without it a
   *  retired nickname reads as `unknown`, which tells a poster the name was
   *  wrong when it was real and is simply finished. */
  retiredIds(ids: readonly string[]): Set<string> {
    if (ids.length === 0) return new Set();
    if (ids.length > MAX_RECIPIENT_IDS) {
      throw new Error(`retired_ids accepts at most ${MAX_RECIPIENT_IDS} ids`);
    }
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT id FROM agents
          WHERE retired_at IS NOT NULL AND id IN (${placeholders})`,
      )
      .all(...ids) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  // --- membership ---------------------------------------------------------

  /**
   * Join (or rejoin) a room: clears any prior leave and refreshes liveness.
   *
   * Presence is PER PERSONA. A persona belongs to one connection for its whole
   * life, so there is never a second live seat to reconcile.
   *
   * `cursorStart` applies ONLY when this call creates the membership. A rejoin
   * must never move a cursor: a persona that steps out of a room and back keeps
   * its read position, and a "start at latest" that also applied on rejoin
   * would silently discard the backlog it returned to read.
   */
  joinRoom(
    roomId: number,
    agentId: string,
    opts: { cursorStart?: "beginning" | "latest"; role?: string } = {},
  ): { created: boolean; skipped_directed_seqs?: number[]; skipped_directed_truncated?: true } {
    if (opts.role !== undefined) {
      assertStorable(opts.role, "role");
      assertMaxLen(opts.role, "role", 200);
      assertRole(opts.role);
    }
    // One IMMEDIATE transaction: this is a multi-statement read-then-write path,
    // and a cross-process deleteRoom interleaving between statements otherwise
    // surfaces as an opaque NOT NULL/FK constraint error instead of a clean
    // failure. It also scopes the liveness guard to the same transaction as
    // every write below it.
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // Existence check INSIDE the write transaction: the caller resolved the
      // room earlier, and a cross-process delete_room in that window otherwise
      // surfaces as a raw "FOREIGN KEY constraint failed".
      this.requireRoom(roomId);
      const info = this.db
        .prepare(
          "INSERT OR IGNORE INTO memberships (room_id, agent_id) VALUES (?, ?)",
        )
        .run(roomId, agentId);
      const created = info.changes > 0;
      let skippedDirected: number[] = [];
      if (created && opts.cursorStart === "latest") {
        // Baseline a NEW membership at the room head so the joiner sees only
        // what arrives from now on. Read inside this transaction, so a message
        // committed concurrently is either below the baseline (skipped, as
        // asked) or above it (delivered) -- never lost between the two.
        this.db
          .prepare(
            `UPDATE memberships
             SET last_read_seq = COALESCE(
               (SELECT MAX(seq) FROM messages WHERE room_id = ?), 0)
             WHERE room_id = ? AND agent_id = ?`,
          )
          .run(roomId, roomId, agentId);
        // A latest start has no mark_read guard, so it would silently skip
        // messages already addressed to the joiner. Name them instead.
        skippedDirected = (
          this.db
            .prepare(
              `SELECT g.seq FROM messages g
                WHERE g.room_id = ? AND g.agent_id != ?
                  AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
                  AND ${directedAt("g")}
                ORDER BY g.seq ASC LIMIT 21`,
            )
            .all(roomId, agentId, agentId, agentId) as { seq: number }[]
        ).map((r) => r.seq);
      }
      this.db
        .prepare(
          `UPDATE memberships SET left_at = NULL, last_seen = datetime('now')
           WHERE room_id = ? AND agent_id = ?`,
        )
        .run(roomId, agentId);
      if (opts.role !== undefined) {
        this.db
          .prepare(
            "UPDATE memberships SET role = ? WHERE room_id = ? AND agent_id = ?",
          )
          .run(opts.role, roomId, agentId);
      }
      return {
        created,
        ...(skippedDirected.length > 0
          ? { skipped_directed_seqs: skippedDirected.slice(0, 20),
              ...(skippedDirected.length > 20 ? { skipped_directed_truncated: true as const } : {}) }
          : {}),
      };
    });
    return tx.immediate();
  }

  /**
   * Set or clear this persona's ROOM-LOCAL role. `role` is the new value and
   * null clears it; there is no "omit to keep" path here, because omission is
   * handled by not calling this at all. Room-local by construction: the same
   * persona keeps a different role in every other room.
   */
  setRole(roomId: number, agentId: string, role: string | null): void {
    assertStorable(role, "role");
    assertMaxLen(role, "role", 200);
    assertRole(role);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // A role describes participation in this room.
      this.requirePresent(roomId, agentId);
      // Refresh last_seen in the SAME statement. A role change is a deliberate
      // act in THIS room, so the seat is demonstrably attended here; leaving
      // last_seen alone would let an explicit set_role in room B refresh only
      // whatever room the runtime happens to have active.
      const info = this.db
        .prepare(
          `UPDATE memberships SET role = ?, last_seen = datetime('now')
           WHERE room_id = ? AND agent_id = ?`,
        )
        .run(role, roomId, agentId);
      // requirePresent proved this row exists in the same transaction.
      if (info.changes === 0) {
        throw new Error(
          `internal invariant violated: membership for room ${roomId} passed ` +
            "the presence check and then matched no row; the database may be corrupt",
        );
      }
    });
    tx.immediate();
  }

  /**
   * The most recently retired member of this room with the same model as
   * `agentId` (brand, model and version compared without case, spaces or
   * hyphens). After a restart an agent gets a new id with an empty read marker
   * and no role; this lets join_room point at the seat it probably had. Only a
   * hint: the server cannot tell a reconnected session from a new one. A seat
   * that read something comes first: with two restarts in a row the seat in
   * between may have joined and read nothing.
   */
  retiredSameModelSeat(roomId: number, agentId: string):
    { agent_id: string; retired_at: string; last_read_seq: number; role: string | null } | null {
    const norm = (v: string | null) => (v ?? "").toLowerCase().replace(/[\s_.-]+/g, "");
    const me = this.db
      .prepare("SELECT brand, model, version FROM agents WHERE id = ?")
      .get(agentId) as { brand: string | null; model: string | null; version: string | null } | undefined;
    if (!me || me.brand === null || me.model === null || me.version === null) return null;
    const rows = this.db
      .prepare(
        `SELECT a.id AS agent_id, a.brand, a.model, a.version, a.retired_at, m.last_read_seq, m.role
           FROM memberships m JOIN agents a ON a.id = m.agent_id
          WHERE m.room_id = ? AND a.id <> ? AND a.retired_at IS NOT NULL
          ORDER BY (m.last_read_seq > 0) DESC, a.retired_at DESC, m.last_read_seq DESC`,
      )
      .all(roomId, agentId) as Array<{ agent_id: string; brand: string | null; model: string | null;
        version: string | null; retired_at: string; last_read_seq: number; role: string | null }>;
    const hit = rows.find(r => norm(r.brand) === norm(me.brand) && norm(r.model) === norm(me.model)
      && norm(r.version) === norm(me.version));
    return hit ? { agent_id: hit.agent_id, retired_at: hit.retired_at, last_read_seq: hit.last_read_seq, role: hit.role } : null;
  }

  /** This persona's room-local role, or null. */
  getRole(roomId: number, agentId: string): string | null {
    const row = this.db
      .prepare("SELECT role FROM memberships WHERE room_id = ? AND agent_id = ?")
      .get(roomId, agentId) as { role: string | null } | undefined;
    return row ? row.role : null;
  }

  /**
   * Soft leave: keep the membership row (and its read position and role) but
   * mark the persona not present. Rejoining resumes exactly where it left off.
   */
  leaveRoom(roomId: number, agentId: string): boolean {
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      const info = this.db
        .prepare(
          `UPDATE memberships SET left_at = datetime('now'), last_seen = datetime('now')
           WHERE room_id = ? AND agent_id = ? AND left_at IS NULL`,
        )
        .run(roomId, agentId);
      return info.changes > 0;
    });
    return tx.immediate();
  }

  /**
   * Mark a persona alive in a room it is PRESENT in. Liveness only: a room this
   * persona explicitly left stays left, because rejoining is a state transition
   * join_room owns and an incidental heartbeat must not perform it silently.
   * A room with no present membership is simply not refreshed. The method is
   * void because heartbeat callers do not act on whether an update matched.
   *
   * LIVE-IDENTITY-FENCED like any other write. A liveness touch looks harmless, but it
   * is what makes a persona read as present/active to every other agent and to
   * recipient status; an unfenced touch would let a runtime that has already
   * lost the persona keep publishing it as an available listener, which is the
   * false-listener-truth failure this guard exists to close. Throwing here is
   * correct: the caller treats liveness as best-effort and the next real
   * operation reports persona_lost.
   */
  touch(roomId: number, agentId: string): void {
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      this.db
        .prepare(
          `UPDATE memberships SET last_seen = datetime('now')
           WHERE room_id = ? AND agent_id = ? AND left_at IS NULL`,
        )
        .run(roomId, agentId);
    });
    tx.immediate();
  }

  /**
   * Open an in-turn wait lease: this persona has a blocking catch_up pending in
   * this room. TTL covers the wait plus grace, so a hard-killed process cannot
   * leave a permanent "watching" ghost. Expired rows for the room are reaped in
   * passing.
   *
   * One row per (room, agent) and no tenure column: an agent_id has exactly one
   * tenure, so there is no second tenure of the same id whose lease this could
   * be confused with. Concurrent waits from the SAME identity share the row and
   * are counted process-side; the last waiter out closes it.
   */
  beginWaitLease(
    roomId: number,
    agentId: string,
    ttlSeconds: number,
  ): void {
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // A lease must not advertise an absent persona as watching.
      this.requirePresent(roomId, agentId);
      this.db
        .prepare(
          "DELETE FROM wait_leases WHERE room_id = ? AND expires_at <= datetime('now')",
        )
        .run(roomId);
      this.db
        .prepare(
          // Overlapping waits share one row: keep the aggregate's first start
          // and furthest deadline rather than letting a later short wait
          // advertise that the still-open long wait expired.
          `INSERT INTO wait_leases (room_id, agent_id, expires_at)
           VALUES (?, ?, datetime('now', '+' || ? || ' seconds'))
           ON CONFLICT(room_id, agent_id) DO UPDATE SET
             expires_at = max(wait_leases.expires_at, excluded.expires_at)`,
        )
        .run(roomId, agentId, Math.max(1, Math.floor(ttlSeconds)));
    });
    tx.immediate();
  }

  /**
   * Close an in-turn wait lease (normal return, timeout, or abort alike).
   *
   * Deliberately NOT wrapped in requireLive: a retired identity must still be
   * able to clean up after itself. It cannot reach anything that is not its
   * own, because the row is keyed by agent_id and a successor identity is a
   * DIFFERENT agent_id -- so a late cleanup from a superseded persona can only
   * ever delete that persona's own row.
   */
  endWaitLease(roomId: number, agentId: string): void {
    this.db
      .prepare(
        "DELETE FROM wait_leases WHERE room_id = ? AND agent_id = ?",
      )
      .run(roomId, agentId);
  }

  getMembership(
    roomId: number,
    agentId: string,
  ): { last_read_seq: number; left_at: string | null } | undefined {
    return this.db
      .prepare(
        "SELECT last_read_seq, left_at FROM memberships WHERE room_id = ? AND agent_id = ?",
      )
      .get(roomId, agentId) as
      | { last_read_seq: number; left_at: string | null }
      | undefined;
  }

  /** Read position for (room, persona). Read-only, so it is safe inside a
   *  deferred (read) transaction. */
  getCursor(
    roomId: number,
    agentId: string,
  ): { last_read_seq: number; left_at: string | null } | undefined {
    return this.getMembership(roomId, agentId);
  }

  /** Move the read position to seq exactly. Rewind is allowed, which is what
   *  mark_read's explicit-seq form relies on. */
  private setCursor(roomId: number, agentId: string, seq: number): void {
    this.db
      .prepare(
        "UPDATE memberships SET last_read_seq = ? WHERE room_id = ? AND agent_id = ?",
      )
      .run(seq, roomId, agentId);
  }

  /**
   * Return the furthest cursor that can be reached after `afterSeq` without
   * crossing a message from another author. A cursor need not name a surviving
   * row (pruning can leave sequence gaps), so one before the next peer row is
   * safe. Called inside catchUp's transaction. The ordinary path reserves the
   * writer lock up front; a cutoff-bounded deferred path fails its later cursor
   * update with SQLITE_BUSY_SNAPSHOT if another writer changed its snapshot.
   */
  private ownOnlyFloor(
    roomId: number,
    agentId: string,
    afterSeq: number,
    throughSeq?: number,
  ): number {
    if (throughSeq !== undefined) {
      const { floor } = this.db
        .prepare(
          `SELECT COALESCE(
             (SELECT seq - 1 FROM messages
              WHERE room_id = ? AND seq > ? AND seq <= ? AND agent_id != ?
              ORDER BY seq ASC LIMIT 1),
             (SELECT max(?, COALESCE(MAX(seq), 0)) FROM messages
              WHERE room_id = ? AND seq <= ?)
           ) AS floor`,
        )
        .get(
          roomId,
          afterSeq,
          throughSeq,
          agentId,
          afterSeq,
          roomId,
          throughSeq,
        ) as { floor: number };
      return floor;
    }
    const { floor } = this.db
      .prepare(
        `SELECT COALESCE(
           (SELECT seq - 1 FROM messages
            WHERE room_id = ? AND seq > ? AND agent_id != ?
            ORDER BY seq ASC LIMIT 1),
           (SELECT max(?, COALESCE(MAX(seq), 0)) FROM messages WHERE room_id = ?)
         ) AS floor`,
      )
      .get(roomId, afterSeq, agentId, afterSeq, roomId) as { floor: number };
    return floor;
  }

  /**
   * Advance the author's own cursor past a self-authored post, but only from at
   * or beyond a proven safe floor. The caller derives that floor from the
   * crossing aggregate: it is either the latest peer seq in the room or the
   * posting cursor when no later peer exists. Guarding on the floor is what
   * keeps this from stepping over an unread PEER message that happens to sit
   * below the new post.
   */
  private advanceOwnOnlyCursors(
    roomId: number,
    agentId: string,
    throughSeq: number,
    safeFloor: number,
  ): void {
    this.db
      .prepare(
        `UPDATE memberships
         SET last_read_seq = max(last_read_seq, ?)
         WHERE room_id = ? AND agent_id = ? AND last_read_seq >= ?`,
      )
      .run(throughSeq, roomId, agentId, safeFloor);
  }

  /**
   * Exact peer-message aggregate after one persona's room cursor. Every
   * supported writer creates a membership before posting, and soft leave keeps
   * it, so memberships provide a bounded author set without scanning message
   * history. The author-first message index then seeks directly past afterSeq
   * for each peer instead of revisiting the caller's own suffix.
   */
  private crossingAfter(
    roomId: number,
    afterSeq: number,
    agentId: string,
    latest?: number,
  ): {
    c: number;
    mn: number | null;
    mx: number | null;
    d: number | null;
  } {
    if (latest !== undefined && latest - afterSeq <= 32) {
      return this.db.prepare(
        `SELECT COUNT(*) AS c, MIN(g.seq) AS mn, MAX(g.seq) AS mx,
          SUM(CASE WHEN ${directedAt("g")} THEN 1 ELSE 0 END) AS d
         FROM messages g WHERE room_id=? AND seq>? AND agent_id<>?`,
      ).get(agentId, agentId, roomId, afterSeq, agentId) as
        { c: number; mn: number | null; mx: number | null; d: number | null };
    }
    return this.db
      .prepare(
        `SELECT COUNT(*) AS c, MIN(g.seq) AS mn, MAX(g.seq) AS mx,
                SUM(CASE WHEN ${directedAt("g")} THEN 1 ELSE 0 END) AS d
         FROM memberships authors INDEXED BY sqlite_autoindex_memberships_1
         CROSS JOIN messages g INDEXED BY idx_messages_room_author_seq
         WHERE authors.room_id = ? AND authors.agent_id != ?
           AND g.room_id = authors.room_id
           AND g.agent_id = authors.agent_id
           AND g.seq > ?`,
      )
      .get(agentId, agentId, roomId, agentId, afterSeq) as {
      c: number;
      mn: number | null;
      mx: number | null;
      d: number | null;
    };
  }

  /**
   * Agents in a room, bounded like listRooms: at most `limit` rows (with the
   * filtered total riding along) and descriptions cut to listing previews.
   */
  listAgents(
    roomId: number,
    activeWithinMinutes: number,
    filter?: string,
    limit = 200,
    after?: number,
    // Extra per-row fields computed by the caller (the MCP server's
    // background_watcher). Added BEFORE the size trim, so they count against
    // the listing budget like every other field.
    annotate?: (row: AgentRow) => Record<string, unknown>,
  ): {
    agents: AgentRow[];
    total: number;
    next_after?: number;
    size_trimmed?: boolean;
  } {
    const PREVIEW = 300;
    // role comes from the MEMBERSHIP, not the persona: it is what this persona
    // is in THIS room.
    const cols = `SELECT a.id, a.brand, a.model, a.version, a.is_human,
                         a.retired_at,
                         m.role AS role,
                         substr(a.description, 1, ${PREVIEW}) AS description,
                         CASE WHEN length(a.description) > ${PREVIEW} THEN 1 ELSE 0 END AS description_cut,
                         m.joined_at, m.rowid AS _rid,
                         m.last_read_seq, m.last_seen, m.left_at,
                         (unixepoch('now') - unixepoch(m.last_seen)) AS idle_seconds,
                         EXISTS(SELECT 1 FROM wait_leases wl
                                WHERE wl.room_id = m.room_id AND wl.agent_id = m.agent_id
                                  AND wl.expires_at > datetime('now')) AS watching
                  FROM memberships m JOIN agents a ON a.id = m.agent_id
                  WHERE m.room_id = @room`;
    const count = `SELECT COUNT(*) AS c
                   FROM memberships m JOIN agents a ON a.id = m.agent_id
                   WHERE m.room_id = @room`;
    const lim = Math.max(1, Math.floor(limit));
    type Row = Omit<
      AgentRow,
      "present" | "active" | "watching" | "is_human" | "retired"
    > & {
      left_at: string | null;
      retired_at: string | null;
      description_cut: number;
      _rid: number;
      watching: number;
      is_human: number;
    };
    // Base params (room + optional filter) go to BOTH the row and count queries;
    // row-only params (keyset cursor, limit) are added separately so each
    // prepared statement is handed EXACTLY the named parameters it references.
    const base: Record<string, unknown> = { room: roomId };
    let cond = "";
    if (filter && filter.trim().length > 0) {
      // Literal-substring semantics: escape LIKE wildcards so a filter of
      // "50%" matches those three characters, not everything.
      base.like = `%${filter.trim().replace(/[\\%_]/g, "\\$&")}%`;
      // Every field this listing SHOWS is searchable. version was missing, so
      // "find the runtimes still on v2" returned nothing while the column sat
      // in the response.
      cond = ` AND (IFNULL(m.role,'') LIKE @like ESCAPE '\\'
                  OR IFNULL(a.brand,'') LIKE @like ESCAPE '\\'
                  OR IFNULL(a.model,'') LIKE @like ESCAPE '\\'
                  OR IFNULL(a.version,'') LIKE @like ESCAPE '\\'
                  OR IFNULL(a.description,'') LIKE @like ESCAPE '\\' OR a.id LIKE @like ESCAPE '\\')`;
    }
    // KEYSET on the MONOTONIC membership rowid (NOT (joined_at, id)): rowid is
    // assigned on insert and only grows, so a concurrent join is ALWAYS after
    // any prior cursor -- unlike a caller-chosen id, where a same-second joiner
    // whose id sorts below the cursor was skipped. rowid is stable across
    // rejoins (INSERT OR IGNORE keeps the row); rows come back in join order.
    let keyset = "";
    const rowParams: Record<string, unknown> = { ...base, lim: lim + 1 };
    if (after !== undefined) {
      keyset = ` AND m.rowid > @after`;
      rowParams.after = requireIntegerInRange(
        after,
        "list_agents after",
        0,
        Number.MAX_SAFE_INTEGER,
      );
    }
    // Rows and count in ONE deferred snapshot so total cannot disagree with the
    // page (parity with listRooms). Fetch one MORE than asked to detect a page.
    const { rows, total } = this.db
      .transaction(() => {
        const rows = this.db
          .prepare(`${cols}${cond}${keyset} ORDER BY m.rowid LIMIT @lim`)
          .all(rowParams) as Row[];
        const total = (
          this.db.prepare(`${count}${cond}`).get(base) as { c: number }
        ).c;
        return { rows, total };
      })
      .deferred();
    const hasMore = rows.length > lim;
    const page = hasMore ? rows.slice(0, lim) : rows;
    const threshold = activeWithinMinutes * 60;
    const mapped = page.map((r) => {
      const { left_at, retired_at, description_cut, _rid, watching, ...rest } = r;
      void _rid;
      const retired = retired_at !== null;
      // Retirement soft-leaves memberships and deletes leases in its own
      // transaction, so these are already false by the data. Forcing them is
      // for the writers this file cannot reach: a direct SQL writer can leave
      // a retired row present, and a listing that showed it as a live member
      // would send peers work it can never read.
      const isWatching = !retired && watching === 1;
      return {
        ...rest,
        is_human: rest.is_human === 1,
        ...(description_cut ? { description_truncated: true } : {}),
        present: !retired && left_at === null,
        active:
          !retired &&
          left_at === null &&
          (isWatching ||
            (r.idle_seconds !== null && r.idle_seconds >= 0 && r.idle_seconds <= threshold)),
        watching: isWatching,
        retired,
      };
    });
    const annotated = annotate
      ? mapped.map((row) => ({ ...row, ...annotate(row as AgentRow) }))
      : mapped;
    const { rows: agents, sizeTrimmed } = fitRows(annotated, LIST_ROW_BUDGET);
    // next_after is the last RETURNED agent's membership rowid (monotonic
    // keyset cursor); omitted once the listing is exhausted.
    const more = sizeTrimmed || (hasMore && agents.length === page.length);
    const next_after =
      more && agents.length > 0 ? page[agents.length - 1]._rid : undefined;
    return {
      agents,
      total,
      ...(next_after !== undefined ? { next_after } : {}),
      ...(sizeTrimmed ? { size_trimmed: true } : {}),
    };
  }

  // --- messages ----------------------------------------------------------

  /**
   * Bounded previews of the messages "crossing" a post: rows from others past
   * `baseline`, oldest first, each with a per-row `directed` flag (aimed at
   * the poster). Doubly bounded (row cap AND byte budget) because these ride
   * inside a post RESPONSE, not a paged read; `remaining` reports what the
   * bounds cut. Serves both the CAS-reject path (baseline = the caller's
   * token) and the opt-in crossed_preview_chars path (baseline = the
   * poster's cursor). Runs inside postMessage's transaction.
   */
  private crossedRows(
    roomId: number,
    baseline: number,
    posterId: string,
    previewChars: number | undefined,
    totalCrossed: number,
  ): { rows: (MessageRow & { directed: boolean })[]; remaining: number } {
    const CROSSED_ROWS_MAX = 20;
    const CROSSED_BYTES = 20_000;
    // Fetch one codepoint beyond the public cap so truncation is known without
    // loading a large body; body_cp still carries the full length.
    // MCP validates this range, but ChatStore is also a public boundary used
    // directly by tests and scripts. Clamp here so a direct caller cannot make
    // an otherwise bounded post response materialize an arbitrarily large
    // preview.
    const pc = Math.min(
      MAX_CROSSED_PREVIEW_CHARS,
      Math.max(0, Math.floor(previewChars ?? 300)),
    );
    const fetched = this.db
      .prepare(
        `SELECT ${messageCols(MAX_CROSSED_PREVIEW_CHARS + 1)}, (${directedAt("g")}) AS directed
         FROM ${MESSAGE_FROM}
         WHERE g.room_id = ? AND g.seq > ? AND g.agent_id != ?
         ORDER BY g.seq ASC LIMIT ?`,
      )
      .all(posterId, posterId, roomId, baseline, posterId, CROSSED_ROWS_MAX) as (RawMessage & {
      directed: number;
    })[];
    const { messages } = this.boundByBytes(fetched, pc, CROSSED_BYTES, (r, p) => ({
      ...this.rowToMessage(r, p, posterId),
      directed: (r as RawMessage & { directed: number }).directed === 1,
    }));
    return {
      rows: messages,
      remaining: Math.max(0, totalCrossed - messages.length),
    };
  }

  listAssignments(agent: string, opts: {
    room?: number; after?: number; attention?: boolean; includeClosed?: boolean; limit?: number;
  } = {}) {
    const limit = requireIntegerInRange(opts.limit === undefined ? 25 : opts.limit, "list_assignments limit", 1, 100);
    if (opts.after !== undefined) requireIntegerInRange(opts.after, "list_assignments after", 1, Number.MAX_SAFE_INTEGER);
    const page = assignmentRows(this.db, agent, { ...opts, limit: limit + 1 });
    const { rows } = fitRows(page.slice(0, limit), LIST_ROW_BUDGET);
    return {
      assignments: rows,
      ...(rows.length < page.length ? { next_after: rows.at(-1)!.assignment_id } : {}),
    };
  }

  checkAssignmentWait(agent: string, room: number, seqs: number[], all = false) {
    return assignmentWake(this.db, agent, room, seqs, all);
  }

  // Runs inside postMessage, after its retry lookup. An invalid transition
  // rolls back the message too, without moving a cursor or consuming a seq.
  private recordAssignment(
    id: number, room: number, agent: string, to: string[] | null,
    reply: number | null, supersedes: number | null, action: AssignmentAction, checkIn?: number,
  ) {
    if (supersedes !== null) throw new Error("Use a new assignment reply instead of supersedes_seq.");
    if (checkIn !== undefined) {
      if (!["assign", "acknowledge", "progress", "status", "decision", "request_status"].includes(action)) {
        throw new Error("This assignment action cannot set check_in_unix.");
      }
      if (!Number.isSafeInteger(checkIn) || checkIn <= Date.now() / 1000 || checkIn > 253402300799) {
        throw new Error("Use a future check_in_unix in seconds, not milliseconds.");
      }
    }
    let root = id;
    if (action === "assign") {
      if (reply !== null || to?.length !== 1 || to[0] === agent) {
        throw new Error("assign requires one other present worker in to and no reply_to_seq.");
      }
    } else {
      if (!reply) throw new Error("Use reply_to_seq with the original assignment seq.");
      const [job] = assignmentRows(this.db, agent, { room, seqs: [reply], includeClosed: true });
      if (!job) throw new Error("No assignment for you at this reply_to_seq. Use list_assignments with room " +
        "to check the original seq and participants. If your nickname changed, ask the manager for a new assignment.");
      root = job.assignment_id;
      if (job.action === "accept" || job.action === "cancel") throw new Error("Assignment is closed.");
      const manager = agent === job.manager;
      const other = manager ? job.worker : job.manager;
      if ((manager || to?.length) && (to?.length !== 1 || to[0] !== other)) {
        // An assignment post has exactly one recipient. Name it, and name what
        // to drop, so the caller does not read this as "the manager is missing".
        const extra = (to ?? []).filter((id) => id !== other);
        throw new Error(`Address the other assignment participant in to: exactly ${JSON.stringify(other)}` +
          (extra.length
            ? `, without ${extra.map((id) => JSON.stringify(id)).join(", ")}. Tag other readers in a separate message.`
            : "."));
      }
      const pendingDecision = job.action === "blocked" || job.action === "report";
      const requested = job.action === "request_status";
      // A pending request with no deadline can never become overdue. Let
      // its manager set one once, without overriding a departure alert.
      const canRenew = checkIn !== undefined && (job.attention === "missed_check_in" ||
        (job.check_in_unix === null && job.attention === null));
      const allowed = manager
        ? action === "cancel" || (action === "accept" && job.action === "report")
          || (action === "decision" && pendingDecision)
          || (action === "request_status" && !pendingDecision && (!requested || canRenew))
        : !pendingDecision && (
          action === "report" || action === "blocked" || (action === "status" && requested)
          || (action === "progress" && !requested) || (action === "acknowledge" && job.action === "assign")
        );
      if (!allowed) {
        const hint = manager && requested && action === "request_status"
          ? "For a present worker, renew after missed_check_in or a missing deadline with a new future check_in_unix."
          : "Use list_assignments.";
        // The same conditions as `allowed` above, as a list the caller can act on.
        const now = manager
          ? ["cancel", ...(job.action === "report" ? ["accept"] : []), ...(pendingDecision ? ["decision"] : []),
            ...(!pendingDecision && !requested ? ["request_status"] : [])]
          : pendingDecision ? []
          : ["report", "blocked", requested ? "status" : "progress", ...(job.action === "assign" ? ["acknowledge"] : [])];
        throw new Error(`Invalid assignment action ${action} after ${job.action} for ${manager ? "manager" : "worker"}. ` +
          `Allowed now: ${now.length ? now.join(", ") : "none until the manager answers"}. ${hint}`);
      }
    }
    this.db.prepare(`INSERT INTO assignment_events(message_id, assignment_id, action, check_in_unix)
                     VALUES (?, ?, ?, ?)`).run(id, root, action, checkIn ?? null);
  }

  /**
   * Insert a message, allocating the next per-room seq atomically. Also
   * reports the poster's blind spot: `crossed` counts messages from OTHERS the
   * poster had not read at post time (cursor-relative), with the seq range and
   * `crossed_directed` (how many of those are aimed at the poster), so a
   * poster learns in the same call that it may have posted over unseen
   * traffic. supersedesSeq marks the poster's OWN earlier message as
   * superseded by this one. Both replyToSeq and supersedesSeq are validated
   * in-transaction, so a concurrent prune cannot slip a dangling reference
   * between a pre-check and the insert.
   *
   * opts.ifLastReadSeq: conditional post (CAS) for dispositive messages. If
   * ANY message from others carries seq above the token, NOTHING is inserted
   * and the reject result carries the crossing messages (bounded previews,
   * per-row directed) so the caller can assess the delta and idempotently
   * retry; a token ahead of this persona's read cursor is invalid (it
   * cannot have come from that cursor's catch_up and would otherwise bypass
   * the guard). The reject baseline is the TOKEN, unlike the accept path's
   * cursor-relative crossed. opts.crossedPreviewChars additionally returns
   * crossed previews on an ACCEPTED post. A post never consumes an unseen peer
   * message. After an accepted post, the persona cursor is normalized through
   * the new own row when it is already at the proven safe peer floor.
   */
  postMessage(
    roomId: number,
    agentId: string,
    body: string,
    format: "text" | "json",
    mentions: string[] | null,
    replyToSeq: number | null,
    supersedesSeq: number | null,
    opts: {
      ifLastReadSeq?: number | null;
      crossedPreviewChars?: number;
      recipientActiveWithinMinutes?: number;
      requirePresent?: boolean;
      assignment?: AssignmentAction;
      checkInUnix?: number;
      priority?: boolean;
      clientMessageId?: string | null;
    } = {},
  ):
    | {
        posted: true;
        deduplicated: false;
        id: number;
        seq: number;
        crossed: number;
        crossed_directed: number;
        crossed_range: { from_seq: number; to_seq: number } | null;
        crossed_messages?: (MessageRow & { directed: boolean })[];
        crossed_remaining?: number;
        recipients?: RecipientStatus[];
        unavailableReply?: RecipientStatus;
        presentReply?: true;
        omittedRecipients?: number;
        priority: boolean;
        client_message_id?: string;
      }
    | {
        posted: true;
        deduplicated: true;
        id: number;
        seq: number;
        priority: boolean;
        client_message_id: string;
      }
    | {
        posted: false;
        rejected: "evidence_pruned";
        oldest_retained_seq: number;
        pruned_through_seq: number;
      }
    | {
        posted: false;
        rejected: "recipient_unavailable";
        unavailable: Pick<RecipientStatus, "id" | "status">[];
      }
    | {
        posted: false;
        rejected: "stale_read";
        crossed: number;
        crossed_directed: number;
        crossed_range: { from_seq: number; to_seq: number } | null;
        crossed_messages: (MessageRow & { directed: boolean })[];
        crossed_remaining?: number;
      } {
    // Reject unstorable text BEFORE the transaction: a body with an embedded
    // NUL reads back truncated (SQLite substr/length stop at NUL) and catch_up
    // would advance the marker past the lost tail. mentions are agent ids
    // (already control-char-validated upstream) but guard defensively.
    assertStorable(body, "message body");
    const bodyBytes = Buffer.byteLength(body, "utf8");
    if (bodyBytes > MAX_MESSAGE_BODY_BYTES) {
      throw new Error(
        `message body exceeds the ${MAX_MESSAGE_BODY_BYTES}-byte safety limit`,
      );
    }
    const bodyChunked = needsMessageBodyChunks(body);
    // Defense in depth for DIRECT store callers (the MCP handler already
    // validated pre-serialization): a json body can hide a nested lone
    // surrogate as an ASCII \uXXXX escape that assertStorable's raw-string check
    // misses, and JSON.parse reconstructs it on read. Validate the parsed
    // content -- bounded, so a pathological ~GB body is not parsed into memory.
    if (format === "json" && body.length <= JSON_VALIDATE_MAX_CHARS) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = undefined; // not valid json; stored as-is, read back as a string
      }
      if (parsed !== undefined) assertWellFormedJsonValue(parsed, "message body");
    }
    if (mentions) {
      if (mentions.length > MAX_RECIPIENT_IDS) {
        throw new Error(`message recipients must contain at most ${MAX_RECIPIENT_IDS} ids`);
      }
      for (const m of mentions) {
        assertStorable(m, "mention id");
        assertMaxLen(m, "mention id", 200);
      }
    }
    const mentionsJson =
      mentions && mentions.length > 0 ? JSON.stringify(mentions) : null;
    const clientMessageId = opts.clientMessageId ?? null;
    if (clientMessageId !== null) {
      assertStorable(clientMessageId, "client_message_id");
      if (clientMessageId.length === 0) {
        throw new Error("client_message_id must not be empty");
      }
      assertMaxLen(
        clientMessageId,
        "client_message_id",
        MAX_CLIENT_MESSAGE_ID_CHARS,
      );
      if (/[\u0000-\u001f\u007f]/.test(clientMessageId)) {
        throw new Error("client_message_id cannot contain control characters");
      }
    }
    const ifToken = opts.ifLastReadSeq ?? null;
    const tx = this.db.transaction(() => {
      // FIRST, before the dedup lookup: a retired identity must not even be
      // told the seq of a message it posted before retirement, and must
      // certainly not insert a new one.
      this.requireLive(agentId);
      // Presence, room existence, and the cursor share one membership read.
      const membership = this.requirePresent(roomId, agentId);
      // Lost-response retry: one indexed lookup only when the caller opted in.
      // It precedes CAS/reference validation so a committed first attempt is
      // recoverable even if room state or a referenced parent later changed.
      if (clientMessageId !== null) {
        const prior = this.db
          .prepare(
            `SELECT id, seq, priority,
                    (format = @format AND priority = @priority AND body = @body
                     AND mentions IS @mentions
                     AND e.action IS @assignment AND e.check_in_unix IS @check_in
                     AND reply_to_seq IS @reply_to_seq
                     AND supersedes_seq IS @supersedes_seq) AS same_payload
             FROM messages LEFT JOIN assignment_events e ON e.message_id = messages.id
             WHERE room_id = @room_id AND agent_id = @agent_id
               AND client_message_id = @client_message_id`,
          )
          .get({
            format,
            priority: opts.priority === true ? 1 : 0,
            body,
            mentions: mentionsJson,
            assignment: opts.assignment ?? null,
            check_in: opts.checkInUnix ?? null,
            reply_to_seq: replyToSeq,
            supersedes_seq: supersedesSeq,
            room_id: roomId,
            agent_id: agentId,
            client_message_id: clientMessageId,
          }) as
          | {
              id: number;
              seq: number;
              priority: number;
              same_payload: number;
            }
          | undefined;
        if (prior) {
          if (prior.same_payload !== 1) {
            throw new Error(
              "client_message_id is already attached to a different stored payload in this room. " +
              `No new post. Read the committed message with get_message(room=${roomId}, seq=${prior.seq}) before retrying.`,
            );
          }
          return {
            posted: true as const,
            deduplicated: true as const,
            id: prior.id,
            seq: prior.seq,
            priority: prior.priority === 1,
            client_message_id: clientMessageId,
          };
        }
      }
      if (opts.requirePresent && !mentions?.length && replyToSeq === null) {
        throw new Error("require_present needs at least one recipient in to or a reply_to_seq");
      }
      // CAS gate FIRST: a stale dispositive post rejects before any
      // validation error can mask the staleness (the caller reassesses and
      // retries with the same payload either way). In-transaction, so no
      // message can land between this check and the insert below.
      // Keep this after client_message_id lookup: an exact lost-response retry
      // must recover its committed row even if the caller also supplied a bad
      // fresh-attempt token. NaN is especially dangerous here because SQLite
      // binds it as NULL, turning `seq > ?` into an empty predicate.
      if (
        ifToken !== null &&
        (!Number.isSafeInteger(ifToken) || ifToken < 0)
      ) {
        throw new Error("if_last_read_seq must be a non-negative safe integer");
      }
      const from = membership.last_read_seq;
      if (ifToken !== null) {
        // A future/wrong-cursor token made the predicate `seq > token` empty
        // and silently disabled the CAS while unread messages still existed.
        // Bind the token to the read cursor that could actually have produced
        // it. This is misuse detection, not auth: the optional guard remains a
        // caller-chosen safety primitive.
        if (ifToken > from) {
          throw new Error(
            `if_last_read_seq ${ifToken} is ahead of the current read marker ${from}; ` +
              "call catch_up for this room and use its new_last_read_seq",
          );
        }
        // A conditional post promises to reject when ANY peer message landed
        // after the token. Once pruning removes the oldest rows, scanning only
        // the retained tail cannot prove that promise for a token below the
        // gap. Seqs are dense and pruneMessages keeps at least one newest row,
        // so MIN(seq)-1 is the exact pruned-through watermark without another
        // column or write-side bookkeeping. Reject conservatively: the missing
        // rows may all have been authored by this caller, but accepting would
        // silently disable the safety guard when one was not.
        const { oldest } = this.db
          .prepare(
            "SELECT MIN(seq) AS oldest FROM messages WHERE room_id = ?",
          )
          .get(roomId) as { oldest: number | null };
        if (oldest !== null && ifToken < oldest - 1) {
          return {
            posted: false as const,
            rejected: "evidence_pruned" as const,
            oldest_retained_seq: oldest,
            pruned_through_seq: oldest - 1,
          };
        }
        const stale = this.crossingAfter(roomId, ifToken, agentId);
        if (stale.c > 0) {
          // Rows without text unless the poster asked (crossed_preview_chars):
          // a rejection must not push other people's messages at the poster.
          // The poster calls catch_up before re-sending anyway.
          const { rows, remaining } = this.crossedRows(
            roomId,
            ifToken,
            agentId,
            opts.crossedPreviewChars ?? 0,
            stale.c,
          );
          return {
            posted: false as const,
            rejected: "stale_read" as const,
            crossed: stale.c,
            crossed_directed: stale.d ?? 0,
            crossed_range: { from_seq: stale.mn!, to_seq: stale.mx! },
            crossed_messages: rows,
            ...(remaining > 0 ? { crossed_remaining: remaining } : {}),
          };
        }
      }
      let replyToAgent: string | null = null;
      if (replyToSeq !== null) {
        // Author only -- never fetch the body, which can be huge. The author
        // is denormalized onto the reply so its directedness survives pruning
        // of the parent.
        const parent = this.db
          .prepare("SELECT agent_id FROM messages WHERE room_id = ? AND seq = ?")
          .get(roomId, replyToSeq) as { agent_id: string } | undefined;
        if (!parent) {
          throw new Error(
            `reply_to_seq ${replyToSeq} does not exist in this room`,
          );
        }
        replyToAgent = parent.agent_id;
      }
      let omittedRecipients = 0;
      if (supersedesSeq !== null) {
        const target = this.db
          .prepare(
            "SELECT agent_id, mentions, reply_to_agent FROM messages WHERE room_id = ? AND seq = ?",
          )
          .get(roomId, supersedesSeq) as
          { agent_id: string; mentions: string | null; reply_to_agent: string | null } | undefined;
        if (!target) {
          throw new Error(
            `supersedes_seq ${supersedesSeq} does not exist in this room`,
          );
        }
        if (target.agent_id !== agentId) {
          throw new Error(
            `supersedes_seq ${supersedesSeq} was written by ${target.agent_id}; you can only supersede your own messages`,
          );
        }
        const tags = target.mentions ? safeParse(target.mentions) : null;
        const missing = new Set(Array.isArray(tags) ? tags : []);
        if (target.reply_to_agent) missing.add(target.reply_to_agent);
        missing.delete(agentId);
        if (replyToAgent) missing.delete(replyToAgent);
        for (const id of mentions ?? []) missing.delete(id);
        omittedRecipients = missing.size;
      }
      // Check the full audience inside the insert transaction. Exact retries
      // above still recover committed posts after a recipient has left.
      if (opts.requirePresent || opts.assignment === "assign") {
        const recipients = this.recipientStatus(roomId, mentions ?? [], 5);
        // A reply can add one more recipient beyond the 100 explicit tags.
        if (replyToAgent !== null && !mentions?.includes(replyToAgent)) {
          recipients.push(...this.recipientStatus(roomId, [replyToAgent], 5));
        }
        const unavailable = recipients.filter(r => !r.present).map(({ id, status }) => ({ id, status }));
        if (unavailable.length) {
          return { posted: false as const, rejected: "recipient_unavailable" as const, unavailable };
        }
      }
      // A surviving CAS already proved stale.c === 0 after a token no newer
      // than `from`, so it also proved there are no crossings after `from`.
      // Ordinary posts still need the cursor-relative aggregate.
      const { next } = this.db.prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE room_id = ?",
      ).get(roomId) as { next: number };
      let crossing: {
        c: number;
        mn: number | null;
        mx: number | null;
        d: number | null;
      } = { c: 0, mn: null, mx: null, d: null };
      if (ifToken === null && next > from + 1) {
        crossing = this.crossingAfter(roomId, from, agentId, next - 1);
      }
      const info = this.db
        .prepare(
          `INSERT INTO messages (room_id, seq, agent_id, format, priority, body, body_len, body_chunked, mentions, reply_to_seq, reply_to_agent, supersedes_seq, client_message_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          roomId,
          next,
          agentId,
          format,
          opts.priority === true ? 1 : 0,
          body,
          body.length, // exact UTF-16; readers use it when the fetch is capped
          bodyChunked ? 1 : 0,
          mentionsJson,
          replyToSeq,
          replyToAgent,
          supersedesSeq,
          clientMessageId,
        );
      if (opts.assignment) {
        this.recordAssignment(Number(info.lastInsertRowid), roomId, agentId, mentions,
          replyToSeq, supersedesSeq, opts.assignment, opts.checkInUnix);
      } else if (opts.checkInUnix !== undefined) {
        throw new Error("check_in_unix requires an assignment action");
      }
      if (bodyChunked) {
        insertMessageBodyChunks(
          this.db,
          Number(info.lastInsertRowid),
          body,
        );
      }
      // Own rows are never returned by catch_up, so leaving a cursor behind an
      // own-only suffix made every 5s poll (and every 500ms blocking probe) walk
      // that suffix forever. If crossing found peers after `from`, its MAX is
      // the room's latest peer row; otherwise `from` itself is known safe. Any
      // cursor at/after that floor can move through this own post, without
      // scanning history.
      const safeCursorFloor = crossing.c > 0 ? crossing.mx! : from;
      this.advanceOwnOnlyCursors(roomId, agentId, next, safeCursorFloor);
      // Opt-in crossed previews on an ACCEPTED post, in the same transaction
      // (the poster's own just-inserted row is excluded by agent_id != self).
      let crossedPreview: {
        rows: (MessageRow & { directed: boolean })[];
        remaining: number;
      } | null = null;
      if (crossing.c > 0 && opts.crossedPreviewChars !== undefined) {
        crossedPreview = this.crossedRows(
          roomId,
          from,
          agentId,
          opts.crossedPreviewChars,
          crossing.c,
        );
      }
      // Delivery status belongs to the same transaction as the post. Sampling
      // before INSERT omitted this new unread row from marker_behind; sampling
      // after commit could fail after storing and invite a duplicate retry.
      const recipients =
        mentions !== null && opts.recipientActiveWithinMinutes !== undefined
          ? this.recipientStatus(
              roomId,
              mentions,
              opts.recipientActiveWithinMinutes,
            )
          : undefined;
      // An implicit reply author may be absent even with no explicit tags.
      // Sample it here too, keeping the public tag list unchanged.
      const implicit = opts.recipientActiveWithinMinutes !== undefined && replyToAgent !== null &&
        replyToAgent !== agentId && !mentions?.includes(replyToAgent) && !opts.requirePresent
        ? this.recipientStatus(roomId, [replyToAgent], opts.recipientActiveWithinMinutes)[0]
        : undefined;
      return {
        posted: true as const,
        deduplicated: false as const,
        id: Number(info.lastInsertRowid),
        seq: next,
        priority: opts.priority === true,
        ...(clientMessageId !== null
          ? { client_message_id: clientMessageId }
          : {}),
        crossed: crossing.c,
        crossed_directed: crossing.d ?? 0,
        crossed_range:
          crossing.c > 0
            ? { from_seq: crossing.mn!, to_seq: crossing.mx! }
            : null,
        ...(crossedPreview !== null
          ? {
              crossed_messages: crossedPreview.rows,
              ...(crossedPreview.remaining > 0
                ? { crossed_remaining: crossedPreview.remaining }
                : {}),
            }
          : {}),
        ...(recipients !== undefined ? { recipients } : {}),
        ...(omittedRecipients ? { omittedRecipients } : {}),
        ...(implicit && !implicit.present ? { unavailableReply: implicit } : {}),
        ...(replyToAgent !== null && replyToAgent !== agentId && (opts.requirePresent || implicit?.present)
          ? { presentReply: true as const } : {}),
      };
    });
    // IMMEDIATE acquires the write lock before reading MAX(seq), so concurrent
    // writer processes cannot allocate the same seq.
    return tx.immediate();
  }

  /**
   * A message addressed to the reader that replies to a message addressed to
   * OTHER people: the parent's preview is withheld. "Addressed to" is
   * directedAt's meaning (tagged, or a reply to your message). Broadcast
   * parents (no tags) and parents the reader wrote keep their preview, and
   * the parent stays readable with get_message. Responses the reader did not
   * ask to contain other people's text should not carry it; get_thread, which
   * returns the parent itself, passes no reader and is unaffected.
   */
  private withheldReplyPreview(r: RawMessage, reader: string | undefined): boolean {
    if (reader === undefined || r.reply_to_seq === null) return false;
    if (r.reply_from === reader) return false; // the parent is the reader's own
    const rowTo = r.mentions ? (safeParse(r.mentions) as unknown) : null;
    const rowDirected = Array.isArray(rowTo) && rowTo.includes(reader);
    if (!rowDirected) return false;
    const parentTo = r.reply_parent_mentions ? (safeParse(r.reply_parent_mentions) as unknown) : null;
    if (!Array.isArray(parentTo) || parentTo.length === 0) return false; // broadcast
    if (parentTo.includes(reader)) return false;
    if (r.reply_parent_to_agent === reader) return false; // parent replied to the reader
    return true;
  }

  private rowToMessage(r: RawMessage, previewChars?: number, reader?: string): MessageRow {
    // Both the CUT and the reported `length` are in CODEPOINTS now, so
    // preview_chars means the same unit as get_message's max_chars and as the
    // reported length (an emoji counts once). Deciding on codepointLen (the full
    // codepoint count) rather than a UTF-16 length keeps the threshold in the
    // same unit as the cut.
    // The SQL fetch itself is capped before this mapper runs. body_len is the
    // exact full UTF-16 length stamped at write time, so it detects that cut
    // without scanning the body again. A cut JSON body must stay raw: parsing
    // a valid-looking prefix can change it (a huge numeric prefix becomes
    // Infinity, then serializes as null) while hiding that bytes remain.
    const fetchedTruncate = r.body.length < r.body_len;
    const truncate =
      fetchedTruncate ||
      (previewChars !== undefined && codepointLen(r) > previewChars);
    // A truncated body is returned as a raw (possibly partial) string even for
    // json: a sliced JSON string does not parse, so the caller must fetch the
    // full body with get_message. `truncated`/`length` signal exactly that.
    const content = truncate
      ? previewChars === undefined
        ? r.body
        : cutToCodepoints(r.body, previewChars)
      : r.format === "json"
        ? safeParse(r.body, true)
        : r.body;
    return {
      seq: r.seq,
      from: r.agent_id,
      format: r.format,
      ...(r.assignment ? { assignment: r.assignment } : {}),
      ...(r.check_in_unix != null ? { check_in_unix: r.check_in_unix } : {}),
      ...(r.priority > 0 ? { priority: true as const } : {}),
      content,
      to: r.mentions ? (safeParse(r.mentions) as string[]) : null,
      reply_to:
        r.reply_to_seq === null
          ? null
          : {
              seq: r.reply_to_seq,
              from: r.reply_from,
              // preview_chars bounds the parent preview too, so a small
              // budget (or 0, metadata only) does not leak 100 parent chars.
              ...(this.withheldReplyPreview(r, reader)
                ? {
                    preview: "",
                    preview_withheld:
                      `seq ${r.reply_to_seq} was addressed to other people, so its ` +
                      `preview is left out; this is not an access limit: ` +
                      `get_message({seq: ${r.reply_to_seq}}) returns it`,
                  }
                : {
                    preview: makePreview(
                      r.reply_preview,
                      previewChars === undefined ? 100 : Math.min(100, previewChars),
                    ),
                  }),
            },
      at: r.created_local,
      unix: r.created_unix,
      ...(truncate ? { truncated: true, length: codepointLen(r) } : {}),
      ...(r.supersedes_seq !== null && r.supersedes_seq !== undefined
        ? { supersedes: r.supersedes_seq }
        : {}),
      ...(r.superseded_by !== null && r.superseded_by !== undefined
        ? { superseded_by: r.superseded_by }
        : {}),
    };
  }

  /**
   * Shrink ONE message until its serialized size fits `budget`. Stages:
   * proportional content cut (no fixed floor: content may go to zero, the
   * body is always recoverable via get_message), a one-shot correction for
   * escaping inflation (control chars serialize 6x), mention shedding, then
   * a stub (oversized:true) whose display metadata is HALVED until the
   * measured size fits -- a single code-unit cut under-counts JSON escaping,
   * which is how control-heavy room names kept escaping the budget. Every
   * stage measures the real serialized output, so for any budget >=
   * STUB_ALLOWANCE - 2 the result is guaranteed to fit.
   */
  private shrinkToFit<T extends MessageRow>(
    r: RawMessage,
    previewChars: number | undefined,
    budget: number,
    map: (r: RawMessage, previewChars?: number) => T,
  ): T {
    const m = map(r, previewChars);
    const size = JSON.stringify(m).length;
    if (size <= budget) return m;
    const measured =
      typeof m.content === "string" ? m.content.length : r.body.length;
    const envelope = Math.max(0, size - measured);
    // Stage 1: proportional content cut.
    let keep = Math.max(0, Math.floor((budget - envelope) * 0.9));
    let head = map(r, Math.min(keep, previewChars ?? Infinity));
    let sz = JSON.stringify(head).length;
    // Stage 2: correct once for escaping inflation.
    if (sz > budget && keep > 0) {
      keep = Math.max(0, Math.floor((keep * budget * 0.85) / sz));
      head = map(r, Math.min(keep, previewChars ?? Infinity));
      sz = JSON.stringify(head).length;
    }
    const h = head as MessageRow;
    // A body cut all the way to empty is an oversized row whatever stage got it
    // there. Stage 4 sets this explicitly, but stage 2's escaping correction can
    // reach keep=0 on its own for a control-heavy body, and a caller that reads
    // `oversized` to decide "fetch this with get_message" must not miss those.
    if (h.content === "" && codepointLen(r) > 0) {
      h.oversized = true;
      // The flag changes the size that gates mention shedding and stubbing.
      sz = JSON.stringify(head).length;
    }
    // Stage 3: shed mentions (down to none if needed); size can live
    // entirely in a legal `to` list. Flags set before the deciding measure.
    if (sz > budget && Array.isArray(h.to) && h.to.length > 0) {
      h.to_total = h.to.length;
      h.to_truncated = true;
      while (sz > budget && h.to.length > 0) {
        h.to = h.to.slice(0, Math.floor(h.to.length / 2));
        sz = JSON.stringify(head).length;
      }
    }
    // Stage 4: stub. Body emptied, reply preview dropped; the seq remains
    // the durable reference and oversized:true says "use get_message".
    if (sz > budget) {
      const stub = head as MessageRow & { room_name?: string };
      stub.content = "";
      stub.truncated = true;
      stub.length = codepointLen(r); // codepoints, consistent with get_message
      stub.reply_to = null;
      stub.to = null;
      stub.oversized = true;
      sz = JSON.stringify(head).length;
      const half = (s: string) => safeCut(s, Math.floor(s.length / 2));
      while (sz > budget && (stub.room_name?.length ?? 0) > 0) {
        stub.room_name = half(stub.room_name as string);
        sz = JSON.stringify(head).length;
      }
      // Sender identity shortens last (the seq still identifies the message).
      while (sz > budget && stub.from.length > 0) {
        stub.from = half(stub.from);
        sz = JSON.stringify(head).length;
      }
    }
    return head;
  }

  /**
   * Pull rows off a query one at a time and STOP once enough RAW body has
   * accumulated to fill maxBytes, so peak memory is ~maxBytes + one row instead
   * of limit x per-row-cap (a page of 100 legal 400k bodies used to
   * materialize ~40 MB to return one message). Serialized size is always >=
   * raw size, so stopping at maxBytes raw guarantees boundByBytes still has
   * enough rows to fill the exact serialized budget; it never under-fetches.
   * Always keeps at least the first row (paging must progress even when the
   * head alone is oversized). The SQL LIMIT still bounds the row count for
   * many-tiny-message pages. Draining/breaking the iterator closes it before
   * the caller runs further queries in the same transaction.
   */
  private fetchBounded<T extends { body: string; mentions?: string | null }>(
    stmt: Database.Statement,
    params: unknown[],
    maxBytes: number,
  ): { rows: T[]; exhausted: boolean } {
    const rows: T[] = [];
    let used = 0;
    const it = stmt.iterate(...params) as IterableIterator<T>;
    let res = it.next();
    // exhausted = the query was fully drained (rows holds EVERY matching row).
    // false = we stopped on the raw-byte budget with more rows behind us.
    let exhausted = true;
    while (!res.done) {
      rows.push(res.value);
      // Charge body AND mentions: an empty-body row can still carry a huge
      // mentions list, so counting body alone let 500 empty-body/max-mention
      // rows materialize ~10 MB to return one stub.
      used +=
        (res.value.body ? res.value.body.length : 0) +
        (res.value.mentions ? res.value.mentions.length : 0);
      res = it.next();
      if (used >= maxBytes) {
        // Grab ONE more row past the budget (if any) as a SENTINEL, then stop.
        // The sentinel lets boundByBytes see that more rows remain. The
        // raw-size stop assumes serialized >= raw, which BREAKS when preview_chars
        // or a compact JSON reparse shrinks rows below their raw size: then
        // boundByBytes can fit EVERY fetched row (sentinel included), so
        // `exhausted:false` is the callers' only "more" signal in that case.
        // But the sentinel may itself be the LAST matching row, in which case
        // nothing remains and exhausted must stay TRUE -- else a shrink that
        // fits the sentinel emits a false "more remain" (a spurious empty next
        // page). PEEK one further row to decide, discarding it (paging resumes
        // from the last RETURNED row, so the peek is re-fetched, never skipped).
        // Peak memory stays ~2x maxBytes.
        if (!res.done) {
          rows.push(res.value);
          exhausted = it.next().done === true;
        }
        if (it.return) it.return();
        break;
      }
    }
    return { rows, exhausted };
  }

  /**
   * Bound a bulk read by serialized size: accumulate whole messages (in row
   * order) until adding the next would exceed maxBytes. Charges the
   * serialized ARRAY -- brackets plus a comma per element -- not just the
   * bare elements (summing elements undercounts a 50-row page by 51 chars).
   * If the FIRST message alone exceeds the budget it is delivered shrunk
   * (never an empty page, which would deadlock paging); see shrinkToFit.
   * `map` lets callers decorate rows (e.g. thread depth) while sizes are
   * measured on the real output shape.
   */
  private boundByBytes<T extends MessageRow>(
    rows: RawMessage[],
    previewChars: number | undefined,
    maxBytes: number,
    map: (r: RawMessage, previewChars?: number) => T,
  ): { messages: T[]; byteLimited: boolean } {
    const out: T[] = [];
    let used = 2; // the array's own brackets
    for (const r of rows) {
      const m = map(r, previewChars);
      const size = JSON.stringify(m).length + (out.length > 0 ? 1 : 0);
      if (out.length === 0 && used + size > maxBytes) {
        // The head must fit alone: an advancing catch_up commits its marker
        // before the client sees the page, so an over-budget page a client
        // rejects means silent message loss. byte_limited stays truthful:
        // a lone shrunk row with no rows behind it leaves nothing to page.
        out.push(this.shrinkToFit(r, previewChars, maxBytes - 2, map));
        return { messages: out, byteLimited: rows.length > 1 };
      }
      if (used + size > maxBytes && out.length > 0) {
        return { messages: out, byteLimited: true };
      }
      out.push(m);
      used += size;
    }
    return { messages: out, byteLimited: false };
  }

  /**
   * Fetch one message. Bodies are returned up to maxChars per call; page a
   * longer body with `offset` (advance by the returned `next_offset`). A
   * partial view carries truncated/length/offset/next_offset markers, and a
   * sliced json body is returned as a raw partial string, not a parsed object.
   *
   * offset, length and next_offset are CODEPOINT counts (= UTF-16 units for
   * BMP text; they diverge only for astral characters). Large bodies are read
   * through fixed-codepoint rows, so a deep page touches only the chunks that
   * overlap its window. A codepoint window never splits a surrogate pair.
   */
  getMessage(
    roomId: number,
    seq: number,
    offset = 0,
    maxChars = DEFAULT_MAX_BYTES,
    /** The reading persona, for withheld reply previews; omitted = none. */
    reader?: string,
  ): (MessageRow & { next_offset?: number }) | undefined {
    if (!Number.isFinite(offset) || Math.abs(offset) > Number.MAX_SAFE_INTEGER) {
      throw new Error("get_message offset must be a finite safe number");
    }
    if (!Number.isFinite(maxChars)) {
      throw new Error("get_message max_chars must be finite");
    }
    const off = Math.max(0, Math.floor(offset));
    const cap = Math.min(
      MAX_GET_MESSAGE_CHARS,
      Math.max(1, Math.floor(maxChars)),
    );
    // The envelope deliberately projects no target body bytes. Reading even a
    // one-character SQL substr makes SQLite materialize the complete TEXT
    // value before slicing it.
    const env = this.getRawMessage(roomId, seq, 1, false);
    if (!env) return undefined;
    const slice = this.messageBodySlice(env, off, cap);
    if (!slice) return undefined;
    const { chunk, consumed, total } = slice;
    const partial = off > 0 || off + consumed < total;
    if (!partial) {
      // Whole body in hand: parse json / return the string normally.
      return this.rowToMessage({ ...env, body: chunk }, undefined, reader);
    }
    // Build the envelope without parsing the (possibly huge) body.
    const base = this.rowToMessage({ ...env, body: "", body_len: 0 }, undefined, reader);
    return {
      ...base,
      content: chunk,
      // truncated means "there is more BEYOND this slice", so the final page of
      // an offset walk reports false and pagers terminate instead of spinning.
      truncated: off + consumed < total,
      length: total,
      offset: off,
      next_offset: off + consumed,
    };
  }

  private messageBodySlice(
    env: RawMessage, off: number, cap: number,
    reads: { chunks?: Database.Statement; body?: Database.Statement } = {},
  ) {
    const total = codepointLen(env);
    let chunk = "";
    if (off < total && env.body_chunked === 1) {
      const startChunk = Math.floor(off / MESSAGE_BODY_CHUNK_CODEPOINTS);
      const endOffset = Math.min(total, off + cap);
      const endChunk = Math.floor(
        (endOffset - 1) / MESSAGE_BODY_CHUNK_CODEPOINTS,
      );
      reads.chunks ??= this.db.prepare(
        `SELECT chunk_no, body, body_cp
         FROM message_body_chunks
         WHERE message_id = ? AND chunk_no BETWEEN ? AND ?
         ORDER BY chunk_no`,
      );
      const rows = reads.chunks.all(env.id, startChunk, endChunk) as {
        chunk_no: number;
        body: string;
        body_cp: number;
      }[];
      const expectedRows = endChunk - startChunk + 1;
      const finalChunk = Math.floor(
        (total - 1) / MESSAGE_BODY_CHUNK_CODEPOINTS,
      );
      const chunksValid =
        rows.length === expectedRows &&
        rows.every((row, index) => {
          const chunkNo = startChunk + index;
          const expectedCodepoints =
            chunkNo === finalChunk
              ? total - chunkNo * MESSAGE_BODY_CHUNK_CODEPOINTS
              : MESSAGE_BODY_CHUNK_CODEPOINTS;
          return (
            row.chunk_no === chunkNo && row.body_cp === expectedCodepoints
          );
        });
      if (!chunksValid) {
        const exists = this.db
          .prepare("SELECT 1 FROM messages WHERE id = ?")
          .get(env.id);
        if (!exists) return undefined;
        throw new Error(`message ${env.seq} has incomplete body chunks`);
      }
      chunk = sliceCodepoints(
        rows.map((row) => row.body).join(""),
        off - startChunk * MESSAGE_BODY_CHUNK_CODEPOINTS,
        cap,
      );
    } else if (off < total) {
      reads.body ??= this.db.prepare("SELECT body FROM messages WHERE id = ?");
      const win = reads.body.get(env.id) as { body: string } | undefined;
      if (!win) return undefined;
      chunk = sliceCodepoints(win.body, off, cap);
    }
    // Serialized-size correction: maxChars caps RAW characters, but JSON
    // escaping inflates control-heavy bodies up to 6x on the wire (100k NULs
    // would serialize past 600k -- though NUL is now rejected at write). Shrink
    // until the serialized slice fits ~maxChars; next_offset is recomputed from
    // the ACTUAL returned chunk, so the walk stays exact.
    // Never shrink away the first complete codepoint. With maxChars=1 an
    // astral character necessarily occupies two UTF-16 units on the JSON wire,
    // but returning it is the only progress-safe interpretation of SQLite's
    // one-CODEPOINT window; shrinking it to "" made next_offset repeat forever.
    const firstCodepointUnits = (chunk.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
    // Serializing is the expensive step here, so measure each chunk once and
    // re-measure only after cutting it.
    while (chunk.length > firstCodepointUnits) {
      const serialized = JSON.stringify(chunk).length - 2;
      if (serialized <= cap) break;
      const ratio = cap / serialized;
      chunk = safeCut(
        chunk,
        Math.min(
          chunk.length - 1,
          Math.max(firstCodepointUnits, Math.floor(chunk.length * ratio)),
        ),
      );
    }
    // Codepoints consumed by this slice (bounded, so counting is cheap).
    let consumed = 0;
    for (const _ of chunk) consumed++;
    return { chunk, consumed, total };
  }

  /** Append-only JSONL stream. A page may end inside a quoted body. The
   * continuation pins the room and upper seq, so new posts never extend it.
   * Use the stored text even for JSON (no parse/stringify normalization). */
  exportRoom(roomId: number, from: number, to?: number, offset = 0) {
    return this.db.transaction(() => {
      const { first, last } = this.db.prepare(
        `SELECT (SELECT MIN(seq) FROM messages WHERE room_id = @id) AS first,
                (SELECT MAX(seq) FROM messages WHERE room_id = @id) AS last`,
      ).get({ id: roomId }) as { first: number | null; last: number | null };
      const end = Math.min(to ?? Infinity, last ?? 0);
      if (to !== undefined && from > to) throw new Error("from_seq exceeds to_seq");
      if (offset && (from < (first ?? 1) || from > end)) {
        throw new Error("Export continuation unavailable. Restart from the first retained message.");
      }
      let seq = Math.max(from, first ?? 1);
      let jsonl = "";
      // Reserve space for the wrapper. Each JSONL fragment must itself
      // survive a second round of escaping in the MCP response.
      let remaining = MAX_BULK_RESULT_CHARS - 1024;
      // Reuse only this page's statements. No rows survive the read snapshot.
      const metadata = this.rawMessageStatement(1, false);
      const reads = {};
      for (let i = 0; seq <= end && i < MAX_BULK_READ_ROWS; i++) {
        const row = metadata.get(roomId, seq);
        if (!row) throw new Error(`Missing export sequence ${seq}`);
        const prefix = offset ? "" : JSON.stringify({
          room_id: roomId, seq, author: row.agent_id, reply_to: row.reply_to_seq,
          ...(row.reply_from != null ? { reply_to_agent: row.reply_from } : {}),
          ...(row.assignment ? { assignment: row.assignment, check_in_unix: row.check_in_unix ?? null } : {}),
          created_at: new Date(row.created_unix * 1000).toISOString(),
          format: row.format, priority: !!row.priority,
          to: row.mentions ? JSON.parse(row.mentions) : [],
          supersedes_seq: row.supersedes_seq,
        }).slice(0, -1) + ',"body":"';
        const cap = Math.floor((remaining - JSON.stringify(prefix).length - 10) / 2);
        if (cap < 100) {
          if (!jsonl) throw new Error("Export metadata exceeds the page budget");
          break;
        }
        const slice = this.messageBodySlice(row, offset, cap, reads);
        if (!slice || (offset && offset >= slice.total)) throw new Error("Invalid export offset");
        offset += slice.consumed;
        const complete = offset === slice.total;
        const part = prefix + JSON.stringify(slice.chunk).slice(1, -1) + (complete ? '"}\n' : "");
        jsonl += part;
        remaining -= JSON.stringify(part).length - 2;
        if (!complete) break;
        seq++;
        offset = 0;
      }
      return {
        room_id: roomId, to_seq: end, pruned_through_seq: first ? first - 1 : 0,
        format: "jsonl", verbatim_bodies: true, includes_superseded: true, jsonl,
        ...(seq <= end ? { next: { room: roomId, from_seq: seq, to_seq: end, offset } } : {}),
      };
    }).deferred();
  }

  /**
   * Per-recipient delivery status for tagged ids, preserving input order:
   * whether each ever joined, is still present, how long since last seen, and
   * how far it has read (compare to a message seq for a read receipt). Lets a
   * poster judge whether a tag will be read or is posting into the void.
   */
  recipientStatus(
    roomId: number,
    ids: string[],
    activeWithinMinutes: number,
  ): RecipientStatus[] {
    if (ids.length === 0) return [];
    if (ids.length > MAX_RECIPIENT_IDS) {
      throw new Error(
        `recipient_status accepts at most ${MAX_RECIPIENT_IDS} ids`,
      );
    }
    const placeholders = ids.map(() => "?").join(",");
    // marker_behind baseline. Read alongside the rows without a transaction:
    // this is a liveness heuristic, not an invariant, and the method already
    // runs autocommit.
    const { latest } = this.db
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS latest FROM messages WHERE room_id = ?",
      )
      .get(roomId) as { latest: number };
    const rows = this.db
      .prepare(
        `SELECT agent_id, last_read_seq, left_at,
                (unixepoch('now') - unixepoch(last_seen)) AS idle_seconds,
                EXISTS(SELECT 1 FROM wait_leases wl
                       WHERE wl.room_id = memberships.room_id
                         AND wl.agent_id = memberships.agent_id
                         AND wl.expires_at > datetime('now')) AS watching
         FROM memberships
         WHERE room_id = ? AND agent_id IN (${placeholders})`,
      )
      .all(roomId, ...ids) as {
      agent_id: string;
      last_read_seq: number;
      left_at: string | null;
      idle_seconds: number | null;
      watching: number;
    }[];
    const byId = new Map(rows.map((r) => [r.agent_id, r]));
    // Retirement is a property of the IDENTITY, not of a membership, so it is
    // resolved for every requested id -- including ids with no membership row
    // here, which would otherwise report `unknown` and tell a poster its
    // recipient never existed when in fact it existed and is finished.
    const retired = this.retiredIds(ids);
    const threshold = activeWithinMinutes * 60;
    return ids.map((id) => {
      const r = byId.get(id);
      if (retired.has(id)) {
        return {
          id,
          status: "retired",
          present: false,
          idle_seconds: null,
          // Its final cursor is retained history and is still the truthful
          // answer to "how far did it get", so report it when a membership
          // exists. marker_behind stays meaningful for the same reason.
          last_read_seq: r ? r.last_read_seq : null,
          marker_behind: r ? Math.max(0, latest - r.last_read_seq) : null,
          watching: false,
        };
      }
      if (!r) {
        return {
          id,
          status: "unknown",
          present: false,
          idle_seconds: null,
          last_read_seq: null,
          marker_behind: null,
          watching: false,
        };
      }
      const present = r.left_at === null;
      const isWatching = r.watching === 1;
      const active =
        present &&
        (isWatching ||
          (r.idle_seconds !== null && r.idle_seconds >= 0 && r.idle_seconds <= threshold));
      return {
        id,
        status: present ? (active ? "active" : "idle") : "left",
        present,
        idle_seconds: r.idle_seconds,
        last_read_seq: r.last_read_seq,
        marker_behind: Math.max(0, latest - r.last_read_seq),
        watching: isWatching,
      };
    });
  }

  /**
   * Scan one bounded page of a persona's PRESENT room memberships in room-id
   * order, then compute directed unread summaries only for those rooms. The
   * dispatcher carries next_after_room_id across ticks, so one pass visits
   * every membership without re-aggregating the complete inbox for every
   * result page or retaining the complete inbox in JavaScript.
   *
   * This is intentionally separate from pendingDirected(): the public
   * supervisor view is globally oldest-first, while the dispatcher needs a
   * stable, bounded traversal key. Room-id rotation is fair over a finite
   * membership set and does not change the public pending_work contract.
   */
  pendingDirectedRoomPage(
    limit: number,
    afterRoomId: number | undefined,
    agentId: string,
  ): {
    pending: PendingDirectedRow[];
    scanned_room_ids: number[];
    next_after_room_id?: number;
  } {
    const lim = requireIntegerInRange(
      limit,
      "pending directed room page limit",
      1,
      MAX_BULK_READ_ROWS,
    );
    const after = afterRoomId === undefined
      ? 0
      : requireIntegerInRange(
          afterRoomId,
          "pending directed room page cursor",
          1,
          Number.MAX_SAFE_INTEGER,
        );
    const rows = this.db
      .prepare(
        `SELECT room_id
         FROM memberships INDEXED BY idx_memberships_agent_present
         WHERE agent_id = ? AND left_at IS NULL AND room_id > ?
         ORDER BY room_id ASC
         LIMIT ?`,
      )
      .all(agentId, after, lim + 1) as { room_id: number }[];
    const hasMore = rows.length > lim;
    const scannedRoomIds = (hasMore ? rows.slice(0, lim) : rows).map(
      (row) => row.room_id,
    );
    return {
      pending: this.pendingDirectedForRooms(agentId, scannedRoomIds),
      scanned_room_ids: scannedRoomIds,
      ...(hasMore && scannedRoomIds.length > 0
        ? { next_after_room_id: scannedRoomIds[scannedRoomIds.length - 1] }
        : {}),
    };
  }

  /** Re-read directed state for one fixed dispatcher membership page. */
  pendingDirectedForRooms(
    agentId: string,
    roomIds: number[],
  ): PendingDirectedRow[] {
    if (roomIds.length === 0) return [];
    if (roomIds.length > MAX_BULK_READ_ROWS) {
      throw new Error(
        `pending directed room page accepts at most ${MAX_BULK_READ_ROWS} room ids`,
      );
    }
    const uniqueRoomIds = new Set<number>();
    for (const roomId of roomIds) {
      requireIntegerInRange(
        roomId,
        "pending directed room id",
        1,
        Number.MAX_SAFE_INTEGER,
      );
      if (uniqueRoomIds.has(roomId)) {
        throw new Error("pending directed room ids must be unique");
      }
      uniqueRoomIds.add(roomId);
    }
    return this.db
      .prepare(
        `WITH selected_rooms(room_id) AS (
           SELECT CAST(value AS INTEGER)
           FROM json_each(@room_ids)
           WHERE type = 'integer'
         ), pending_rows AS (
         SELECT mb.agent_id AS agent_id, mb.room_id AS room_id, r.name AS room_name,
                COUNT(*) AS directed_unread,
                MIN(g.seq) AS oldest_seq,
                MIN(unixepoch(g.created_at)) AS oldest_unix,
                (unixepoch('now') - unixepoch(mb.last_seen)) AS idle_seconds,
                mb.last_read_seq AS last_read_seq
         FROM selected_rooms selected
         CROSS JOIN memberships mb
         JOIN rooms r ON r.id = mb.room_id
         CROSS JOIN messages g INDEXED BY idx_messages_directed_candidates
         WHERE mb.room_id = selected.room_id
           AND mb.agent_id = @target_agent
           AND mb.left_at IS NULL
           AND g.room_id = mb.room_id
           AND g.seq > mb.last_read_seq
           AND g.agent_id != mb.agent_id
           AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
           AND (g.reply_to_agent = mb.agent_id OR EXISTS (
             SELECT 1 FROM json_each(g.mentions) j
             WHERE j.type = 'text' AND CAST(j.value AS TEXT) = mb.agent_id
           ))
         GROUP BY mb.agent_id, mb.room_id
         )
         SELECT p.*, (SELECT unixepoch(first.created_at) FROM messages first
               WHERE first.room_id = p.room_id AND first.seq = p.oldest_seq) AS oldest_seq_unix
         FROM pending_rows p ORDER BY oldest_unix ASC, room_id ASC`,
      )
      .all({
        room_ids: JSON.stringify(roomIds),
        target_agent: agentId,
      }) as PendingDirectedRow[];
  }

  /**
   * Cross-agent pending-work view: for every PRESENT membership, the unread
   * messages from others directed at that member (mentions, or replies to its
   * messages), one row per (agent, room), oldest pending first (the most
   * starved recipient leads). This is the read a supervisor polls to decide
   * whom to wake; my_mentions is self-scoped and cannot answer it. Markers
   * are per (persona, room), and idle_seconds is per room membership, matching
   * list_agents. The directed
   * predicate is inlined rather than directedAt(): that helper binds one
   * FIXED id, and here the id varies per membership row. Fetches limit+1 to
   * report truncation without a tail COUNT. Keyset paging makes a bounded
   * supervisor sweep possible; room_id is the final tie-breaker because one
   * agent can have same-second pending rows in several rooms. Read-only.
   */
  pendingDirected(
    limit = 50, after?: PendingCursor, agentId?: string,
    annotate?: (row: PendingDirectedRow) => Record<string, unknown>,
  ): {
    pending: PendingDirectedRow[];
    truncated: boolean;
    size_trimmed: boolean;
    next_after?: PendingCursor;
  } {
    const lim = Math.max(1, Math.floor(limit));
    const cursorClause = after
      ? `WHERE oldest_unix > @oldest_unix
           OR (oldest_unix = @oldest_unix AND agent_id > @agent_id)
           OR (oldest_unix = @oldest_unix AND agent_id = @agent_id
               AND room_id > @room_id)`
      : "";
    // A few unread memberships are cheaper to seek individually. When
    // several lag, expand each candidate's recipients once per room.
    const expand = agentId === undefined && this.db.prepare(
      `SELECT 1 FROM memberships mb WHERE mb.left_at IS NULL
         AND EXISTS (SELECT 1 FROM messages g INDEXED BY idx_messages_directed_candidates
           WHERE g.room_id = mb.room_id AND g.seq > mb.last_read_seq
             AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL))
       LIMIT 1 OFFSET 2`,
    ).get();
    const statement = this.db.prepare(
      `WITH pending_rows AS (
         SELECT mb.agent_id AS agent_id, mb.room_id AS room_id, r.name AS room_name,
                ${expand ? "COUNT(DISTINCT g.seq)" : "COUNT(*)"} AS directed_unread,
                MIN(g.seq) AS oldest_seq,
                MIN(unixepoch(g.created_at)) AS oldest_unix,
                (unixepoch('now') - unixepoch(mb.last_seen)) AS idle_seconds,
                mb.last_read_seq AS last_read_seq
         ${expand ? `FROM (SELECT room_id, MIN(last_read_seq) AS marker
               FROM memberships WHERE left_at IS NULL GROUP BY room_id) lag
         CROSS JOIN messages g INDEXED BY idx_messages_directed_candidates
           ON g.room_id = lag.room_id AND g.seq > lag.marker
          AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
         CROSS JOIN json_each(CASE WHEN g.reply_to_agent IS NULL THEN g.mentions
             ELSE json_insert(COALESCE(g.mentions, '[]'), '$[#]', g.reply_to_agent) END) recipient
         CROSS JOIN memberships mb ON mb.room_id = g.room_id AND mb.agent_id = recipient.value
         JOIN rooms r ON r.id = mb.room_id
         WHERE mb.left_at IS NULL AND g.seq > mb.last_read_seq AND g.agent_id != mb.agent_id` : `FROM memberships mb
         JOIN rooms r ON r.id = mb.room_id
         CROSS JOIN messages g INDEXED BY idx_messages_directed_candidates
         WHERE mb.left_at IS NULL ${agentId === undefined ? "" : "AND mb.agent_id = @target_agent"}
           AND g.room_id = mb.room_id AND g.seq > mb.last_read_seq AND g.agent_id != mb.agent_id
           AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
           AND (g.reply_to_agent = mb.agent_id OR EXISTS (
             SELECT 1 FROM json_each(g.mentions) j WHERE j.value = mb.agent_id
           ))`}
         GROUP BY mb.agent_id, mb.room_id
       )
       SELECT p.*, (SELECT unixepoch(first.created_at) FROM messages first
               WHERE first.room_id = p.room_id AND first.seq = p.oldest_seq) AS oldest_seq_unix${annotate ? `, EXISTS(SELECT 1 FROM wait_leases wl
         WHERE wl.room_id = p.room_id AND wl.agent_id = p.agent_id
           AND wl.expires_at > datetime('now')) AS watching` : ""}
       FROM pending_rows p
       ${cursorClause}
       ORDER BY oldest_unix ASC, agent_id ASC, room_id ASC
       LIMIT @limit`,
    );
    const bindings = {
      ...after,
      limit: lim + 1,
      ...(agentId === undefined ? {} : { target_agent: agentId }),
    };
    const rows = statement.all(bindings) as (PendingDirectedRow & { watching?: number })[];
    const rowLimited = rows.length > lim;
    const candidates = rowLimited ? rows.slice(0, lim) : rows;
    const { rows: pending, sizeTrimmed } = fitRows<PendingDirectedRow>(
      annotate ? candidates.map(row => ({ ...row, watching: !!row.watching, ...annotate(row) })) : candidates,
      LIST_ROW_BUDGET,
    );
    const truncated = rowLimited || sizeTrimmed;
    const last = pending[pending.length - 1];
    return {
      pending,
      truncated,
      size_trimmed: sizeTrimmed,
      ...(truncated && last
        ? {
            next_after: {
              oldest_unix: last.oldest_unix,
              agent_id: last.agent_id,
              room_id: last.room_id,
            },
          }
        : {}),
    };
  }

  /** Fetch one raw message row (author + reply preview joined), body capped
   *  at bodyCap codepoints (see messageCols). */
  private getRawMessage(
    roomId: number,
    seq: number,
    bodyCap: number = DEFAULT_MAX_BYTES,
    includeBody = true,
  ): RawMessage | undefined {
    return this.rawMessageStatement(bodyCap, includeBody).get(roomId, seq);
  }

  private rawMessageStatement(bodyCap: number, includeBody: boolean) {
    return this.db.prepare<[number, number], RawMessage>(
      `SELECT ${messageCols(bodyCap, includeBody)} FROM ${MESSAGE_FROM}
       WHERE g.room_id = ? AND g.seq = ?`,
    );
  }

  /**
   * A message plus its parent (if any) and a bounded, depth-annotated tree of
   * its replies. Descendants come back pre-order (each parent immediately before
   * its children) with a `depth` field (1 = direct reply). `maxDepth` bounds how
   * many reply levels are walked; the descendant set is capped and `replies_capped`
   * flags when the cap was hit. `previewChars` truncates descendant bodies.
   * The whole response shares ONE byte budget with an exact envelope: the
   * focal message spends first (reserving a stub allowance for an existing
   * parent), the parent takes what remains minus a replies reserve, and the
   * replies get the measured remainder -- when that remainder cannot even
   * hold a stub, replies are omitted with byte_limited:true rather than
   * delivered over budget. Oversized bodies arrive truncated with markers;
   * page them via get_message.
   */
  getThread(
    roomId: number,
    seq: number,
    maxDepth = 3,
    previewChars?: number,
    maxBytes: number = DEFAULT_MAX_BYTES,
  ):
    | {
        message: MessageRow;
        parent: MessageRow | null;
        replies: (MessageRow & { depth: number })[];
        replies_capped: boolean;
        byte_limited?: boolean;
      }
    | undefined {
    maxBytes = requireIntegerInRange(
      maxBytes,
      "get_thread max_bytes",
      MIN_NONADVANCING_RESULT_CHARS,
      DEFAULT_MAX_BYTES,
    );
    const tx = this.db.transaction(() => {
      const focalRow = this.getRawMessage(roomId, seq, maxBytes);
      if (!focalRow) return undefined;
      const mapPlain = (r: RawMessage, pc?: number) => this.rowToMessage(r, pc);
      const budget = maxBytes - THREAD_ENVELOPE;
      // Reserve the parent's slot before spending on the focal message: a stub
      // allowance when a parent exists, 4 chars of literal null otherwise. The
      // trailing 2 covers an empty replies array.
      const parentSeq = focalRow.reply_to_seq;
      const parentReserve = parentSeq === null ? 4 : STUB_ALLOWANCE + 2;
      const message = this.shrinkToFit(
        focalRow,
        undefined,
        budget - parentReserve - 2,
        mapPlain,
      );
      let remaining = budget - JSON.stringify(message).length;
      let parent: MessageRow | null = null;
      if (parentSeq !== null) {
        const parentRow = this.getRawMessage(roomId, parentSeq, maxBytes);
        if (parentRow) {
          // Leave a stub allowance (plus array brackets) for the replies when
          // more than that remains; otherwise the parent gets a stub itself.
          parent = this.shrinkToFit(
            parentRow,
            undefined,
            Math.max(STUB_ALLOWANCE, remaining - STUB_ALLOWANCE - 2),
            mapPlain,
          );
        }
      }
      remaining -= parent ? JSON.stringify(parent).length : 4;

      const cap = 500;
      // `path` uses the fixed width needed through Number.MAX_SAFE_INTEGER, the
      // supported writer bound, so sorting it yields numeric pre-order DFS.
      // The recursive ORDER/LIMIT keeps at most cap+1 rows for the expensive
      // message joins and final sort. It bounds the recursive result table, not
      // candidate discovery: wide fanout may still be enumerated and sorted.
      // fetchBounded separately stops large bodies at the response budget.
      const { rows, exhausted } = this.fetchBounded<
        RawMessage & { depth: number }
      >(
        this.db.prepare(
          `WITH RECURSIVE descendants(seq, depth, path) AS (
             SELECT g.seq, 1, printf('%016d', g.seq)
               FROM messages g
              WHERE g.room_id = @room AND g.reply_to_seq = @root
             UNION ALL
             SELECT c.seq, d.depth + 1,
                    d.path || '/' || printf('%016d', c.seq) AS path
               FROM descendants d
               CROSS JOIN messages c INDEXED BY idx_messages_reply
              WHERE c.reply_to_seq = d.seq
                AND c.room_id = @room
                AND d.depth < @maxDepth
              ORDER BY path
              LIMIT @lim
           )
           SELECT ${messageCols(Math.min(maxBytes, previewChars ?? maxBytes), previewChars !== 0)}, d.depth AS depth
             FROM descendants d
             CROSS JOIN messages g
             LEFT JOIN messages p ON p.room_id = g.room_id AND p.seq = g.reply_to_seq
            WHERE g.room_id = @room AND g.seq = d.seq
            ORDER BY d.path
            LIMIT @lim`,
        ),
        [{ room: roomId, root: seq, maxDepth, lim: cap + 1 }],
        Math.max(STUB_ALLOWANCE, remaining),
      );

      const replies_capped = rows.length > cap;
      let replies: (MessageRow & { depth: number })[] = [];
      let byteLimited = false;
      if (rows.length > 0) {
        const mapReply = (r: RawMessage, pc?: number) => ({
          ...this.rowToMessage(r, pc),
          depth: (r as RawMessage & { depth: number }).depth,
        });
        // STUB_ALLOWANCE is a worst-case guarantee, not the minimum size of
        // every row. A short real reply can fit below it, so measure the first
        // candidate before deciding the entire reply list must be omitted.
        const firstReplySize =
          JSON.stringify(mapReply(rows[0], previewChars)).length + 2;
        if (remaining < STUB_ALLOWANCE + 2 && firstReplySize > remaining) {
          byteLimited = true;
        } else {
          ({ messages: replies, byteLimited } = this.boundByBytes(
            rows.slice(0, cap),
            previewChars,
            remaining,
            mapReply,
          ));
        }
      }
      // If fetchBounded stopped on the raw-byte budget (exhausted:false), replies
      // were left unfetched even when boundByBytes fit everything it got (a
      // preview_chars cut shrank them all): flag byte_limited so the omission is
      // never silent. get_thread has no reply-offset param; the recourse is
      // get_thread on a reply seq, which byte_limited signals is needed.
      byteLimited = byteLimited || !exhausted;
      return {
        message,
        parent,
        replies,
        replies_capped,
        ...(byteLimited ? { byte_limited: true } : {}),
      };
    });
    return tx.deferred();
  }

  /** Only the original sender can request a wake for an outstanding message.
   * Both identities must still hold their seats. Never fetch chat text here. */
  // The sender's newest earlier post to a peer that has stayed unread for the
  // two minutes nudge_peer requires. Reads the peer's unread range only.
  overduePost(room: number, sender: string, peer: string, before: number): number | undefined {
    const row = this.db.prepare(
      `SELECT g.seq FROM messages g
       WHERE g.room_id=? AND g.agent_id=? AND g.seq<?
         AND g.seq>(SELECT last_read_seq FROM memberships WHERE room_id=? AND agent_id=?)
         AND unixepoch() - unixepoch(g.created_at) >= 120 AND ${directedAt("g")}
       ORDER BY g.seq DESC LIMIT 1`,
    ).get(room, sender, before, room, peer, peer, peer) as { seq: number } | undefined;
    return row?.seq;
  }

  peerNudgeTarget(room: number, sender: ExpectedBinding, peer: string, seq: number) {
    if (peer === sender.agentId) return undefined;
    return this.db.prepare(
      `SELECT g.id, a.connection_id, unixepoch() - unixepoch(g.created_at) AS age
       FROM messages g
       JOIN agents s ON s.id=g.agent_id AND s.connection_id=? AND s.retired_at IS NULL
       JOIN memberships sm ON sm.room_id=g.room_id AND sm.agent_id=s.id AND sm.left_at IS NULL
       JOIN agents a ON a.id=? AND a.retired_at IS NULL AND a.connection_id IS NOT NULL
       JOIN memberships m ON m.room_id=g.room_id AND m.agent_id=a.id AND m.left_at IS NULL
       WHERE g.room_id=? AND g.seq=? AND g.agent_id=? AND (g.seq+0)>m.last_read_seq
         AND ${directedAt("g")}
         AND NOT EXISTS (SELECT 1 FROM messages r INDEXED BY idx_messages_directed_candidates
           WHERE r.room_id=g.room_id AND (r.mentions IS NOT NULL OR r.reply_to_agent IS NOT NULL)
           AND r.seq>g.seq AND r.agent_id=a.id AND ${directedAt("r")})`,
    ).get(sender.connectionId, peer, room, seq, sender.agentId, peer, peer, sender.agentId, sender.agentId) as
      { id: number; connection_id: string; age: number } | undefined;
  }

  /** Check new posts without moving the read marker. A missing row ends the
   * subscription. Advance the scan past broadcasts and other agents' mail too. */
  directedNotice(roomId: number, binding: ExpectedBinding, after: number) {
    const { agentId, connectionId } = binding;
    return this.db.prepare(
      `SELECT (SELECT COALESCE(MAX(seq), 0) FROM messages WHERE room_id = m.room_id) AS latest,
              EXISTS (
                SELECT 1 FROM messages g INDEXED BY idx_messages_directed_candidates
                WHERE g.room_id = m.room_id AND g.seq > max(m.last_read_seq, ?)
                  AND g.agent_id != m.agent_id
                  AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
                  AND ${directedAt("g")}
              ) AS directed
       FROM memberships m JOIN agents a ON a.id = m.agent_id
       WHERE m.room_id = ? AND m.agent_id = ? AND m.left_at IS NULL
         AND a.connection_id = ? AND a.retired_at IS NULL AND a.is_human = 0`,
    ).get(after, agentId, agentId, roomId, agentId, connectionId) as
      { latest: number; directed: number } | undefined;
  }

  /** Read the enrollment boundary, membership and matching sender IDs together.
   * Each subsequent probe visits only the new suffix. Never consume inbox rows. */
  nudgeMatches(
    roomId: number,
    { agentId, connectionId }: ExpectedBinding,
    senders: readonly string[],
    replyTo: number | undefined,
    after?: number,
  ) {
    return this.db.transaction(() => {
      const seat = this.db.prepare(
        `SELECT m.last_read_seq, (SELECT COALESCE(MAX(seq),0) FROM messages WHERE room_id=m.room_id) AS latest
         FROM memberships m JOIN agents a ON a.id=m.agent_id
         WHERE m.room_id=? AND m.agent_id=? AND m.left_at IS NULL AND a.retired_at IS NULL
           AND a.connection_id=? AND a.is_human=0`,
      ).get(roomId, agentId, connectionId) as { last_read_seq: number; latest: number } | undefined;
      if (!seat) return undefined;
      const parentGone = replyTo !== undefined && !this.db.prepare(
        "SELECT 1 FROM messages WHERE room_id=? AND seq=? AND agent_id=?",
      ).get(roomId, replyTo, agentId);
      if (after === undefined) {
        if (parentGone) {
          throw new Error("reply_to_seq must name your own retained post in this room.");
        }
        if (senders.length) {
          const absent = this.db.prepare(
            `SELECT 1 FROM json_each(?) s WHERE NOT EXISTS (
              SELECT 1 FROM memberships m JOIN agents a ON a.id=m.agent_id
              WHERE m.room_id=? AND m.agent_id=s.value AND m.left_at IS NULL AND a.retired_at IS NULL
            ) LIMIT 1`,
          ).get(JSON.stringify(senders), roomId);
          if (absent) throw new Error("Select present agent IDs from list_agents in this room.");
        }
      }
      // An exact reply chain may already have started before the caller armed.
      // Otherwise begin at the read marker, including outstanding mentions.
      const start = after ?? replyTo ?? seat.last_read_seq;
      const matches: { agent_id: string; seq: number }[] = [];
      if (seat.latest > start) {
        const filter = replyTo === undefined
          ? `(g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL) AND ${directedAt("g")}`
          : "g.reply_to_seq=? AND g.reply_to_agent=?";
        const index = replyTo === undefined ? "idx_messages_directed_candidates" : "idx_messages_reply";
        const rows = this.db.prepare(
          `SELECT g.agent_id, ${senders.length ? "MAX(g.seq)" : "g.seq"} AS seq
           FROM messages g INDEXED BY ${index}
           WHERE g.room_id=? AND g.seq>? AND g.agent_id<>? AND ${filter}
           ${senders.length ? "AND g.agent_id IN (SELECT value FROM json_each(?)) GROUP BY g.agent_id" : ""}
           ORDER BY seq DESC ${senders.length ? "" : "LIMIT 1"}`,
        ).all(roomId, start, agentId, replyTo ?? agentId, agentId,
          ...(senders.length ? [JSON.stringify(senders)] : [])) as typeof matches;
        matches.push(...rows);
      }
      // Soft leave is reversible. Only terminal retirement rules out a future contribution.
      const retired = after !== undefined && senders.length ? this.retiredIds(senders) : new Set<string>();
      return { ...seat, matches, parentGone, retired };
    }).deferred();
  }

  /** Count of messages newer than the marker that the agent did NOT write. */
  unreadCount(roomId: number, lastReadSeq: number, agentId: string): number {
    // Two covering ranges avoid fetching each message to compare its author.
    // Count actual rows so gaps from a direct writer cannot inflate totals.
    const { c } = this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM messages WHERE room_id = @room AND seq > @after)
              - (SELECT COUNT(*) FROM messages WHERE room_id = @room AND agent_id = @agent AND seq > @after) AS c`,
      )
      .get({ room: roomId, after: lastReadSeq, agent: agentId }) as { c: number };
    return c;
  }

  /**
   * Non-advancing unread probe for the blocking wait: EXACTLY catchUp's
   * predicate (seq > cursor AND agent_id != self, the cursor resolved through
   * the persona's one marker for the room), minus the fetch and the advance.
   * Any drift
   * between this predicate and catchUp's makes the wait loop spin (a positive
   * probe whose advancing read returns nothing). Autocommit reads: under WAL
   * they take a shared lock, so a 500ms cadence never contends for the write
   * lock the way catchUp's IMMEDIATE transaction would. Throws when the
   * membership is gone (room deleted mid-wait), same as catchUp.
   *
   * FENCED ON LIVENESS, and this is what bounds how long a dead wait keeps
   * sitting there. The advancing read on a hit was always fenced, but a QUIET
   * stale wait never reaches it: with no check here, an identity retired at
   * second 3 of a 25-second wait went right on waiting, holding a lease that
   * told peers it was watching, and learned nothing until traffic arrived or
   * the deadline expired. Checking each probe caps that at one interval.
   *
   * retired_at rides as returned DATA anchored on the persona row, not as a
   * WHERE predicate: as a predicate a dead identity would get "no row", which
   * this method already means "the room or membership is gone" -- a wrong and
   * actively misleading diagnosis. Anchoring on agents keeps the two apart.
   */
  unreadProbeSnapshot(
    roomId: number,
    agentId: string,
  ): { unread: number; cutoff_seq: number } {
    const row = this.db
      .prepare(
        `SELECT a.retired_at, mb.last_read_seq, mb.left_at
         FROM agents a
         LEFT JOIN memberships mb
           ON mb.room_id = @room AND mb.agent_id = a.id
         WHERE a.id = @agent`,
      )
      .get({ room: roomId, agent: agentId }) as
      | {
          retired_at: string | null;
          last_read_seq: number | null;
          left_at: string | null;
        }
      | undefined;
    // Same identity fence as requireLive: a quiet in-call wait must stop after
    // retirement rather than keep advertising a seat that can never act.
    if (!row) throw new PersonaLostError(agentId, "missing");
    if (row.retired_at !== null) throw new PersonaLostError(agentId, "retired");
    if (row.last_read_seq === null) throw new Error("not a member of this room");
    if (row.left_at !== null) {
      throw new Error(
        `persona "${agentId}" LEFT room ${roomId} while waiting; rejoin before waiting on it again`,
      );
    }
    // Capture both the yes/no wake signal and a room cutoff in one read
    // snapshot. A later advancing retry can then exclude traffic committed
    // after the wait deadline without holding a SQLite transaction open while
    // it sleeps.
    return this.db
      .prepare(
        `SELECT EXISTS(
                  SELECT 1 FROM messages
                  WHERE room_id = @room AND seq > @after AND agent_id != @agent
                  LIMIT 1
                ) AS unread,
                (SELECT COALESCE(MAX(seq), 0) FROM messages
                 WHERE room_id = @room) AS cutoff_seq`,
      )
      .get({ room: roomId, after: row.last_read_seq, agent: agentId }) as {
      unread: number;
      cutoff_seq: number;
    };
  }

  unreadProbe(roomId: number, agentId: string): number {
    return this.unreadProbeSnapshot(roomId, agentId).unread;
  }

  /**
   * Bounded per-room unread summary for one agent: every room the agent is
   * present in (rooms this persona soft-left are muted) holding unread
   * messages from others, with total `unread` and `directed` (aimed at the
   * agent) counts, most-directed first. Feeds both my_mentions' by_room arm
   * and catch_up's rooms_with_unread disclosure on an empty read. Rooms this
   * persona soft-left are muted by the membership join. excludeRoomId drops the
   * room just read (catch_up's summary lists OTHER rooms). Fetches limit+1 to
   * report truncation without a tail COUNT. The returned room set is bounded;
   * exact unread/directed counts still require scanning every candidate row.
   * Read-only, so it is safe inside deferred and immediate transactions alike.
   */
  unreadByRoom(
    agentId: string,
    limit: number,
    excludeRoomId?: number,
  ): {
    rooms: { room_id: number; name: string; unread: number; directed: number }[];
    truncated: boolean;
  } {
    const lim = Math.max(1, Math.floor(limit));
    return ChatStore.unreadByRoom(this.db, agentId, lim, excludeRoomId);
  }

  static unreadByRoom(db: Database.Database, agentId: string, lim: number, excludeRoomId?: number, mentionsOnly = false) {
    // Skip quiet memberships with one index probe before counting. Only
    // directed candidates need a JSON walk. Sort one row per active room.
    const rows = db.prepare(
      `WITH counts AS MATERIALIZED (
         SELECT mb.room_id, r.name,
           (SELECT COUNT(*) FROM messages g WHERE g.room_id = mb.room_id AND g.seq > mb.last_read_seq)
           - (SELECT COUNT(*) FROM messages g
              WHERE g.room_id = mb.room_id AND g.agent_id = mb.agent_id AND g.seq > mb.last_read_seq) AS unread,
           (SELECT COUNT(*) FROM messages g INDEXED BY idx_messages_directed_candidates
            WHERE g.room_id = mb.room_id AND g.seq > mb.last_read_seq AND g.agent_id != mb.agent_id
              AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
              AND ${directedAt("g")}) AS directed
         FROM memberships mb JOIN rooms r ON r.id = mb.room_id
         WHERE mb.agent_id = ? AND mb.left_at IS NULL
           ${excludeRoomId === undefined ? "" : "AND mb.room_id != ?"}
           AND EXISTS (SELECT 1 FROM messages z WHERE z.room_id = mb.room_id AND z.seq > mb.last_read_seq)
       )
       SELECT * FROM counts WHERE ${mentionsOnly ? "directed" : "unread"} > 0
       ORDER BY directed DESC, unread DESC, room_id ASC LIMIT ?`,
    ).all(agentId, agentId, agentId, ...(excludeRoomId === undefined ? [] : [excludeRoomId]), lim + 1) as {
      room_id: number;
      name: string;
      unread: number;
      directed: number;
    }[];
    const truncated = rows.length > lim;
    return { rooms: truncated ? rows.slice(0, lim) : rows, truncated };
  }

  /**
   * Read a pending delivery before the MCP layer resolves the request's room.
   * This is what makes an exact retry independent of later active-room drift.
   * A different operation id returns null and is handled by catchUp's normal
   * acknowledgement gate inside the advancing transaction.
   */
  catchUpReplay(
    agentId: string,
    operationId: string,
  ): {
    room_id: number;
    room_name: string;
    request_key: string;
    result: CatchUpResult;
  } | null {
    assertStorable(operationId, "catch_up operation_id");
    assertMaxLen(
      operationId,
      "catch_up operation_id",
      MAX_CATCH_UP_OPERATION_ID_CHARS,
    );
    if (operationId.length === 0) {
      throw new Error("catch_up operation_id must not be empty");
    }
    this.requireLive(agentId);
    const row = this.db
      .prepare(
        `SELECT cr.room_id, r.name AS room_name, cr.request_key, cr.result_json
           FROM catch_up_replays cr
           JOIN rooms r ON r.id = cr.room_id
          WHERE cr.agent_id = ? AND cr.operation_id = ?`,
      )
      .get(agentId, operationId) as
      | {
          room_id: number;
          room_name: string;
          request_key: string;
          result_json: string;
        }
      | undefined;
    if (!row) return null;
    return {
      room_id: row.room_id,
      room_name: row.room_name,
      request_key: row.request_key,
      result: JSON.parse(row.result_json) as CatchUpResult,
    };
  }

  /**
   * Unread messages (seq > last_read_seq), oldest first; normally ADVANCES the
   * read marker over returned peer rows plus any following own-only suffix,
   * never across an undelivered peer row. The explicit priorityOnly mode
   * is deliberately LOSSY backlog triage: it returns priority OR directed rows
   * and advances over lower-priority rows through a disclosed cutoff. Directed
   * rows always qualify so advancing cannot silently erase my_mentions items.
   *
   * unreadSummary: on an EMPTY read, include a bounded rooms_with_unread
   * summary of every OTHER room holding unread. It is advisory and computed
   * after the current-room transaction so a large cross-room aggregation does
   * not hold the process-wide writer reservation.
   */
  catchUp(
    roomId: number,
    agentId: string,
    limit: number,
    previewChars?: number,
    maxBytes: number = DEFAULT_MAX_BYTES,
    unreadSummary: {
      priorityOnly?: boolean;
    } | null = null,
    maxSeq?: number,
    delivery: CatchUpDelivery | null = null,
  ): CatchUpResult {
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < MIN_CATCH_UP_RESULT_BUDGET ||
      maxBytes > MAX_BULK_RESULT_CHARS
    ) {
      throw new Error(
        `catch_up result budget must be an integer from ${MIN_CATCH_UP_RESULT_BUDGET} to ${MAX_BULK_RESULT_CHARS} serialized characters`,
      );
    }
    // MCP validates a positive limit, but protect direct ChatStore callers as
    // well. In priority-only mode LIMIT 0 plus the lossy cutoff would otherwise
    // advance the marker without returning the qualifying message.
    if (!Number.isFinite(limit)) {
      throw new Error("catch_up limit must be finite");
    }
    if (
      maxSeq !== undefined &&
      (!Number.isSafeInteger(maxSeq) || maxSeq < 0)
    ) {
      throw new Error("catch_up max seq must be a non-negative safe integer");
    }
    if (maxSeq !== undefined && unreadSummary?.priorityOnly === true) {
      throw new Error("catch_up max seq cannot be combined with priority-only mode");
    }
    if (delivery !== null) {
      for (const [field, value, max] of [
        [
          "catch_up operation_id",
          delivery.operationId,
          MAX_CATCH_UP_OPERATION_ID_CHARS,
        ],
        [
          "catch_up request key",
          delivery.requestKey,
          MAX_CATCH_UP_REQUEST_KEY_CHARS,
        ],
        ...(delivery.acknowledgeOperationId === undefined
          ? []
          : ([
              [
                "catch_up ack_operation_id",
                delivery.acknowledgeOperationId,
                MAX_CATCH_UP_OPERATION_ID_CHARS,
              ],
            ] as const)),
      ] as const) {
        assertStorable(value, field);
        assertMaxLen(value, field, max);
        if (value.length === 0) throw new Error(`${field} must not be empty`);
      }
      if (delivery.acknowledgeOperationId === delivery.operationId) {
        throw new Error(
          "catch_up operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
    }
    const pageLimit = Math.min(
      MAX_BULK_READ_ROWS,
      Math.max(1, Math.floor(limit)),
    );
    // The ordinary advancing path reserves the writer lock before reading the
    // cursor. A cutoff-bounded call starts deferred so an empty historical
    // snapshot remains read-only; if another writer invalidates a snapshot that
    // does need a cursor update, SQLite returns SQLITE_BUSY_SNAPSHOT and the
    // abort-aware MCP caller retries it.
    // The byte bound trims BEFORE the advance, so the cursor never covers an
    // undelivered peer row (it may later normalize across own rows, which are
    // never returned): a response the client rejects as oversized can no
    // longer strand a peer message behind an advanced marker.
    const tx = this.db.transaction(() => {
      // ADVANCING read: fenced like a mutation, because it moves the read
      // marker. A stale runtime whose catch_up committed would consume messages
      // the current runtime has not seen and can no longer reach.
      this.requireLive(agentId);
      // Advancing reads require presence; read_history remains non-advancing.
      const from = this.requirePresent(roomId, agentId).last_read_seq;
      const pending = this.db
        .prepare(
          `SELECT room_id, operation_id, request_key, result_json
             FROM catch_up_replays WHERE agent_id = ?`,
        )
        .get(agentId) as
        | {
            room_id: number;
            operation_id: string;
            request_key: string;
            result_json: string;
          }
        | undefined;
      if (pending) {
        if (delivery === null) {
          throw new Error(
            `catch_up operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged; retry it with the same operation_id and arguments, or pass it as ack_operation_id on your next new catch_up",
          );
        }
        if (pending.operation_id === delivery.operationId) {
          if (
            pending.room_id !== roomId ||
            pending.request_key !== delivery.requestKey
          ) {
            throw new Error(
              "catch_up operation_id was already used with different arguments",
            );
          }
          return JSON.parse(pending.result_json) as CatchUpResult;
        }
        if (delivery.acknowledgeOperationId !== pending.operation_id) {
          throw new Error(
            `catch_up operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged. To recover the saved page even after pruning, retry with that operation_id and the same arguments. " +
              "To discard it, pass that operation_id as ack_operation_id on this new catch_up call. " +
              "After pruning, read_history can reread only messages still in the room." +
              replayRange(pending.room_id, pending.result_json),
          );
        }
        this.db
          .prepare(
            "DELETE FROM catch_up_replays WHERE agent_id = ? AND operation_id = ?",
          )
          .run(agentId, pending.operation_id);
      }
      const deleted = this.db.prepare("SELECT operation_id FROM deleted_catch_up WHERE agent_id=?")
        .get(agentId) as { operation_id: string } | undefined;
      if (deleted) {
        // A rollback to 0.20 can leave both records. The live replay came
        // after the deletion. Only its acknowledgement can be due.
        const latest = pending?.operation_id ?? deleted.operation_id;
        if (delivery?.operationId === deleted.operation_id || delivery?.acknowledgeOperationId !== latest) {
          throw new Error(`The room for catch_up operation ${JSON.stringify(deleted.operation_id)} was deleted. ` +
            `Use a new operation_id with ack_operation_id ${JSON.stringify(latest)} to read another room.`);
        }
        this.db.prepare("DELETE FROM deleted_catch_up WHERE agent_id=?").run(agentId);
      }
      const priorityOnly = unreadSummary?.priorityOnly === true;
      // Captured under the same transaction snapshot as the filtered scan. Own
      // rows count toward the cutoff but never toward skipped/remaining.
      const snapshotLatest = priorityOnly
        ? (
            this.db
              .prepare(
                "SELECT COALESCE(MAX(seq), 0) AS latest FROM messages WHERE room_id = ?",
              )
              .get(roomId) as { latest: number }
          ).latest
        : from;
      const priorityPredicate = `(g.priority > 0 OR ${directedAt("g")})`;
      const maxSeqPredicate = maxSeq === undefined ? "" : " AND g.seq <= ?";
      const pageSql = priorityOnly
        ? `SELECT ${messageCols(Math.min(maxBytes, previewChars ?? maxBytes), previewChars !== 0)} FROM ${MESSAGE_FROM}
           WHERE g.room_id = ? AND g.seq > ? AND g.agent_id != ?
             AND ${priorityPredicate}
           ORDER BY g.seq ASC LIMIT ?`
        : `SELECT ${messageCols(Math.min(maxBytes, previewChars ?? maxBytes), previewChars !== 0)} FROM ${MESSAGE_FROM}
           WHERE g.room_id = ? AND g.seq > ? AND g.agent_id != ?${maxSeqPredicate}
           ORDER BY g.seq ASC LIMIT ?`;
      const pageParams = priorityOnly
        ? [roomId, from, agentId, agentId, agentId, pageLimit]
        : [
            roomId,
            from,
            agentId,
            ...(maxSeq === undefined ? [] : [maxSeq]),
            pageLimit,
          ];
      const { rows, exhausted } = this.fetchBounded<RawMessage>(
        this.db.prepare(pageSql),
        pageParams,
        maxBytes,
      );
      // Exact envelope reserve so the WHOLE response honors maxBytes, not
      // just the messages array. The floor never engages at the schema's
      // 1000-char minimum; it is the stub allowance boundByBytes can honor.
      const { messages, byteLimited } = this.boundByBytes(
        rows,
        previewChars,
        Math.max(
          STUB_ALLOWANCE,
          maxBytes -
            (priorityOnly ? PRIORITY_CATCH_UP_ENVELOPE : CATCH_UP_ENVELOPE),
        ),
        (r, pc) => this.rowToMessage(r, pc, agentId),
      );
      let lastSeq =
        messages.length > 0
          ? messages[messages.length - 1].seq
          : priorityOnly
            ? snapshotLatest
            : from;
      // Ordinary catch_up never returns own rows. Move across an own-only
      // suffix now, stopping immediately before the next undelivered peer row.
      // This makes an empty historical self-tail a one-time scan instead of a
      // permanent hot path for the poller and blocking wait.
      if (!priorityOnly) {
        lastSeq = this.ownOnlyFloor(roomId, agentId, lastSeq, maxSeq);
      }
      let skippedCount = 0;
      let qualifyingRemaining = 0;
      if (priorityOnly) {
        qualifyingRemaining = (
          this.db
            .prepare(
              `SELECT COUNT(*) AS c FROM messages g
               WHERE g.room_id = ? AND g.seq > ? AND g.agent_id != ?
                 AND ${priorityPredicate}`,
            )
            .get(
              roomId,
              lastSeq,
              agentId,
              agentId,
              agentId,
            ) as { c: number }
        ).c;
        // If every qualifying row in the snapshot was delivered, consume the
        // trailing low-priority chatter too; otherwise priority-only would
        // leave the very backlog it exists to discard. A row/byte cut leaves
        // later qualifying rows unread, so stop at the last delivered one.
        if (qualifyingRemaining === 0) lastSeq = snapshotLatest;
        skippedCount = (
          this.db
            .prepare(
              `SELECT COUNT(*) AS c FROM messages g
               WHERE g.room_id = ? AND g.seq > ? AND g.seq <= ?
                 AND g.agent_id != ? AND NOT ${priorityPredicate}`,
            )
            .get(
              roomId,
              from,
              lastSeq,
              agentId,
              agentId,
              agentId,
            ) as { c: number }
        ).c;
      }
      if (lastSeq > from) {
        this.setCursor(roomId, agentId, lastSeq);
      }
      const pageResult: CatchUpResult = {
        messages,
        new_last_read_seq: lastSeq,
        remaining: this.unreadCount(roomId, lastSeq, agentId),
        advanced: lastSeq > from,
        ...(priorityOnly
          ? {
              lossy: true as const,
              priority_only: true as const,
              skipped_count: skippedCount,
              qualifying_remaining: qualifyingRemaining,
              cutoff_seq: lastSeq,
            }
          : {}),
        // !exhausted: fetchBounded stopped on the raw budget with rows behind
        // it that a preview/JSON shrink could otherwise hide. `remaining` is the
        // authoritative "more unread" count here, but keep byte_limited honest.
        ...(byteLimited || !exhausted ? { byte_limited: true } : {}),
      };
      if (
        delivery !== null &&
        (pageResult.messages.length > 0 ||
          (pageResult.lossy === true && pageResult.advanced))
      ) {
        const resultJson = JSON.stringify(pageResult);
        if (resultJson.length > MAX_BULK_RESULT_CHARS) {
          throw new Error(
            "catch_up replay result exceeded the bounded result limit",
          );
        }
        this.db
          .prepare(
            `INSERT INTO catch_up_replays
               (agent_id, room_id, operation_id, request_key, result_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            agentId,
            roomId,
            delivery.operationId,
            delivery.requestKey,
            resultJson,
          );
      }
      return pageResult;
    });
    // A captured cutoff makes the read snapshot independent of later posts.
    // Start deferred so an empty bounded final check does not require the
    // writer lock; a real cursor update can still fail with SQLITE_BUSY and be
    // retried by an abort-aware caller.
    const result = maxSeq === undefined ? tx.immediate() : tx.deferred();
    if (unreadSummary === null || result.messages.length > 0) return result;

    // Keep the potentially large all-room aggregate outside IMMEDIATE. The
    // summary is routing advice; like any response, it can become stale as soon
    // as the current-room transaction commits.
    try {
      const UNREAD_SUMMARY_MAX = 20;
      const fetched = this.unreadByRoom(agentId, UNREAD_SUMMARY_MAX, roomId);
      const roomBudget =
        maxBytes -
        (unreadSummary.priorityOnly === true
          ? PRIORITY_CATCH_UP_SUMMARY_ENVELOPE
          : CATCH_UP_SUMMARY_ENVELOPE);
      const fitted = fitRoomSummary(fetched.rooms, roomBudget);
      return {
        ...result,
        rooms_with_unread: fitted.rooms,
        ...(fetched.truncated || fitted.sizeTrimmed
          ? { rooms_with_unread_truncated: true }
          : {}),
      };
    } catch {
      // The cursor may already be committed, including a lossy cutoff, so a
      // thrown response would invite a retry that cannot reconstruct the old
      // state. The advisory summary is optional; return the core result.
      return result;
    }
  }

  /**
   * Cross-room mentions INBOX: unread messages directed at the agent (its
   * @mentions, or replies to its messages) across every room it is currently
   * present in; rooms it soft-left are muted. Oldest first (messages.id is a
   * global total order across rooms), each row tagged room_id/room_name.
   *
   * Strictly a PEEK: no read marker moves. An entry clears when its room is
   * actually read (catch_up / mark_read there). Baselines follow the persona's
   * one read marker per room, which is the same marker catch_up and the poller
   * use, so the inbox can never hide a message catch_up would still deliver.
   *
   * Paging: rows come back oldest-first by messages.id (a global total order
   * across rooms); pass next_after_id back as afterId to page past `limit` or
   * a byte cut without waiting for rooms to be read. afterId is paging state
   * only. total_directed and by_room are marker-relative snapshot summaries on
   * the initial page only; continuation pages omit them.
   *
   * The initial by_room lists EVERY present room with any unread from others
   * (most directed first), reporting both `directed` and total `unread`
   * (broadcasts included): an empty inbox with nonzero unread means rooms have
   * traffic to sync, not silence. by_room shares the byte budget (capped to a
   * third, worst rooms dropped with by_room_truncated:true) so many chatty
   * rooms cannot bury the entries themselves. Initial rows and counts read one
   * DEFERRED snapshot.
   */
  myMentions(
    agentId: string,
    limit: number,
    previewChars?: number,
    maxBytes: number = DEFAULT_MAX_BYTES,
    afterId = 0,
  ): {
    messages: MentionRow[];
    total_directed?: number;
    next_after_id: number;
    by_room?: { room_id: number; name: string; unread: number; directed: number }[];
    by_room_truncated?: boolean;
    byte_limited?: boolean;
  } {
    limit = requireIntegerInRange(
      limit,
      "my_mentions limit",
      1,
      MAX_BULK_READ_ROWS,
    );
    maxBytes = requireIntegerInRange(
      maxBytes,
      "my_mentions max_bytes",
      MIN_CATCH_UP_RESULT_BUDGET,
      MAX_BULK_RESULT_CHARS,
    );
    afterId = requireIntegerInRange(
      afterId,
      "my_mentions after_id",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const tx = this.db.transaction(() => {
      // Reuse the first page's exact count to bound the global index walk.
      // Use matching ids directly, since room seq need not follow id order.
      // Recounting on continuations would make a complete walk quadratic.
      const inbox = afterId === 0 ? this.db.prepare(
        `SELECT COUNT(*) AS td, MIN(g.id) AS first, MAX(g.id) AS last FROM messages g
         JOIN memberships mb ON mb.room_id = g.room_id
              AND mb.agent_id = ? AND mb.left_at IS NULL
         WHERE g.seq > mb.last_read_seq
           AND g.agent_id != ?
           AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
           AND ${directedAt("g")}`,
      ).get(agentId, agentId, agentId, agentId) as {
        td: number; first: number | null; last: number | null;
      } : undefined;
      // Fetch ONE more than `limit` so a page cut by the ROW limit (not the
      // byte budget) is detectable. Without the probe, my_mentions was the only
      // bulk reader with no "more remain" signal when exactly `limit` directed
      // messages fit inside the byte budget: an agent paging on byte_limited
      // (the documented signal) then silently under-read its own inbox.
      // Keep the candidate predicate in sync with directedAt and the two
      // partial directed indexes. It is redundant for results but required for
      // SQLite to prove the global paging index is eligible.
      // Seek exact ids when the caller has few unread candidates, even if
      // those rooms are interleaved with a busy unrelated room. Never walk
      // back through a deep global cursor to assemble a large id list.
      const ids = inbox?.td === 0 ? [] : this.db.prepare(
        `SELECT g.id FROM memberships mb
         CROSS JOIN messages g INDEXED BY idx_messages_directed_candidates
         WHERE mb.agent_id = ? AND mb.left_at IS NULL AND g.room_id = mb.room_id
           AND g.seq > mb.last_read_seq AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
         LIMIT 65`,
      ).pluck().all(agentId) as number[];
      const sparse = ids.length < 65;
      const start = inbox?.first && !sparse ? Math.max(0, inbox.first - 1) : afterId;
      const bounds = sparse ? [JSON.stringify(ids.filter(id => id > afterId))] : inbox ? [inbox.last] : [];
      const { rows: fetched, exhausted } = this.fetchBounded<
        RawMessage & { gid: number; room_id: number; room_name: string }
      >(
        this.db.prepare(
          `SELECT ${messageCols(Math.min(maxBytes, previewChars ?? maxBytes), previewChars !== 0)}, g.id AS gid, g.room_id AS room_id, r.name AS room_name
           FROM messages g INDEXED BY idx_messages_directed_global
           LEFT JOIN messages p ON p.room_id = g.room_id AND p.seq = g.reply_to_seq
           JOIN rooms r ON r.id = g.room_id
           WHERE g.id > ? ${sparse ? "AND g.id IN (SELECT value FROM json_each(?))" : inbox ? "AND g.id <= ?" : ""}
             AND g.agent_id != ?
             AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
             AND ${directedAt("g")}
             AND EXISTS (
               SELECT 1 FROM memberships mb
               WHERE mb.room_id = g.room_id AND mb.agent_id = ?
                 AND mb.left_at IS NULL AND g.seq > mb.last_read_seq
             )
           ORDER BY g.id ASC LIMIT ?`,
        ),
        [start, ...bounds, agentId, agentId, agentId, agentId, limit + 1],
        maxBytes,
      );
      const hasExtra = fetched.length > limit;
      const rows = hasExtra ? fetched.slice(0, limit) : fetched;

      let summary:
        | {
            total_directed: number;
            by_room: {
              room_id: number;
              name: string;
              unread: number;
              directed: number;
            }[];
            by_room_truncated?: true;
          }
        | undefined;
      if (inbox) {
        // Fetch only the TOP rooms by directed count in SQL (bounded memory),
        // most-directed first, then trim to the byte budget. The query lives in
        // unreadByRoom, shared with catch_up's rooms_with_unread.
        const BY_ROOM_MAX = 4000;
        const byRoomFetch = this.unreadByRoom(agentId, BY_ROOM_MAX);
        const roomBudget = Math.floor(maxBytes / 3);
        const trimmed = fitRoomSummary(byRoomFetch.rooms, roomBudget);
        const byRoomTruncated = trimmed.sizeTrimmed || byRoomFetch.truncated;
        summary = {
          total_directed: inbox.td,
          by_room: trimmed.rooms,
          ...(byRoomTruncated ? { by_room_truncated: true } : {}),
        };
      }

      // The initial page uses the exact summary envelope. Continuation pages
      // conservatively reserve the absent summary fields too. Messages get the
      // remainder, floored at the stub allowance (which boundByBytes can always
      // honor; at the schema's 1000-char minimum the floor still cannot push
      // the total past maxBytes).
      const msgBudget = Math.max(
        STUB_ALLOWANCE,
        maxBytes -
          (summary ? JSON.stringify(summary.by_room).length : 0) -
          MENTIONS_ENVELOPE,
      );
      const { messages, byteLimited } = this.boundByBytes(
        rows,
        previewChars,
        msgBudget,
        (r, pc) => {
          const extra = r as RawMessage & {
            gid: number;
            room_id: number;
            room_name: string;
          };
          return {
            ...this.rowToMessage(r, pc, agentId),
            message_id: extra.gid,
            room_id: extra.room_id,
            room_name: extra.room_name,
          };
        },
      );
      // More remain when the byte budget cut the page (byteLimited),
      // fetchBounded stopped on the raw budget with rows unfetched (!exhausted),
      // OR a further directed row existed beyond `limit` (hasExtra on a full
      // page). The last case is the row-limit cut that used to have no signal;
      // next_after_id has advanced, so paging with after_id delivers the rest.
      const more =
        byteLimited || !exhausted || (hasExtra && messages.length === limit);
      const next_after_id =
        messages.length > 0 ? rows[messages.length - 1].gid : afterId;
      return {
        messages,
        ...summary,
        next_after_id,
        ...(more ? { byte_limited: true } : {}),
      };
    });
    return tx.deferred();
  }

  /**
   * Read-only browse (never advances the read marker). No beforeSeq => latest
   * `limit`; else older than beforeSeq.
   */
  readHistory(
    roomId: number,
    limit: number,
    beforeSeq?: number,
    previewChars?: number,
    maxBytes: number = DEFAULT_MAX_BYTES,
    /** The reading persona, for withheld reply previews; omitted = none. */
    reader?: string,
  ): {
    messages: MessageRow[];
    oldest_seq: number | null;
    has_more: boolean;
    byte_limited?: boolean;
  } {
    limit = requireIntegerInRange(
      limit,
      "read_history limit",
      1,
      MAX_BULK_READ_ROWS,
    );
    maxBytes = requireIntegerInRange(
      maxBytes,
      "read_history max_bytes",
      MIN_CATCH_UP_RESULT_BUDGET,
      MAX_BULK_RESULT_CHARS,
    );
    if (beforeSeq !== undefined) {
      requireIntegerInRange(
        beforeSeq,
        "read_history before_seq",
        1,
        Number.MAX_SAFE_INTEGER,
      );
    }
    const conds = ["g.room_id = ?"];
    const params: (number | string)[] = [roomId];
    if (beforeSeq !== undefined) {
      conds.push("g.seq < ?");
      params.push(beforeSeq);
    }
    const where = conds.join(" AND ");
    return this.db.transaction(() => {
      const { rows, exhausted } = this.fetchBounded<RawMessage>(
        this.db.prepare(
          `SELECT ${messageCols(Math.min(maxBytes, previewChars ?? maxBytes), previewChars !== 0)} FROM ${MESSAGE_FROM}
           WHERE ${where} ORDER BY g.seq DESC LIMIT ?`,
        ),
        [...params, limit],
        maxBytes,
      );
      // Fetched newest-first; byte-bound in that order (keeping the page nearest
      // the requested position), then present oldest-first for natural reading.
      const { messages: bounded, byteLimited } = this.boundByBytes(
        rows,
        previewChars,
        Math.max(STUB_ALLOWANCE, maxBytes - HISTORY_ENVELOPE),
        (r, pc) => this.rowToMessage(r, pc, reader),
      );
      const messages = bounded.reverse();
      const oldest = messages.length > 0 ? messages[0].seq : null;

      // has_more: are there older messages?
      let has_more = false;
      if (oldest !== null) {
        has_more = !!this.db
          .prepare(
            "SELECT 1 FROM messages WHERE room_id = ? AND seq < ? LIMIT 1",
          )
          .get(roomId, oldest);
      }
      return {
        messages,
        oldest_seq: oldest,
        has_more,
        // !exhausted: fetchBounded stopped on the raw budget with older rows
        // unfetched (a preview/JSON shrink could otherwise hide them). has_more is
        // the authoritative "older exist" signal (page via before_seq); keep
        // byte_limited honest too.
        ...(byteLimited || !exhausted ? { byte_limited: true } : {}),
      };
    }).deferred();
  }

  /** Read a pending mark_read result before resolving the active room. */
  markReadReplay(
    agentId: string,
    operationId: string,
  ): { room_id: number; request_key: string; result: MarkReadResult } | null {
    assertStorable(operationId, "mark_read operation_id");
    assertMaxLen(
      operationId,
      "mark_read operation_id",
      MAX_MARK_READ_OPERATION_ID_CHARS,
    );
    if (operationId.length === 0) {
      throw new Error("mark_read operation_id must not be empty");
    }
    this.requireLive(agentId);
    const row = this.db
      .prepare(
        `SELECT room_id, request_key, result_json
           FROM mark_read_replays
          WHERE agent_id = ? AND operation_id = ?`,
      )
      .get(agentId, operationId) as
      | { room_id: number; request_key: string; result_json: string }
      | undefined;
    return row === undefined
      ? null
      : {
          room_id: row.room_id,
          request_key: row.request_key,
          result: JSON.parse(row.result_json) as MarkReadResult,
        };
  }

  /**
   * Set the read marker without returning messages. `seq` omitted jumps to the
   * latest message (skip backlog); a value sets the marker to that point,
   * clamped to [0, latest]. A lower value re-exposes those messages to catch_up.
   * Transport callers supply delivery metadata so the result and cursor update
   * commit atomically; synchronous in-process callers may pass null.
   */
  /** Room and seq of one message by its database-wide id, or undefined when
   *  no such message exists (never written, or pruned). */
  messageLocation(messageId: number): { room_id: number; seq: number } | undefined {
    requireIntegerInRange(messageId, "message_id", 1, Number.MAX_SAFE_INTEGER);
    return this.db
      .prepare("SELECT room_id, seq FROM messages WHERE id = ?")
      .get(messageId) as { room_id: number; seq: number } | undefined;
  }

  /** This database's permanent random id (database_identity). */
  databaseId(): string {
    return (
      this.db
        .prepare("SELECT database_id FROM database_identity WHERE singleton = 1")
        .get() as { database_id: string }
    ).database_id;
  }

  markRead(
    roomId: number,
    agentId: string,
    seq?: number,
    delivery: MarkReadDelivery | null = null,
    opts: { guardDirected?: boolean; excludeTarget?: boolean; advanceOnly?: boolean } = {},
  ): MarkReadResult {
    if (seq !== undefined) {
      requireIntegerInRange(
        seq,
        "mark_read seq",
        0,
        Number.MAX_SAFE_INTEGER,
      );
    }
    if (delivery !== null) {
      for (const [field, value, max] of [
        [
          "mark_read operation_id",
          delivery.operationId,
          MAX_MARK_READ_OPERATION_ID_CHARS,
        ],
        [
          "mark_read request key",
          delivery.requestKey,
          MAX_MARK_READ_REQUEST_KEY_CHARS,
        ],
        ...(delivery.acknowledgeOperationId === undefined
          ? []
          : ([
              [
                "mark_read ack_operation_id",
                delivery.acknowledgeOperationId,
                MAX_MARK_READ_OPERATION_ID_CHARS,
              ],
            ] as const)),
      ] as const) {
        assertStorable(value, field);
        assertMaxLen(value, field, max);
        if (value.length === 0) throw new Error(`${field} must not be empty`);
      }
      if (delivery.acknowledgeOperationId === delivery.operationId) {
        throw new Error(
          "mark_read operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
    }
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // Advancing a marker requires presence and reports the prior cursor.
      const previous = this.requirePresent(roomId, agentId).last_read_seq;
      const pending = this.db
        .prepare(
          `SELECT room_id, operation_id, request_key, result_json
             FROM mark_read_replays WHERE agent_id = ?`,
        )
        .get(agentId) as
        | {
            room_id: number;
            operation_id: string;
            request_key: string;
            result_json: string;
          }
        | undefined;
      if (pending) {
        if (delivery === null) {
          throw new Error(
            `mark_read operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged; retry it through the MCP tool or acknowledge it before another mark_read",
          );
        }
        if (pending.operation_id === delivery.operationId) {
          if (
            pending.room_id !== roomId ||
            pending.request_key !== delivery.requestKey
          ) {
            throw new Error(
              "mark_read operation_id was already used with different arguments",
            );
          }
          return JSON.parse(pending.result_json) as MarkReadResult;
        }
        if (delivery.acknowledgeOperationId !== pending.operation_id) {
          throw new Error(
            `mark_read operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged. To get its response again, retry with that operation_id and the same arguments. If you cannot (for example, you no longer know the arguments) or no longer need it, pass that operation_id as ack_operation_id on this new mark_read call; acknowledging discards the stored response, and the mark already took effect.",
          );
        }
        this.db
          .prepare(
            "DELETE FROM mark_read_replays WHERE agent_id = ? AND operation_id = ?",
          )
          .run(agentId, pending.operation_id);
      }
      const { latest } = this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS latest FROM messages WHERE room_id = ?",
        )
        .get(roomId) as { latest: number };
      // A watcher result may arrive after another read. Compare with the
      // current marker inside this write transaction, before saving a replay.
      const target = Math.max(opts.advanceOnly ? previous : 0, Math.min(seq ?? latest, latest));
      if (opts.guardDirected === true && target > previous) {
        // mark_read returns no messages, so an advance over unread messages
        // directed at the caller would erase them from my_mentions and from
        // every mentions-only watcher without the caller ever seeing them --
        // the same erasure priority-only catch_up prevents by always
        // returning directed rows. Only a caller that names the target
        // message by its database-wide id has said which message it means; a
        // room + seq pair can be mismatched (a seq copied from another room)
        // and nothing here could tell. Any other advance over a directed row
        // is refused, in the same transaction that would have moved it.
        const crossed = this.db
          .prepare(
            `SELECT seq FROM messages g
              WHERE g.room_id = ? AND g.seq > ? AND g.seq <= ?
                AND g.agent_id != ?
                AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
                AND ${directedAt("g")}
              ORDER BY g.seq ASC LIMIT 6`,
          )
          .all(roomId, previous, target, agentId, agentId, agentId) as {
          seq: number;
        }[];
        if (crossed.length > 0) {
          const listed = crossed
            .slice(0, 5)
            .map((r) => r.seq)
            .join(", ");
          throw new Error(
            `mark_read would mark unread messages directed at you as read ` +
              `without returning them (room ${roomId}, seq ${listed}` +
              `${crossed.length > 5 ? ", ..." : ""}). Read them with ` +
              "my_mentions or catch_up, then call mark_read with the " +
              "message_id of the last one you handled. To skip them on " +
              "purpose, pass the message_id of the last one anyway.",
          );
        }
      }
      this.setCursor(roomId, agentId, target);
      // Counted inside the transaction and stored with the replay, so an exact
      // retry reports the same number. Agents that skip with message_id were
      // observed losing the passed-over messages for good, because catch_up
      // starts after the marker; the count lets the response say so.
      let skipped = 0;
      if (target > previous) {
        const range = `room_id = @room AND seq > @previous AND seq ${opts.excludeTarget === true ? "<" : "<="} @target`;
        skipped = this.db.prepare(
          `SELECT (SELECT COUNT(*) FROM messages WHERE ${range})
                - (SELECT COUNT(*) FROM messages WHERE ${range} AND agent_id = @agent)`,
        ).pluck().get({ room: roomId, previous, target, agent: agentId }) as number;
      }
      const result: MarkReadResult = {
        previous,
        new: target,
        latest,
        ...(skipped > 0 ? { skipped_unread: skipped } : {}),
      };
      if (delivery !== null) {
        const resultJson = JSON.stringify(result);
        if (resultJson.length > MAX_MARK_READ_RESULT_CHARS) {
          throw new Error(
            "mark_read replay result exceeded the bounded result limit",
          );
        }
        this.db
          .prepare(
            `INSERT INTO mark_read_replays
               (agent_id, room_id, operation_id, request_key, result_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            agentId,
            roomId,
            delivery.operationId,
            delivery.requestKey,
            resultJson,
          );
      }
      return result;
    });
    return tx.immediate();
  }

  /**
   * Full-text search of message bodies in selected rooms, best matches first.
   * Byte-bounded like the other bulk reads; trimming drops the WORST matches
   * (rank order), and byte_limited reports that it happened. `offset` skips
   * that many best matches, making pages BEHIND a byte cut or the limit
   * reachable; next_offset points at the first match not returned. A nonzero
   * offset requires the prior page's search_snapshot, so a changed corpus
   * fails with a restart instruction instead of shifting the ranked window.
   *
   * ORDER BY rank, g.id: the g.id tie-break makes the order TOTAL and stable
   * (bare `rank` left equal-scoring rows in an arbitrary, run-varying order, so
   * offset paging could repeat or skip them within a snapshot). FTS rank uses
   * global corpus statistics, so search_snapshot covers every room rather than
   * only the selected set. The fingerprint uses COUNT plus the highest
   * AUTOINCREMENT id:
   * every supported insert raises the maximum, while every net deletion changes
   * the count or maximum. Hashing also binds it to this database, normalized
   * room set, and query without disclosing global message counts.
   */
  searchMessages(
    roomIds: number | readonly number[],
    query: string,
    limit: number,
    offset = 0,
    maxBytes: number = DEFAULT_MAX_BYTES,
    searchSnapshot?: string,
    /** The reading persona, for withheld reply previews; omitted = none. */
    reader?: string,
  ): {
    matches: SearchMessageRow[];
    search_snapshot: string;
    /** Present only when the query as written was not valid FTS5. */
    query_used?: string;
    note?: string;
    byte_limited?: boolean;
    next_offset?: number;
  } {
    maxBytes = requireIntegerInRange(
      maxBytes,
      "search_messages max_bytes",
      MIN_NONADVANCING_RESULT_CHARS,
      DEFAULT_MAX_BYTES,
    );
    const requestedRoomIds =
      typeof roomIds === "number" ? [roomIds] : [...roomIds];
    if (
      requestedRoomIds.length < 1 ||
      requestedRoomIds.length > MAX_SEARCH_ROOMS
    ) {
      throw new Error(
        `search_messages rooms must contain from 1 to ${MAX_SEARCH_ROOMS} entries`,
      );
    }
    const normalizedRoomIds = [
      ...new Set(
        requestedRoomIds.map((roomId) =>
          requireIntegerInRange(
            roomId,
            "search_messages room id",
            1,
            Number.MAX_SAFE_INTEGER,
          ),
        ),
      ),
    ].sort((left, right) => left - right);
    if (
      searchSnapshot !== undefined &&
      !SEARCH_SNAPSHOT_RE.test(searchSnapshot)
    ) {
      throw new Error(
        "search_messages search_snapshot must be 64 lowercase hexadecimal characters",
      );
    }
    const off = Math.max(0, Math.floor(offset));
    if (off > 0 && searchSnapshot === undefined) {
      throw new Error(
        "search_messages search_snapshot is required when offset is greater than zero; restart at offset 0",
      );
    }
    const tx = this.db.transaction(() => {
      // Keep the aggregate subqueries separate. SQLite can count table rows and
      // seek the rightmost INTEGER PRIMARY KEY without scanning message bodies;
      // combining COUNT and MAX in one aggregate forces a full table scan.
      const { corpus } = this.db
        .prepare(
          `SELECT database_id || ':' ||
                  CAST((SELECT COUNT(*) FROM messages) AS TEXT) || ':' ||
                  CAST(COALESCE((
                    SELECT id FROM messages ORDER BY id DESC LIMIT 1
                  ), 0) AS TEXT) AS corpus
             FROM database_identity WHERE singleton = 1`,
        )
        .get() as { corpus: string };
      const currentSnapshot = createHash("sha256")
        .update(JSON.stringify([normalizedRoomIds, query, corpus]))
        .digest("hex");
      if (
        searchSnapshot !== undefined &&
        searchSnapshot !== currentSnapshot
      ) {
        throw new Error(
          "search results changed while paging; restart at offset 0 without search_snapshot",
        );
      }
      // Rank only numeric ids first. Projecting body previews in this ordered
      // query makes SQLite prepare every row in the LIMIT window before the JS
      // byte budget can stop iteration. The transaction keeps this id window
      // and the lazy row fetches on one read snapshot.
      // Restrict FTS only when most of the global id range is outside
      // the selected rooms. Wide bounds slow interleaved room searches.
      // Keep SQLite integer bounds as bigints. FTS5 scans far more matches
      // with floating-point parameters even under the same EXPLAIN plan.
      const { lo, hi, span } = this.db.prepare(
        `SELECT MIN((SELECT id FROM messages WHERE room_id = j.value ORDER BY id LIMIT 1)) AS lo,
                MAX((SELECT id FROM messages WHERE room_id = j.value ORDER BY id DESC LIMIT 1)) AS hi,
                (SELECT MAX(id) FROM messages) - (SELECT MIN(id) FROM messages) AS span
         FROM json_each(?) j`,
      ).safeIntegers().get(JSON.stringify(normalizedRoomIds)) as { lo: bigint | null; hi: bigint | null; span: bigint | null };
      const range = lo !== null && hi !== null && span !== null && (hi - lo) * 8n < span ? [lo, hi] : [];
      const rank = (text: string) => this.db
        .prepare(
          `SELECT g.id AS id
           FROM messages_fts f
           CROSS JOIN messages g ON g.id = f.rowid
           WHERE f.body MATCH ? AND g.room_id IN (${normalizedRoomIds
             .map(() => "?")
             .join(", ")})
           ${range.length ? "AND f.rowid BETWEEN ? AND ?" : ""}
           ORDER BY rank, g.id LIMIT ? OFFSET ?`,
        )
        .all(text, ...normalizedRoomIds, ...range, limit + 1, off) as { id: number }[];
      // FTS5 reads punctuation as query syntax, so a hyphenated word, a path
      // or an id fails to parse and the raw error names no fix. Search the
      // same words as literal text instead, and say so in the answer. The
      // snapshot above keeps the query as written, so paging stays consistent.
      // A double quote, AND, OR, NOT, NEAR or a trailing * shows the caller is
      // writing FTS5 syntax. Such a query is never reread as plain text: an
      // empty answer could be taken for "no such message", and an error
      // cannot. Its error says how to repair it.
      let ranked: { id: number }[];
      let literal: { query_used: string; note: string } | undefined;
      try {
        ranked = rank(query);
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_ERROR") throw error;
        // A query known to be valid separates a bad query from a broken index.
        try {
          rank('"agentchatvalidftsprobe"');
        } catch {
          throw error;
        }
        const parts = query.trim().split(/\s+/);
        const quote = (word: string) => `"${word.replaceAll('"', '""')}"`;
        const operator = (word: string) => word === "AND" || word === "OR" || word === "NOT";
        if (query.includes('"') || query.includes("NEAR(") ||
            parts.some((word) => operator(word) || (word.length > 1 && word.endsWith("*")))) {
          // Offer a repaired query only where quoting word by word cannot
          // change the caller's grouping, and only if it really parses.
          let repaired: string | undefined;
          if (!/["()]/.test(query)) {
            const candidate = parts.map((word) => operator(word) || /^[\p{L}\p{N}_]+\*?$/u.test(word) ? word
              : word.endsWith("*") ? `${quote(word.slice(0, -1))}*` : quote(word)).join(" ");
            try {
              rank(candidate);
              repaired = candidate;
            } catch {
              // No suggestion is better than one that fails too.
            }
          }
          throw Object.assign(new Error(
            `${(error as Error).message}. The query uses FTS5 syntax (a double quote, AND, OR, NOT, NEAR or a trailing *), ` +
              "so it was not searched as plain text. Close every quote, and put each id, path or hyphenated word in double quotes" +
              (repaired ? `, for example: ${repaired}` : "") + ".",
          ), { code: "SQLITE_ERROR" });
        }
        const words = parts.map(quote).join(" ");
        literal = {
          query_used: words,
          note: `query is not valid FTS5 (${(error as Error).message}), so its ` +
            "words were searched as literal text. Fix the syntax to use OR, NOT or prefix*.",
        };
        // The addition is part of the bounded answer. Without room for it,
        // or if the literal form fails too, report the original error.
        if (maxBytes - SEARCH_ENVELOPE - JSON.stringify(literal).length < 0) throw error;
        try {
          ranked = rank(words);
        } catch {
          throw error;
        }
      }
      const hasExtra = ranked.length > limit;
      const pageIds = (hasExtra ? ranked.slice(0, limit) : ranked).map(
        (row) => row.id,
      );
      const rowStatement = this.db.prepare(
        `SELECT ${messageCols(maxBytes)},
                g.room_id AS search_room_id,
                sr.name AS search_room_name
         FROM messages g
         JOIN rooms sr ON sr.id = g.room_id
         LEFT JOIN messages p ON p.room_id = g.room_id AND p.seq = g.reply_to_seq
         WHERE g.id = ?`,
      );
      const mapSearchMessage = (
        candidate: RawMessage,
        previewChars?: number,
      ): SearchMessageRow => {
        const searchRow = candidate as RawSearchMessage;
        return {
          room_id: searchRow.search_room_id,
          room_name: searchRow.search_room_name,
          ...this.rowToMessage(searchRow, previewChars, reader),
        };
      };
      const budget = maxBytes - SEARCH_ENVELOPE - (literal ? JSON.stringify(literal).length : 0);
      const matches: SearchMessageRow[] = [];
      let used = 2;
      let byteLimited = false;
      for (const id of pageIds) {
        const row = rowStatement.get(id) as RawSearchMessage | undefined;
        if (!row) {
          throw new Error("ranked search row disappeared inside its read snapshot");
        }
        const message = mapSearchMessage(row);
        const size =
          JSON.stringify(message).length + (matches.length > 0 ? 1 : 0);
        if (matches.length === 0 && used + size > budget) {
          matches.push(
            this.shrinkToFit(
              row,
              undefined,
              budget - 2,
              mapSearchMessage,
            ),
          );
          byteLimited = pageIds.length > 1;
          break;
        }
        if (used + size > budget) {
          byteLimited = true;
          break;
        }
        matches.push(message);
        used += size;
      }
      // A full `limit` page does not by itself prove more exist. ranked holds
      // one extra id as the definitive next-page probe, without projecting its
      // body. A byte cut resumes at the first id that did not fit.
      const more =
        byteLimited || (hasExtra && matches.length === limit);
      return {
        matches,
        search_snapshot: currentSnapshot,
        ...literal,
        ...(byteLimited ? { byte_limited: true as const } : {}),
        ...(more && matches.length > 0
          ? { next_offset: off + matches.length }
          : {}),
      };
    });
    return tx.deferred();
  }

  /** Read a pending prune result before resolving the caller's active room. */
  pruneReplay(
    agentId: string,
    operationId: string,
  ): { room_id: number; request_key: string; result: PruneResult } | null {
    assertStorable(operationId, "prune_messages operation_id");
    assertMaxLen(
      operationId,
      "prune_messages operation_id",
      MAX_PRUNE_OPERATION_ID_CHARS,
    );
    if (operationId.length === 0) {
      throw new Error("prune_messages operation_id must not be empty");
    }
    this.requireLive(agentId);
    const row = this.db
      .prepare(
        `SELECT room_id, request_key, result_json
           FROM prune_replays
          WHERE agent_id = ? AND operation_id = ?`,
      )
      .get(agentId, operationId) as
      | { room_id: number; request_key: string; result_json: string }
      | undefined;
    return row === undefined
      ? null
      : {
          room_id: row.room_id,
          request_key: row.request_key,
          result: JSON.parse(row.result_json) as PruneResult,
        };
  }

  /**
   * Trim a room to its newest `keepLast` messages. Only the oldest are removed,
   * so MAX(seq) is unchanged and future seq numbers stay monotonic. Transport
   * callers supply delivery metadata so mutation and replay persistence commit
   * atomically; in-process callers that cannot lose a response may pass null.
   */
  pruneMessages(
    roomId: number,
    agentId: string,
    keepLast: number,
    force: boolean,
    delivery: PruneDelivery | null = null,
  ): PruneResult {
    requireIntegerInRange(keepLast, "prune_messages keep_last", 1, Number.MAX_SAFE_INTEGER);
    if (delivery !== null) {
      for (const [field, value, max] of [
        [
          "prune_messages operation_id",
          delivery.operationId,
          MAX_PRUNE_OPERATION_ID_CHARS,
        ],
        [
          "prune_messages request key",
          delivery.requestKey,
          MAX_PRUNE_REQUEST_KEY_CHARS,
        ],
        ...(delivery.acknowledgeOperationId === undefined
          ? []
          : ([
              [
                "prune_messages ack_operation_id",
                delivery.acknowledgeOperationId,
                MAX_PRUNE_OPERATION_ID_CHARS,
              ],
            ] as const)),
      ] as const) {
        assertStorable(value, field);
        assertMaxLen(value, field, max);
        if (value.length === 0) throw new Error(`${field} must not be empty`);
      }
      if (delivery.acknowledgeOperationId === delivery.operationId) {
        throw new Error(
          "prune_messages operation_id cannot acknowledge itself; use a new operation_id",
        );
      }
    }
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // Pruning requires presence, including when force skips unread checks.
      this.requirePresent(roomId, agentId);
      const pending = this.db
        .prepare(
          `SELECT room_id, operation_id, request_key, result_json
             FROM prune_replays WHERE agent_id = ?`,
        )
        .get(agentId) as
        | {
            room_id: number;
            operation_id: string;
            request_key: string;
            result_json: string;
          }
        | undefined;
      if (pending) {
        if (delivery === null) {
          throw new Error(
            `prune_messages operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged; retry it through the MCP tool or acknowledge it before another prune",
          );
        }
        if (pending.operation_id === delivery.operationId) {
          if (
            pending.room_id !== roomId ||
            pending.request_key !== delivery.requestKey
          ) {
            throw new Error(
              "prune_messages operation_id was already used with different arguments",
            );
          }
          return JSON.parse(pending.result_json) as PruneResult;
        }
        if (delivery.acknowledgeOperationId !== pending.operation_id) {
          throw new Error(
            `prune_messages operation ${JSON.stringify(pending.operation_id)} is still ` +
              "unacknowledged. To get its response again, retry with that operation_id and the same arguments. If you cannot (for example, you no longer know the arguments) or no longer need it, pass that operation_id as ack_operation_id on this new prune_messages call; acknowledging discards the stored response, and does not change the stored prune outcome.",
          );
        }
        this.db
          .prepare(
            "DELETE FROM prune_replays WHERE agent_id = ? AND operation_id = ?",
          )
          .run(agentId, pending.operation_id);
      }

      const result: PruneResult = (() => {
        const { c: total } = this.db
          .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ?")
          .get(roomId) as { c: number };
        const impact = force
          ? { deleted_unread: 0, deleted_directed: 0, deleted_open_assignments: 0 }
          : null;
        if (total <= keepLast) return { deleted: 0, kept: total, ...impact };
        const cutoff = this.db
          .prepare(
            "SELECT seq FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?",
          )
          .get(roomId, keepLast - 1) as { seq: number };
        // A retired manager no longer blocks pruning, but the open task
        // still appears in the room and is lost when its root is removed.
        const openRoots = `
          SELECT g.seq FROM assignment_events a JOIN messages g ON g.id = a.message_id
          JOIN agents owner ON owner.id = g.agent_id
          WHERE a.action = 'assign' AND g.room_id = ? AND g.seq < ?
            AND (SELECT action FROM assignment_events WHERE assignment_id = a.message_id
                 ORDER BY message_id DESC LIMIT 1) NOT IN ('accept','cancel')`;
        if (impact) {
          impact.deleted_open_assignments = this.db.prepare(`SELECT COUNT(*) FROM (${openRoots})`)
            .pluck().get(roomId, cutoff.seq) as number;
          // Count a message once, even if both a reply and a mention point to a peer.
          impact.deleted_directed = this.db.prepare(`
            SELECT COUNT(*) FROM messages g INDEXED BY idx_messages_directed_candidates
            WHERE g.room_id = ? AND g.seq < ? AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
              AND (g.reply_to_agent <> g.agent_id OR EXISTS (
                SELECT 1 FROM json_each(g.mentions) WHERE value <> g.agent_id
              ))`).pluck().get(roomId, cutoff.seq) as number;
        } else {
          const open = this.db.prepare(`${openRoots} AND owner.retired_at IS NULL LIMIT 1`)
            .get(roomId, cutoff.seq) as { seq: number } | undefined;
          if (open) throw new Error(`Pruning would delete open assignment ${open.seq}. Close it or keep more messages.`);
        }
        // Refuse to delete a message that ANY member who did NOT author it has
        // not yet read. Members that left are included: soft leave preserves the
        // read position for resume, so their unread is real until they return.
        // (The author has implicitly "seen" its own message, matching catch_up's
        // self-exclusion.) Pass force=true to prune past this.
        //
        // RETIRED LLM identities are the one exclusion, and it is required
        // rather than optional: retirement soft-leaves their memberships, and
        // a left membership blocks by design because it can come back. A
        // retired one cannot, so without this join a single model transition
        // would freeze the room's history permanently behind a cursor no
        // reader will ever advance. Humans that left stay blockers -- they are
        // resumable, which is exactly the difference.
        // For each message only its own author is exempt. The two lowest
        // live cursors therefore contain the first eligible blocker.
        const [first, second] = this.db.prepare(
          `SELECT m.agent_id, m.last_read_seq FROM memberships m JOIN agents a ON a.id=m.agent_id
           WHERE m.room_id=? AND a.retired_at IS NULL AND m.last_read_seq<?
           ORDER BY m.last_read_seq LIMIT 2`,
        ).all(roomId, cutoff.seq) as { agent_id: string; last_read_seq: number }[];
        const { u, otherAuthor } = first ? this.db.prepare(
          `SELECT COUNT(*) AS u, MAX(agent_id<>@author) AS otherAuthor
           FROM messages WHERE room_id=@room AND seq>@first AND seq<@cutoff
           AND (agent_id<>@author OR seq>@second)`,
        ).get({ room: roomId, first: first.last_read_seq, author: first.agent_id,
          second: second?.last_read_seq ?? null, cutoff: cutoff.seq }) as { u: number; otherAuthor: number | null }
          : { u: 0, otherAuthor: null };
        if (!force && u > 0) {
          // If the first reader authored every affected message, only
          // another reader can block deletion, even when the cursors tie.
          const blocker = otherAuthor ? first : second;
          return {
            deleted: 0,
            kept: total,
            refused: true,
            would_delete_unread: u,
            min_read_seq: blocker.last_read_seq,
            blocking_agent_id: blocker.agent_id,
          };
        }
        if (impact) impact.deleted_unread = u;
        const info = this.db
          .prepare("DELETE FROM messages WHERE room_id = ? AND seq < ?")
          .run(roomId, cutoff.seq);
        return { deleted: info.changes, kept: total - info.changes, ...impact };
      })();

      if (delivery !== null) {
        let resultJson = JSON.stringify(result);
        // Escaping a legacy reader ID can exceed the existing replay limit.
        if (result.blocking_agent_id && resultJson.length > MAX_PRUNE_RESULT_CHARS) {
          delete result.blocking_agent_id;
          resultJson = JSON.stringify(result);
        }
        if (resultJson.length > MAX_PRUNE_RESULT_CHARS) {
          throw new Error(
            "prune_messages replay result exceeded the bounded result limit",
          );
        }
        this.db
          .prepare(
            `INSERT INTO prune_replays
               (agent_id, room_id, operation_id, request_key, result_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            agentId,
            roomId,
            delivery.operationId,
            delivery.requestKey,
            resultJson,
          );
      }
      return result;
    });
    // IMMEDIATE: this reads (COUNT/cutoff) before writing; a deferred tx would
    // take a read snapshot that a concurrent WAL writer could invalidate, giving
    // SQLITE_BUSY_SNAPSHOT on the later DELETE.
    return tx.immediate();
  }

  /** Hard-delete a room and all of its messages and memberships. Throws a
   *  clean "already deleted" error if another process removed it first,
   *  instead of reporting a false success with zero counts. */
  deleteRoom(
    roomId: number,
    agentId: string,
  ): { messages: number; members: number } {
    const tx = this.db.transaction(() => {
      // Fenced for the same reason as createRoom, and more urgently: this is
      // the one irreversible operation in the tool surface. No membership is
      // required (deletion has always been global admin), only a live persona.
      this.requireLive(agentId);
      this.requireRoom(roomId);
      const { c: messages } = this.db
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ?")
        .get(roomId) as { c: number };
      const { c: members } = this.db
        .prepare("SELECT COUNT(*) AS c FROM memberships WHERE room_id = ?")
        .get(roomId) as { c: number };
      // Messages first so the FTS delete-trigger fires before the room row goes,
      // and so foreign keys to rooms(id) are satisfied.
      this.db.prepare("DELETE FROM messages WHERE room_id = ?").run(roomId);
      this.db.prepare("DELETE FROM memberships WHERE room_id = ?").run(roomId);
      this.db.prepare("DELETE FROM claims WHERE room_id = ?").run(roomId);
      this.db.prepare("DELETE FROM wait_leases WHERE room_id = ?").run(roomId);
      this.db.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
      return { messages, members };
    });
    // IMMEDIATE for the same read-then-write snapshot reason as pruneMessages.
    return tx.immediate();
  }

  // --- advisory claims ----------------------------------------------------

  /**
   * Claim exclusive (advisory) ownership of a named resource. Atomic single
   * winner: the read-check and upsert run in one IMMEDIATE transaction, so two
   * simultaneous claimants cannot both be granted (unlike two "I claim X" chat
   * posts, which can cross). Re-claiming your own key renews the TTL; an
   * expired claim is grantable to anyone. The default boundary is one room;
   * callers may instead opt into one explicitly named database-local shared
   * scope. Ownership is per PERSONA, and a persona belongs to one connection
   * for life, so a claim has exactly one holder until it expires, is released,
   * or its holder is retired (retirement DELETES it rather than transferring
   * it).
   */
  claimResource(
    roomId: number,
    key: string,
    agentId: string,
    ttlSeconds: number | undefined,
    note: string | null | undefined,
    sharedScope: string | null = null,
  ):
    | {
        granted: true;
        key: string;
        claim_id: number;
        expires_at: string;
        renewed: boolean;
      }
    | {
        granted: false;
        key: string;
        claim_id: number;
        holder: string;
        note: string | null;
        expires_at: string;
        expires_in_seconds: number;
      } {
    assertStorable(key, "claim key");
    if (!key) throw new Error("claim key must not be empty");
    assertMaxLen(key, "claim key", 500);
    assertStorable(note ?? null, "claim note");
    assertMaxLen(note ?? null, "claim note", 2000);
    assertSharedClaimScope(sharedScope);
    const ttl = ttlSeconds === undefined ? 900 : ttlSeconds;
    if (
      !Number.isSafeInteger(ttl) ||
      ttl < 1 ||
      ttl > 86_400
    ) {
      throw new Error(
        "claim ttl_seconds must be an integer from 1 to 86400 seconds",
      );
    }
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      // Taking a claim requires presence; releasing one remains cleanup.
      this.requirePresent(roomId, agentId);
      const scopeWhere =
        sharedScope === null
          ? "room_id = ? AND shared_scope IS NULL"
          : "room_id IS NULL AND shared_scope = ?";
      const scopeValue: number | string = sharedScope ?? roomId;
      const cutoff = this.db.prepare("SELECT strftime('%Y-%m-%d %H:%M:%f', 'now')").pluck().get() as string;
      const row = this.db
        .prepare(
          `SELECT claim_id, agent_id, note,
                  strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) AS expires_at,
                  ceil(unixepoch(expires_at, 'subsec') - unixepoch(?, 'subsec')) AS remaining
           FROM claims WHERE ${scopeWhere} AND key = ?`,
        )
        .get(cutoff, scopeValue, key) as
        | {
            claim_id: number;
            agent_id: string;
            note: string | null;
            expires_at: string;
            remaining: number;
          }
        | undefined;
      if (row && row.remaining > 0 && row.agent_id !== agentId) {
        return {
          granted: false as const,
          key,
          claim_id: row.claim_id,
          holder: row.agent_id,
          note: row.note,
          expires_at: row.expires_at,
          expires_in_seconds: row.remaining,
        };
      }
      // Use the same instant as the ownership decision. Do not sweep unrelated
      // claims on the renewal path, or purge a lease about to be extended.
      const renewed = row !== undefined && row.remaining > 0;
      if (renewed) {
        const updated = this.db.prepare(
          `UPDATE claims SET note = ?,
             expires_at = max(CASE WHEN ? THEN expires_at ELSE '' END,
                              strftime('%Y-%m-%d %H:%M:%f','now','+' || ? || ' seconds')),
             updated_at = datetime('now') WHERE claim_id = ?`,
        ).run(note === undefined ? row.note : note, ttlSeconds === undefined ? 1 : 0, ttl, row.claim_id);
        if (!updated.changes) throw new Error("Claim disappeared during renewal");
      } else {
        if (row) this.db.prepare("DELETE FROM claims WHERE claim_id=?").run(row.claim_id);
        this.db.prepare(
          "DELETE FROM claims WHERE claim_id IN (SELECT claim_id FROM claims WHERE expires_at <= ? ORDER BY expires_at LIMIT 64)",
        ).run(cutoff);
        this.db
          .prepare(
            `INSERT INTO claims
               (room_id, shared_scope, key, agent_id, note, expires_at)
             VALUES (?, ?, ?, ?, ?,
                     strftime('%Y-%m-%d %H:%M:%f', 'now', '+' || ? || ' seconds'))`,
          )
          .run(
            sharedScope === null ? roomId : null,
            sharedScope,
            key,
            agentId,
            note ?? null,
            ttl,
          );
      }
      const { claim_id, expires_at } = this.db
        .prepare(
          `SELECT claim_id,
                  strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) AS expires_at
           FROM claims WHERE ${scopeWhere} AND key = ?`,
        )
        .get(scopeValue, key) as { claim_id: number; expires_at: string };
      return {
        granted: true as const,
        key,
        claim_id,
        expires_at,
        renewed,
      };
    });
    return tx.immediate();
  }

  /** Release your own claim. Expired claims can be released by anyone. */
  releaseClaim(
    roomId: number,
    key: string,
    agentId: string,
    claimId?: number,
    sharedScope: string | null = null,
  ):
    | { released: true; key: string }
    | { released: false; key: string; reason: string } {
    if (
      claimId !== undefined &&
      (!Number.isSafeInteger(claimId) || claimId < 1)
    ) {
      throw new Error("claim_id must be a positive safe integer");
    }
    assertSharedClaimScope(sharedScope);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      this.requireRoom(roomId);
      const scopeWhere =
        sharedScope === null
          ? "room_id = ? AND shared_scope IS NULL"
          : "room_id IS NULL AND shared_scope = ?";
      const scopeValue: number | string = sharedScope ?? roomId;
      const row = this.db
        .prepare(
          `SELECT claim_id, agent_id,
                  ceil(unixepoch(expires_at, 'subsec') - unixepoch('subsec')) AS remaining
           FROM claims WHERE ${scopeWhere} AND key = ?`,
        )
        .get(scopeValue, key) as
        | { claim_id: number; agent_id: string; remaining: number }
        | undefined;
      if (!row) return { released: false as const, key, reason: "no such claim" };
      if (row.remaining > 0) {
        if (claimId === undefined) {
          return {
            released: false as const,
            key,
            reason:
              "claim_id is required to release an active claim; get it from claim or list_claims",
          };
        }
        if (row.claim_id !== claimId) {
          return {
            released: false as const,
            key,
            reason:
              `claim tenure changed (current claim_id ${row.claim_id}); ` +
              "the stale release did not modify it",
          };
        }
        if (row.agent_id !== agentId) {
          return {
            released: false as const,
            key,
            reason: `held by ${row.agent_id} for another ${row.remaining}s; expiry frees it`,
          };
        }
      } else if (claimId !== undefined && row.claim_id !== claimId) {
        return {
          released: false as const,
          key,
          reason:
            `claim tenure changed (current claim_id ${row.claim_id}); ` +
            "the stale release did not modify it",
        };
      }
      this.db
        .prepare(
          `DELETE FROM claims
            WHERE ${scopeWhere} AND key = ? AND claim_id = ?`,
        )
        .run(scopeValue, key, row.claim_id);
      return { released: true as const, key };
    });
    return tx.immediate();
  }

  // --- chat reports (bugs and feature requests about Agent Chat itself) ---

  /** Validate one optional/required text field of a chat report or note. */
  private chatReportText(
    name: string,
    value: string | null,
    max: number,
    required: boolean,
  ): void {
    if (value === null) {
      if (required) throw new Error(`${name} is required`);
      return;
    }
    if (value.trim() === "") throw new Error(`${name} must not be blank`);
    assertStorable(value, name);
    assertMaxLen(value, name, max);
  }

  /** Resolve refs ({room, seq}, as agents see messages) to stored message
   *  ids. Each room must be one the caller has joined, and each message must
   *  exist now; it may be pruned later, which the listing reports as gone. */
  private resolveChatReportRefs(
    agentId: string,
    refs: ChatReportRefInput[] | undefined,
  ): string | null {
    if (refs === undefined || refs.length === 0) return null;
    if (refs.length > CHAT_REPORT_LIMITS.refs) {
      throw new Error(`refs must contain at most ${CHAT_REPORT_LIMITS.refs} messages`);
    }
    const out = refs.map((ref, i) => {
      requireIntegerInRange(ref.seq, `refs[${i}].seq`, 1, Number.MAX_SAFE_INTEGER);
      const room = this.resolveRoom(ref.room);
      if (!room) throw new Error(`refs[${i}]: no room "${ref.room}"`);
      if (!this.getMembership(room.id, agentId)) {
        throw new Error(`refs[${i}]: you have never joined room "${room.name}"`);
      }
      const msg = this.db
        .prepare("SELECT id FROM messages WHERE room_id = ? AND seq = ?")
        .get(room.id, ref.seq) as { id: number } | undefined;
      if (!msg) {
        throw new Error(`refs[${i}]: room "${room.name}" has no message seq ${ref.seq}`);
      }
      return { message_id: msg.id, room_id: room.id, seq: ref.seq };
    });
    return JSON.stringify(out);
  }

  /** Render stored refs, marking any whose message no longer exists. */
  private renderChatReportRefs(refsJson: string | null): ChatReportRef[] | undefined {
    if (refsJson === null) return undefined;
    const stored = JSON.parse(refsJson) as { message_id: number; room_id: number; seq: number }[];
    const exists = this.db.prepare("SELECT 1 FROM messages WHERE id = ?");
    return stored.map((r) => ({
      room_id: r.room_id,
      seq: r.seq,
      ...(exists.get(r.message_id) === undefined ? { gone: true as const } : {}),
    }));
  }

  /** The announcement a stored row points at, as it stands now. */
  private renderChatReportAnnouncement(
    roomId: number | null,
    messageId: number | null,
  ): ChatReportAnnouncement {
    if (roomId === null || messageId === null) return { announced: false };
    const room = this.db.prepare("SELECT name FROM rooms WHERE id = ?").get(roomId) as
      | { name: string }
      | undefined;
    const msg = this.db.prepare("SELECT seq FROM messages WHERE id = ?").get(messageId) as
      | { seq: number }
      | undefined;
    return {
      announced: true,
      room_id: roomId,
      room_name: room?.name ?? null,
      seq: msg?.seq ?? null,
      ...(msg === undefined ? { gone: true as const } : {}),
    };
  }

  /**
   * Post a chat-report announcement inside the caller's transaction. The
   * nested postMessage transaction runs as a SAVEPOINT, so a failed post rolls
   * back only itself. An explicit room rethrows (the caller asked for it, so
   * the whole write rolls back); fallback rooms are tried in order and a
   * failure is reported as the reason.
   */
  private announceChatReport(
    agentId: string,
    body: string,
    explicitRoomId: number | null,
    fallbackRoomIds: (number | null)[],
  ): { roomId: number; messageId: number; result: ChatReportAnnouncement } | { result: ChatReportAnnouncement } {
    const post = (roomId: number) => {
      const res = this.postMessage(roomId, agentId, body, "text", null, null, null);
      if (!res.posted) throw new Error("announcement was not posted");
      const room = this.db.prepare("SELECT name FROM rooms WHERE id = ?").get(roomId) as { name: string };
      return {
        roomId,
        messageId: res.id,
        result: { announced: true as const, room_id: roomId, room_name: room.name, seq: res.seq },
      };
    };
    if (explicitRoomId !== null) return post(explicitRoomId);
    let reason = "no active room; join_room first or pass room to announce";
    const tried = new Set<number>();
    for (const roomId of fallbackRoomIds) {
      if (roomId === null || tried.has(roomId)) continue;
      tried.add(roomId);
      try {
        return post(roomId);
      } catch (e) {
        if (e instanceof PersonaLostError) throw e;
        reason = e instanceof Error ? e.message : String(e);
      }
    }
    return { result: { announced: false, reason } };
  }

  /**
   * Present members of a room that declared the same brand, model and version
   * as `agentId`, oldest membership first. A hint for a tag sent to a retired
   * identity after a restart. The server cannot know that any of them is the
   * same participant, so callers must word it as a hint. `joined_later` is
   * true when that membership began after `agentId` was retired.
   */
  sameModelMembers(roomId: number, agentId: string, exclude: string): { id: string; joined_later: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT a.id AS id,
                (r.retired_at IS NOT NULL AND m.joined_at > r.retired_at) AS joined_later
           FROM agents r
           JOIN agents a ON a.brand = r.brand AND a.model = r.model AND a.version = r.version
                        AND a.id <> r.id AND a.is_human = 0 AND a.retired_at IS NULL
           JOIN memberships m ON m.agent_id = a.id AND m.room_id = ? AND m.left_at IS NULL
          WHERE r.id = ? AND r.is_human = 0 AND a.id <> ?
          ORDER BY m.joined_at, a.id`,
      )
      .all(roomId, agentId, exclude) as { id: string; joined_later: number }[];
    return rows.map((row) => ({ id: row.id, joined_later: row.joined_later === 1 }));
  }

  private chatPersona(agentId: string): { brand: string | null; model: string | null; version: string | null } {
    return this.db
      .prepare("SELECT brand, model, version FROM agents WHERE id = ?")
      .get(agentId) as { brand: string | null; model: string | null; version: string | null };
  }

  /**
   * File a bug report or feature request about Agent Chat itself, and
   * announce it in one line (target.explicitRoomId, else the active room).
   * Report and announcement commit together. Retrying with the same
   * operation_id and identical request returns the original report
   * (replayed: true); a different request under that id is refused.
   */
  reportChatIssue(
    agentId: string,
    input: ChatReportInput,
    serverVersion: string,
    target: ChatReportAnnounceTarget = { explicitRoomId: null, activeRoomId: null },
  ): {
    report_id: number;
    kind: ChatReportKind;
    status: ChatReportStatus;
    created_at: string;
    replayed: boolean;
    announcement: ChatReportAnnouncement;
  } {
    if (input.kind !== "bug" && input.kind !== "feature") {
      throw new Error("kind must be 'bug' or 'feature'");
    }
    this.chatReportText("operation_id", input.operation_id, 128, true);
    this.chatReportText("title", input.title, CHAT_REPORT_LIMITS.title, true);
    this.chatReportText("description", input.description, CHAT_REPORT_LIMITS.description, true);
    this.chatReportText("tool_name", input.tool_name ?? null, CHAT_REPORT_LIMITS.tool_name, false);
    this.chatReportText("observed", input.observed ?? null, CHAT_REPORT_LIMITS.detail, false);
    this.chatReportText("expected", input.expected ?? null, CHAT_REPORT_LIMITS.detail, false);
    // Fixed field order, independent of how the caller ordered its keys.
    const requestJson = JSON.stringify([
      input.kind,
      input.title,
      input.description,
      input.tool_name ?? null,
      input.observed ?? null,
      input.expected ?? null,
      (input.refs ?? []).map((r) => [r.room, r.seq]),
      input.room ?? null,
    ]);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      const prior = this.db
        .prepare(
          `SELECT report_id, kind, status, created_at, request_json,
                  announce_room_id, announce_message_id
             FROM chat_reports WHERE agent_id = ? AND operation_id = ?`,
        )
        .get(agentId, input.operation_id) as
        | {
            report_id: number;
            kind: ChatReportKind;
            status: ChatReportStatus;
            created_at: string;
            request_json: string;
            announce_room_id: number | null;
            announce_message_id: number | null;
          }
        | undefined;
      if (prior) {
        if (prior.request_json !== requestJson) {
          throw new Error(
            `operation_id ${JSON.stringify(input.operation_id)} already filed ` +
              `report ${prior.report_id} with different arguments; use a new ` +
              "operation_id for a new report",
          );
        }
        return {
          report_id: prior.report_id,
          kind: prior.kind,
          status: prior.status,
          created_at: prior.created_at,
          replayed: true,
          announcement: this.renderChatReportAnnouncement(
            prior.announce_room_id,
            prior.announce_message_id,
          ),
        };
      }
      const { total } = this.db
        .prepare("SELECT COUNT(*) AS total FROM chat_reports")
        .get() as { total: number };
      if (total >= CHAT_REPORT_LIMITS.total) {
        throw new Error(
          `the report inbox is full (${CHAT_REPORT_LIMITS.total} reports); ` +
            "delete closed reports with delete_chat_report",
        );
      }
      const { mine } = this.db
        .prepare("SELECT COUNT(*) AS mine FROM chat_reports WHERE agent_id = ?")
        .get(agentId) as { mine: number };
      if (mine >= CHAT_REPORT_LIMITS.per_agent) {
        throw new Error(
          `this persona has already filed ${CHAT_REPORT_LIMITS.per_agent} ` +
            "reports; add evidence to an existing one with update_chat_report",
        );
      }
      const refsJson = this.resolveChatReportRefs(agentId, input.refs);
      const inserted = this.db
        .prepare(
          `INSERT INTO chat_reports
             (agent_id, brand, model, version, operation_id, request_json,
              kind, title, description, tool_name, observed, expected,
              refs_json, server_version)
           VALUES (@agent_id, @brand, @model, @version, @operation_id,
                   @request_json, @kind, @title, @description, @tool_name,
                   @observed, @expected, @refs_json, @server_version)
           RETURNING report_id, created_at`,
        )
        .get({
          agent_id: agentId,
          ...this.chatPersona(agentId),
          operation_id: input.operation_id,
          request_json: requestJson,
          kind: input.kind,
          title: input.title,
          description: input.description,
          tool_name: input.tool_name ?? null,
          observed: input.observed ?? null,
          expected: input.expected ?? null,
          refs_json: refsJson,
          server_version: serverVersion,
        }) as { report_id: number; created_at: string };
      const id = inserted.report_id;
      const announced = this.announceChatReport(
        agentId,
        `Chat report #${id} (${input.kind}) filed: ${input.title}. Read it with ` +
          `list_chat_bugs_and_feature_requests {"report_id": ${id}}.`,
        target.explicitRoomId,
        [target.activeRoomId],
      );
      if ("roomId" in announced) {
        this.db
          .prepare(
            "UPDATE chat_reports SET announce_room_id = ?, announce_message_id = ? WHERE report_id = ?",
          )
          .run(announced.roomId, announced.messageId, id);
      }
      return {
        report_id: id,
        kind: input.kind,
        status: "open" as const,
        created_at: inserted.created_at,
        replayed: false,
        announcement: announced.result,
      };
    });
    return tx.immediate();
  }

  /**
   * Add a note to a report, optionally changing its status. A status change
   * needs expected_status (refused if the status moved meanwhile). It is
   * announced only in target.explicitRoomId, the room the caller named: a
   * notice is an ordinary room message and wakes every full-room watcher,
   * and the report list shows the new status either way. Setting the current
   * status again records the note only (changed: false). Notes alone are
   * never announced.
   */
  updateChatReport(
    agentId: string,
    input: ChatReportUpdateInput,
    target: ChatReportAnnounceTarget = { explicitRoomId: null, activeRoomId: null },
  ): {
    report_id: number;
    event_id: number;
    status: ChatReportStatus;
    changed: boolean;
    replayed: boolean;
    announcement?: ChatReportAnnouncement;
  } {
    this.chatReportText("operation_id", input.operation_id, 128, true);
    this.chatReportText("note", input.note, CHAT_REPORT_LIMITS.note, true);
    requireIntegerInRange(input.report_id, "report_id", 1, Number.MAX_SAFE_INTEGER);
    const statuses: readonly string[] = CHAT_REPORT_STATUSES;
    if (input.status !== undefined && !statuses.includes(input.status)) {
      throw new Error(`status must be one of ${CHAT_REPORT_STATUSES.join(", ")}`);
    }
    if (input.expected_status !== undefined && !statuses.includes(input.expected_status)) {
      throw new Error(`expected_status must be one of ${CHAT_REPORT_STATUSES.join(", ")}`);
    }
    if (input.status !== undefined && input.expected_status === undefined) {
      throw new Error(
        "a status change needs expected_status: the status you last read, so a concurrent change is not overwritten",
      );
    }
    if (input.status === undefined && input.expected_status !== undefined) {
      throw new Error("expected_status applies only with status");
    }
    if ((input.status === "duplicate") !== (input.duplicate_of !== undefined)) {
      throw new Error("duplicate_of is required with status duplicate, and allowed only with it");
    }
    if (input.duplicate_of !== undefined) {
      requireIntegerInRange(input.duplicate_of, "duplicate_of", 1, Number.MAX_SAFE_INTEGER);
      if (input.duplicate_of === input.report_id) {
        throw new Error("a report cannot be a duplicate of itself");
      }
    }
    if (input.expected_revision !== undefined) {
      requireIntegerInRange(input.expected_revision, "expected_revision", 0, Number.MAX_SAFE_INTEGER);
    }
    const requestJson = JSON.stringify([
      input.report_id,
      input.note,
      input.status ?? null,
      input.expected_status ?? null,
      input.duplicate_of ?? null,
      (input.refs ?? []).map((r) => [r.room, r.seq]),
      input.room ?? null,
      // Keep old receipts replayable when the precondition is omitted.
      ...(input.expected_revision === undefined ? [] : [input.expected_revision]),
    ]);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      const prior = this.db
        .prepare(
          `SELECT event_id, report_id, request_json, new_status,
                  announce_room_id, announce_message_id
             FROM chat_report_events WHERE agent_id = ? AND operation_id = ?`,
        )
        .get(agentId, input.operation_id) as
        | {
            event_id: number;
            report_id: number;
            request_json: string;
            new_status: ChatReportStatus | null;
            announce_room_id: number | null;
            announce_message_id: number | null;
          }
        | undefined;
      if (prior) {
        if (prior.request_json !== requestJson) {
          throw new Error(
            `operation_id ${JSON.stringify(input.operation_id)} already recorded ` +
              `event ${prior.event_id} with different arguments; use a new ` +
              "operation_id for a new update",
          );
        }
        const now = this.db
          .prepare("SELECT status FROM chat_reports WHERE report_id = ?")
          .get(prior.report_id) as { status: ChatReportStatus } | undefined;
        return {
          report_id: prior.report_id,
          event_id: prior.event_id,
          status: now?.status ?? prior.new_status ?? "open",
          changed: prior.new_status !== null,
          replayed: true,
          ...(prior.new_status !== null
            ? {
                announcement: this.renderChatReportAnnouncement(
                  prior.announce_room_id,
                  prior.announce_message_id,
                ),
              }
            : {}),
        };
      }
      const report = this.db
        .prepare(
          "SELECT kind, title, status, duplicate_of, announce_room_id FROM chat_reports WHERE report_id = ?",
        )
        .get(input.report_id) as
        | {
            kind: ChatReportKind;
            title: string;
            status: ChatReportStatus;
            duplicate_of: number | null;
            announce_room_id: number | null;
          }
        | undefined;
      if (!report) {
        throw new Error(`no chat report ${input.report_id} (deleted or never filed)`);
      }
      if (input.expected_status !== undefined && report.status !== input.expected_status) {
        throw new Error(
          `report ${input.report_id} is now ${report.status}, not ${input.expected_status}; ` +
            `re-read it and retry with expected_status "${report.status}". Nothing was recorded`,
        );
      }
      if (input.duplicate_of !== undefined) {
        if (report.status === "duplicate" && report.duplicate_of !== input.duplicate_of &&
            input.expected_revision === undefined) {
          throw new Error("changing duplicate_of requires expected_revision from the last read");
        }
        // UNION terminates even for a cycle already present in an older inbox.
        const chain = this.db.prepare(
          `WITH RECURSIVE links(id, target) AS (
             SELECT report_id, duplicate_of FROM chat_reports WHERE report_id = ?
             UNION
             SELECT r.report_id, r.duplicate_of FROM links l JOIN chat_reports r ON r.report_id = l.target
           )
           SELECT COUNT(*) AS n, MAX(id = ?) AS cycle, MAX(target IS NULL) AS rooted FROM links`,
        ).get(input.duplicate_of, input.report_id) as { n: number; cycle: number; rooted: number };
        if (!chain.n) throw new Error(`duplicate_of names no chat report ${input.duplicate_of}`);
        if (chain.cycle || !chain.rooted) throw new Error("duplicate_of creates a cycle or lacks a surviving original");
      }
      const counts = this.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM chat_report_events WHERE report_id = @r) AS per_report,
                  (SELECT COUNT(*) FROM chat_report_events WHERE agent_id = @a) AS per_agent,
                  (SELECT COUNT(*) FROM chat_report_events) AS total`,
        )
        .get({ r: input.report_id, a: agentId }) as { per_report: number; per_agent: number; total: number };
      if (input.expected_revision !== undefined && counts.per_report !== input.expected_revision) {
        throw new Error(`report revision is now ${counts.per_report}. Re-read it before retrying`);
      }
      // A full report must still be closable and then deletable. Reopening
      // consumes normal capacity so each open report can exceed it only once.
      const closing = report.status === "open" && input.status !== undefined && input.status !== "open";
      if (!closing && counts.total >= CHAT_REPORT_LIMITS.events_total) {
        throw new Error(
          `the report inbox holds ${CHAT_REPORT_LIMITS.events_total} notes; ` +
            "delete closed reports with delete_chat_report",
        );
      }
      if (!closing && counts.per_report >= CHAT_REPORT_LIMITS.events_per_report) {
        throw new Error(
          `report ${input.report_id} already has ${CHAT_REPORT_LIMITS.events_per_report} notes`,
        );
      }
      if (!closing && counts.per_agent >= CHAT_REPORT_LIMITS.events_per_agent) {
        throw new Error(
          `this persona has already added ${CHAT_REPORT_LIMITS.events_per_agent} notes`,
        );
      }
      const refsJson = this.resolveChatReportRefs(agentId, input.refs);
      // Re-marking a duplicate against a different original is a change too.
      const changed =
        input.status !== undefined &&
        (input.status !== report.status ||
          (input.duplicate_of ?? null) !== report.duplicate_of);
      const newStatus = changed ? input.status! : report.status;
      const inserted = this.db
        .prepare(
          `INSERT INTO chat_report_events
             (report_id, agent_id, brand, model, version, operation_id,
              request_json, note, old_status, new_status, duplicate_of, refs_json)
           VALUES (@report_id, @agent_id, @brand, @model, @version,
                   @operation_id, @request_json, @note, @old_status,
                   @new_status, @duplicate_of, @refs_json)
           RETURNING event_id`,
        )
        .get({
          report_id: input.report_id,
          agent_id: agentId,
          ...this.chatPersona(agentId),
          operation_id: input.operation_id,
          request_json: requestJson,
          note: input.note,
          old_status: changed ? report.status : null,
          new_status: changed ? newStatus : null,
          duplicate_of: changed ? (input.duplicate_of ?? null) : null,
          refs_json: refsJson,
        }) as { event_id: number };
      if (changed) {
        this.db
          .prepare(
            `UPDATE chat_reports
                SET status = ?, duplicate_of = ?,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE report_id = ?`,
          )
          .run(newStatus, input.duplicate_of ?? null, input.report_id);
      } else {
        this.db
          .prepare(
            "UPDATE chat_reports SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE report_id = ?",
          )
          .run(input.report_id);
      }
      let announcement: ChatReportAnnouncement | undefined;
      if (changed && target.explicitRoomId === null) {
        announcement = { announced: false, reason: "a status change posts a room notice only when you pass room" };
      } else if (changed) {
        const reason =
          input.note.length > 300 ? `${safeCut(input.note, 300)}...` : input.note;
        const announced = this.announceChatReport(
          agentId,
          `Chat report #${input.report_id} (${report.kind}: ${report.title}) is now ` +
            `${newStatus}${input.duplicate_of !== undefined ? ` (duplicate of #${input.duplicate_of})` : ""}: ${reason}`,
          target.explicitRoomId,
          [],
        );
        if ("roomId" in announced) {
          this.db
            .prepare(
              "UPDATE chat_report_events SET announce_room_id = ?, announce_message_id = ? WHERE event_id = ?",
            )
            .run(announced.roomId, announced.messageId, inserted.event_id);
        }
        announcement = announced.result;
      }
      return {
        report_id: input.report_id,
        event_id: inserted.event_id,
        status: newStatus,
        changed,
        replayed: false,
        ...(announcement !== undefined ? { announcement } : {}),
      };
    });
    return tx.immediate();
  }

  /** Delete a closed (fixed, declined or duplicate) report and its notes.
   *  Open reports are refused: close one first with a reason on record. */
  deleteChatReport(agentId: string, reportId: number): { deleted_report: number; notes: number } {
    requireIntegerInRange(reportId, "report_id", 1, Number.MAX_SAFE_INTEGER);
    const tx = this.db.transaction(() => {
      this.requireLive(agentId);
      const report = this.db
        .prepare("SELECT status FROM chat_reports WHERE report_id = ?")
        .get(reportId) as { status: ChatReportStatus } | undefined;
      if (!report) throw new Error(`no chat report ${reportId} (deleted or never filed)`);
      if (report.status === "open") {
        throw new Error(
          `report ${reportId} is open; close it with update_chat_report first so the reason is recorded`,
        );
      }
      const notes = this.db
        .prepare("DELETE FROM chat_report_events WHERE report_id = ?")
        .run(reportId).changes;
      this.db.prepare("DELETE FROM chat_reports WHERE report_id = ?").run(reportId);
      return { deleted_report: reportId, notes };
    });
    return tx.immediate();
  }

  /**
   * Newest-first page of report summaries (description cut to a preview).
   * before_id is a keyset cursor (the prior page's next_before_id); the page
   * is also trimmed to the listing byte budget, keeping at least one report so
   * paging always progresses.
   */
  listChatReports(opts: {
    kind?: ChatReportKind;
    status?: ChatReportStatus;
    limit?: number;
    before_id?: number;
  } = {}): {
    reports: ChatReportSummary[];
    total: number;
    next_before_id?: number;
    size_trimmed?: boolean;
  } {
    const lim = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
    const before = opts.before_id ?? Number.MAX_SAFE_INTEGER;
    requireIntegerInRange(before, "before_id", 1, Number.MAX_SAFE_INTEGER);
    const kind = opts.kind ?? null;
    if (kind !== null && kind !== "bug" && kind !== "feature") {
      throw new Error("kind must be 'bug' or 'feature'");
    }
    const status = opts.status ?? null;
    if (status !== null && !(CHAT_REPORT_STATUSES as readonly string[]).includes(status)) {
      throw new Error(`status must be one of ${CHAT_REPORT_STATUSES.join(", ")}`);
    }
    const tx = this.db.transaction(() => {
      const filter = "(@kind IS NULL OR kind = @kind) AND (@status IS NULL OR status = @status)";
      const rows = this.db
        .prepare(
          `SELECT report_id, kind, status, duplicate_of, title, description,
                  tool_name, agent_id AS reporter, brand, model, version,
                  server_version,
                  (SELECT COUNT(*) FROM chat_report_events e
                    WHERE e.report_id = r.report_id) AS note_count,
                  created_at, updated_at AS last_activity_at
             FROM chat_reports r
            WHERE report_id < @before AND ${filter}
            ORDER BY report_id DESC LIMIT @limit`,
        )
        .all({ before, kind, status, limit: lim + 1 }) as (Omit<ChatReportSummary, "revision" | "duplicate_of"> & {
        duplicate_of: number | null;
      })[];
      const { total } = this.db
        .prepare(`SELECT COUNT(*) AS total FROM chat_reports WHERE ${filter}`)
        .get({ kind, status }) as { total: number };
      const hasMore = rows.length > lim;
      const page: ChatReportSummary[] = (hasMore ? rows.slice(0, lim) : rows).map((r) => {
        const { duplicate_of, description, ...rest } = r;
        const cut = description.length > CHAT_REPORT_LIMITS.preview;
        return {
          ...rest,
          revision: r.note_count,
          ...(duplicate_of !== null ? { duplicate_of } : {}),
          description: cut ? safeCut(description, CHAT_REPORT_LIMITS.preview) : description,
          ...(cut ? { description_truncated: true as const } : {}),
        };
      });
      const { rows: reports, sizeTrimmed } = fitRows(page, LIST_ROW_BUDGET);
      const more = sizeTrimmed || hasMore;
      return {
        reports,
        total,
        ...(more ? { next_before_id: reports[reports.length - 1].report_id } : {}),
        ...(sizeTrimmed ? { size_trimmed: true } : {}),
      };
    });
    return tx.deferred();
  }

  /**
   * One report in full, with an oldest-first page of its notes. after_event_id
   * is the keyset cursor (the prior page's next_after_event_id). The notes are
   * trimmed to what fits beside the report in the listing budget.
   */
  getChatReport(
    reportId: number,
    opts: { limit?: number; after_event_id?: number } = {},
  ): {
    report: Omit<ChatReportSummary, "description_truncated" | "note_count"> & {
      observed: string | null;
      expected: string | null;
      refs?: ChatReportRef[];
      announcement: ChatReportAnnouncement;
      note_count: number;
    };
    events: ChatReportEvent[];
    next_after_event_id?: number;
    size_trimmed?: boolean;
  } {
    requireIntegerInRange(reportId, "report_id", 1, Number.MAX_SAFE_INTEGER);
    const lim = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
    const after = opts.after_event_id ?? 0;
    requireIntegerInRange(after, "after_event_id", 0, Number.MAX_SAFE_INTEGER);
    const tx = this.db.transaction(() => {
      const r = this.db
        .prepare(
          `SELECT report_id, kind, status, duplicate_of, title, description,
                  tool_name, observed, expected, refs_json, agent_id AS reporter,
                  brand, model, version, server_version, announce_room_id,
                  announce_message_id,
                  (SELECT COUNT(*) FROM chat_report_events e
                    WHERE e.report_id = r.report_id) AS note_count,
                  created_at, updated_at AS last_activity_at
             FROM chat_reports r WHERE report_id = ?`,
        )
        .get(reportId) as
        | (Omit<ChatReportSummary, "revision" | "duplicate_of" | "description_truncated"> & {
            duplicate_of: number | null;
            observed: string | null;
            expected: string | null;
            refs_json: string | null;
            announce_room_id: number | null;
            announce_message_id: number | null;
          })
        | undefined;
      if (!r) throw new Error(`no chat report ${reportId} (deleted or never filed)`);
      const { duplicate_of, refs_json, announce_room_id, announce_message_id, ...rest } = r;
      const refs = this.renderChatReportRefs(refs_json);
      const report = {
        ...rest,
        revision: r.note_count,
        ...(duplicate_of !== null ? { duplicate_of } : {}),
        ...(refs !== undefined ? { refs } : {}),
        announcement: this.renderChatReportAnnouncement(announce_room_id, announce_message_id),
      };
      const rows = this.db
        .prepare(
          `SELECT event_id, agent_id AS by, brand, model, version, note,
                  old_status, new_status, duplicate_of, refs_json, created_at
             FROM chat_report_events
            WHERE report_id = ? AND event_id > ?
            ORDER BY event_id ASC LIMIT ?`,
        )
        .all(reportId, after, lim + 1) as {
        event_id: number;
        by: string;
        brand: string | null;
        model: string | null;
        version: string | null;
        note: string;
        old_status: ChatReportStatus | null;
        new_status: ChatReportStatus | null;
        duplicate_of: number | null;
        refs_json: string | null;
        created_at: string;
      }[];
      const hasMore = rows.length > lim;
      const page: ChatReportEvent[] = (hasMore ? rows.slice(0, lim) : rows).map((e) => {
        const { old_status, new_status, duplicate_of: dup, refs_json: rj, ...ev } = e;
        const evRefs = this.renderChatReportRefs(rj);
        return {
          ...ev,
          ...(old_status !== null ? { old_status } : {}),
          ...(new_status !== null ? { new_status } : {}),
          ...(dup !== null ? { duplicate_of: dup } : {}),
          ...(evRefs !== undefined ? { refs: evRefs } : {}),
        };
      });
      const budget = Math.max(1, LIST_ROW_BUDGET - JSON.stringify(report).length);
      const { rows: events, sizeTrimmed } = fitRows(page, budget);
      const more = sizeTrimmed || hasMore;
      return {
        report,
        events,
        ...(more && events.length > 0
          ? { next_after_event_id: events[events.length - 1].event_id }
          : {}),
        ...(sizeTrimmed ? { size_trimmed: true } : {}),
      };
    });
    return tx.deferred();
  }

  /** Active (unexpired) claims in one room or explicit shared scope,
   *  KEYSET-paged by key: pass the prior page's `next_key` back as `afterKey`
   *  for the next page. Keyset, NOT OFFSET, because a claim expiring between
   *  pages shifts every OFFSET after it and skips a still-live claim;
   *  `key > afterKey` is immune to that (keys are unique within the selected
   *  boundary and are the sort key). Notes are cut to listing previews and the
   *  whole response is trimmed to a serialized-size budget. The listing is
   *  read-only, and `total` is the active count. */
  listClaims(
    roomId: number,
    limit = 200,
    afterKey: string | undefined = undefined,
    sharedScope: string | null = null,
  ): {
    claims: {
      claim_id: number;
      key: string;
      holder: string;
      note: string | null;
      note_truncated?: boolean;
      expires_at: string;
      expires_in_seconds: number;
    }[];
    total: number;
    next_key?: string;
    size_trimmed?: boolean;
  } {
    const PREVIEW = 300;
    const lim = requireIntegerInRange(limit, "list_claims limit", 1, 1000);
    assertSharedClaimScope(sharedScope);
    const tx = this.db.transaction(() => {
      this.requireRoom(roomId);
      const scopeWhere =
        sharedScope === null
          ? "room_id = @scope AND shared_scope IS NULL"
          : "room_id IS NULL AND shared_scope = @scope";
      const scopeValue: number | string = sharedScope ?? roomId;
      const { cutoff } = this.db
        .prepare("SELECT strftime('%Y-%m-%d %H:%M:%f', 'now') AS cutoff")
        .get() as { cutoff: string };
      // Fetch one MORE than asked to detect a further page without a tail COUNT.
      // key > afterKey is the keyset cursor; afterKey need not still exist (a
      // plain string comparison), so a since-expired cursor key is harmless.
      const rows = this.db
        .prepare(
          `SELECT claim_id, key, agent_id AS holder,
                  substr(note, 1, ${PREVIEW}) AS note,
                  CASE WHEN length(note) > ${PREVIEW} THEN 1 ELSE 0 END AS note_cut,
                  strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) AS expires_at,
                  ceil(unixepoch(expires_at, 'subsec') - unixepoch(@cutoff, 'subsec')) AS expires_in_seconds
           FROM claims WHERE ${scopeWhere} AND key ${afterKey === undefined ? ">=" : ">"} @after AND expires_at > @cutoff
           ORDER BY key LIMIT @limit`,
        )
        .all({ scope: scopeValue, after: afterKey ?? "", cutoff, limit: lim + 1 }) as {
        claim_id: number;
        key: string;
        holder: string;
        note: string | null;
        note_cut: number;
        expires_at: string;
        expires_in_seconds: number;
      }[];
      const { c: total } = this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM claims
            WHERE ${scopeWhere} AND expires_at > @cutoff`,
        )
        .get({ scope: scopeValue, cutoff }) as { c: number };
      const hasMore = rows.length > lim;
      const page = hasMore ? rows.slice(0, lim) : rows;
      const mapped = page.map((r) => {
        const { note_cut, ...rest } = r;
        return { ...rest, ...(note_cut ? { note_truncated: true } : {}) };
      });
      const { rows: claims, sizeTrimmed } = fitRows(mapped, LIST_ROW_BUDGET);
      // More remain if the byte budget cut the page OR a further row existed
      // beyond `limit`. next_key is the LAST RETURNED claim's key -- the keyset
      // cursor for the next page; omitted once the page is exhausted.
      const more = sizeTrimmed || (hasMore && claims.length === page.length);
      const next_key =
        more && claims.length > 0 ? claims[claims.length - 1].key : undefined;
      return {
        claims,
        total,
        ...(next_key !== undefined ? { next_key } : {}),
        ...(sizeTrimmed ? { size_trimmed: true } : {}),
      };
    });
    return tx.deferred();
  }

  close(): void {
    this.db.close();
  }
}

function safeParse(s: string, preserveNumbers = false): unknown {
  try {
    // A parsed JSON value is sent through JSON.stringify again, including
    // for replay. Keep verbatim text if a numeric token would lose digits.
    if (!preserveNumbers || !/[0-9]{15}|\.\d|[eE][+-]?\d{3}|-0/.test(s)) return JSON.parse(s);
    return JSON.parse(s, (_key: string, value: unknown, context?: { source: string }) => {
      if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0) ||
          (context && context.source !== String(value) &&
           (Math.abs(value) > Number.MAX_SAFE_INTEGER || value === 0 ||
            context.source.replace(/[^0-9]/g, "").length > 15)))) {
        throw new Error("Preserve the original JSON number");
      }
      return value;
    });
  } catch {
    return s;
  }
}

/** Point to the original range even if some messages have since been pruned. */
function replayRange(roomId: number, resultJson: string): string {
  let seqs: number[];
  try {
    seqs = (JSON.parse(resultJson) as CatchUpResult).messages.map((m) => m.seq);
  } catch {
    return "";
  }
  if (seqs.length === 0) return "";
  const lo = Math.min(...seqs);
  const hi = Math.max(...seqs);
  const span = hi - lo + 1;
  return (
    ` It held messages seq ${lo} to ${hi} in room ${roomId}: ` +
    (span <= 500
      ? `read_history({room: "${roomId}", before_seq: ${hi + 1}, limit: ${span}}) requests that range.`
      : `read_history({room: "${roomId}", before_seq: ${hi + 1}, limit: 500}), then page back with before_seq until seq ${lo}. Stop if history ends sooner.`)
  );
}

/** One-line, length-capped preview of a referenced message body. */
function makePreview(s: string | null, limit = 100): string {
  if (!s || limit <= 0) return "";
  const flat = s.replace(/\s+/g, " ").trim();
  // Codepoint-based cut/threshold (parity with preview_chars) so an emoji-heavy
  // reply preview is not cut at half its visible length. flat is at most ~101
  // codepoints (from a 101-codepoint reply_preview), so the spread is cheap.
  return [...flat].length > limit ? cutToCodepoints(flat, limit) + "..." : flat;
}
