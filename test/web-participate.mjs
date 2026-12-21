// Regression tests for the web viewer's participation endpoints:
// join/post/read/leave, mention parsing, reply validation, join gating,
// and interop (an agent's catch_up sees a web-posted message as directed).
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkHuman, mkRoom } from "./persona-helpers.mjs";

import { expect, test } from "vitest";

test("web-participate.mjs", async () => {
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
const check = (n, c, x) => {
  console.log(`${c ? "PASS" : "FAIL"}  ${n}${c ? "" : "  >> " + JSON.stringify(x)}`);
  if (!c) failures++;
};

// The viewer has no DOM dependency in the test package. Keep a focused source
// contract for the historical-window state machine alongside the endpoint
// integration tests: an old jump freezes ordinary polling and only an explicit
// tail action performs a full bounded refresh.
const viewerSource = readFileSync(join(ROOT, "web", "index.html"), "utf8");
// The request handlers live in viewer.mjs; server.mjs is the thin CLI.
const serverSource = readFileSync(join(ROOT, "web", "viewer.mjs"), "utf8");
const viewerSection = (start, end) => {
  const from = viewerSource.indexOf(start);
  const to = viewerSource.indexOf(end, from + start.length);
  return from >= 0 && to > from ? viewerSource.slice(from, to) : "";
};
const compileViewerFunction = (name, source, bindings) =>
  Function(
    ...Object.keys(bindings),
    `"use strict";\n${source}\nreturn ${name};`,
  )(...Object.values(bindings));
const placeholderStyles = viewerSection(".placeholder {", ".placeholder .big {");
check(
  "the text-only empty-room placeholder does not intercept underlying controls",
  /pointer-events:\s*none;/.test(placeholderStyles),
  { section: placeholderStyles.length },
);
check(
  "historical viewer snapshots do not poll through the intervening backlog",
  viewerSource.includes("state.historicalWindow = true;") &&
    viewerSource.includes("if (state.historicalWindow && !initial) return;") &&
    viewerSource.includes('el.jump.textContent = "Viewing history. Return to latest messages";') &&
    /if \(state\.historicalWindow\) \{[\s\S]{0,400}?if \(state\.searchMode\) exitSearch\(false\);\s*state\.historicalWindow = false;[\s\S]{0,300}?loadNew\(true\);/.test(
      viewerSource,
    ),
  null,
);
check(
  "viewer supersession lookups use the dedicated index",
  /SELECT MAX\(s\.seq\)[\s\S]{0,80}?FROM messages s INDEXED BY idx_messages_supersedes[\s\S]{0,120}?s\.supersedes_seq = g\.seq/.test(
    serverSource,
  ),
  null,
);

// Three fallbacks the viewer must NOT carry. Each existed for a state the
// current schema or the supported runtime says cannot occur, and each one hid
// the impossible case instead of showing it. Source contracts because these are
// absences, and an absence is exactly what an endpoint test cannot observe.
check(
  "membership mutations serialize on Web Locks with no same-tab-only fallback",
  /function withMembershipLock\(fn\) \{[\s\S]{0,220}?return navigator\.locks\.request\(MEMBERSHIP_LOCK, fn\);\s*\}/.test(
    viewerSource,
  ) && !viewerSource.includes("membershipChain"),
  null,
);
check(
  "directedness reads the stored reply author only, with no parent-row fallback",
  /function directedAtMe\(m\) \{[\s\S]{0,400}?return m\.reply_to_agent === me;\s*\}/.test(
    viewerSource,
  ),
  null,
);
check(
  "an LLM label is its model, with no brand-or-id substitution",
  /return m\.is_human \? m\.from : m\.model;/.test(viewerSource) &&
    !viewerSource.includes("m.model || m.brand"),
  null,
);
check(
  "viewer scopes state and locks to the database identity",
  [
    'const prefix = "agent-chat.v3." + id + ".";',
    'ROOM_KEY = prefix + "room";',
    'SEEN_KEY = prefix + "seen";',
    'IDENT_KEY = prefix + "identity";',
    'JOINED_KEY = prefix + "joined";',
    'GHOST_KEY = prefix + "ghosts";',
    'MEMBERSHIP_LOCK = prefix + "membership-lock";',
  ].every((line) => viewerSource.includes(line)),
  null,
);

// Narrow source contracts for browser behavior the endpoint tests cannot reach.
{
  check(
    "the activity dot is keyed on seq, never on the second-resolution timestamp",
    viewerSource.includes("const seenSeq = state.seen[room.id];") &&
      viewerSource.includes("!(seenSeq >= room.last_seq)") &&
      !viewerSource.includes("state.seen[room.id] !== room.last_activity") &&
      !viewerSource.includes("state.seen[room.id] !== room.last_seq"),
    null,
  );
  const seenStorageSource = viewerSection(
    "function parseSeen(raw)",
    "// Stable per-agent identity",
  );
  check(
    "activity state is monotonic and isolated per room across browser tabs",
    seenStorageSource.includes("navigator.locks.request(SEEN_LOCK") &&
      seenStorageSource.includes("const seen = loadSeen();") &&
      seenStorageSource.includes("mergeSeen(seen, roomId, seq)") &&
      viewerSource.includes("if (e.key === SEEN_KEY)") &&
      viewerSource.includes("mergeSeen(state.seen, room, seq)") &&
      !viewerSource.includes("state.seen[room.id] = room.last_activity") &&
      !viewerSource.includes("state.seen[cur.id] = cur.last_activity"),
    { section: seenStorageSource.length },
  );
  const noteSeenSource = viewerSection(
    "function noteSeen()",
    "// ---- room deletion",
  );
  const markReadSource = viewerSection(
    "function maybeMarkRead()",
    "function noteSeen()",
  );
  check(
    "noteSeen requires a visible live tail and imports neither the membership nor the durable-marker gap guard",
    noteSeenSource.includes("state.searchMode || state.historicalWindow") &&
      noteSeenSource.includes('document.visibilityState !== "visible"') &&
      noteSeenSource.includes("if (!state.follow || !nearBottom()) return;") &&
      markReadSource.includes("if (!state.follow || !nearBottom()) return;") &&
      !noteSeenSource.includes("joinedHere()") &&
      !/if \(state\.gap\) return;/.test(noteSeenSource) &&
      noteSeenSource.includes("mergeSeen(state.seen, room.id, last)"),
    { section: noteSeenSource.length },
  );
  const loadNewSource = viewerSection(
    "async function loadNew(initial)",
    "async function loadOlder()",
  );
  const framedMarks = (
    loadNewSource.match(
      /requestAnimationFrame\(\(\) => \{\s*if \(!sameView\(room, epoch\)\) return;\s*scrollBottom\(\);\s*noteSeen\(\);\s*maybeMarkRead\(\);\s*\}\);/g,
    ) || []
  ).length;
  check(
    "loadNew keeps both visit-gated frames and retries read marking on a quiet poll",
    framedMarks === 2 &&
      (loadNewSource.match(/maybeMarkRead\(\);/g) || []).length === 3 &&
      /\} else \{\s*\/\/ A failed acknowledgement[\s\S]*?maybeMarkRead\(\);\s*\}/.test(loadNewSource) &&
      !/maybeMarkRead\(\);\s*noteSeen\(\);/.test(loadNewSource),
    { framedMarks },
  );
  const loadOlderSource = viewerSection(
    "async function loadOlder()",
    "// ---- search mode",
  );
  const historyFloorAt = loadOlderSource.indexOf(
    "state.noOlderHistory = true;",
  );
  const olderButtonAt = loadOlderSource.indexOf("updateOlderButton();");
  check(
    "a short untrimmed older page closes the history floor without an empty follow-up request",
    loadOlderSource.includes(
      "if (data.messages.length < pageLimit && !data.trimmed)",
    ) &&
      historyFloorAt >= 0 &&
      olderButtonAt > historyFloorAt,
    { historyFloorAt, olderButtonAt },
  );
  {
    const room = { id: 1 };
    const state = {
      current: room,
      roomEpoch: 1,
      searchMode: false,
      historicalWindow: false,
      msgsLoad: null,
      pendingInitial: false,
      msgs: [{ seq: 1 }],
      noOlderHistory: true,
      marker: 0,
      markerIdent: "viewer",
      gap: false,
      follow: true,
      newCount: 0,
    };
    const el = {
      msgs: { textContent: "" },
      markall: { hidden: true },
      older: { classList: { toggle() {} } },
    };
    const computeGap = compileViewerFunction(
      "computeGap",
      viewerSection("function computeGap()", "function maybeMarkRead()"),
      { state, el, joinedHere: () => true },
    );
    let response = {
      messages: Array.from({ length: 400 }, (_, index) => ({ seq: index + 601 })),
      trimmed: false,
    };
    let requestedAfter;
    const loadNew = compileViewerFunction("loadNew", loadNewSource, {
      state,
      el,
      fetchJson: async (url) => {
        requestedAfter = new URL(url, "http://localhost").searchParams.get("after");
        return response;
      },
      PAGE: 400,
      sameView: (candidate, epoch) =>
        candidate.id === state.current.id && epoch === state.roomEpoch,
      sameRoom: (candidate) => candidate.id === state.current.id,
      appendMsgs: (rows) => state.msgs.push(...rows),
      updateOlderButton() {},
      computeGap,
      showPlaceholder() {},
      hidePlaceholder() {},
      requestAnimationFrame() {},
      scrollBottom() {},
      noteSeen() {},
      maybeMarkRead() {},
      fetchMarker() {},
      identity: () => "viewer",
      noteOk() {},
      noteFail() {},
      nearBottom: () => true,
      updateJump() {},
    });
    await loadNew(true);
    check(
      "a full replacement page discards an exhausted historical-floor proof",
      state.noOlderHistory === false && state.gap === true &&
        state.msgs[0]?.seq === 601,
      {
        noOlderHistory: state.noOlderHistory,
        gap: state.gap,
        first: state.msgs[0]?.seq,
      },
    );

    response = {
      messages: Array.from({ length: 10 }, (_, index) => ({ seq: index + 1 })),
      trimmed: false,
    };
    state.noOlderHistory = false;
    await loadNew(true);
    check(
      "a short untrimmed replacement page still proves the history floor",
      requestedAfter === null && state.noOlderHistory === true && state.gap === false,
      { requestedAfter, noOlderHistory: state.noOlderHistory, gap: state.gap },
    );
    state.msgs = [];
    await loadNew(false);
    check("an incremental poll after an empty page sends a real zero cursor", requestedAfter === "0", requestedAfter);
  }
  const jumpSource = viewerSection(
    "async function jumpToSeq(seq)",
    "function buildMsg(",
  );
  check(
    "jumpToSeq waits on the in-flight load instead of a fixed deadline",
    jumpSource.includes("while (state.msgsLoad) await state.msgsLoad;") &&
      !jumpSource.includes("await sleep(100)") &&
      !viewerSource.includes("const sleep = (ms) =>") &&
      !viewerSource.includes("loadingMsgs"),
    { section: jumpSource.length },
  );
  const guardAt = jumpSource.indexOf("if (data.messages[0]?.seq !== seq) return;");
  const mutateAt = jumpSource.indexOf("state.msgs = data.messages;");
  const freezeAt = jumpSource.indexOf("state.historicalWindow = true;");
  check(
    "jumpToSeq proves the target is present before replacing or freezing the stream",
    guardAt >= 0 && mutateAt > guardAt && freezeAt > guardAt,
    { guardAt, mutateAt, freezeAt },
  );

  const sendMessageSource = viewerSection(
    "async function sendMessage()",
    "function autosize()",
  );
  const makeSendHarness = () => {
    const room = { id: 1 };
    const submittedReply = { seq: 7, label: "first" };
    const state = {
      current: room,
      roomEpoch: 1,
      sending: false,
      drafts: { 1: "First message" },
      draftReplies: {},
      draftRevisions: { 1: 0 },
      pendingSends: {},
      replyTo: submittedReply,
      searchMode: false,
      historicalWindow: false,
      follow: true,
      newCount: 0,
    };
    const el = {
      composeText: { value: "First message", focus() {} },
      send: { disabled: false },
      composeError: { textContent: "" },
    };
    let posted;
    let resolvePost;
    const postFinished = new Promise((resolve) => {
      resolvePost = resolve;
    });
    const loads = [];
    const sendMessage = compileViewerFunction(
      "sendMessage",
      sendMessageSource,
      {
        state,
        el,
        joinedHere: () => true,
        identity: () => "viewer",
        postJson: (_url, body) => {
          posted = body;
          return postFinished;
        },
        sameView: (candidate, epoch) =>
          candidate.id === state.current.id && epoch === state.roomEpoch,
        sameRoom: (candidate) => candidate.id === state.current.id,
        autosize() {},
        clearReply: () => {
          state.replyTo = null;
        },
        exitSearch() {},
        updateJump() {},
        loadNew: (initial) => loads.push(initial),
      },
    );
    return { state, el, sendMessage, resolvePost, loads, posted: () => posted };
  };

  {
    const harness = makeSendHarness();
    const pending = harness.sendMessage();
    harness.el.composeText.value = "Next unsent draft";
    harness.state.drafts[1] = "Next unsent draft";
    harness.state.draftRevisions[1] += 1;
    harness.state.replyTo = { seq: 8, label: "new reply" };
    harness.resolvePost({ seq: 1 });
    await pending;
    check(
      "a successful post preserves text and reply edits made while it was pending",
      harness.posted()?.body === "First message" &&
        harness.posted()?.reply_to_seq === 7 &&
        harness.el.composeText.value === "Next unsent draft" &&
        harness.state.drafts[1] === "Next unsent draft" &&
        harness.state.replyTo?.seq === 8,
      {
        posted: harness.posted(),
        draft: harness.el.composeText.value,
        storedDraft: harness.state.drafts[1],
        reply: harness.state.replyTo,
      },
    );
  }

  {
    const harness = makeSendHarness();
    const pending = harness.sendMessage();
    harness.resolvePost({ seq: 1 });
    await pending;
    check(
      "a successful post still consumes an unchanged submitted draft and reply",
      harness.el.composeText.value === "" &&
        harness.state.drafts[1] === undefined &&
        harness.state.replyTo === null &&
        harness.loads.length === 1,
      {
        draft: harness.el.composeText.value,
        storedDraft: harness.state.drafts[1],
        reply: harness.state.replyTo,
        loads: harness.loads,
      },
    );
  }

  {
    let inputHandler;
    let autosizes = 0;
    const state = { current: { id: 4 }, draftRevisions: {} };
    const el = {
      composeText: {
        addEventListener: (_event, handler) => {
          inputHandler = handler;
        },
      },
    };
    Function(
      "state",
      "el",
      "autosize",
      `"use strict";\n${viewerSection(
        'el.composeText.addEventListener("input"',
        'el.composeText.addEventListener("keydown"',
      )}`,
    )(state, el, () => autosizes++);
    inputHandler();
    check(
      "composer input advances the current room draft revision",
      viewerSource.includes("draftRevisions: {},") &&
        state.draftRevisions[4] === 1 && autosizes === 1,
      { revisions: state.draftRevisions, autosizes },
    );
  }
  const forgetSource = viewerSection(
    "async function forgetDeletedRoom(roomId)",
    "function offerDelete()",
  );
  check(
    "both deletion paths clear the same room-keyed browser state",
    (
      viewerSource.match(/await forgetDeletedRoom\(room\.id\);/g) || []
    ).length === 2 &&
      forgetSource.includes("delete joined[String(roomId)]") &&
      forgetSource.includes("g.room !== roomId") &&
      forgetSource.includes("await forgetSeen(roomId)") &&
      forgetSource.includes("delete state.drafts[roomId]") &&
      forgetSource.includes("delete state.draftReplies[roomId]") &&
      forgetSource.includes("delete state.draftRevisions[roomId]") &&
      forgetSource.includes("localStorage.removeItem(ROOM_KEY)"),
    { section: forgetSource.length },
  );
}
check(
  "viewer persists a pending allocation and sends canonical participation fields",
  viewerSource.includes("pending_allocation") &&
    viewerSource.includes("crypto.randomUUID()") &&
    viewerSource.includes("base_name: pending.base_name") &&
    viewerSource.includes("operation_id: pending.operation_id") &&
    /const agentId = identity\(\);[\s\S]+?agent_id: agentId/.test(
      viewerSection("async function sendMessage()", "function autosize()"),
    ) &&
    !/postJson\("\/api\/(?:join|leave|post|read)",[\s\S]{0,180}?\bname\s*:/.test(
      viewerSource,
    ) &&
    !viewerSource.includes("&name="),
  null,
);
{
  // Both conjuncts are load-bearing: room_id alone consumes a membership-less
  // same-room replay, joined alone lets another room's join seed this marker.
  // Source matching cannot prove that the branch is reachable.
  const joinSource = viewerSection(
    "async function joinCurrent()",
    "async function leaveCurrent()",
  );
  check(
    "a recovered allocation answers the click only when it joined this room",
    /if \(\s*recovered &&\s*recovered\.room_id === room\.id &&\s*recovered\.joined === true\s*\) \{/.test(
      joinSource,
    ) && !/if \(recovered\) \{/.test(joinSource),
    { section: joinSource.length },
  );
}
{
  const removeGhostSource = viewerSection(
    "function removeGhost(",
    "let ghostRetryActive",
  );
  check(
    "ghost removal filters the current ledger before saving",
    removeGhostSource.includes("return saveGhosts(") &&
      removeGhostSource.includes("loadGhosts().filter(") &&
      removeGhostSource.includes(
        "!(g.room === room && g.agent_id === agentId)",
      ),
    { section: removeGhostSource.length },
  );
  const leaveSource = viewerSection(
    "async function leaveCurrent()",
    "async function sendMessage()",
  );
  const ledgerWrite = leaveSource.indexOf("if (!saveGhosts(ghosts))");
  const mapWrite = leaveSource.indexOf("if (!saveJoined(joined))");
  const serverLeave = leaveSource.indexOf('await postJson("/api/leave"');
  const ledgerClear = leaveSource.indexOf(
    "if (!removeGhost(room.id, agentId))",
  );
  check(
    "explicit leave persists a typed ghost and checked local state before the server call",
    leaveSource.includes("explicit_leave: true") &&
      ledgerWrite >= 0 &&
      mapWrite > ledgerWrite &&
      serverLeave > mapWrite &&
      ledgerClear > serverLeave,
    { ledgerWrite, mapWrite, serverLeave, ledgerClear },
  );
  check(
    "leaveCurrent remains wired to the UI",
    viewerSource.includes(
      'el.leaveBtn.addEventListener("click", leaveCurrent)',
    ),
    null,
  );
}
{
  const retrySource = viewerSection(
    "async function retryGhosts()",
    "function loadJoined()",
  );
  const joinSource = viewerSection(
    "async function joinCurrent()",
    "async function leaveCurrent()",
  );
  const storageSource = viewerSection(
    'window.addEventListener("storage"',
    "setInterval(() =>",
  );
  check(
    "ghost recovery distinguishes explicit leave and verifies its map cleanup",
    retrySource.includes("!g.explicit_leave") &&
      retrySource.includes("if (g.explicit_leave)") &&
      retrySource.includes("if (!saveJoined(joined))") &&
      retrySource.includes("!removeGhost(") &&
      retrySource.includes("error?.httpStatus !== 400"),
    null,
  );
  check(
    "same-tab ghost recovery invalidates stale UI after removing its current membership",
    retrySource.includes("currentMembershipChanged = true") &&
      retrySource.includes("state.roomEpoch += 1") &&
      retrySource.includes("clearReply()") &&
      retrySource.includes("renderComposer()"),
    null,
  );
  const rollbackWrite = joinSource.indexOf("existing.explicit_leave = false");
  const serverJoin = joinSource.indexOf('j = await postJson("/api/join"');
  const mapWrite = joinSource.indexOf("saved = saveJoined(joined)");
  const rollbackClear = joinSource.indexOf(
    "removeGhost(room.id, current.agent_id)",
    mapWrite,
  );
  check(
    "canonical rejoin journals rollback before the server and clears it after the map",
    joinSource.includes("explicit_leave: false") &&
      rollbackWrite >= 0 &&
      serverJoin > rollbackWrite &&
      mapWrite > serverJoin &&
      rollbackClear > mapWrite,
    { rollbackWrite, serverJoin, mapWrite, rollbackClear },
  );
  check(
    "a completed cross-tab identity switch promptly retries ghost cleanup",
    /if \(browserIdentity\.pending_allocation\) \{[\s\S]+?\} else \{\s*retryGhosts\(\);\s*\}/.test(
      storageSource,
    ),
    null,
  );
  check(
    "a cross-tab explicit leave promptly retries its durable ghost",
    storageSource.includes(
      "if (e.key === GHOST_KEY) {\n          retryGhosts();\n          return;",
    ),
    null,
  );
  check(
    "visible room polling retries pending allocations before durable membership cleanup",
    viewerSource.includes("setInterval(runRoomTick, ROOMS_MS)") &&
      viewerSection(
        "async function runRoomTick()",
        "setInterval(runRoomTick, ROOMS_MS)",
      ).includes("await recoverPendingAllocation()") &&
      viewerSection(
        "async function runRoomTick()",
        "setInterval(runRoomTick, ROOMS_MS)",
      ).includes("if (loadGhosts().length > 0) retryGhosts()"),
    null,
  );
}
check(
  "viewer keeps the join form compact and labels model information in the member list",
  !viewerSource.includes("no password: human identity is self-asserted") &&
    viewerSource.includes("Models and versions are self-reported"),
  null,
);

const dir = mkdtempSync(join(tmpdir(), "aichat-web-"));
const DB = join(dir, "web.db");
let ghostId;

// Seed: one room, one agent with two messages so seq starts at 3 for the web user.
{
  const s = new ChatStore(DB);
  mkRoom(s, "r", null, null);
  mkAgent(s, "bot");
  ghostId = mkHuman(s, "ghost");
  s.joinRoom(1, "bot", {});
  s.postMessage(1, "bot", "first", "text", null, null, null);
  s.postMessage(1, "bot", "second", "text", null, null, null, {
    priority: true,
  });
  s.close();
}

const child = spawn("node", [join(ROOT, "web", "server.mjs")], {
  env: { ...process.env, AGENT_CHAT_DB: DB, AGENT_CHAT_VIEWER_PORT: "0" },
  stdio: ["ignore", "pipe", "inherit", "ipc"],
});

let port;
try {
  port = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 10_000);
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
  });
} catch (error) {
  child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  throw error;
}
const base = `http://127.0.0.1:${port}`;
check(
  "PORT=0 bound a real ephemeral port (printed URL is usable, not :0)",
  Number.isInteger(port) && port > 0,
  port,
);

let databaseKey;
async function post(path, payload) {
  const r = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey },
    body: JSON.stringify(payload),
  });
  return { status: r.status, data: await r.json() };
}

