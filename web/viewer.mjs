// Web viewer + human participation for the agent-chat SQLite database.
//
// ESM module (no build step), started by web/server.mjs (the standalone
// command) and by the MCP server itself (the automatic viewer). It opens the
// same file the MCP servers write to and serves one HTML page plus JSON
// endpoints. Importing it does nothing; startViewer() starts it. Reads use a
// query_only handle; participation (join/post/read/leave) uses a separate
// writable handle whose message insert mirrors ChatStore.postMessage's
// IMMEDIATE-transaction seq allocation, so web posts are safe against
// concurrent agent writers. No auth, bound to localhost: human canonical ids
// are self-asserted; LLM identities remain bound to their MCP connections.
//
//   Run:  agent-chat-web (package) or npm run web (source checkout);
//         also started automatically by any running MCP server
//   Port: AGENT_CHAT_VIEWER_PORT  (default 47821)
//   DB:   AGENT_CHAT_DB           (default ~/.agent-chat-mcp/chat.db)

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDbFiles, openDatabase } from "./sqlite-native.mjs";
import { loadConfig, resolveDbPath } from "./config.mjs";
import { issueCode, writeIssue } from "./diagnostics.mjs";
import { nudgeInfoFor, backgroundWatcherFor, runningWatchers } from "./watchers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Port and database path come from web/config.mjs: environment variable,
// then config.json beside the database, then built-in defaults. PORT=0
// (ephemeral) stays meaningful for tests. Throws instead of exiting: the MCP
// server imports this module, and a library must never end its host process.
export { DEFAULT_VIEWER_PORT } from "./config.mjs";
export function viewerPort(env = process.env) {
  try {
    return loadConfig(env).viewerPort;
  } catch (error) {
    writeIssue(resolveDbPath(env), "viewer", "config_failed", { code: issueCode(error) });
    throw error;
  }
}

const DB_PATH = resolveDbPath(process.env);
export const viewerDbPath = DB_PATH;
export { checkDbFiles };
const DATABASE_ID_RE = /^[0-9a-f]{32}$/;

// Open lazily so the server still starts (and says why it is empty) when no
// agent has created the database yet. Opened writable but pinned query_only: a
// read-only OPEN of a WAL database is fragile (it needs the -shm file), whereas
// a writable handle with query_only reads WAL cleanly and still rejects writes.
//
// Raw preflight requires the Agent Chat ownership marker, and /api/context
// requires the current schema's database identity. There is no migration or
// older-schema fallback. Replacing the database is a deployment step, not
// something the running code negotiates.
let db = null;
let dbFile = null;

function currentDbFile() {
  const path = realpathSync(DB_PATH);
  const file = statSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n) {
    throw new Error("database path must be a regular file without hard links");
  }
  const { dev, ino } = file;
  return { path, dev, ino };
}

function requireCurrentDbFile(file) {
  let current;
  try {
    current = currentDbFile();
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
  }
  if (current?.path !== file.path || current.dev !== file.dev || current.ino !== file.ino) {
    throw Object.assign(new Error("The viewer database path changed. Restart the viewer and reload the page."), {
      code: "CHAT_DB_CHANGED",
    });
  }
}

function getDb() {
  if (db) return db;
  if (!existsSync(DB_PATH)) return null;
  const file = currentDbFile();
  checkDbFiles(file);
  const reader = openDatabase(file.path, { fileMustExist: true });
  try {
    requireCurrentDbFile(file);
    reader.pragma("busy_timeout = 5000");
    reader.pragma("query_only = ON");
    dbFile = file;
    db = reader;
    return db;
  } catch (error) {
    reader.close();
    throw error;
  }
}

export function viewerDatabaseKey(id) {
  const file = dbFile ?? currentDbFile();
  if (dbFile) requireCurrentDbFile(file);
  return createHash("sha256").update(`${id}:${file.dev}:${file.ino}`).digest("hex");
}

const staleView = { error: "Viewer database changed. Reload the page.", http: 412 };

function getDatabaseId(d = getDb()) {
  if (!d) return null;
  const row = d
    .prepare("SELECT database_id FROM database_identity WHERE singleton = 1")
    .get();
  if (
    !row ||
    typeof row.database_id !== "string" ||
    !DATABASE_ID_RE.test(row.database_id)
  ) {
    throw new Error("Agent Chat database identity is missing or invalid");
  }
  return row.database_id;
}

// The sidebar's 30-second refresh: it shows name/activity/presence only, so this
// carries NO pinned and only a SHORT description snippet (for the filter box).
// The full pinned/description are fetched by /api/room when a room is opened.
// Dropping the pinned from this list is what keeps 1000 rooms with 10k intros
// from producing a ~24 MB response every refresh. Only the most-recently-active
// ROOMS_MAX are listed. Exact message
// counts are deliberately absent: recounting history for decorative UI text is
// recurring work with no bearing on room selection.
//
// last_activity displays and sorts the latest-seq row. last_seq identifies new
// activity because timestamps collide within a second and seq is room-local.
const ROOM_DESC_SNIPPET = 200;
const ROOMS_MAX = 1000;
function listRooms(exactName = null) {
  const d = getDb();
  if (!d) return null;
  const exact = exactName !== null;
  const statement = d.prepare(
    `SELECT r.id, r.name,
              substr(r.description, 1, ${ROOM_DESC_SNIPPET}) AS description,
              (SELECT COUNT(*) FROM memberships m WHERE m.room_id = r.id AND m.left_at IS NULL) AS members,
              (SELECT created_at FROM messages g WHERE g.room_id = r.id
               ORDER BY seq DESC LIMIT 1) AS last_activity,
              (SELECT MAX(seq) FROM messages g WHERE g.room_id = r.id) AS last_seq
       FROM rooms r ${exact ? "WHERE r.name = ?" : ""}
       ORDER BY last_activity DESC, r.id DESC
       LIMIT ${exact ? 1 : ROOMS_MAX}`,
  );
  const rooms = exact ? statement.all(exactName) : statement.all();
  return { rooms };
}

// Manual supervisor view only. Keep the page small because the browser holds
// the rendered rows, and never poll this query: unlike the room list it must
// aggregate directed unread state across every present membership.
const ATTENTION_PAGE_DEFAULT = 50;
const ATTENTION_PAGE_MAX = 100;
const ATTENTION_ROW_BUDGET = 96_000;
function listPendingAttention(limit, after = null) {
  const d = getDb();
  if (!d) return null;
  // This SELECT deliberately mirrors ChatStore.pendingDirected(). The viewer
  // is a standalone source script and cannot import the TypeScript store or
  // built output. test/web-audit.test.mjs compares both implementations on the
  // same database to catch drift in the covered directedness, ordering,
  // pagination, and present-membership cases.
  const cursorClause = after
    ? `WHERE oldest_unix > @oldest_unix
         OR (oldest_unix = @oldest_unix AND agent_id > @agent_id)
         OR (oldest_unix = @oldest_unix AND agent_id = @agent_id
             AND room_id > @room_id)`
    : "";
  // A few unread memberships are cheaper to seek individually. When
  // several lag, expand each candidate's recipients once per room.
  const expand = d.prepare(
    `SELECT 1 FROM memberships mb WHERE mb.left_at IS NULL
       AND EXISTS (SELECT 1 FROM messages g INDEXED BY idx_messages_directed_candidates
         WHERE g.room_id = mb.room_id AND g.seq > mb.last_read_seq
           AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL))
     LIMIT 1 OFFSET 2`,
  ).get();
  const rows = d
    .prepare(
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
         WHERE mb.left_at IS NULL
           AND g.room_id = mb.room_id AND g.seq > mb.last_read_seq AND g.agent_id != mb.agent_id
           AND (g.mentions IS NOT NULL OR g.reply_to_agent IS NOT NULL)
           AND (g.reply_to_agent = mb.agent_id OR EXISTS (
             SELECT 1 FROM json_each(g.mentions) j WHERE j.value = mb.agent_id
           ))`}
         GROUP BY mb.agent_id, mb.room_id
       )
       SELECT p.*, (SELECT unixepoch(first.created_at) FROM messages first
               WHERE first.room_id = p.room_id AND first.seq = p.oldest_seq) AS oldest_seq_unix
       FROM pending_rows p
       ${cursorClause}
       ORDER BY oldest_unix ASC, agent_id ASC, room_id ASC
       LIMIT @limit`,
    )
    .all({ ...after, limit: limit + 1 });
  const rowLimited = rows.length > limit;
  // Report watcher and nudge coverage independently, as list_agents does.
  const watchers = runningWatchers(DB_PATH);
  const candidates = (rowLimited ? rows.slice(0, limit) : rows).map((row) => ({
    ...row,
    ...nudgeInfoFor(watchers, row.agent_id, row.room_id),
    background_watcher: backgroundWatcherFor(watchers, row.agent_id, row.room_id),
  }));
  const pending = [];
  let used = 2;
  let sizeTrimmed = false;
  for (const row of candidates) {
    const size = JSON.stringify(row).length + (pending.length > 0 ? 1 : 0);
    if (pending.length > 0 && used + size > ATTENTION_ROW_BUDGET) {
      sizeTrimmed = true;
      break;
    }
    pending.push(row);
    used += size;
  }
  const truncated = rowLimited || sizeTrimmed;
  const last = pending[pending.length - 1];
  return {
    pending,
    truncated,
    ...(sizeTrimmed ? { size_trimmed: true } : {}),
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

// Full detail for ONE room: name, description, whole pinned intro, and bounded
// handoff provenance. Fetched when a room is opened; the sidebar list omits
// pinned and handoff data. Returns null when the room does not exist. Deletion
// confirmation uses the lean /api/room-exists probe so it never re-fetches a
// large pinned document.
function getRoomDetail(roomId) {
  const d = getDb();
  if (!d) return null;
  const row = d
    .prepare(
      `SELECT r.id, r.name, r.description, r.pinned,
              r.handoff_seq, r.handoff_source_author, r.handoff_revision,
              r.handoff_updated_by, r.handoff_updated_at,
              CASE WHEN r.handoff_seq IS NOT NULL AND EXISTS (
                SELECT 1 FROM messages g
                 WHERE g.room_id = r.id
                   AND g.seq = r.handoff_seq
                   AND g.agent_id = r.handoff_source_author
              ) THEN 1 ELSE 0 END AS handoff_source_available,
              CASE WHEN source.id IS NOT NULL AND source.retired_at IS NOT NULL
                   THEN 1 ELSE 0 END AS handoff_author_retired,
              CASE WHEN r.handoff_source_author IS NOT NULL AND source.id IS NULL
                   THEN 1 ELSE 0 END AS handoff_author_missing,
              (SELECT COUNT(*) FROM memberships m
               WHERE m.room_id = r.id AND m.left_at IS NULL) AS members,
              (SELECT created_at FROM messages g WHERE g.room_id = r.id
               ORDER BY seq DESC LIMIT 1) AS last_activity,
              (SELECT MAX(seq) FROM messages g WHERE g.room_id = r.id) AS last_seq
       FROM rooms r
       LEFT JOIN agents source ON source.id = r.handoff_source_author
       WHERE r.id = ?`,
    )
    .get(roomId);
  if (!row) return null;
  const {
    handoff_seq,
    handoff_source_author,
    handoff_revision,
    handoff_updated_by,
    handoff_updated_at,
    handoff_source_available,
    handoff_author_retired,
    handoff_author_missing,
    ...room
  } = row;
  return {
    ...room,
    handoff: {
      revision: handoff_revision,
      updated_by: handoff_updated_by,
      updated_at: handoff_updated_at,
      source:
        handoff_seq === null
          ? null
          : {
              room_id: row.id,
              room_name: row.name,
              seq: handoff_seq,
              from: handoff_source_author,
              available: handoff_source_available === 1,
              author_retired: handoff_author_retired === 1,
              author_missing: handoff_author_missing === 1,
            },
    },
  };
}

function roomExists(roomId) {
  const d = getDb();
  if (!d) return null;
  return !!d.prepare("SELECT 1 FROM rooms WHERE id = ?").get(roomId);
}

// Same membership rule as the room counts. Fetch only on request, in join
// order like list_agents. A quiet member need never have posted a message.
function roomMembers(d, roomId, after) {
  const limit = 100;
  const rows = d.prepare(
    `SELECT m.rowid AS cursor, m.agent_id AS "from", a.is_human,
            a.brand, a.model, a.version, substr(m.role, 1, 200) AS role, m.last_seen
       FROM memberships m JOIN agents a ON a.id = m.agent_id
      WHERE m.room_id = ? AND m.left_at IS NULL AND m.rowid > ?
      ORDER BY m.rowid LIMIT ?`,
  ).all(roomId, after, limit + 1);
  const more = rows.length > limit;
  if (more) rows.pop();
  return {
    members: rows.map(({ cursor: _cursor, ...member }) => member),
    next_after: more ? rows.at(-1).cursor : null,
  };
}

// Message columns for the JSON endpoints. Bodies are capped in SQL (substr
// is codepoint-aware, no surrogate splitting): agents can legally post up to
// SQLITE_MAX_LENGTH, and one such message must not balloon a page into
// gigabytes. The full length rides along (body_len: exact UTF-16, the same
// unit as the JS-side shown length) so the client can label the cut.
// reply_to_agent lets the client style replies-to-me without needing the
// parent row loaded.
const MAX_BODY_CHARS = 100_000; // matches the agents' per-page read budget
// Keep this private format constant aligned with src/db.ts. The web/store
// interoperability regression crosses a chunk boundary to catch drift.
const MESSAGE_BODY_CHUNK_CODEPOINTS = 768;

function needsMessageBodyChunks(body) {
  let codepoints = 0;
  for (const _ of body) {
    codepoints++;
    if (codepoints > MESSAGE_BODY_CHUNK_CODEPOINTS) return true;
  }
  return false;
}

function insertMessageBodyChunks(d, messageId, body) {
  const insert = d.prepare(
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

// Direct substr is cheaper for ordinary bodies. For very large values read
// only the prefix chunks, falling back to the original text if incomplete.
const PREVIEW_CHUNKS = Math.ceil(MAX_BODY_CHARS / MESSAGE_BODY_CHUNK_CODEPOINTS);
const MSG_COLS = `g.seq, g.agent_id AS "from",
              a.brand, a.model, a.version, a.is_human,
              COALESCE(CASE WHEN g.body_cp > 1000000 THEN (
                SELECT CASE WHEN SUM(c.body_cp) = ${PREVIEW_CHUNKS * MESSAGE_BODY_CHUNK_CODEPOINTS}
                  THEN substr(group_concat(c.body, '' ORDER BY c.chunk_no), 1, ${MAX_BODY_CHARS}) END
                FROM message_body_chunks c
                WHERE c.message_id = g.id AND c.chunk_no < ${PREVIEW_CHUNKS}
              ) END, substr(g.body, 1, ${MAX_BODY_CHARS})) AS body,
              g.body_len AS body_length, g.body_cp AS body_codepoints,
              g.format, g.priority,
              g.mentions, g.reply_to_seq, g.reply_to_agent, g.supersedes_seq,
              g.created_at AS at,
              (SELECT MAX(s.seq)
                 FROM messages s INDEXED BY idx_messages_supersedes
                WHERE s.room_id = g.room_id AND s.supersedes_seq = g.seq) AS superseded_by`;

// Aggregate SERIALIZED budget per response: the per-row cap alone let a 400-row
// page of legal 100k bodies serialize to ~40 MB, and counting only body.length
// still undercounted control-heavy rows ~6x (20 rows of ~2M body units
// serialized to ~12 MB). Measure the ACTUAL serialized size of each row, after
// its mentions have been parsed and the body-cap flag applied, so the JSON the
// client receives is what is bounded. Collection stops (with at least one row,
// so paging always progresses) once the running total passes this; `trimmed`
// tells the client the page is short for SIZE, not because history ran out.
const PAGE_BODY_BUDGET = 2_000_000;

// Pull rows off a better-sqlite3 iterator, finalizing each (mentions + body
// cap) so its measured size matches the wire, until the serialized budget is
// spent. Measured in UTF-8 BYTES (Buffer.byteLength), the actual wire unit:
// JSON.stringify(x).length counts UTF-16 units, which undercounts multibyte
// (e.g. CJK) content ~3x and let a "2 MB" budget serialize to ~6 MB.
function takeBudgeted(iter) {
  const rows = [];
  let used = 2; // the array's own brackets (ASCII, 2 bytes)
  let trimmed = false;
  for (const r of iter) {
    finalizeRow(r);
    const size = Buffer.byteLength(JSON.stringify(r)) + (rows.length > 0 ? 1 : 0);
    if (rows.length > 0 && used + size > PAGE_BODY_BUDGET) {
      trimmed = true;
      break;
    }
    used += size;
    rows.push(r);
  }
  return { rows, trimmed };
}

// Parse the mentions JSON and apply the body-cap flag for one row. Done BEFORE
// measuring in takeBudgeted so the measured size is the real serialized size.
function finalizeRow(r) {
  r.priority = r.priority === 1;
  if (r.mentions) {
    try {
      r.mentions = JSON.parse(r.mentions);
    } catch {
      r.mentions = null;
    }
  }
  finishBodyCap(r);
}

function listMessages(roomId, afterSeq, beforeSeq, limit) {
  const d = getDb();
  if (!d) return null;
  const src = `messages g LEFT JOIN agents a ON a.id = g.agent_id`;
  let taken;
  if (afterSeq !== null) {
    // Incremental tail: only messages newer than what the client already has.
    taken = takeBudgeted(
      d
        .prepare(
          `SELECT ${MSG_COLS} FROM ${src}
           WHERE g.room_id = ? AND g.seq > ? ORDER BY g.seq ASC LIMIT ?`,
        )
        .iterate(roomId, afterSeq, limit),
    );
  } else if (beforeSeq > 0) {
    // History paging: the `limit` messages just older than what is shown.
    taken = takeBudgeted(
      d
        .prepare(
          `SELECT ${MSG_COLS} FROM ${src}
           WHERE g.room_id = ? AND g.seq < ? ORDER BY g.seq DESC LIMIT ?`,
        )
        .iterate(roomId, beforeSeq, limit),
    );
    taken.rows.reverse();
  } else {
    // Initial load: newest `limit`, returned oldest-first for top-to-bottom reading.
    taken = takeBudgeted(
      d
        .prepare(
          `SELECT ${MSG_COLS} FROM ${src}
           WHERE g.room_id = ? ORDER BY g.seq DESC LIMIT ?`,
        )
        .iterate(roomId, limit),
    );
    taken.rows.reverse();
  }
  // Rows are already finalized (mentions parsed, body-cap flag) inside
  // takeBudgeted so its size measurement matched the wire.
  return taken;
}

// Compare the bounded prefix with the stamped full UTF-16 length. SQLite's
// length(TEXT) would scan the hidden remainder just to decide this flag.
function finishBodyCap(r) {
  if (r.body.length < r.body_length) {
    r.body_truncated = true;
    r.body_page_size = MAX_BODY_CHARS;
  } else {
    delete r.body_length;
    delete r.body_codepoints;
  }
}

// Fixed, one-based pages use the same codepoint boundary as the preview.
// Read just the overlapping chunks in one snapshot, even on the last page.
function messagePage(d, room, seq, page) {
  const start = (page - 1) * MAX_BODY_CHARS;
  const first = Math.floor(start / MESSAGE_BODY_CHUNK_CODEPOINTS);
  const last = Math.floor((start + MAX_BODY_CHARS - 1) / MESSAGE_BODY_CHUNK_CODEPOINTS);
  const chunkStart = first * MESSAGE_BODY_CHUNK_CODEPOINTS;
  return d.prepare(`
    SELECT g.body_cp AS total,
      CASE WHEN g.body_cp <= @start THEN NULL
           WHEN g.body_chunked = 0 THEN g.body
           ELSE (
             SELECT CASE WHEN SUM(c.body_cp) = min(g.body_cp, @chunkEnd) - @chunkStart
               THEN substr(group_concat(c.body, '' ORDER BY c.chunk_no), @position, ${MAX_BODY_CHARS})
             END
             FROM message_body_chunks c
             WHERE c.message_id = g.id AND c.chunk_no BETWEEN @first AND @last
           ) END AS body
    FROM messages g WHERE g.room_id = @room AND g.seq = @seq
  `).get({
    room, seq, start, first, last, chunkStart,
    chunkEnd: (last + 1) * MESSAGE_BODY_CHUNK_CODEPOINTS,
    position: start - chunkStart + 1,
  });
}

// Writable handle for participation endpoints only. Kept separate from the
// query_only read handle so a bug in a read path can never write.
let wdb = null;
function getWriteDb() {
  if (!getDb()) return null; // no database file yet
  // Check on every write, even when both handles were opened before a change.
  // An open viewer must never accept a mutation against a replaced file.
  requireCurrentDbFile(dbFile);
  if (wdb) return wdb;
  checkDbFiles(dbFile);
  // A synchronous busy wait here stalls every HTTP request. Return 503
  // immediately on contention so a later request can retry the mutation.
  const writer = openDatabase(dbFile.path, { fileMustExist: true, timeout: 0 });
  try {
    requireCurrentDbFile(dbFile);
    writer.pragma("foreign_keys = ON");
    wdb = writer;
    return wdb;
  } catch (error) {
    writer.close();
    throw error;
  }
}

/** Why the database is unusable right now (message for a 503). */
function dbUnavailableError() {
  return `No database at ${DB_PATH}. Start an agent-chat MCP server first.`;
}

// Never persist query strings, paths supplied by the caller, headers or bodies.
function viewerFailure(url, status, code) {
  const route = /^\/api\/(context|rooms|room|attention|room-members|room-exists|messages|message-page|me|search|delete-room|join|leave|read|post)$/.exec(url.pathname);
  writeIssue(DB_PATH, "viewer", "request_failed", {
    route: route?.[1] ?? "other", status, code,
  });
}

function unexpectedErrorStatus(error) {
  const code =
    error && typeof error === "object" && typeof error.code === "string"
      ? error.code
      : "";
  return code === "CHAT_DB_CHANGED" || /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code)
    ? 503
    : 500;
}

const NAME_RE = /^[\w][\w.-]{0,199}$/; // sane self-asserted ids, no whitespace

// Human identity grammar, mirrored from the agents CHECK in src/db.ts.
//
// DUPLICATED ON PURPOSE. This file is a standalone ESM script with no build
// step -- that is the whole reason the viewer needs no dist -- so it cannot
// import an unbuilt TypeScript constant. A shared constants layer would exist
// only to carry two literals across that boundary. The database CHECK remains
// the authority; these exist to produce a 400 with a readable reason instead of
// a raw constraint failure.
const MAX_HUMAN_BASE_CHARS = 177;
const HUMAN_BASE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
// Same lowercase canonical shape src/db.ts assertConnectionId requires. No
// version or variant semantics are invented here: the browser generates these
// with crypto.randomUUID().
const OPERATION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reason `v` is not a valid human base name, or "" when it is. NEVER trims or
 *  case-folds: the base is the user's chosen visible name, and normalizing it
 *  here would make two different requests mean the same identity on one path
 *  and different identities on another. */
function badBaseName(v) {
  if (typeof v !== "string") return "base_name must be a string";
  if (v.length < 1 || v.length > MAX_HUMAN_BASE_CHARS) {
    return `base_name must be 1-${MAX_HUMAN_BASE_CHARS} characters`;
  }
  if (!HUMAN_BASE_RE.test(v)) {
    return "base_name must start with A-Z, a-z, a digit or an underscore. Dots and dashes are allowed after that. Remove any spaces. Try sam-lee.";
  }
  // Case-insensitive: 'Human-' must not squat the reserved namespace either.
  if (v.slice(0, 6).toLowerCase() === "human-") {
    return 'base_name must not begin with "human-". Agent Chat adds it for you.';
  }
  return "";
}

/** The agents row for `id` if it is a HUMAN participant, else null. The
 *  is_human test is load-bearing: this API takes the actor from the request
 *  body, so without it a caller could name an LLM persona and post, advance its
 *  durable read marker, or leave its rooms. */
function humanRow(d, id) {
  if (typeof id !== "string" || !NAME_RE.test(id)) return null;
  const row = d
    .prepare(
      "SELECT id, is_human, human_base, human_ordinal FROM agents WHERE id = ?",
    )
    .get(id);
  return row && row.is_human === 1 ? row : null;
}

// Return a human reason if `s` holds text SQLite cannot round-trip (an
// embedded NUL -- substr/length truncate at it -- or a lone surrogate), else
// "". Mirrors the store's assertStorable so a web post is rejected the same way
// an agent's would be.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
function badChar(s) {
  if (s.indexOf("\u0000") !== -1) {
    return "contains a NUL character (U+0000), which cannot be stored safely";
  }
  if (LONE_SURROGATE.test(s)) return "contains a lone surrogate (malformed UTF-16)";
  return "";
}

// Cap in BYTES. Sized so a maximal legal post (MAX_BODY_CHARS UTF-16 units,
// worst case 6 JSON wire bytes per unit for escaped controls, plus the JSON
// envelope) still fits.
// Past the cap, the rest of an oversized body is read and discarded so the
// 413 is sent only after the client has finished sending: answering while it
// was still writing made a busy client see EPIPE instead of the 413. Discarding
// stops at DISCARD_CAP, past which the connection is dropped, so an endless
// body cannot hold the server.
const DISCARD_CAP = 16 * 1024 * 1024;
function readBody(req, cap = 700_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > cap) {
        tooLarge = true;
        chunks.length = 0;
        if (size > cap + DISCARD_CAP) req.destroy();
        return;
      }
      chunks.push(c);
    });
    let ended = false;
    // A dropped connection (DISCARD_CAP, or the client hanging up) never
    // emits "end"; settle anyway so the handler cannot wait forever.
    req.on("close", () => {
      if (!ended) {
        const err = new Error("request body too large or connection closed");
        err.tooLarge = tooLarge;
        reject(err);
      }
    });
    req.on("end", () => {
      ended = true;
      if (tooLarge) {
        const err = new Error("request body too large");
        err.tooLarge = true;
        reject(err);
        return;
      }
      try {
        // Keep Buffer.toString's BOM behavior. TextDecoder's default strips a
        // leading BOM, which would widen the JSON accepted by this endpoint.
        resolve(
          new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(Buffer.concat(chunks)),
        );
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

// A web actor must be a HUMAN participant with a present membership.
//
// The is_human check is load-bearing, not decoration: the web API takes the
// participant name from the request body, so without it anyone could type an
// LLM persona's id and post, mark read, or advance that persona's durable read
// marker over messages it has never seen. Membership alone is not enough,
// because an LLM persona joined through MCP has exactly that. The two
// populations are disjoint (a human id is server-allocated under the reserved
// `human-` prefix, and identify_persona escapes any LLM slug that would land
// there), so "is this row human" is a complete and stable answer.
// Gates /api/post and /api/read, and returns the cursor postMessage needs.
function webMembership(d, roomId, agentId) {
  return d
    .prepare(
      `SELECT m.last_read_seq
         FROM memberships m
         JOIN agents a ON a.id = m.agent_id AND a.is_human = 1
        WHERE m.room_id = ? AND m.agent_id = ? AND m.left_at IS NULL`,
    )
    .get(roomId, agentId);
}

/** Insert-or-revive THIS membership, preserving cursor, role, and original
 *  join time. Shared by fresh allocation and canonical rejoin; deliberately
 *  NOT reached by an allocation replay, which must not reopen anything. */
function upsertMembership(d, roomId, agentId) {
  d.prepare(
    "INSERT OR IGNORE INTO memberships (room_id, agent_id) VALUES (?, ?)",
  ).run(roomId, agentId);
  d.prepare(
    "UPDATE memberships SET left_at = NULL, last_seen = datetime('now') WHERE room_id = ? AND agent_id = ?",
  ).run(roomId, agentId);
  return d
    .prepare(
      "SELECT last_read_seq FROM memberships WHERE room_id = ? AND agent_id = ?",
    )
    .get(roomId, agentId).last_read_seq;
}

/**
 * Join by one of two EXPLICIT forms, in one IMMEDIATE transaction.
 *
 * fresh:     { room, base_name, operation_id }  -> allocate human-<base>-<N>
 * canonical: { room, agent_id }                 -> rejoin an existing human
 *
 * There is no alias or fallback between them: a base name is allocation input,
 * while an agent id names the canonical human who may rejoin.
 *
 * The allocation lookup comes FIRST, before the room check, so a committed
 * allocation whose room was later deleted still replays to the identity it
 * created instead of allocating a second ordinal for one user action. That
 * ordering is the whole point of the table.
 */
function joinRoom(d, expectedKey, roomId, form) {
  const tx = d.transaction(() => {
    if (expectedKey !== viewerDatabaseKey(getDatabaseId(d))) return staleView;
    if (form.kind === "fresh") {
      const existing = d
        .prepare(
          "SELECT room_id, human_base, result_agent_id FROM human_allocations WHERE operation_id = ?",
        )
        .get(form.operationId);
      if (existing) {
        // The operation id is bound to its EXACT payload. Reuse with a
        // different room or base is a second allocation request wearing a
        // retry's clothes, not idempotency.
        if (existing.room_id !== roomId || existing.human_base !== form.baseName) {
          return {
            error:
              "operation_id was already used with a different room or base_name",
          };
        }
        const agent = d
          .prepare(
            "SELECT id, is_human, human_base, human_ordinal FROM agents WHERE id = ?",
          )
          .get(existing.result_agent_id);
        if (!agent || agent.is_human !== 1) {
          // NEVER fall through to allocation. The allocation committed; a
          // missing or non-human result row means the database disagrees with
          // itself, and allocating again would mint a second identity for one
          // user action on top of that.
          return {
            http: 500,
            error:
              "allocation record exists but its human identity is missing or invalid",
          };
        }
        // Report state, change nothing: no insert, no revive, no cursor move.
        const m = d
          .prepare(
            "SELECT last_read_seq, left_at FROM memberships WHERE room_id = ? AND agent_id = ?",
          )
          .get(existing.room_id, agent.id);
        return {
          joined: !!m && m.left_at === null,
          agent_id: agent.id,
          base_name: agent.human_base,
          human_ordinal: agent.human_ordinal,
          room_id: existing.room_id,
          last_read_seq: m ? m.last_read_seq : 0,
        };
      }

      const room = d.prepare("SELECT id FROM rooms WHERE id = ?").get(roomId);
      if (!room) return { error: `no room ${roomId}` };
      // Exact, case-sensitive base match: SQLite compares TEXT with BINARY
      // collation by default, so "Alex" and "alex" are separate namespaces,
      // which is what preserving the user's chosen case requires.
      const { max } = d
        .prepare(
          "SELECT MAX(human_ordinal) AS max FROM agents WHERE is_human = 1 AND human_base = ?",
        )
        .get(form.baseName);
      const ordinal = (max ?? 0) + 1;
      if (!Number.isSafeInteger(ordinal) || ordinal > Number.MAX_SAFE_INTEGER) {
        return { error: `no ordinal remains for base_name "${form.baseName}"` };
      }
      const agentId = `human-${form.baseName}-${ordinal}`;
      if (agentId.length > 200) {
        return { error: "the resulting canonical id would exceed 200 characters" };
      }
      // No collision retry. IMMEDIATE serializes writers and the partial unique
      // index on (human_base, human_ordinal) rejects a duplicate outright, so a
      // retry loop would only paper over a real conflict.
      d.prepare(
        "INSERT INTO agents (id, is_human, human_base, human_ordinal) VALUES (?, 1, ?, ?)",
      ).run(agentId, form.baseName, ordinal);
      const lastRead = upsertMembership(d, roomId, agentId);
      d.prepare(
        "INSERT INTO human_allocations (operation_id, room_id, human_base, result_agent_id) VALUES (?, ?, ?, ?)",
      ).run(form.operationId, roomId, form.baseName, agentId);
      return {
        joined: true,
        agent_id: agentId,
        base_name: form.baseName,
        human_ordinal: ordinal,
        room_id: roomId,
        last_read_seq: lastRead,
      };
    }

    // canonical rejoin
    const room = d.prepare("SELECT id FROM rooms WHERE id = ?").get(roomId);
    if (!room) return { error: `no room ${roomId}` };
    const agent = humanRow(d, form.agentId);
    if (!agent) {
      return {
        error: `"${form.agentId}" is not an existing human participant`,
      };
    }
    // Presence is deliberately NOT required: reviving a left membership is
    // exactly what this form is for.
    const lastRead = upsertMembership(d, roomId, agent.id);
    return {
      joined: true,
      agent_id: agent.id,
      base_name: agent.human_base,
      human_ordinal: agent.human_ordinal,
      room_id: roomId,
      last_read_seq: lastRead,
    };
  });
  return tx.immediate();
}

function postMessage(d, expectedKey, roomId, agentId, body, replyToSeq, mentions, clientMessageId) {
  const mentionsJson =
    mentions && mentions.length > 0 ? JSON.stringify(mentions) : null;
  const bodyChunked = needsMessageBodyChunks(body);
  // Same shape as ChatStore.postMessage: validate membership and the reply
  // target and allocate the next per-room seq inside one IMMEDIATE
  // transaction, so a concurrent agent writer cannot take the same seq, the
  // reply reference cannot dangle against a racing prune, and a concurrent
  // delete_room yields this clean error instead of a raw FK failure.
  const tx = d.transaction(() => {
    if (expectedKey !== viewerDatabaseKey(getDatabaseId(d))) return staleView;
    const member = webMembership(d, roomId, agentId);
    if (!member) {
      return { error: "join the room first (POST /api/join)" };
    }
    // Recover a committed send before checking references that pruning may
    // since have removed. IMMEDIATE serializes the lookup and eventual insert.
    if (clientMessageId !== null) {
      const prior = d.prepare(
        `SELECT seq, (format = 'text' AND priority = 0 AND body = @body
                     AND mentions IS @mentions AND reply_to_seq IS @reply
                     AND supersedes_seq IS NULL) AS same_payload
         FROM messages
         WHERE room_id = @room AND agent_id = @agent
           AND client_message_id = @key`,
      ).get({ body, mentions: mentionsJson, reply: replyToSeq, room: roomId, agent: agentId, key: clientMessageId });
      if (prior) {
        return prior.same_payload === 1
          ? { seq: prior.seq, deduplicated: true }
          : { error: "client_message_id is already attached to a different stored payload in this room" };
      }
    }
    let replyToAgent = null;
    if (replyToSeq !== null) {
      const parent = d
        .prepare("SELECT agent_id FROM messages WHERE room_id = ? AND seq = ?")
        .get(roomId, replyToSeq);
      if (!parent) {
        return {
          error: `reply_to_seq ${replyToSeq} does not exist in this room`,
        };
      }
      replyToAgent = parent.agent_id;
    }
    const from = member.last_read_seq;
    // A backward "latest peer" search becomes quadratic when one unread peer is
    // followed by a growing self tail: every post re-walks that tail. Probe
    // forward instead, stopping at the first peer. If one exists, conservatively
    // normalize no cursor here; catch_up will deliver it and repair own gaps. If
    // none exists, `from` is a safe floor for this participant's cursor. One
    // history probe.
    const unreadPeer = d
      .prepare(
        `SELECT 1 FROM messages
         WHERE room_id = ? AND seq > ? AND agent_id != ?
         ORDER BY seq ASC LIMIT 1`,
      )
      .get(roomId, from, agentId);
    const canNormalize = unreadPeer ? 0 : 1;
    const { next } = d
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE room_id = ?",
      )
      .get(roomId);
    // body_len is the exact UTF-16 length (same stamp ChatStore.postMessage
    // writes). The column is NOT NULL in the current schema, so stamping it is
    // required, not optional.
    const info = d.prepare(
      `INSERT INTO messages (room_id, seq, agent_id, format, body, body_len, body_chunked, mentions, reply_to_seq, reply_to_agent, client_message_id)
       VALUES (?, ?, ?, 'text', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(roomId, next, agentId, body, body.length, bodyChunked ? 1 : 0, mentionsJson, replyToSeq, replyToAgent, clientMessageId);
    if (bodyChunked) {
      insertMessageBodyChunks(d, Number(info.lastInsertRowid), body);
    }
    // Own rows are excluded from unread delivery. Move only cursors at/after the
    // proven safe floor through this row; a lagging peer remains unread.
    d.prepare(
      `UPDATE memberships
       SET last_read_seq = CASE WHEN ? = 1 AND last_read_seq >= ?
              THEN max(last_read_seq, ?) ELSE last_read_seq END,
           last_seen = datetime('now')
       WHERE room_id = ? AND agent_id = ?`,
    ).run(canNormalize, from, next, roomId, agentId);
    return { seq: next };
  });
  return tx.immediate();
}

function markRead(d, expectedKey, roomId, agentId, seq) {
  // One IMMEDIATE transaction (read-then-write), so a concurrent room
  // deletion cannot vanish the membership row between statements.
  const tx = d.transaction(() => {
    if (expectedKey !== viewerDatabaseKey(getDatabaseId(d))) return staleView;
    // Gate on the live WEB session, not bare membership: a read landing after
    // this web session left (a stale tab, an in-flight auto-mark) advanced
    // the monotonic durable marker over messages nobody had seen.
    if (!webMembership(d, roomId, agentId)) {
      return { error: "join the room first (POST /api/join)" };
    }
    // Clamp to the room's latest seq (parity with the MCP server's mark_read):
    // the monotonic max() below makes an unclamped over-large value permanent,
    // wedging the marker above every future message.
    const { latest } = d
      .prepare(
        "SELECT COALESCE(MAX(seq), 0) AS latest FROM messages WHERE room_id = ?",
      )
      .get(roomId);
    const eff = Math.min(seq, latest);
    // Monotonic BY DESIGN for the web viewer, unlike MCP mark_read (which
    // supports deliberate rewind): the browser auto-marks from async
    // completions, so a delayed stale write must never regress the marker.
    d.prepare(
      `UPDATE memberships SET last_read_seq = max(last_read_seq, ?), last_seen = datetime('now')
       WHERE room_id = ? AND agent_id = ?`,
    ).run(eff, roomId, agentId);
    const row = d
      .prepare(
        "SELECT last_read_seq FROM memberships WHERE room_id = ? AND agent_id = ?",
      )
      .get(roomId, agentId);
    return { last_read_seq: row ? row.last_read_seq : eff };
  });
  return tx.immediate();
}

// Full room deletion, mirroring ChatStore.deleteRoom: messages first (so the
// FTS delete-trigger fires), then memberships, wait leases, room-local claims,
// and the room row, in one IMMEDIATE transaction. Explicit shared claims have
// NULL room_id and survive until holder retirement, release, or TTL expiry.
// Unauthenticated by design, exactly like the MCP delete_room tool.
function deleteRoomFull(d, expectedKey, roomId) {
  const tx = d.transaction(() => {
    if (expectedKey !== viewerDatabaseKey(getDatabaseId(d))) return staleView;
    const room = d.prepare("SELECT name FROM rooms WHERE id = ?").get(roomId);
    if (!room) return { error: `no room ${roomId}` };
    const { c: messages } = d
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ?")
      .get(roomId);
    const { c: members } = d
      .prepare("SELECT COUNT(*) AS c FROM memberships WHERE room_id = ?")
      .get(roomId);
    d.prepare("DELETE FROM messages WHERE room_id = ?").run(roomId);
    d.prepare("DELETE FROM memberships WHERE room_id = ?").run(roomId);
    // wait_leases carries a rooms(id) FK. Omitting it made a live or lingering
    // blocking wait turn confirmed web deletion into a rolled-back FOREIGN KEY
    // failure; the store's deleteRoom already clears this table.
    d.prepare("DELETE FROM wait_leases WHERE room_id = ?").run(roomId);
    d.prepare("DELETE FROM claims WHERE room_id = ?").run(roomId);
    d.prepare("DELETE FROM rooms WHERE id = ?").run(roomId);
    return { deleted_room: roomId, name: room.name, messages, members };
  });
  return tx.immediate();
}

// Soft leave, mirroring ChatStore.leaveRoom: the membership row (and its read
// position) survives so rejoining resumes it. No twin reconciliation is needed
// any more -- a human name cannot be shared with an LLM persona, so the only
// participant behind this row is this one.
function leaveRoom(d, expectedKey, roomId, agentId) {
  const tx = d.transaction(() => {
    if (expectedKey !== viewerDatabaseKey(getDatabaseId(d))) return staleView;
    // Identity is required, presence is not. This endpoint was the one
    // ungated write: it updated ANY matching membership, so a crafted local
    // request could soft-leave an LLM persona's room. Idempotent by design --
    // already-left and never-joined both report left:false rather than an
    // error, because a retried leave is a normal browser event.
    if (!humanRow(d, agentId)) {
      return { error: `"${agentId}" is not an existing human participant` };
    }
    const info = d
      .prepare(
        `UPDATE memberships SET left_at = datetime('now'), last_seen = datetime('now')
         WHERE room_id = ? AND agent_id = ? AND left_at IS NULL`,
      )
      .run(roomId, agentId);
    return { left: info.changes > 0, room_id: roomId };
  });
  return tx.immediate();
}

// Mentions are parsed server-side from @tokens so every client gets the same
// semantics; ids are stored as tagged even if that agent never joined,
// matching how agent mentions behave. Trailing dots/dashes are stripped:
// "ask @bob." tags bob, not "bob.".
function parseMentions(body) {
  const out = [];
  // Read the complete token before stripping trailing punctuation. Capping
  // first could turn a long name's internal dot/dash into trailing punctuation
  // and incorrectly tag its 200-character prefix. The body is already bounded.
  for (const m of body.matchAll(/(?<![\p{L}\p{N}\p{M}_.+%@-])@(\w[\w.-]*)/gu)) {
    const id = m[1].replace(/[.-]+$/, "");
    if (!id || id.length > 200 || out.includes(id)) continue;
    out.push(id);
    if (out.length > 100) return null;
  }
  return out;
}

// Full-text search over the room's messages via the FTS index the MCP server
// maintains; best matches first. FTS5 syntax errors surface to the caller.
function searchMessages(roomId, q, limit) {
  const d = getDb();
  if (!d) return null;
  // rank, g.id: total, stable order so a size-trimmed page is deterministic.
  // Fetch one MORE than asked (parity with the MCP search): a page of exactly
  // `limit` matches otherwise carried no "more exist" signal at all -- the
  // trimmed flag only fired on a byte cut.
  const preview = d.prepare(
    `SELECT ${MSG_COLS} FROM messages g LEFT JOIN agents a ON a.id = g.agent_id WHERE g.id = ?`,
  );
  const taken = d.transaction(() => {
    const { lo, hi, span } = d.prepare(
      `SELECT (SELECT id FROM messages WHERE room_id = ? ORDER BY id LIMIT 1) AS lo,
              (SELECT id FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1) AS hi,
              (SELECT MAX(id) FROM messages) - (SELECT MIN(id) FROM messages) AS span`,
    ).safeIntegers().get(roomId, roomId);
    const range = lo !== null && (hi - lo) * 8n < span ? [lo, hi] : [];
    const rank = d.prepare(
      `SELECT g.id FROM messages_fts f CROSS JOIN messages g ON g.id = f.rowid
       WHERE f.body MATCH ? AND g.room_id = ?
       ${range.length ? "AND f.rowid BETWEEN ? AND ?" : ""}
       ORDER BY rank, g.id LIMIT ?`,
    );
    let ids;
    try {
      ids = rank.all(q, roomId, ...range, limit + 1);
    } catch (error) {
      if (error?.code !== "SQLITE_ERROR") throw error;
      rank.get('"agentchatvalidftsprobe"', roomId, ...range, 1);
      return { bad_query: String(error.message || error) };
    }
    function* previews() {
      for (const { id } of ids) yield preview.get(id);
    }
    return takeBudgeted(previews());
  })();
  if (taken.bad_query) return taken;
  if (taken.rows.length > limit) {
    taken.rows.length = limit;
    taken.trimmed = true;
  }
  // Rows already finalized inside takeBudgeted.
  return taken;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}

async function handlePost(url, req, res) {
  // A foreign web page can fire no-preflight POSTs at localhost from the
  // operator's browser; require the request's own EXACT origin (scheme +
  // host + port). Hostname-only checking let any other localhost-bound
  // process's page (a dev server on another port) write here. Requests
  // without an Origin header (curl, scripts) stay allowed: local processes
  // can already write the database file directly, so this is browser-context
  // hygiene, not authentication. The Host header was allowlisted upstream.
  const origin = req.headers.origin;
  if (
    origin &&
    origin.toLowerCase() !== `http://${(req.headers.host || "").toLowerCase()}`
  ) {
    return sendJson(res, 403, { error: "cross-origin writes are not allowed" });
  }
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (e) {
    const tooLarge = !!(e && e.tooLarge);
    res.writeHead(tooLarge ? 413 : 400, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "close",
    });
    // The whole request has been received (readBody drains an oversized body
    // first), so the response cannot race the client's own writes.
    res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    return;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return sendJson(res, 400, { error: "request body must be a JSON object" });
  }
  // Require a real JSON number: Number() coercion accepted true/[1]/"1"
  // (all of which coerce to a usable integer) despite the error text below.
  const roomId =
    typeof payload.room === "number" && Number.isSafeInteger(payload.room)
      ? payload.room
      : NaN;
  if (!Number.isSafeInteger(roomId) || roomId <= 0) {
    return sendJson(res, 400, {
      error: "room must be a positive safe integer id",
    });
  }
  const d = getWriteDb();
  if (!d) {
    viewerFailure(url, 503, "database_unavailable");
    return sendJson(res, 503, { error: dbUnavailableError() });
  }

  if (url.pathname === "/api/delete-room") {
    // No identity required (parity with the MCP delete_room tool), but the
    // same explicit confirm gate: destructive and irreversible.
    if (payload.confirm !== true) {
      return sendJson(res, 400, {
        error:
          "pass confirm:true to permanently delete the room and ALL of its " +
          "messages, memberships, and claims (irreversible)",
      });
    }
    const r = deleteRoomFull(d, req.headers["x-agent-chat-database"], roomId);
    return sendJson(res, r.error ? (r.http ?? 400) : 200, r);
  }

  if (url.pathname === "/api/join") {
    // FORM BY FIELD PRESENCE, not by value. A key present with null or the
    // wrong type fails the form it selected rather than falling through to the
    // other one.
    const has = (k) => Object.prototype.hasOwnProperty.call(payload, k);
    const wantsFresh = has("base_name") || has("operation_id");
    const wantsCanonical = has("agent_id");
    if (wantsFresh && wantsCanonical) {
      return sendJson(res, 400, {
        error:
          "send either { base_name, operation_id } or { agent_id }, not both",
      });
    }
    if (!wantsFresh && !wantsCanonical) {
      return sendJson(res, 400, {
        error:
          "join requires { room, base_name, operation_id } or { room, agent_id }",
      });
    }
    let form;
    if (wantsFresh) {
      if (!has("base_name") || !has("operation_id")) {
        return sendJson(res, 400, {
          error: "a fresh join requires BOTH base_name and operation_id",
        });
      }
      const bad = badBaseName(payload.base_name);
      if (bad) return sendJson(res, 400, { error: bad });
      if (
        typeof payload.operation_id !== "string" ||
        !OPERATION_ID_RE.test(payload.operation_id)
      ) {
        return sendJson(res, 400, {
          error: "operation_id must be a lowercase canonical UUID string",
        });
      }
      form = {
        kind: "fresh",
        baseName: payload.base_name,
        operationId: payload.operation_id,
      };
    } else {
      // No trim and no case-fold: the canonical id is the server's own value
      // and must round-trip exactly as issued.
      if (typeof payload.agent_id !== "string" || !NAME_RE.test(payload.agent_id)) {
        return sendJson(res, 400, {
          error:
            "agent_id must be an existing canonical human id (1-200 chars: letters, digits, underscore, dot or dash)",
        });
      }
      form = { kind: "canonical", agentId: payload.agent_id };
    }
    const r = joinRoom(d, req.headers["x-agent-chat-database"], roomId, form);
    if (r.http === 500) viewerFailure(url, r.http, "invalid_human_allocation");
    return sendJson(res, r.error ? (r.http ?? 400) : 200, r);
  }

  // Every other participation endpoint acts as a CANONICAL id. There is no
  // base-name form here: a base is what a user types, an agent_id is who acts.
  const actor = typeof payload.agent_id === "string" ? payload.agent_id : "";
  if (!NAME_RE.test(actor)) {
    return sendJson(res, 400, {
      error:
        "agent_id must be 1-200 chars: letters, digits, underscore, dot or dash (no spaces)",
    });
  }

  if (url.pathname === "/api/leave") {
    const r = leaveRoom(d, req.headers["x-agent-chat-database"], roomId, actor);
    return sendJson(res, r.error ? (r.http ?? 400) : 200, r);
  }
  if (url.pathname === "/api/read") {
    const seq =
      typeof payload.seq === "number" && Number.isSafeInteger(payload.seq)
        ? payload.seq
        : NaN;
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return sendJson(res, 400, {
        error: "seq must be a non-negative safe integer",
      });
    }
    const r = markRead(d, req.headers["x-agent-chat-database"], roomId, actor, seq);
    return sendJson(res, r.error ? (r.http ?? 400) : 200, r);
  }
  if (url.pathname === "/api/post") {
    const body = typeof payload.body === "string" ? payload.body : "";
    if (!body.trim()) return sendJson(res, 400, { error: "message body is empty" });
    if (body.length > MAX_BODY_CHARS) {
      return sendJson(res, 400, {
        error: `message exceeds ${MAX_BODY_CHARS} chars`,
      });
    }
    // Same well-formedness gate as the MCP store (the web writes SQL directly,
    // so it must enforce this itself): SQLite substr/length stop at a NUL, and
    // a lone surrogate is renormalized, so either would read back corrupt.
    const bad = badChar(body);
    if (bad) return sendJson(res, 400, { error: `message body ${bad}` });
    let replyTo = null;
    if (payload.reply_to_seq !== undefined && payload.reply_to_seq !== null) {
      replyTo =
        typeof payload.reply_to_seq === "number" &&
        Number.isSafeInteger(payload.reply_to_seq)
          ? payload.reply_to_seq
          : NaN;
      if (!Number.isSafeInteger(replyTo) || replyTo <= 0) {
        return sendJson(res, 400, {
          error: "reply_to_seq must be a positive safe integer",
        });
      }
    }
    const clientMessageId = payload.client_message_id === undefined ? null : payload.client_message_id;
    if (
      payload.client_message_id !== undefined && (
        typeof clientMessageId !== "string" || clientMessageId.length < 1 ||
        // oxlint-disable-next-line no-control-regex -- Opaque keys must reject ASCII controls.
        clientMessageId.length > 200 || /[\u0000-\u001f\u007f]/.test(clientMessageId) ||
        badChar(clientMessageId)
      )
    ) {
      return sendJson(res, 400, { error: "client_message_id must be 1-200 well-formed characters without controls" });
    }
    const mentions = parseMentions(body);
    if (!mentions) return sendJson(res, 400, { error: "At most 100 distinct mentions are allowed" });
    const r = postMessage(d, req.headers["x-agent-chat-database"], roomId, actor, body, replyTo, mentions, clientMessageId);
    return sendJson(res, r.error ? (r.http ?? 400) : 200, r);
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("not found");
}

async function handleRequest(req, res) {
  // DNS-rebinding hygiene on EVERY request (reads included): a hostile page
  // whose hostname rebinds to 127.0.0.1 issues requests the browser treats
  // as same-origin, exfiltrating chat content via the GET endpoints. The
  // Host header still carries the page's own hostname through a rebind, so
  // requiring a local one closes that door. Same class as the Origin gate
  // on writes: browser-context hygiene, not authentication.
  const rawHost = (req.headers.host || "").toLowerCase();
  const hostname = rawHost.startsWith("[")
    ? rawHost.slice(0, rawHost.indexOf("]") + 1)
    : rawHost.split(":")[0];
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "[::1]") {
    return sendJson(res, 403, { error: "unrecognized Host header" });
  }
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    res.writeHead(400);
    res.end("bad request");
    return;
  }
  try {
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      return await handlePost(url, req, res);
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      // Read BEFORE writeHead: a read failure after headers are sent would
      // make the catch's second writeHead throw and crash the process.
      const html = readFileSync(join(HERE, "index.html"));
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        // The page carries destructive controls (room deletion); refuse to
        // render inside any frame so a hostile page cannot clickjack them.
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }
    const key = req.headers["x-agent-chat-database"];
    if (key && url.pathname.startsWith("/api/")) {
      const id = getDatabaseId();
      if (!id || key !== viewerDatabaseKey(id)) return sendJson(res, 412, staleView);
    }
    if (url.pathname === "/api/context") {
      const databaseId = getDatabaseId();
      if (databaseId === null) {
        return sendJson(res, 200, {
          database_id: null,
          error: dbUnavailableError(),
        });
      }
      // Bump with checkViewerVersion in index.html for incompatible API changes.
      return sendJson(res, 200, { database_id: databaseId, database_key: viewerDatabaseKey(databaseId), viewer_api: 2 });
    }
    if (url.pathname === "/api/rooms") {
      // The recurring sidebar page stays capped. An explicit exact-name lookup
      // uses rooms.name's unique index and returns at most one displaced room.
      const exact = url.searchParams.get("exact");
      if (
        exact !== null &&
        (exact.length < 1 || exact.length > 200 || exact !== exact.trim() || badChar(exact))
      ) {
        return sendJson(res, 400, {
          error: "exact must be a complete 1-200 character room name",
        });
      }
      const result = listRooms(exact);
      if (result === null)
        return sendJson(res, 200, {
          rooms: [],
          error: dbUnavailableError(),
        });
      return sendJson(res, 200, { rooms: result.rooms });
    }
    if (url.pathname === "/api/attention") {
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? ATTENTION_PAGE_DEFAULT : Number(rawLimit);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > ATTENTION_PAGE_MAX
      ) {
        return sendJson(res, 400, {
          error: `limit must be an integer from 1 to ${ATTENTION_PAGE_MAX}`,
        });
      }
      const rawOldest = url.searchParams.get("after_oldest_unix");
      const rawAgent = url.searchParams.get("after_agent_id");
      const rawRoom = url.searchParams.get("after_room_id");
      const cursorParts = [rawOldest, rawAgent, rawRoom];
      const supplied = cursorParts.filter((part) => part !== null).length;
      if (supplied !== 0 && supplied !== cursorParts.length) {
        return sendJson(res, 400, {
          error: "all after cursor fields must be supplied together",
        });
      }
      let after = null;
      if (supplied === cursorParts.length) {
        const oldestUnix = Number(rawOldest);
        const roomId = Number(rawRoom);
        let cursorAgentHasControl = false;
        if (typeof rawAgent === "string") {
          for (let index = 0; index < rawAgent.length && index <= 200; index++) {
            const code = rawAgent.charCodeAt(index);
            if (code <= 0x1f || code === 0x7f) {
              cursorAgentHasControl = true;
              break;
            }
          }
        }
        if (
          !Number.isSafeInteger(oldestUnix) ||
          oldestUnix < 0 ||
          typeof rawAgent !== "string" ||
          rawAgent.length < 1 ||
          rawAgent.length > 200 ||
          cursorAgentHasControl ||
          !Number.isSafeInteger(roomId) ||
          roomId < 1
        ) {
          return sendJson(res, 400, {
            error: "after cursor is invalid",
          });
        }
        after = {
          oldest_unix: oldestUnix,
          agent_id: rawAgent,
          room_id: roomId,
        };
      }
      const result = listPendingAttention(limit, after);
      if (result === null) {
        return sendJson(res, 200, {
          pending: [],
          error: dbUnavailableError(),
        });
      }
      return sendJson(res, 200, result);
    }
    if (url.pathname === "/api/room") {
      // Full detail for one room (name, description, WHOLE pinned), fetched on
      // open. Recurring deletion checks use /api/room-exists below.
      const roomId = Number(url.searchParams.get("id"));
      if (!Number.isSafeInteger(roomId) || roomId <= 0)
        return sendJson(res, 400, {
          error: "id must be a positive safe integer",
        });
      const d = getDb();
      if (!d) return sendJson(res, 200, { room: null, error: dbUnavailableError() });
      return sendJson(res, 200, { room: getRoomDetail(roomId) });
    }
    if (url.pathname === "/api/room-members") {
      const roomId = Number(url.searchParams.get("room"));
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(roomId) || roomId <= 0 ||
          !Number.isSafeInteger(after) || after < 0) {
        return sendJson(res, 400, { error: "Expected a positive room id and non-negative after cursor" });
      }
      const d = getDb();
      if (!d) {
        viewerFailure(url, 503, "database_unavailable");
        return sendJson(res, 503, { error: dbUnavailableError() });
      }
      const page = d.transaction(() => roomExists(roomId) ? roomMembers(d, roomId, after) : null)();
      return sendJson(res, 200, page ?? { error: "Room no longer exists." });
    }
    if (url.pathname === "/api/room-exists") {
      // Deletion confirmation for an open room displaced from the capped room
      // list. Keep this a one-row existence probe: /api/room may carry a large
      // pinned document and should only be fetched when a room is opened.
      const roomId = Number(url.searchParams.get("id"));
      if (!Number.isSafeInteger(roomId) || roomId <= 0)
        return sendJson(res, 400, {
          error: "id must be a positive safe integer",
        });
      const exists = roomExists(roomId);
      if (exists === null)
        return sendJson(res, 200, { exists: null, error: dbUnavailableError() });
      return sendJson(res, 200, { exists });
    }
    if (url.pathname === "/api/message-page") {
      const room = Number(url.searchParams.get("room"));
      const seq = Number(url.searchParams.get("seq"));
      const page = Number(url.searchParams.get("page"));
      if (![room, seq, page].every(n => Number.isSafeInteger(n) && n > 0) ||
          !Number.isSafeInteger(page * MAX_BODY_CHARS)) {
        return sendJson(res, 400, { error: "room, seq and page must be positive integers in range" });
      }
      const d = getDb();
      if (!d) {
        viewerFailure(url, 503, "database_unavailable");
        return sendJson(res, 503, { error: dbUnavailableError() });
      }
      const row = messagePage(d, room, seq, page);
      if (!row) return sendJson(res, 404, { error: "Message no longer available" });
      if ((page - 1) * MAX_BODY_CHARS >= row.total) {
        return sendJson(res, 400, { error: "Page is beyond the end of the message" });
      }
      if (row.body === null) {
        viewerFailure(url, 500, "incomplete_body_chunks");
        return sendJson(res, 500, { error: "Message page has incomplete body chunks" });
      }
      return sendJson(res, 200, { page, body: row.body });
    }
    if (url.pathname === "/api/messages") {
      const roomId = Number(url.searchParams.get("room"));
      if (!Number.isSafeInteger(roomId) || roomId <= 0)
        return sendJson(res, 400, {
          error: "room must be a positive safe integer",
        });
      const rawAfter = url.searchParams.get("after");
      const after = rawAfter === null ? null : Number(rawAfter);
      const before = Number(url.searchParams.get("before") ?? 0);
      if (
        (after !== null && (!Number.isSafeInteger(after) || after < 0)) ||
        !Number.isSafeInteger(before) ||
        before < 0
      ) {
        return sendJson(res, 400, {
          error: "after/before must be non-negative safe integers",
        });
      }
      // Floor only LIMIT: floats used to reach SQLite and trigger a 500, and
      // limit is a page-size knob rather than a durable sequence identity.
      const limit = Math.max(
        1,
        Math.min(Math.floor(Number(url.searchParams.get("limit"))) || 200, 1000),
      );
      const result = listMessages(roomId, after, before, limit);
      if (result === null)
        return sendJson(res, 200, {
          messages: [],
          error: dbUnavailableError(),
        });
      return sendJson(res, 200, {
        messages: result.rows,
        // Short page because of the SIZE budget, not exhausted history; the
        // client must not conclude "no more messages" from it.
        ...(result.trimmed ? { trimmed: true } : {}),
      });
    }
    if (url.pathname === "/api/me") {
      // Membership state for a (room, agent_id): lets the client learn its read
      // marker after a reload so gap-aware read marking works.
      const roomId = Number(url.searchParams.get("room"));
      const actor = url.searchParams.get("agent_id") || "";
      if (!Number.isSafeInteger(roomId) || roomId <= 0 || !NAME_RE.test(actor))
        return sendJson(res, 400, {
          error: "room (id) and agent_id are required",
        });
      const d = getDb();
      if (!d)
        // Distinguish "no database yet" from a genuine not-joined: a bare
        // joined:false hid the real remedy and made gap logic silently wrong.
        return sendJson(res, 200, { joined: false, error: dbUnavailableError() });
      // Unknown and LLM ids are a 400, NOT joined:false. Answering with a
      // marker for an id this endpoint refuses to act for would leak another
      // participant's read position behind a friendly-looking negative.
      if (!humanRow(d, actor))
        return sendJson(res, 400, {
          error: `"${actor}" is not an existing human participant`,
        });
      const m = d
        .prepare(
          "SELECT last_read_seq, left_at FROM memberships WHERE room_id = ? AND agent_id = ?",
        )
        .get(roomId, actor);
      return sendJson(res, 200, {
        // joined means PRESENT here; a retained left row still reports its
        // marker so the client can resume without reopening the membership.
        joined: !!m && m.left_at === null,
        last_read_seq: m ? m.last_read_seq : 0,
      });
    }
    if (url.pathname === "/api/search") {
      const roomId = Number(url.searchParams.get("room"));
      if (!Number.isSafeInteger(roomId) || roomId <= 0)
        return sendJson(res, 400, {
          error: "room must be a positive safe integer",
        });
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return sendJson(res, 400, { error: "q is required" });
      const limit = Math.max(
        1,
        Math.min(Math.floor(Number(url.searchParams.get("limit"))) || 30, 100),
      );
      const result = searchMessages(roomId, q, limit);
      if (result === null)
        return sendJson(res, 200, {
          matches: [],
          error: dbUnavailableError(),
        });
      if (result.bad_query) {
        return sendJson(res, 400, { error: result.bad_query });
      }
      return sendJson(res, 200, {
        matches: result.rows,
        q,
        ...(result.trimmed ? { trimmed: true } : {}),
      });
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  } catch (err) {
    const status = unexpectedErrorStatus(err);
    viewerFailure(url, status, issueCode(err));
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, status, {
      error: String((err && err.message) || err),
      ...(err?.code === "CHAT_DB_CHANGED" ? { code: err.code } : {}),
    });
  }
}