function rawPost(path, body) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve({
              status: res.statusCode,
              data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function freshJoin(room, baseName, operationId = randomUUID()) {
  return post("/api/join", {
    room,
    base_name: baseName,
    operation_id: operationId,
  });
}

try {
  databaseKey = (await (await fetch(base + "/api/context")).json()).database_key;
  // join
  const alexOperation = randomUUID();
  const j = await freshJoin(1, "alex", alexOperation);
  const alexId = j.data.agent_id;
  check(
    "join allocates the canonical human id",
    j.status === 200 && j.data.joined === true &&
      alexId === "human-alex-1" && j.data.base_name === "alex" &&
      j.data.human_ordinal === 1,
    j,
  );
  const replay = await freshJoin(1, "alex", alexOperation);
  {
    const raw = new Database(DB);
    const counts = {
      agents: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM agents WHERE is_human = 1 AND human_base = 'alex'",
        )
        .get().c,
      allocations: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM human_allocations WHERE operation_id = ?",
        )
        .get(alexOperation).c,
    };
    raw.close();
    check(
      "an exact allocation replay returns one recorded identity without allocating again",
      replay.status === 200 &&
        replay.data.agent_id === alexId &&
        replay.data.human_ordinal === 1 &&
        replay.data.joined === true &&
        counts.agents === 1 &&
        counts.allocations === 1,
      { replay, counts },
    );
  }

  let alternateRoom;
  {
    const s = new ChatStore(DB);
    alternateRoom = mkRoom(s, "allocation-payload-binding", null, null).id;
    s.close();
  }
  const wrongBase = await freshJoin(1, "sam", alexOperation);
  const wrongRoom = await freshJoin(
    alternateRoom,
    "alex",
    alexOperation,
  );
  let payloadBindingCounts;
  {
    const raw = new Database(DB);
    payloadBindingCounts = {
      alex: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM agents WHERE is_human = 1 AND human_base = 'alex'",
        )
        .get().c,
      sam: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM agents WHERE is_human = 1 AND human_base = 'sam'",
        )
        .get().c,
      allocations: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM human_allocations WHERE operation_id = ?",
        )
        .get(alexOperation).c,
    };
    raw.close();
  }
  check(
    "an allocation operation id is bound to its exact room and base",
    wrongBase.status === 400 &&
      wrongRoom.status === 400 &&
      /different room or base_name/.test(wrongBase.data.error) &&
      /different room or base_name/.test(wrongRoom.data.error) &&
      payloadBindingCounts.alex === 1 &&
      payloadBindingCounts.sam === 0 &&
      payloadBindingCounts.allocations === 1,
    { wrongBase, wrongRoom, payloadBindingCounts },
  );

  // Requests that omit the current actor/form identity must fail without
  // mutating a valid joined participant's state.
  let actorlessBefore;
  {
    const raw = new Database(DB);
    actorlessBefore = {
      messages: raw
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = 1")
        .get().c,
      membership: raw
        .prepare(
          "SELECT last_read_seq, left_at FROM memberships WHERE room_id = 1 AND agent_id = ?",
        )
        .get(alexId),
    };
    raw.close();
  }
  const actorless = {
    join: await post("/api/join", { room: 1 }),
    post: await post("/api/post", {
      room: 1,
      body: "actorless write",
    }),
    read: await post("/api/read", { room: 1, seq: 2 }),
    leave: await post("/api/leave", { room: 1 }),
    me: await fetch(`${base}/api/me?room=1`),
  };
  let actorlessAfter;
  {
    const raw = new Database(DB);
    actorlessAfter = {
      messages: raw
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = 1")
        .get().c,
      membership: raw
        .prepare(
          "SELECT last_read_seq, left_at FROM memberships WHERE room_id = 1 AND agent_id = ?",
        )
        .get(alexId),
    };
    raw.close();
  }
  check(
    "actorless participation requests are rejected without mutation",
    actorless.join.status === 400 &&
      actorless.post.status === 400 &&
      actorless.read.status === 400 &&
      actorless.leave.status === 400 &&
      actorless.me.status === 400 &&
      JSON.stringify(actorlessAfter) === JSON.stringify(actorlessBefore),
    {
      statuses: {
        join: actorless.join.status,
        post: actorless.post.status,
        read: actorless.read.status,
        leave: actorless.leave.status,
        me: actorless.me.status,
      },
      actorlessBefore,
      actorlessAfter,
    },
  );

  // An existing human who has not joined this room cannot post into it.
  const ghost = await post("/api/post", {
    room: 1,
    agent_id: ghostId,
    body: "hi",
  });
  check("posting without joining is rejected", ghost.status === 400 && /join the room first/.test(ghost.data.error), ghost);

  // invalid base name rejected
  const bad = await freshJoin(1, "bad name!");
  check("invalid base name rejected", bad.status === 400, bad);

  // post with reply + mention
  const p = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "hello @bot from the web",
    reply_to_seq: 1,
  });
  check("post succeeds with seq 3", p.status === 200 && p.data.seq === 3, p);
  {
    const s = new ChatStore(DB);
    check(
      "web post does not normalize across the two unseen bot messages",
      s.getMembership(1, alexId).last_read_seq === 0,
      s.getMembership(1, alexId),
    );
    s.close();
  }

  // Recurring room metadata omits exact history counts, and displaced-room
  // deletion checks use a one-row existence endpoint.
  const roomsMeta = await (await fetch(`${base}/api/rooms`)).json();
  const roomMeta = await (await fetch(`${base}/api/room?id=1`)).json();
  const roomExists = await (await fetch(`${base}/api/room-exists?id=1`)).json();
  check(
    "room metadata avoids exact message/total recounts",
    !Object.hasOwn(roomsMeta, "total") && !Object.hasOwn(roomMeta.room, "messages") &&
      roomExists.exists === true,
    { roomsMeta, room: roomMeta.room, roomExists },
  );

  // reply to a nonexistent message rejected
  const dangling = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "x",
    reply_to_seq: 999,
  });
  check("dangling reply rejected", dangling.status === 400 && /does not exist/.test(dangling.data.error), dangling);

  // A body with an embedded NUL or a lone surrogate is rejected: the web writes
  // SQL directly, so it must enforce the same round-trip safety the store does
  // (SQLite substr/length truncate at a NUL, silently dropping the tail).
  const nulPost = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "abc" + String.fromCharCode(0) + "def",
  });
  check("web rejects a NUL body (was silent truncation)", nulPost.status === 400 && /NUL/.test(nulPost.data.error), nulPost);
  const lonePost = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "x\ud800y",
  });
  check("web rejects a lone-surrogate body", lonePost.status === 400 && /surrogate/.test(lonePost.data.error), lonePost);

  // the message reads back flagged as human, with parsed mentions and reply ref
  const list = await (await fetch(`${base}/api/messages?room=1`)).json();
  const msg = list.messages.find((m) => m.seq === 3);
  check(
    "message readable with is_human/mentions/reply",
    msg && msg.from === alexId && msg.is_human === 1 &&
      msg.brand === null && msg.model === null &&
      Array.isArray(msg.mentions) && msg.mentions[0] === "bot" && msg.reply_to_seq === 1,
    msg,
  );
  check(
    "web message API exposes MCP priority as a boolean",
    list.messages.find((m) => m.seq === 2)?.priority === true &&
      msg.priority === false,
    list.messages.slice(0, 3),
  );

  // read marker: monotonic
  const r1 = await post("/api/read", { room: 1, agent_id: alexId, seq: 3 });
  const r2 = await post("/api/read", { room: 1, agent_id: alexId, seq: 1 });
  check("read marker advances and is monotonic", r1.data.last_read_seq === 3 && r2.data.last_read_seq === 3, { r1: r1.data, r2: r2.data });

  // interop: the agent's catch_up sees the web post as a directed message
  {
    const s = new ChatStore(DB);
    const got = s.catchUp(1, "bot", 50, undefined, 100000);
    const m = got.messages.find((x) => x.seq === 3);
    check(
      "agent catch_up receives the web post with its mention",
      !!m && m.from === alexId && Array.isArray(m.to) && m.to.includes("bot"),
      got.messages.map((x) => x.seq),
    );
    check("web read marker visible to store layer", s.getMembership(1, alexId).last_read_seq === 3, s.getMembership(1, alexId));
    s.close();
  }

  // leave: gated posting again
  const l = await post("/api/leave", { room: 1, agent_id: alexId });
  const afterLeave = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "still here?",
  });
  check("leave then post is rejected", l.data.left === true && afterLeave.status === 400, { l: l.data, afterLeave });

  const replayAfterLeave = await freshJoin(1, "alex", alexOperation);
  const afterReplay = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "replay must not revive me",
  });
  {
    const raw = new Database(DB);
    const membership = raw
      .prepare(
        "SELECT left_at FROM memberships WHERE room_id = 1 AND agent_id = ?",
      )
      .get(alexId);
    raw.close();
    check(
      "allocation replay reports but does not revive a left membership",
      replayAfterLeave.status === 200 &&
        replayAfterLeave.data.agent_id === alexId &&
        replayAfterLeave.data.joined === false &&
        membership.left_at !== null &&
        afterReplay.status === 400,
      { replayAfterLeave, membership, afterReplay },
    );
  }

  // Canonical rejoin resumes the same membership and identity.
  const rejoin = await post("/api/join", { room: 1, agent_id: alexId });
  const again = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "back",
  });
  check("rejoin revives posting", rejoin.status === 200 && again.status === 200 && again.data.seq === 4, { rejoin: rejoin.data, again: again.data });

  // mention parsing strips trailing punctuation ("@bot." tags bot)
  const punct = await post("/api/post", {
    room: 1,
    agent_id: alexId,
    body: "thanks @bot.",
  }); // seq 5
  const tail = await (await fetch(`${base}/api/messages?room=1&after=4`)).json();
  check(
    "trailing punctuation stripped from mentions",
    Array.isArray(tail.messages[0].mentions) && tail.messages[0].mentions[0] === "bot",
    tail.messages[0],
  );
  {
    const s = new ChatStore(DB);
    check(
      "web own-only posts advance the durable baseline",
      s.getMembership(1, alexId).last_read_seq === punct.data.seq,
      s.getMembership(1, alexId),
    );
    s.close();
  }

  // a JSON `null` body is a 400 validation error, not a 500
  const nul = await fetch(base + "/api/post", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey },
    body: "null",
  });
  check("null JSON payload is a 400", nul.status === 400, nul.status);

  // the read marker clamps to the room's latest seq (monotonic max would
  // otherwise make an oversized value permanent)
  const big = await post("/api/read", {
    room: 1,
    agent_id: alexId,
    seq: 9_999_999,
  });
  check("read marker clamped to latest", big.data.last_read_seq === punct.data.seq, big.data);

  // full-text search: finds the web post, surfaces FTS syntax errors as 400
  const s1 = await (await fetch(`${base}/api/search?room=1&q=${encodeURIComponent("hello web")}`)).json();
  check("search finds the web post", Array.isArray(s1.matches) && s1.matches.some((m) => m.seq === 3), s1);
  const s2 = await fetch(`${base}/api/search?room=1&q=${encodeURIComponent('"unbalanced (')}`);
  check("fts syntax error is a 400", s2.status === 400, s2.status);

  // browser drive-by protection: foreign origins rejected, local allowed,
  // no Origin header (curl/scripts) allowed
  const evil = await fetch(base + "/api/post", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey, Origin: "https://evil.example" },
    body: JSON.stringify({
      room: 1,
      agent_id: alexId,
      body: "csrf attempt",
    }),
  });
  check("foreign-origin write rejected", evil.status === 403, evil.status);
  const localOk = await fetch(base + "/api/post", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey, Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({
      room: 1,
      agent_id: alexId,
      body: "local origin ok",
    }),
  });
  check("local-origin write allowed", localOk.status === 200, localOk.status);

  // /api/me reports membership + marker (gap-aware read marking baseline)
  const me = await (
    await fetch(
      `${base}/api/me?room=1&agent_id=${encodeURIComponent(alexId)}`,
    )
  ).json();
  check("/api/me reports joined with a marker", me.joined === true && me.last_read_seq >= 3, me);
  const me2 = await (
    await fetch(
      `${base}/api/me?room=1&agent_id=${encodeURIComponent(ghostId)}`,
    )
  ).json();
  check("/api/me for a non-member reports not joined", me2.joined === false, me2);

  // supersession annotations surface in the viewer API
  {
    const s = new ChatStore(DB);
    const wrong = s.postMessage(
      1,
      "bot",
      "wrong figure",
      "text",
      null,
      null,
      null,
    ).seq;
    s.postMessage(
      1,
      "bot",
      "corrected figure",
      "text",
      null,
      null,
      wrong,
    );
    s.close();
    const list = await (await fetch(`${base}/api/messages?room=1`)).json();
    const old = list.messages.find((m) => m.seq === wrong);
    const neu = list.messages.find((m) => m.seq === wrong + 1);
    check(
      "viewer API carries superseded_by / supersedes_seq",
      old.superseded_by === wrong + 1 && neu.supersedes_seq === wrong,
      { old: old.superseded_by, neu: neu.supersedes_seq },
    );
    const sres = await (
      await fetch(`${base}/api/search?room=1&q=${encodeURIComponent('"wrong figure"')}`)
    ).json();
    const sm = (sres.matches || []).find((m) => m.seq === wrong);
    check(
      "search results carry supersession fields too",
      !!sm && sm.superseded_by === wrong + 1,
      sm,
    );
  }

  // web replies stamp the denormalized reply author (prune-safe direction)
  {
    const rep = await post("/api/post", {
      room: 1,
      agent_id: alexId,
      body: "web reply",
      reply_to_seq: 1,
    });
    const raw = new Database(DB);
    const row = raw
      .prepare("SELECT reply_to_agent FROM messages WHERE room_id = 1 AND seq = ?")
      .get(rep.data.seq);
    raw.close();
    check("web reply stamps reply_to_agent", row.reply_to_agent === "bot", row);
  }

  // A room deletion removes membership but deliberately retains the browser's
  // allocation answer. Replaying the lost response must recover that exact
  // identity without creating or joining anything.
  {
    const s = new ChatStore(DB);
    const rid = mkRoom(s, "allocation-replay-deleted-room", null, null).id;
    s.close();
    const operationId = randomUUID();
    const allocated = await freshJoin(rid, "recover", operationId);
    const del = await post("/api/delete-room", { room: rid, confirm: true });
    const replayDeleted = await freshJoin(rid, "recover", operationId);
    const raw = new Database(DB);
    const remains = {
      room: raw
        .prepare("SELECT COUNT(*) AS c FROM rooms WHERE id = ?")
        .get(rid).c,
      membership: raw
        .prepare("SELECT COUNT(*) AS c FROM memberships WHERE room_id = ?")
        .get(rid).c,
      allocation: raw
        .prepare(
          "SELECT result_agent_id FROM human_allocations WHERE operation_id = ?",
        )
        .get(operationId),
      agents: raw
        .prepare(
          "SELECT COUNT(*) AS c FROM agents WHERE is_human = 1 AND human_base = 'recover'",
        )
        .get().c,
    };
    raw.close();
    check(
      "allocation replay after room deletion returns the recorded unjoined identity",
      allocated.status === 200 &&
        del.status === 200 &&
        replayDeleted.status === 200 &&
        replayDeleted.data.agent_id === allocated.data.agent_id &&
        replayDeleted.data.joined === false &&
        remains.room === 0 &&
        remains.membership === 0 &&
        remains.allocation.result_agent_id === allocated.data.agent_id &&
        remains.agents === 1,
      { allocated, del, replayDeleted, remains },
    );
  }

  // full room deletion cascades to every related table
  {
    const s = new ChatStore(DB);
    const rid = mkRoom(s, "waiting-doomed", null, null).id;
    mkAgent(s, "waiter");
    s.joinRoom(rid, "waiter", {});
    s.beginWaitLease(rid, "waiter", 300);
    s.close();

    const del = await post("/api/delete-room", { room: rid, confirm: true });
    const raw = new Database(DB);
    const remains = {
      room: raw.prepare("SELECT COUNT(*) AS c FROM rooms WHERE id = ?").get(rid).c,
      leases: raw.prepare("SELECT COUNT(*) AS c FROM wait_leases WHERE room_id = ?").get(rid).c,
    };
    raw.close();
    check(
      "delete-room clears wait leases before deleting the room",
      del.status === 200 && Object.values(remains).every((v) => v === 0),
      { del, remains },
    );
  }

  {
    const s = new ChatStore(DB);
    const rid = mkRoom(s, "doomed", null, null).id;
    mkAgent(s, "ghost");
    s.joinRoom(rid, "ghost", {});
    s.postMessage(rid, "ghost", "to be erased", "text", null, null, null);
    s.claimResource(rid, "file:x", "ghost", 900, null);
    s.close();

    const noConfirm = await post("/api/delete-room", { room: rid, confirm: false });
    check("delete without confirm:true is rejected", noConfirm.status === 400, noConfirm);
    const del = await post("/api/delete-room", { room: rid, confirm: true });
    check(
      "delete-room succeeds with counts",
      del.status === 200 && del.data.messages === 1 && del.data.members === 1 && del.data.name === "doomed",
      del,
    );
    const raw = new Database(DB);
    const remains = {
      room: raw.prepare("SELECT COUNT(*) AS c FROM rooms WHERE id = ?").get(rid).c,
      msgs: raw.prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ?").get(rid).c,
      members: raw.prepare("SELECT COUNT(*) AS c FROM memberships WHERE room_id = ?").get(rid).c,
      leases: raw.prepare("SELECT COUNT(*) AS c FROM wait_leases WHERE room_id = ?").get(rid).c,
      claims: raw.prepare("SELECT COUNT(*) AS c FROM claims WHERE room_id = ?").get(rid).c,
    };
    raw.close();
    check("messages/memberships/leases/claims/room all cascaded", Object.values(remains).every((v) => v === 0), remains);
    const missing = await post("/api/delete-room", { room: rid, confirm: true });
    check("deleting a missing room is a 400", missing.status === 400, missing);
  }

  // input validation hardening (self-review round)
  {
    const floaty = await fetch(base + "/api/messages?room=1&limit=1.5");
    check("float limit is handled, not a 500", floaty.status === 200, floaty.status);
    const coerced = await post("/api/join", {
      room: true,
      base_name: "coerce",
      operation_id: randomUUID(),
    });
    check("room:true is rejected (no Number() coercion)", coerced.status === 400, coerced);
    const unsafeRoom = await post("/api/join", {
      room: Number.MAX_SAFE_INTEGER + 1,
      base_name: "unsafe-room",
      operation_id: randomUUID(),
    });
    check(
      "unsafe integer room ids are rejected instead of rounded",
      unsafeRoom.status === 400 && /safe integer/.test(unsafeRoom.data.error),
      unsafeRoom,
    );
    const unsafeRoomGet = await fetch(
      `${base}/api/room?id=${Number.MAX_SAFE_INTEGER + 1}`,
    );
    check(
      "unsafe integer room ids are rejected on read endpoints too",
      unsafeRoomGet.status === 400,
      unsafeRoomGet.status,
    );
    const unsafeAfter = await fetch(
      `${base}/api/messages?room=1&after=${Number.MAX_SAFE_INTEGER + 1}`,
    );
    check(
      "unsafe integer message cursors are rejected instead of rounded",
      unsafeAfter.status === 400,
      unsafeAfter.status,
    );
    const nullSeq = await post("/api/read", {
      room: 1,
      agent_id: alexId,
      seq: null,
    });
    check("seq:null is rejected", nullSeq.status === 400, nullSeq);
    const unsafeSeq = await post("/api/read", {
      room: 1,
      agent_id: alexId,
      seq: Number.MAX_SAFE_INTEGER + 1,
    });
    check(
      "unsafe integer message seqs are rejected instead of rounded",
      unsafeSeq.status === 400 && /safe integer/.test(unsafeSeq.data.error),
      unsafeSeq,
    );
    const big = await fetch(base + "/api/post", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": databaseKey },
      body: JSON.stringify({
        room: 1,
        agent_id: alexId,
        body: "a".repeat(800_000),
      }),
    });
    const bigBody = await big.json().catch(() => null);
    check(
      "oversized body gets a READABLE 413, not a connection reset",
      big.status === 413 && bigBody && /too large/.test(bigBody.error),
      { status: big.status, body: bigBody },
    );
    const alive = await fetch(base + "/api/rooms");
    check("server alive after the 413", alive.status === 200, alive.status);
    // Host allowlist (DNS-rebinding hygiene) via a raw request: fetch()
    // refuses to override the Host header.
    const evilHost = await new Promise((resolve) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: "/api/rooms", headers: { Host: "evil.example.com" } },
        (r) => resolve(r.statusCode),
      );
      req.on("error", () => resolve(-1));
      req.end();
    });
    check("foreign Host header is rejected on reads", evilHost === 403, evilHost);
    // Body cap: a >100k body arrives cut with an honest flag.
    {
      const s = new ChatStore(DB);
      s.postMessage(
        1,
        "bot",
        "capped " + "y".repeat(150_000),
        "text",
        null,
        null,
        null,
      );
      s.close();
      const r = await fetch(base + "/api/messages?room=1");
      const data = await r.json();
      const m = data.messages.find((x) => x.body.startsWith("capped"));
      check(
        "big bodies are capped per page with truncation metadata",
        m && m.body.length === 100_000 && m.body_truncated === true && m.body_length === 150_007,
        m && { len: m.body.length, flag: m.body_truncated, total: m.body_length },
      );
      const small = data.messages.find((x) => x.seq === 1);
      check("small bodies carry no cap bookkeeping", small && small.body_length === undefined && small.body_truncated === undefined, small);
      const large = new ChatStore(DB);
      try {
        const text = "prefix " + "ab\u{1F600}".repeat(340_000);
        const row = large.postMessage(1, "bot", text, "text", null, null, null);
        const expected = Array.from(text.slice(0, 200_000)).slice(0, 100_000).join("");
        const read = async () => (await (await fetch(base + "/api/messages?room=1&after=" + (row.seq - 1))).json()).messages[0];
        const first = await read();
        check("large preview preserves codepoints and full length", first?.body === expected &&
          first.body_truncated === true && first.body_length === text.length);
        large.db.prepare("DELETE FROM message_body_chunks WHERE message_id = ? AND chunk_no = 1").run(row.id);
        check("missing preview chunk falls back to stored text", (await read())?.body === expected);
      } finally { large.close(); }
    }
    // 201-char mention runs are skipped, not mistagged as their 200-prefix.
    {
      const long = "b".repeat(201);
      await post("/api/post", {
        room: 1,
        agent_id: alexId,
        body: `hi @${long} and @carol.`,
      });
      const r = await fetch(base + "/api/messages?room=1");
      const data = await r.json();
      const m = data.messages[data.messages.length - 1];
      check(
        "201-char mention skipped; trailing-dot mention still tags",
        JSON.stringify(m.mentions) === '["carol"]',
        m.mentions,
      );
    }
  }

  // Humans and LLM personas occupy disjoint namespaces. A human may choose a
  // base matching an LLM id because the web allocates a canonical human prefix
  // plus an ordinal instead of adopting the typed base as an identity.
  {
    const s = new ChatStore(DB);
    const rid = mkRoom(s, "shared-name", null, null).id;
    mkAgent(s, "pat-llm");
    s.close();
    const wj = await freshJoin(rid, "pat-llm");
    const patId = wj.data.agent_id;
    check(
      "a human base matching an LLM id allocates a disjoint canonical id",
      wj.status === 200 && patId === "human-pat-llm-1" &&
        patId !== "pat-llm",
      wj,
    );
    const second = await freshJoin(rid, "pat-llm");
    check(
      "a second human choosing the same base receives the next ordinal",
      second.status === 200 &&
        second.data.agent_id === "human-pat-llm-2" &&
        second.data.human_ordinal === 2,
      second,
    );
    const posted = await post("/api/post", {
      room: rid,
      agent_id: patId,
      body: "hello",
    });
    check("the human can post", posted.status === 200, posted);
    const chunkedBody = ("q" + "\u{1F600}").repeat(700);
    const chunkedPost = await post("/api/post", {
      room: rid,
      agent_id: patId,
      body: chunkedBody,
    });
    const chunkedStore = new ChatStore(DB);
    const chunkedPage =
      chunkedPost.status === 200
        ? chunkedStore.getMessage(rid, chunkedPost.data.seq, 900, 300)
        : null;
    const chunkRows =
      chunkedPost.status === 200
        ? chunkedStore.db
            .prepare(
              `SELECT COUNT(*) AS n FROM message_body_chunks c
               JOIN messages m ON m.id = c.message_id
               WHERE m.room_id = ? AND m.seq = ?`,
            )
            .get(rid, chunkedPost.data.seq).n
        : 0;
    chunkedStore.close();
    check(
      "a chunked web post pages exactly through the store reader",
      chunkedPost.status === 200 &&
        chunkRows === 2 &&
        chunkedPage?.content ===
          Array.from(chunkedBody).slice(900, 1_100).join("") &&
        chunkedPage?.next_offset === 1_100,
      { chunkedPost, chunkRows, chunkedPage },
    );
    const wl = await post("/api/leave", { room: rid, agent_id: patId });
    const s2 = new ChatStore(DB);
    const m = s2.getMembership(rid, patId);
    s2.close();
    check(
      "a human leave marks the membership left",
      wl.status === 200 && wl.data.left === true && m.left_at !== null,
      { wl: wl.data, m },
    );
    // Rejoining resumes the same membership row, not a fresh one.
    const rejoin = await post("/api/join", {
      room: rid,
      agent_id: patId,
    });
    const s3 = new ChatStore(DB);
    const m2 = s3.getMembership(rid, patId);
    s3.close();
    check(
      "a human rejoin resumes the membership and its read position",
      rejoin.status === 200 && m2.left_at === null && m2.last_read_seq === m.last_read_seq,
      { rejoin: rejoin.data, m2 },
    );
  }

  // search: a page of exactly `limit` matches signals more exist (v0.8.3)
  {
    for (let i = 0; i < 4; i++) {
      await post("/api/post", {
        room: 1,
        agent_id: alexId,
        body: "needleword " + i,
      });
    }
    const cut = await (await fetch(`${base}/api/search?room=1&q=needleword&limit=3`)).json();
    check(
      "search limit cut carries the trimmed flag",
      cut.matches.length === 3 && cut.trimmed === true,
      { n: cut.matches.length, trimmed: cut.trimmed },
    );
    const all = await (await fetch(`${base}/api/search?room=1&q=needleword&limit=50`)).json();
    check(
      "a complete search page carries no trimmed flag",
      all.matches.length === 4 && all.trimmed === undefined,
      { n: all.matches.length, trimmed: all.trimmed },
    );
  }

  // Web gating: acting through the web API requires a canonical human identity
  // and a web join. An LLM id is never accepted as that actor, and a human who
  // has left cannot post or advance the durable read marker until it rejoins.
  {
    const s = new ChatStore(DB);
    const rid = mkRoom(s, "gating", null, null).id;
    mkAgent(s, "gate-bot");
    s.joinRoom(rid, "gate-bot", {}); // an LLM persona, joined via MCP
    s.close();
    const meBotResponse = await fetch(
      `${base}/api/me?room=${rid}&agent_id=gate-bot`,
    );
    const meBot = await meBotResponse.json();
    const postBot = await post("/api/post", {
      room: rid,
      agent_id: "gate-bot",
      body: "via web",
    });
    const readBot = await post("/api/read", {
      room: rid,
      agent_id: "gate-bot",
      seq: 1,
    });
    // /api/me answers only for a human web seat. The persona genuinely has a
    // membership from MCP, so a membership-shaped answer would say joined:true
    // and let the client believe it may act. The endpoint must reject it.
    check(
      "/api/me refuses an LLM persona despite its membership",
      meBotResponse.status === 400 &&
        /not an existing human participant/.test(meBot.error),
      meBot,
    );
    check(
      "an LLM persona cannot be web-joined",
      (
        await post("/api/join", {
          room: rid,
          agent_id: "gate-bot",
        })
      ).status === 400,
      meBot,
    );
    check("posting as an LLM persona through the web is refused", postBot.status === 400, postBot);
    check("marking read as an LLM persona through the web is refused", readBot.status === 400, readBot);

    // A human who left cannot act until it rejoins.
    const megJoin = await freshJoin(rid, "meg");
    const megId = megJoin.data.agent_id;
    const s2 = new ChatStore(DB);
    s2.postMessage(rid, "gate-bot", "unseen", "text", null, null, null);
    s2.close();
    await post("/api/leave", { room: rid, agent_id: megId });
    const meMeg = await (
      await fetch(
        `${base}/api/me?room=${rid}&agent_id=${encodeURIComponent(megId)}`,
      )
    ).json();
    const postMeg = await post("/api/post", {
      room: rid,
      agent_id: megId,
      body: "after leave",
    });
    const readMeg = await post("/api/read", {
      room: rid,
      agent_id: megId,
      seq: 99,
    });
    const s3 = new ChatStore(DB);
    const megRow = s3.getMembership(rid, megId);
    s3.close();
    check("a left web session reports not joined", meMeg.joined === false, meMeg);
    check("a left web session cannot post", postMeg.status === 400, postMeg);
    check(
      "a left web session cannot advance the durable marker",
      readMeg.status === 400 && megRow.last_read_seq === 0,
      { status: readMeg.status, marker: megRow.last_read_seq },
    );
  }

  // The decoder must distinguish malformed bytes from a literal replacement
  // character, and must preserve the pre-existing rejection of a leading BOM.
  {
    const raw = new Database(DB);
    const before = raw
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = 1")
      .get().c;
    raw.close();

    const prefix = Buffer.from(
      `{"room":1,"agent_id":${JSON.stringify(alexId)},"body":"bad `,
    );
    const suffix = Buffer.from('"}');
    const malformed = await rawPost(
      "/api/post",
      Buffer.concat([prefix, Buffer.from([0xc3, 0x28]), suffix]),
    );
    const bom = await rawPost(
      "/api/post",
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          JSON.stringify({
            room: 1,
            agent_id: alexId,
            body: "BOM must remain rejected",
          }),
        ),
      ]),
    );
    const replacementBody = "valid replacement \ufffd";
    const replacement = await rawPost(
      "/api/post",
      Buffer.from(
        JSON.stringify({
          room: 1,
          agent_id: alexId,
          body: replacementBody,
        }),
      ),
    );

    const afterDb = new Database(DB);
    const after = afterDb
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = 1")
      .get().c;
    const stored = afterDb
      .prepare(
        "SELECT COUNT(*) AS c FROM messages WHERE room_id = 1 AND agent_id = ? AND body = ?",
      )
      .get(alexId, replacementBody).c;
    afterDb.close();
    const alive = await fetch(base + "/api/rooms");

    check(
      "malformed UTF-8 and a leading BOM are rejected without storing messages",
      malformed.status === 400 &&
        bom.status === 400 &&
        replacement.status === 200 &&
        after === before + 1,
      { malformed, bom, replacement, before, after },
    );
    check(
      "valid UTF-8 U+FFFD is stored exactly and the server remains alive",
      stored === 1 && alive.status === 200,
      { stored, alive: alive.status },
    );
  }

  {
    // The room list must carry an activity identity that two messages inside
    // ONE SECOND cannot collide on. created_at is second-resolution, so a
    // client keying "have I seen this room" on it loses the second message --
    // permanently, if the room then goes quiet, since the value never changes
    // again. The timestamps are pinned rather than raced: leaving it to the
    // wall clock would make the ambiguity this test exists to demonstrate
    // depend on which second the suite happened to run in.
    const SAME_SECOND = "2026-01-01 00:00:00";
    const roomId = 1;
    // Written through a direct handle rather than ChatStore: this needs two
    // rows with a CHOSEN created_at, and the store stamps its own. A direct
    // SQL writer is a supported writer here (the schema's CHECKs and NUL
    // triggers exist precisely because this file, sqlite3, and the viewer all
    // hold their own handles), so this is not reaching around the store.
    const raw = new Database(DB);
    const pin = () =>
      raw
        .prepare("UPDATE messages SET created_at = ? WHERE room_id = ?")
        .run(SAME_SECOND, roomId);
    const appendSameSecond = (body) => {
      const { n } = raw
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE room_id = ?",
        )
        .get(roomId);
      raw
        .prepare(
          `INSERT INTO messages (room_id, seq, agent_id, format, body, body_len, created_at)
           VALUES (?, ?, 'bot', 'text', ?, ?, ?)`,
        )
        .run(roomId, n, body, body.length, SAME_SECOND);
      return n;
    };

    pin();
    const seqA = appendSameSecond("same-second-a");
    const listA = await (await fetch(base + "/api/rooms")).json();
    const roomA = listA.rooms.find((r) => r.id === roomId);

    const seqB = appendSameSecond("same-second-b");
    const listB = await (await fetch(base + "/api/rooms")).json();
    const roomB = listB.rooms.find((r) => r.id === roomId);

    // Both halves are load-bearing. The last_activity equality PROVES the
    // timestamp is genuinely ambiguous here, so the last_seq assertion is
    // testing a distinction that a timestamp key could not have made; without
    // it this would pass for a room whose messages simply landed in different
    // seconds, which is the case the defect does not involve.
    check(
      "a further message in the same second moves last_seq while last_activity cannot",
      !!roomA &&
        !!roomB &&
        seqB === seqA + 1 &&
        roomA.last_activity === SAME_SECOND &&
        roomB.last_activity === SAME_SECOND &&
        roomA.last_seq === seqA &&
        roomB.last_seq === seqB,
      { roomA, roomB, seqA, seqB },
    );

    const detail = await (await fetch(`${base}/api/room?id=${roomId}`)).json();
    check(
      "single-room detail carries the same activity identity as the list",
      detail.room?.last_seq === roomB.last_seq &&
        detail.room?.last_activity === roomB.last_activity,
      { detail: detail.room, roomB },
    );

    // A room nobody has posted in must report NULL, not 0: the dot gate is a
    // truthiness test, so a 0 and a NULL behave alike today, but an aggregate
    // that started returning 0 would make "no messages" indistinguishable from
    // "message seq 0" for any future consumer that compares rather than gates.
    const quietStore = new ChatStore(DB);
    const emptyRoomId = mkRoom(quietStore, "quiet-room").id;
    quietStore.close();
    const listC = await (await fetch(base + "/api/rooms")).json();
    const roomC = listC.rooms.find((r) => r.id === emptyRoomId);
    check(
      "a room with no messages reports last_seq null alongside last_activity null",
      !!roomC && roomC.last_seq === null && roomC.last_activity === null,
      { roomC },
    );

    // The server-side property the client's target-present guard rests on: an
    // `after` page is ordered ascending FROM the requested seq, so row zero IS
    // the target whenever it exists. Tested here because it is the half of
    // that guard an endpoint can actually observe.
    const hit = await (
      await fetch(`${base}/api/messages?room=${roomId}&after=${seqA - 1}&limit=50`)
    ).json();
    check(
      "an after-anchored page puts the requested seq at row zero",
      hit.messages?.[0]?.seq === seqA,
      { first: hit.messages?.[0]?.seq, seqA },
    );

    // And when the target is gone (prune_messages is a shipped tool), row zero
    // is some LATER message rather than nothing, which is why a non-empty-page
    // check could never have caught this and row zero is the right predicate.
    raw.prepare("DELETE FROM messages WHERE room_id = ? AND seq = ?").run(roomId, seqA);
    const gone = await (
      await fetch(`${base}/api/messages?room=${roomId}&after=${seqA - 1}&limit=50`)
    ).json();
    check(
      "a pruned target yields a non-empty page whose row zero is not the requested seq",
      gone.messages?.length > 0 && gone.messages[0].seq !== seqA,
      { first: gone.messages?.[0]?.seq, seqA, len: gone.messages?.length },
    );
    raw.close();
  }
} finally {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const fallback = setTimeout(() => child.kill("SIGKILL"), 3000);
  try {
    child.disconnect();
    await exited;
  } finally {
    clearTimeout(fallback);
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURE(S)"}`);

expect(failures).toBe(0);
});