/**
 * Start the viewer HTTP server on 127.0.0.1. Resolves with the bound port
 * once listening; rejects on any bind error (EADDRINUSE included) instead of
 * crashing, so an embedding process can treat "port taken" as normal.
 * Writes nothing to stdout: the MCP server's stdout carries its protocol.
 * An in-memory database is refused: it is private to the process that opened
 * it, so the viewer would open its own empty one.
 */
export function startViewer({ port = viewerPort(), host = "127.0.0.1", automatic = false } = {}) {
  if (DB_PATH === ":memory:") {
    return Promise.reject(
      new Error(
        "cannot attach to a :memory: database (it is private to the process that opened it)",
      ),
    );
  }
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer(handleRequest);
    server.once("error", rejectStart);
    server.listen(port, host, () => {
      server.off("error", rejectStart);
      // A later runtime error must not crash an embedding process.
      server.on("error", error => writeIssue(DB_PATH, "viewer", "server_failed", { code: issueCode(error) }));
      resolveStart({ server, port: server.address().port, dbPath: DB_PATH });
    });
  }).catch(error => {
    // The MCP checks for a healthy sibling on a busy port before logging.
    if (!automatic) writeIssue(DB_PATH, "viewer", "viewer_failed", { code: issueCode(error) });
    throw error;
  });
}
