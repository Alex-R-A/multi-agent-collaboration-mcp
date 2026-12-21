import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ChatStore } from "../src/db.ts";
import { mkHuman, mkMember, mkRoom } from "./persona-helpers.mjs";

const source = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to <= from) throw new Error(`missing viewer section ${start}`);
  return source.slice(from, to);
}

function compile(name, start, end, bindings) {
  return Function(
    ...Object.keys(bindings),
    `"use strict";\n${section(start, end)}\nreturn ${name};`,
  )(...Object.values(bindings));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("viewer page has no remote assets", () => {
  expect(source).not.toMatch(
    /(?:@import\b[^;]*|url\([^)]*|(?:src|href)\s*=\s*["'][^"']*)https?:\/\//i,
  );
});

test("viewer storage and replay are scoped after the database identity is known", () => {
  const stored = new Map();
  const localStorage = {
    getItem(key) {
      return stored.get(key) ?? null;
    },
    setItem(key, value) {
      stored.set(key, value);
    },
  };
  const scope = Function(
    "localStorage",
    `"use strict";\n${section("let databaseId = null;", "const IDENTITY_VERSION = 2;")}\n` +
      `const IDENTITY_VERSION = 2;\n${section("function emptyIdentityState()", "let browserIdentity =")}\n` +
      "return { setDatabaseScope, readIdentityState, keys: () => ({ ROOM_KEY, SEEN_KEY, SEEN_LOCK, IDENT_KEY, JOINED_KEY, GHOST_KEY, MEMBERSHIP_LOCK }) };",
  )(localStorage);
  const firstId = "1".repeat(32);
  const secondId = "2".repeat(32);
  scope.setDatabaseScope(firstId);
  const first = scope.keys();
  expect(first).toEqual({
    ROOM_KEY: `agent-chat.v3.${firstId}.room`,
    SEEN_KEY: `agent-chat.v3.${firstId}.seen`,
    SEEN_LOCK: `agent-chat.v3.${firstId}.seen-lock`,
    IDENT_KEY: `agent-chat.v3.${firstId}.identity`,
    JOINED_KEY: `agent-chat.v3.${firstId}.joined`,
    GHOST_KEY: `agent-chat.v3.${firstId}.ghosts`,
    MEMBERSHIP_LOCK: `agent-chat.v3.${firstId}.membership-lock`,
  });
  localStorage.setItem(
    first.IDENT_KEY,
    JSON.stringify({
      version: 2,
      current: { base_name: "reader", agent_id: "human-reader-1" },
      pending_allocation: null,
    }),
  );
  expect(scope.readIdentityState().current.agent_id).toBe("human-reader-1");
  scope.setDatabaseScope(secondId);
  expect(Object.values(scope.keys()).every((key) => !key.includes(firstId))).toBe(true);
  expect(scope.readIdentityState()).toEqual({
    version: 2,
    current: null,
    pending_allocation: null,
  });
  expect(() => scope.setDatabaseScope("not-a-database-id")).toThrow(
    /invalid database identity/,
  );

  const initialization = section(
    "async function initializeViewer()",
    "setInterval(() => {",
  );
  const context = initialization.indexOf('requestJson("/api/context")');
  const scopeSet = initialization.indexOf("setDatabaseScope(context.database_id)");
  const seenLoad = initialization.indexOf("state.seen = loadSeen()");
  const identityLoad = initialization.indexOf("reloadIdentityState()");
  const replay = initialization.indexOf("recoverPendingAllocation()");
  expect([context, scopeSet, seenLoad, identityLoad, replay].every((n) => n >= 0)).toBe(true);
  expect(context).toBeLessThan(scopeSet);
  expect(scopeSet).toBeLessThan(seenLoad);
  expect(seenLoad).toBeLessThan(identityLoad);
  expect(identityLoad).toBeLessThan(replay);
  expect(source).not.toContain("agent-chat.v2.");
});

test("ghost retry releases the membership lock after one transient failure", async () => {
  const ghosts = [1, 2, 3].map((room) => ({
    room,
    agent_id: `old-${room}`,
    explicit_leave: false,
  }));
  let lockHeld = false;
  const attempts = [];
  const retryGhosts = compile(
    "retryGhosts",
    "let ghostRetryActive = false;",
    "function loadJoined()",
    {
      browserIdentity: { pending_allocation: null },
      async withMembershipLock(callback) {
        expect(lockHeld).toBe(false);
        lockHeld = true;
        try {
          return await callback();
        } finally {
          lockHeld = false;
        }
      },
      reloadIdentityState() {},
      loadGhosts: () => ghosts,
      loadJoined: () => ({}),
      removeGhost: () => true,
      async postJson(_url, body) {
        expect(lockHeld).toBe(true);
        attempts.push(body.room);
        throw new Error("transient failure");
      },
      saveJoined: () => true,
      state: { current: null },
      identity: () => "",
      clearReply() {},
      renderComposer() {},
      computeGap() {},
    },
  );

  await retryGhosts();
  expect(attempts).toEqual([1]);
  expect(lockHeld).toBe(false);
});

test("identity replacement defers old-membership leaves until after its lock", async () => {
  const pending = {
    room: 9,
    base_name: "replacement",
    operation_id: randomUUID(),
    previous_memberships: [1, 2, 3].map((room) => ({
      room,
      agent_id: `old-${room}`,
    })),
  };
  let leaveAttempts = 0;
  let savedGhosts = [];
  const complete = compile(
    "completePendingAllocationLocked",
    "async function completePendingAllocationLocked(pending)",
    "async function recoverPendingAllocationLocked()",
    {
      async postJson(url) {
        if (url === "/api/join") {
          return {
            agent_id: "replacement-1",
            base_name: pending.base_name,
            room_id: pending.room,
            joined: true,
          };
        }
        leaveAttempts += 1;
        throw new Error("transient leave failure");
      },
      loadGhosts: () => [],
      saveGhosts(ghosts) {
        savedGhosts = structuredClone(ghosts);
        return true;
      },
      loadJoined: () => ({}),
      saveJoined: () => true,
      saveIdentityState: () => true,
      removeGhost: () => true,
      IDENTITY_VERSION: 2,
    },
  );

  const result = await complete(pending);
  expect(result.agent_id).toBe("replacement-1");
  expect(savedGhosts).toHaveLength(3);
  expect(leaveAttempts).toBe(0);
});

test("a later room tick recovers a rename after one transient startup failure", async () => {
  const recoveries = [];
  const events = [];
  const browserIdentity = { pending_allocation: { operation_id: randomUUID() } };
  let agentId = "human-old-1";
  const state = {
    current: { id: 7 },
    roomEpoch: 3,
    changingIdentity: true,
    changingFrom: agentId,
    lastReadSent: 8,
    marker: 8,
    markerIdent: agentId,
    gap: true,
    searchMode: false,
    needsRebuild: false,
  };
  const runRoomTick = compile(
    "runRoomTick",
    "let roomTickActive = false;",
    "setInterval(runRoomTick",
    {
      document: { hidden: false },
      viewerInitialized: true,
      initializeViewer() { throw new Error("viewer is already initialized"); },
      showInitializationError() {},
      loadRooms() { events.push("rooms"); },
      browserIdentity,
      identity: () => agentId,
      recoverPendingAllocation() {
        events.push("recover");
        const result = deferred();
        recoveries.push(result);
        return result.promise;
      },
      state,
      renderComposer() { events.push("render"); },
      rebuildStream() { events.push("rebuild"); },
      computeGap() { events.push("gap"); },
      fetchMarker() { events.push("marker"); },
      retryGhosts() { events.push("ghosts"); },
      loadGhosts: () => [],
    },
  );

  const failedTick = runRoomTick();
  await Promise.resolve();
  await runRoomTick();
  expect(recoveries).toHaveLength(1);
  expect(events).toEqual(["rooms", "recover"]);
  recoveries[0].resolve(false);
  await failedTick;

  const healthyTick = runRoomTick();
  expect(recoveries).toHaveLength(2);
  agentId = "human-new-1";
  browserIdentity.pending_allocation = null;
  recoveries[1].resolve(true);
  await healthyTick;

  expect(events).toEqual([
    "rooms", "recover", "rooms", "recover", "render", "rebuild",
    "gap", "marker", "ghosts",
  ]);
  expect(state).toMatchObject({
    roomEpoch: 4,
    changingIdentity: false,
    changingFrom: null,
    lastReadSent: 0,
    marker: -1,
    markerIdent: null,
    gap: false,
  });
});

function makeSendHarness(postJson) {
  let agentId = "human-auditor-1";
  const room = { id: 1 };
  const reply = { seq: 7, label: "original reply" };
  const state = {
    current: room,
    roomEpoch: 1,
    sending: false,
    drafts: { 1: "First message" },
    draftReplies: {},
    draftRevisions: { 1: 0 },
    pendingSends: {},
    replyTo: reply,
    searchMode: false,
    historicalWindow: false,
    follow: true,
    newCount: 0,
  };
  const el = {
    composeText: { value: "First message", focus() {} },
    send: { disabled: false },
    composer: {}, composeJoin: {}, composeBox: {}, composeIdent: {}, joinError: {},
    composeError: { textContent: "" },
    msgs: {}, older: {}, streamWrap: {}, pinned: {}, search: {}, searchBar: {},
    mobileRoom: {}, handoffDetails: {}, roomContext: {},
    results: {}, deleteConfirm: {}, reader: { close() {} },
  };
  const loads = [];
  const sameRoom = (candidate) => candidate.id === state.current?.id;
  const clearReply = () => { state.replyTo = null; };
  const bindings = {
    state,
    el,
    crypto: { randomUUID },
    joinedHere: () => true,
    identity: () => agentId,
    postJson,
    sameRoom,
    sameView: (candidate, epoch) => candidate.id === state.current?.id && epoch === state.roomEpoch,
    autosize() {},
    clearReply,
    exitSearch: () => { state.searchMode = false; },
    updateJump() {},
    loadNew: (initial) => loads.push(initial),
  };
  bindings.withdrawMissingReply = compile(
    "withdrawMissingReply",
    "function withdrawMissingReply(",
    "async function joinCurrent()",
    bindings,
  );
  const sendMessage = compile("sendMessage", "async function sendMessage()", "function autosize()", bindings);
  const openRoom = compile("openRoom", "function openRoom(room)", "// The recurring sidebar list", {
    ...bindings,
    localStorage: { setItem() {} }, ROOM_KEY: "room",
    document: { body: { classList: { remove() {} } } },
    renderRoomHead() {}, renderRooms() {}, computeGap() {},
    renderComposer: compile("renderComposer", "function renderComposer()", "function renderReplyTarget()", {
      ...bindings, currentIdentity: () => ({ agent_id: agentId }), renderReplyTarget() {},
    }),
    hidePlaceholder() {}, fetchMarker() {}, fetchRoomDetail() {},
  });
  return { state, el, reply, loads, sendMessage, openRoom, changeIdentity: (id) => { agentId = id; } };
}

test("an unconfirmed send warns only its author on returning to the room", async () => {
  const response = deferred();
  const h = makeSendHarness(() => response.promise);
  const sending = h.sendMessage();
  h.openRoom({ id: 2 });
  response.reject(new Error("network interrupted"));
  await sending;
  expect(h.el.composeError.textContent).toBe("");
  h.changeIdentity("human-other-1");
  h.openRoom({ id: 1 });
  expect(h.el.composeError.textContent).toBe("");
  h.openRoom({ id: 2 });
  h.changeIdentity("human-auditor-1");
  h.openRoom({ id: 1 });
  expect(h.el.composeError.textContent).toContain("Check the room");
});

test("a definitive rejection keeps the server response without a lost-send warning", async () => {
  const h = makeSendHarness(async () => { throw Object.assign(new Error("join first"), { httpStatus: 400 }); });
  await h.sendMessage();
  expect(h.el.composeError.textContent).toBe("join first");
});

test.each([false, true])("a pending send returning to its room preserves edits=%s", async (edited) => {
  const response = deferred();
  const h = makeSendHarness(() => response.promise);
  const sending = h.sendMessage();
  h.openRoom({ id: 2 });
  h.el.composeText.value = "Other room draft";
  h.openRoom({ id: 1 });
  h.loads.length = 0;
  h.state.searchMode = true;
  h.state.historicalWindow = true;
  h.state.follow = false;
  h.state.newCount = 5;
  if (edited) {
    h.el.composeText.value = "Edited after returning";
    h.state.drafts[1] = h.el.composeText.value;
    h.state.draftRevisions[1]++;
    h.state.replyTo = { seq: 8, label: "new reply" };
  }
  response.resolve({ seq: 1 });
  await sending;
  expect(h.el.composeText.value).toBe(edited ? "Edited after returning" : "");
  expect(h.state.drafts[1]).toBe(edited ? "Edited after returning" : undefined);
  expect(h.state.replyTo?.seq ?? null).toBe(edited ? 8 : null);
  expect(h.state.searchMode).toBe(true);
  expect(h.state.historicalWindow).toBe(true);
  expect(h.state.follow).toBe(false);
  expect(h.state.newCount).toBe(5);
  expect(h.loads).toEqual([]);
});

test("a successful old-identity send preserves the new identity's composer", async () => {
  const response = deferred();
  const h = makeSendHarness(() => response.promise);
  const sending = h.sendMessage();
  h.changeIdentity("human-replacement-1");
  h.state.roomEpoch++;
  response.resolve({ seq: 1 });
  await sending;
  expect(h.el.composeText.value).toBe("First message");
  expect(h.state.drafts[1]).toBe("First message");
});

test("a missing reply rejection preserves the draft and permits an explicit unthreaded retry", async () => {
  const payloads = [];
  const h = makeSendHarness(async (_url, payload) => {
    payloads.push(payload);
    if (payloads.length === 1) {
      throw Object.assign(
        new Error("reply_to_seq 7 does not exist in this room"),
        { httpStatus: 400 },
      );
    }
    return { seq: 9 };
  });
  h.state.draftReplies[1] = h.reply;

  await h.sendMessage();
  expect(h.el.composeText.value).toBe("First message");
  expect(h.state.drafts[1]).toBe("First message");
  expect(h.state.replyTo).toBeNull();
  expect(h.state.draftReplies[1]).toBeUndefined();
  expect(h.state.pendingSends[1]).toBeUndefined();
  expect(h.el.composeError.textContent).toContain("choose another message");

  await h.sendMessage();
  expect(payloads[1].reply_to_seq).toBeNull();
  expect(payloads[1].client_message_id).not.toBe(payloads[0].client_message_id);
});

test("a missing reply rejection does not erase a newer reply choice", async () => {
  const response = deferred();
  const h = makeSendHarness(() => response.promise);
  h.state.draftReplies[1] = h.reply;
  const sending = h.sendMessage();
  const replacement = { seq: 8, label: "replacement reply" };
  h.state.replyTo = replacement;
  h.state.draftReplies[1] = replacement;
  response.reject(Object.assign(
    new Error("reply_to_seq 7 does not exist in this room"),
    { httpStatus: 400 },
  ));
  await sending;
  expect(h.state.replyTo).toBe(replacement);
  expect(h.state.draftReplies[1]).toBe(replacement);
  expect(h.el.composeText.value).toBe("First message");
});

test.each([false, true])("an edited follow-up keeps the same reply target offscreen=%s", async (offscreen) => {
  const response = deferred();
  const payloads = [];
  const h = makeSendHarness(async (_url, payload) => {
    payloads.push(payload);
    if (payloads.length === 1) await response.promise;
  });
  const pending = h.sendMessage();
  h.el.composeText.value = "  edited follow-up\n";
  h.state.draftRevisions[1]++;
  if (offscreen) h.openRoom({ id: 2 });
  response.resolve();
  await pending;
  if (offscreen) h.openRoom({ id: 1 });
  expect(h.el.composeText.value).toBe("  edited follow-up\n");
  expect(h.state.replyTo).toEqual(h.reply);
  await h.sendMessage();
  expect(payloads[1]).toMatchObject({ body: "  edited follow-up\n", reply_to_seq: 7 });
});

test("changing a browser name explains the membership change and can be cancelled before submission", () => {
  const state = { current: { id: 1 }, changingIdentity: false, pendingSends: {} };
  const current = { agent_id: "human-alex-1", base_name: "alex" };
  const button = () => ({ addEventListener(event, fn) { this[event] = fn; }, focus() {}, select() {} });
  const el = {
    composer: {}, composeJoin: {}, composeBox: {}, composeIdent: {}, joinHint: {}, joinError: {}, composeError: {},
    identBtn: button(), joinChangeBtn: button(), leaveBtn: button(), joinName: button(), joinBtn: button(),
  };
  const bindings = {
    state, el, joinedHere: () => true, identity: () => current.agent_id, currentIdentity: () => current,
    autosize() {}, renderReplyTarget() {}, leaveCurrent() {}, joinCurrent() { throw new Error("unexpected join"); },
  };
  bindings.renderComposer = compile("renderComposer", "function renderComposer()", "function renderReplyTarget()", bindings);
  Function(...Object.keys(bindings), section('el.joinBtn.addEventListener("click"', 'el.cancelReply.addEventListener("click"'))(...Object.values(bindings));
  el.identBtn.click();
  expect(el.joinHint.hidden).toBe(false);
  expect(el.joinHint.textContent).toContain("leaves your other rooms");
  expect(el.joinChangeBtn).toMatchObject({ hidden: false, textContent: "Cancel" });
  el.joinName.keydown({ key: "Enter", isComposing: true });
  el.joinChangeBtn.click();
  expect(state.changingIdentity).toBe(false);
  expect(el.composeIdent.textContent).toBe(current.agent_id);
  el.identBtn.click();
  el.joinName.keydown({ key: "Escape" });
  expect(state.changingIdentity).toBe(false);
});

test("Enter confirms input-method composition without submitting the draft", () => {
  let keydown;
  let sends = 0;
  let cancels = 0;
  const el = { composeText: { addEventListener: (_event, handler) => { keydown = handler; } } };
  Function("el", "sendMessage", "clearReply", section(
    'el.composeText.addEventListener("keydown"', 'el.search.addEventListener("input"',
  ))(el, () => sends++, () => cancels++);
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
    keydown({ key: "Enter", ...options, preventDefault() { throw new Error("native key action was suppressed"); } });
  }
  keydown({ key: "Escape", isComposing: true });
  expect(sends).toBe(0);
  expect(cancels).toBe(0);
  let prevented = false;
  keydown({ key: "Enter", preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  expect(sends).toBe(1);
});

test("unchanged failed payload retries reuse a key; changed body, reply, or identity starts another send", async () => {
  const payloads = [];
  const h = makeSendHarness(async (_url, payload) => {
    payloads.push(payload);
    throw new Error("response lost");
  });
  await h.sendMessage();
  await h.sendMessage();
  expect(payloads[0].client_message_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(payloads[1].client_message_id).toBe(payloads[0].client_message_id);
  h.el.composeText.value = "Changed intent";
  h.state.draftRevisions[1]++;
  await h.sendMessage();
  expect(payloads[2].client_message_id).not.toBe(payloads[1].client_message_id);
  h.state.replyTo = { seq: 8, label: "different parent" };
  await h.sendMessage();
  expect(payloads[3].client_message_id).not.toBe(payloads[2].client_message_id);
  h.changeIdentity("human-replacement-1");
  await h.sendMessage();
  expect(payloads[4].client_message_id).not.toBe(payloads[3].client_message_id);
});

test("room switching preserves each draft's reply and successful offscreen sends consume theirs", async () => {
  const response = deferred();
  const h = makeSendHarness(() => response.promise);
  const sending = h.sendMessage();
  h.el.mobileRoom.open = true;
  h.el.handoffDetails.open = true;
  h.el.roomContext.scrollTop = 90;
  h.openRoom({ id: 2 });
  expect(h.el.mobileRoom.open).toBe(false);
  expect(h.el.handoffDetails.open).toBe(false);
  expect(h.el.roomContext.scrollTop).toBe(0);
  h.el.composeText.value = "Other room draft";
  h.state.replyTo = { seq: 9, label: "other room reply" };
  response.resolve({ seq: 8 });
  await sending;
  expect(h.el.composeText.value).toBe("Other room draft");
  expect(h.state.replyTo.seq).toBe(9);
  h.openRoom({ id: 1 });
  expect(h.el.composeText.value).toBe("");
  expect(h.state.replyTo).toBeNull();
  h.openRoom({ id: 2 });
  expect(h.el.composeText.value).toBe("Other room draft");
  expect(h.state.replyTo.seq).toBe(9);
});

const requestSourceStart = "async function requestJson(";
const requestSourceEnd = "// ---- utilities";

function makeRequests(fetchImpl, timeout = 1000, banner = {}) {
  return compile("requestJson", requestSourceStart, requestSourceEnd, {
    fetch: fetchImpl,
    document: { getElementById: id => id === "viewer-update" ? banner : null },
    databaseKey,
    AbortController,
    FETCH_TIMEOUT_MS: timeout,
    setTimeout,
    clearTimeout,
  });
}

test("opening delete puts keyboard focus on cancel", () => {
  const focus = [];
  const el = {
    deleteConfirm: { hidden: true }, deleteInfo: {},
    deleteYes: { focus: () => focus.push("delete") }, deleteNo: { focus: () => focus.push("cancel") },
  };
  const offer = compile("offerDelete", "function offerDelete(", "async function confirmDelete(", {
    state: { current: { name: "test" } }, el,
  });
  offer();
  expect(el.deleteConfirm.hidden).toBe(false);
  expect(focus).toEqual(["cancel"]);
});

test("a reload warning protects drafts and a transient 503 does not demand a restart", async () => {
  const banner = { hidden: true };
  let status = 503;
  const request = makeRequests(async () => new Response("{}", { status }), 1000, banner);
  await expect(request("/api/messages")).rejects.toMatchObject({ httpStatus: 503 });
  expect(banner.hidden).toBe(true);
  status = 412;
  await expect(request("/api/post")).rejects.toMatchObject({ httpStatus: 412 });
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toMatch(/copy.*draft.*reload/i);
  expect(source).toMatch(/id="viewer-update"[^>]*>[^<]*copy[^<]*draft[^<]*reload/i);
});

test("requestJson rejects a malformed successful response body", async () => {
  const request = makeRequests(async () => new Response("{", { status: 200 }));
  await expect(request("/api/read")).rejects.toThrow();
});

test("requestJson rejects an abort while consuming a successful response body", async () => {
  const request = makeRequests(async (_url, { signal }) => ({
    ok: true,
    status: 200,
    json: () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  }), 1);
  await expect(request("/api/read")).rejects.toMatchObject({ name: "AbortError" });
});

test("requestJson preserves HTTP status when an error response is not JSON", async () => {
  const request = makeRequests(async () => new Response("not JSON", { status: 503 }));
  await expect(request("/api/read")).rejects.toMatchObject({ httpStatus: 503, message: "HTTP 503" });
});

function makeReadHarness() {
  const replies = [];
  const calls = [];
  let response = { messages: [] };
  const state = {
    current: { id: 1 }, roomEpoch: 1, marker: 0, markerIdent: "human-reader-1",
    msgs: [{ seq: 400 }], lastReadSent: 0, follow: true, searchMode: false,
    historicalWindow: false,
    noOlderHistory: true, gap: false, replyTo: null, draftReplies: {},
  };
  const el = {
    roster: { open: false }, reader: { open: false },
    markall: {}, older: { classList: { toggle() {} } },
    msgs: { textContent: "" }, composeError: { textContent: "" },
  };
  let agentId = state.markerIdent;
  const bindings = {
    state, el, joinedHere: () => true, identity: () => agentId,
    document: { visibilityState: "visible" }, nearBottom: () => true,
    sameRoom: (room) => room.id === state.current?.id,
    sameView: (room, epoch) => room.id === state.current?.id && epoch === state.roomEpoch,
    clearReply: () => { state.replyTo = null; },
    postJson: (url, payload) => {
      const result = deferred();
      calls.push({ url, payload });
      replies.push(result);
      return result.promise;
    },
  };
  bindings.withdrawMissingReply = compile(
    "withdrawMissingReply",
    "function withdrawMissingReply(",
    "async function joinCurrent()",
    bindings,
  );
  const computeGap = compile("computeGap", "function computeGap()", "async function fetchMarker()", bindings);
  bindings.computeGap = computeGap;
  let maybeMarkRead;
  const acknowledgeTruncated = compile(
    "acknowledgeTruncated",
    "async function acknowledgeTruncated(",
    "function maybeMarkRead()",
    { ...bindings, maybeMarkRead: () => maybeMarkRead() },
  );
  maybeMarkRead = compile("maybeMarkRead", "function maybeMarkRead()", "function noteSeen()", bindings);
  const loadNew = compile("loadNew", "async function loadNew(initial)", "async function loadOlder()", {
    ...bindings, maybeMarkRead, PAGE: 400,
    fetchJson: async () => response, noteOk() {}, noteFail() {}, fetchMarker() {},
    appendMsgs: (rows) => state.msgs.push(...rows), updateOlderButton() {},
    showPlaceholder() {}, hidePlaceholder() {}, requestAnimationFrame() {},
    scrollBottom() {}, noteSeen() {}, updateJump() {},
  });
  let markAll;
  const markall = { addEventListener: (_event, handler) => { markAll = handler; } };
  const markBindings = { ...bindings, el: { ...el, markall } };
  Function(...Object.keys(markBindings), section('el.markall.addEventListener("click"', 'el.filter.addEventListener("input"'))(
    ...Object.values(markBindings),
  );
  return { state, roster: el.roster, reader: el.reader, replies, calls, acknowledgeTruncated, maybeMarkRead,
    markAll: () => markAll(), computeGap, loadNew,
    document: bindings.document,
    setResponse: (next) => { response = next; },
    changeIdentity: (id) => { agentId = id; } };
}

test("a complete initial reload withdraws a reply target absent from retained history", async () => {
  const h = makeReadHarness();
  const reply = { seq: 1, label: "pruned parent" };
  h.state.replyTo = reply;
  h.state.draftReplies[1] = reply;
  h.setResponse({ messages: [{ seq: 2 }], trimmed: false });
  await h.loadNew(true);
  expect(h.state.noOlderHistory).toBe(true);
  expect(h.state.replyTo).toBeNull();
  expect(h.state.draftReplies[1]).toBeUndefined();
  expect(h.state.msgs).toEqual([{ seq: 2 }]);
});

test.each(["present", "full", "byte-trimmed"])(
  "an initial %s page preserves a reply target whose absence is not proved",
  async (kind) => {
    const h = makeReadHarness();
    const reply = { seq: 1, label: "retained parent" };
    h.state.replyTo = reply;
    h.state.draftReplies[1] = reply;
    const messages = kind === "present"
      ? [{ seq: 1 }, { seq: 2 }]
      : kind === "full"
        ? Array.from({ length: 400 }, (_, index) => ({ seq: index + 2 }))
        : [{ seq: 2 }];
    h.setResponse({ messages, trimmed: kind === "byte-trimmed" });
    await h.loadNew(true);
    expect(h.state.replyTo).toBe(reply);
    expect(h.state.draftReplies[1]).toBe(reply);
  },
);

test("successful quiet polling retries a failed read and stops after its acknowledgement", async () => {
  const h = makeReadHarness();
  h.maybeMarkRead();
  h.replies[0].reject(new Error("temporary server failure"));
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.state.lastReadSent).toBe(0);
  await h.loadNew(false);
  expect(h.replies).toHaveLength(2);
  h.replies[1].resolve({ last_read_seq: 400 });
  await Promise.resolve();
  await h.loadNew(false);
  expect(h.state.marker).toBe(400);
  expect(h.replies).toHaveLength(2);
});

test("automatic reads stop at a truncated body until its preview is acknowledged", async () => {
  const h = makeReadHarness();
  h.state.msgs = [
    { seq: 399 },
    { seq: 400, body_truncated: true },
    { seq: 401 },
  ];
  h.maybeMarkRead();
  expect(h.calls[0]).toMatchObject({
    url: "/api/read",
    payload: { room: 1, agent_id: "human-reader-1", seq: 399 },
  });
  h.replies[0].resolve({ last_read_seq: 399 });
  await Promise.resolve();
  h.maybeMarkRead();
  expect(h.calls).toHaveLength(1);

  const acknowledgement = h.acknowledgeTruncated(1, 1, "human-reader-1", 400);
  expect(h.calls[1].payload.seq).toBe(400);
  h.replies[1].resolve({ last_read_seq: 400 });
  await acknowledgement;
  expect(h.state.marker).toBe(400);
  expect(h.calls[2].payload.seq).toBe(401);
  h.replies[2].resolve({ last_read_seq: 401 });
  await Promise.resolve();
  expect(h.state.marker).toBe(401);
});

test("a stale truncated-preview control cannot mark a different room", async () => {
  const h = makeReadHarness();
  h.state.current = { id: 2 };
  h.state.roomEpoch = 2;
  await expect(
    h.acknowledgeTruncated(1, 1, "human-reader-1", 400),
  ).resolves.toBe(false);
  expect(h.calls).toEqual([]);
});

test("a stale truncated-preview control cannot mark a replacement identity", async () => {
  const h = makeReadHarness();
  h.changeIdentity("human-replacement-1");
  h.state.markerIdent = "human-replacement-1";
  await expect(
    h.acknowledgeTruncated(1, 1, "human-reader-1", 400),
  ).resolves.toBe(false);
  expect(h.calls).toEqual([]);
});

test.each(["hidden", "search", "roster", "reader", "identity", "not-following", "gap"])("quiet poll retry preserves the %s guard", async (guard) => {
  const h = makeReadHarness();
  if (guard === "hidden") h.document.visibilityState = "hidden";
  if (guard === "roster") h.roster.open = true;
  if (guard === "reader") h.reader.open = true;
  if (guard === "search") h.state.searchMode = true;
  if (guard === "identity") h.changeIdentity("human-replacement-1");
  if (guard === "not-following") h.state.follow = false;
  if (guard === "gap") h.state.noOlderHistory = false;
  await h.loadNew(false);
  expect(h.replies).toHaveLength(0);
});

test("a read action delivered during search cannot acknowledge hidden history", async () => {
  const h = makeReadHarness();
  h.state.searchMode = true;
  h.computeGap();
  const marking = h.markAll();
  for (const request of h.replies) request.resolve({ last_read_seq: 400 });
  await marking;
  expect(h.replies).toHaveLength(0);
});

test("explicit whole-room reads do not reuse the rendered automatic cutoff", async () => {
  const automatic = makeReadHarness();
  automatic.maybeMarkRead();
  expect(automatic.calls[0]).toMatchObject({
    url: "/api/read",
    payload: { room: 1, agent_id: "human-reader-1", seq: 400 },
  });
  automatic.replies[0].resolve({ last_read_seq: 400 });
  await Promise.resolve();

  const explicit = makeReadHarness();
  explicit.state.historicalWindow = true;
  explicit.state.msgs = [{ seq: 20 }, { seq: 419 }];
  const marking = explicit.markAll();
  expect(explicit.calls[0]).toEqual({
    url: "/api/read",
    payload: {
      room: 1,
      agent_id: "human-reader-1",
      seq: Number.MAX_SAFE_INTEGER,
    },
  });
  explicit.replies[0].resolve({ last_read_seq: 1203 });
  await marking;
  expect(explicit.state.marker).toBe(1203);
  expect(explicit.state.lastReadSent).toBe(1203);
});

test("paging history at capacity moves the window backward and defers live polling", async () => {
  const body = "abcdef";
  const state = {
    current: { id: 1 }, roomEpoch: 1, searchMode: false, follow: true,
    msgs: [5, 6, 7, 8].map((seq) => ({ seq, body })), noOlderHistory: false,
  };
  const el = { older: {}, stream: { scrollTop: 0, scrollHeight: 100 } };
  const caps = {
    MAX_RENDERED_MESSAGES: 4, TRIM_RENDERED_TO: 3,
    MAX_RENDERED_BODY_CHARS: 24, TRIM_RENDERED_BODY_TO: 18,
  };
  const fitMessageWindow = compile("fitMessageWindow", "function fitMessageWindow(", "function appendMsgs(", caps);
  const updateOlderButton = compile("updateOlderButton", "function updateOlderButton(", "function updateTitle(", {
    state, el, ...caps,
  });
  const response = deferred();
  const requests = [];
  const loadOlder = compile("loadOlder", "async function loadOlder()", "// ---- search mode", {
    state, el, ...caps, fitMessageWindow, updateOlderButton, PAGE: 2,
    sameView: () => true, fetchJson: (url) => { requests.push(url); return response.promise; },
    rebuildStream() {}, updateJump() {}, computeGap() {}, maybeMarkRead() {},
    noteFail: () => { throw new Error("history load failed"); },
  });
  updateOlderButton();
  expect(el.older.hidden).toBe(false);
  const paging = loadOlder();
  expect(requests).toEqual(["/api/messages?room=1&before=5&limit=2"]);
  response.resolve({ messages: [3, 4].map((seq) => ({ seq, body })) });
  await paging;
  expect(state.msgs.map(({ seq }) => seq)).toEqual([3, 4, 5]);
  expect(state.historicalWindow).toBe(true);
  expect(state.follow).toBe(false);
  expect(el.older.hidden).toBe(false);
  const dense = [{ seq: 1, body: "x".repeat(16) }, { seq: 2, body: "y".repeat(16) }];
  expect(fitMessageWindow(dense, true)).toEqual([dense[1]]);
  expect(fitMessageWindow(dense, false)).toEqual([dense[0]]);
});

test("older history completion leaves search controls hidden", async () => {
  const response = deferred();
  const state = { current: { id: 1 }, roomEpoch: 1, msgs: [{ seq: 5, body: "current" }], searchMode: false };
  const el = { older: { hidden: false }, stream: { scrollTop: 0, scrollHeight: 50 } };
  let rebuilds = 0;
  let gapChecks = 0;
  const loadOlder = compile("loadOlder", "async function loadOlder()", "// ---- search mode", {
    state, el, PAGE: 2, MAX_RENDERED_MESSAGES: 4, sameView: () => true,
    fetchJson: () => response.promise, fitMessageWindow: (rows) => rows,
    rebuildStream: () => rebuilds++, computeGap: () => gapChecks++,
    updateOlderButton: () => { el.older.hidden = false; },
    noteFail: () => { throw new Error("history load failed"); },
  });
  const paging = loadOlder();
  state.searchMode = true;
  el.older.hidden = true;
  response.resolve({ messages: [{ seq: 4, body: "older" }] });
  await paging;
  expect(el.older.hidden).toBe(true);
  expect(state.msgs.map(({ seq }) => seq)).toEqual([5]);
  expect(rebuilds).toBe(0);
  expect(gapChecks).toBe(0);
});

test("stream resizing follows the exact live end and jumping from search restores chat first", () => {
  const state = { follow: true, newCount: 0, searchMode: false, historicalWindow: false };
  const events = [];
  let resize, scroll, jump;
  const stream = {
    offsetWidth: 800, clientHeight: 400, scrollTop: 600, scrollHeight: 1000,
    addEventListener: (_, listener) => { scroll = listener; },
  };
  const el = { stream, jump: { addEventListener: (_, listener) => { jump = listener; } } };
  const bindings = {
    state, el,
    ResizeObserver: class {
      constructor(listener) { resize = listener; }
      observe() {}
    },
    nearBottom: compile("nearBottom", "function nearBottom(", "function scrollBottom(", { el }),
    scrollBottom() {
      events.push(state.searchMode ? "scroll search" : "scroll chat");
      stream.scrollTop = stream.scrollHeight - stream.clientHeight;
    },
    exitSearch() { events.push("exit"); state.searchMode = false; },
    noteSeen() {}, maybeMarkRead() {}, updateJump() {},
  };
  Function(...Object.keys(bindings), section("let previousStreamHeight", "el.older.addEventListener("))(
    ...Object.values(bindings),
  );
  resize();
  stream.offsetWidth = 400;
  stream.scrollHeight = 1600;
  resize();
  expect(stream.scrollTop).toBe(1200);
  stream.scrollTop -= 35;
  scroll();
  expect(state.follow).toBe(true);
  stream.offsetWidth = 360;
  stream.scrollHeight = 1800;
  resize();
  expect(stream.scrollTop).toBe(1165);
  state.searchMode = true;
  state.newCount = 1;
  state.follow = false;
  events.length = 0;
  jump();
  expect(events).toEqual(["exit", "scroll chat"]);
  expect(state.newCount).toBe(0);
});

test("refining a search keeps the original message in view on return, even after rewrapping", async () => {
  const state = { current: { id: 7 }, searchSeq: 0, follow: false };
  const stream = { scrollTop: 325, getBoundingClientRect: () => ({ top: 60 }) };
  let rowTop = 300;
  const row = {
    dataset: { seq: "21" },
    getBoundingClientRect() {
      const top = 60 + rowTop - stream.scrollTop;
      return { top, bottom: top + 40, height: 40 };
    },
  };
  const el = {
    stream, search: { value: "first" }, placeholder: { hidden: true },
    msgs: {
      children: [{ dataset: {} }, row],
      querySelector: (selector) => selector === '[data-seq="21"]' ? row : null,
    },
    searchBar: {}, results: {}, markall: {}, older: {}, searchInfo: {},
  };
  const response = deferred();
  const { enterSearch, exitSearch } = compile(
    "{ enterSearch, exitSearch }", "function readingPosition(", "// ---- participation", {
      state, el, sameView: () => true, flat: (s) => s,
      requestJson: () => response.promise,
      hidePlaceholder() {}, updateOlderButton() {}, computeGap() {}, loadNew() {},
      scrollBottom() { stream.scrollTop = 2000; },
    },
  );
  const pending = enterSearch();
  el.search.value = "other";
  response.resolve({ matches: [] });
  await pending;
  expect(el.msgs.hidden).toBeUndefined();
  await enterSearch();
  expect(el.msgs.hidden).toBe(true);
  expect(stream.scrollTop).toBe(0);
  rowTop = 640;
  el.search.value = "refined";
  await enterSearch();
  exitSearch();
  expect(el.msgs.hidden).toBe(false);
  expect(el.search.value).toBe("");
  expect(stream.scrollTop).toBe(665);
  expect(state.searchOrigin).toBeNull();
});

test("search excerpts show late matches in context and leave complex query interpretation to search", () => {
  const render = compile("renderExcerpt", "function renderExcerpt(", "function renderResult(", {
    flat: compile("flat", "function flat(", "function label(", {}),
    document: { createElement: (tag) => ({ tag }) },
  });
  const parts = [];
  const body = { append: (...values) => parts.push(...values) };
  const text = "concurrency ".repeat(60) + "<b>Currency rate</b> changed. " + "tail ".repeat(80);
  render(body, text, '"currency rate"');
  expect(parts[0]).toMatch(/^\.\.\..*<b>$/);
  expect(parts[1]).toEqual({ tag: "mark", textContent: "Currency rate" });
  expect(parts[2]).toMatch(/^<\/b> changed\..*\.\.\.$/);
  parts.length = 0;
  render(body, text, "currency");
  expect(parts[1].textContent).toBe("Currency");
  expect(parts[2]).toMatch(/^ rate<\/b>/);
  parts.length = 0;
  render(body, text, "currency NOT euro");
  expect(parts).toEqual([]);
  expect(body.textContent).toMatch(/^concurrency .{308}\.\.\.$/);
});

test("a search reply link opens the original author and sequence instead of the matching row", () => {
  const events = {};
  const actions = [];
  const button = {
    setAttribute() {},
    addEventListener(type, listener) { events[type] = listener; },
  };
  const append = compile("appendReplyLink", "function appendReplyLink(", "function buildMsg(", {
    state: { current: { id: 1 }, searchMode: true },
    document: { createElement: () => button },
    exitSearch: (scroll) => actions.push(["exit", scroll]),
    jumpToSeq: (seq) => actions.push(["jump", seq]),
  });
  const links = [];
  const head = { append: (node) => links.push(node) };
  append(head, { seq: 14 });
  expect(links).toHaveLength(0);
  append(head, { seq: 15, reply_to_seq: 7, reply_to_agent: "reviewer-2" });
  expect(links).toHaveLength(1);
  expect(links[0].textContent).toContain("#7 by reviewer-2");
  events.click({ stopPropagation: () => actions.push(["stop"]) });
  expect(actions).toEqual([["stop"], ["exit", false], ["jump", 7]]);
  append(head, { seq: 16, from: "reviewer-2", reply_to_seq: 7, reply_to_agent: "reviewer-2" });
  expect(links[1].textContent).toBe("Self-reply to #7");
});

test("jumping to message one loads the following messages on the same page", async () => {
  const current = mkRoom(store, "jump-first");
  const author = mkMember(store, current.id, "jump-author");
  for (let i = 0; i < 4; i++) store.postMessage(current.id, author, "row", "text", null, null, null);
  const state = { current, roomEpoch: 1, jumpSeq: 0, msgs: [{ seq: 4 }] };
  const jump = compile("jumpToSeq", "async function jumpToSeq(", "function openHandoffSource(", {
    state, PAGE: 3, el: { msgs: { querySelector: () => null } }, sameView: () => true,
    fetchJson: async path => (await fetch(base + path)).json(),
    rebuildStream() {}, updateOlderButton() {}, computeGap() {}, hidePlaceholder() {}, updateJump() {},
    noteFail: () => { throw new Error("history jump failed"); },
  });
  await jump(1);
  expect(state.msgs.map(m => m.seq)).toEqual([1, 2, 3]);
  expect(state.historicalWindow).toBe(true);
});

test("a newer already-visible reply jump supersedes an in-flight history jump", async () => {
  const response = deferred();
  const state = { current: { id: 1 }, roomEpoch: 1, jumpSeq: 0, msgs: [{ seq: 10 }] };
  const scrolled = [];
  const focused = [];
  const el = { stream: { clientHeight: 300 }, msgs: { querySelector(selector) {
    const seq = Number(selector.match(/"(\d+)"/)?.[1]);
    return state.msgs.some((row) => row.seq === seq)
      ? { classList: { add() {}, remove() {} }, focus: () => focused.push(seq),
          offsetHeight: 80, scrollIntoView: () => scrolled.push(seq) }
      : null;
  } } };
  const jumpToSeq = compile("jumpToSeq", "async function jumpToSeq(", "function buildMsg(", {
    state, el, PAGE: 2, sameView: () => true, fetchJson: () => response.promise,
    rebuildStream() {}, updateOlderButton() {}, computeGap() {}, hidePlaceholder() {}, updateJump() {},
    noteFail: () => { throw new Error("reply jump failed"); },
  });
  const first = jumpToSeq(4);
  await jumpToSeq(10);
  response.resolve({ messages: [{ seq: 4 }] });
  await first;
  expect(scrolled).toEqual([10]);
  expect(focused).toEqual([10]);
  expect(state.msgs).toEqual([{ seq: 10 }]);
  expect(state.historicalWindow).toBeFalsy();
});

test.each(["automatic", "explicit"])("%s read acknowledgements cannot regress the marker", async (kind) => {
  const h = makeReadHarness();
  const first = kind === "automatic" ? h.maybeMarkRead() : h.markAll();
  h.state.msgs = [{ seq: 2400 }];
  const second = kind === "automatic" ? h.maybeMarkRead() : h.markAll();
  h.replies[1].resolve({ last_read_seq: 2400 });
  await second;
  await Promise.resolve();
  h.replies[0].resolve({ last_read_seq: 400 });
  await first;
  await Promise.resolve();
  expect(h.state.marker).toBe(2400);
  h.state.noOlderHistory = false;
  h.state.msgs = [{ seq: 2000 }, { seq: 2400 }];
  h.computeGap();
  expect(h.state.gap).toBe(false);
});

test.each([{}, { last_read_seq: null }, { last_read_seq: -1 }, { last_read_seq: 1.5 }, { last_read_seq: Infinity }, { last_read_seq: Number.MAX_SAFE_INTEGER + 1 }])(
  "invalid acknowledgement %j cannot poison automatic or explicit read state", async (payload) => {
    for (const explicit of [false, true]) {
      const h = makeReadHarness();
      const pending = explicit ? h.markAll() : h.maybeMarkRead();
      h.replies[0].resolve(payload);
      await pending;
      await Promise.resolve();
      expect(h.state.marker).toBe(0);
    }
  },
);

test.each([undefined, NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "an invalid existing marker %s cannot initiate a read", (marker) => {
    const h = makeReadHarness();
    h.state.marker = marker;
    h.maybeMarkRead();
    void h.markAll();
    expect(h.replies).toHaveLength(0);
  },
);

test.each(["automatic", "explicit"])("%s acknowledgements cannot update another identity", async (kind) => {
  const h = makeReadHarness();
  const pending = kind === "automatic" ? h.maybeMarkRead() : h.markAll();
  h.changeIdentity("human-next-1");
  h.replies[0].resolve({ last_read_seq: 400 });
  await pending;
  await Promise.resolve();
  expect(h.state.marker).toBe(0);
});

test.each([undefined, null, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  "marker bootstrap rejects invalid seq %s and leaves a retryable unknown baseline", async (last_read_seq) => {
    const state = {
      current: { id: 1 }, roomEpoch: 1, marker: -1, markerIdent: null,
      markerLoading: false, markerRetryKey: "", markerRetryAt: 0,
    };
    const fetchMarker = compile("fetchMarker", "async function fetchMarker()", "function maybeMarkRead()", {
      state, identity: () => "human-reader-1", joinedHere: () => true,
      fetchJson: async () => ({ joined: true, last_read_seq }),
      sameView: () => true, computeGap() {}, maybeMarkRead() {},
    });
    await fetchMarker();
    expect(state.marker).toBe(-1);
    expect(state.markerIdent).toBeNull();
    expect(state.markerRetryKey).not.toBe("");
    expect(state.markerLoading).toBe(false);
  },
);

test("saved rooms are resolved outside the capped sidebar without retaining deleted ids", async () => {
  const stored = new Map([["room", JSON.stringify({ id: 7 })]]);
  const requests = [];
  let response = { room: { id: 7, name: "buried-room", pinned: "full" } };
  let failure = null;
  const state = { rooms: [] };
  const resolveSavedRoom = compile(
    "resolveSavedRoom",
    "async function resolveSavedRoom()",
    "async function initializeViewer()",
    {
      state,
      ROOM_KEY: "room",
      localStorage: {
        getItem: (key) => stored.get(key) ?? null,
        removeItem: (key) => stored.delete(key),
      },
      async fetchJson(url) {
        requests.push(url);
        if (failure) throw failure;
        return response;
      },
    },
  );

  await expect(resolveSavedRoom()).resolves.toEqual(response.room);
  expect(requests).toEqual(["/api/room?id=7"]);

  const listed = { id: 7, name: "listed-room" };
  state.rooms = [listed];
  requests.length = 0;
  await expect(resolveSavedRoom()).resolves.toBe(listed);
  expect(requests).toEqual([]);

  state.rooms = [];
  response = { room: null };
  await expect(resolveSavedRoom()).resolves.toBeNull();
  expect(stored.has("room")).toBe(false);

  stored.set("room", JSON.stringify({ id: 7 }));
  failure = new Error("temporary outage");
  await expect(resolveSavedRoom()).rejects.toThrow("temporary outage");
  expect(stored.has("room")).toBe(true);

  const initialization = section("async function initializeViewer()", "setInterval(() => {");
  expect(initialization).toContain("const room = await resolveSavedRoom();");
});

test("room filters expose late description matches and preserve partial words and literal punctuation", () => {
  const showMatch = compile("showRoomMatch", "function showRoomMatch(", "function renderRooms(", {
    flat: compile("flat", "function flat(", "function label(", {}),
    document: { createElement: (tag) => ({ tag }) },
  });
  const parts = [];
  const node = { append: (...values) => parts.push(...values) };
  showMatch(node, "long description ".repeat(10) + "Snapshotting " + "after ".repeat(12), "snapshot", true);
  expect(parts[0]).toMatch(/^\.\.\..{0,22}$/);
  expect(parts[1]).toEqual({ tag: "mark", textContent: "Snapshot" });
  expect(parts[2]).toMatch(/^ting after .*\.\.\.$/);
  parts.length = 0;
  showMatch(node, "Weekly [API] review", "[api]", false);
  expect(parts).toEqual(["Weekly ", { tag: "mark", textContent: "[API]" }, " review"]);
});

test("room filter exact lookups cancel and ignore stale responses", async () => {
  const state = {
    rooms: [],
    roomFilterRooms: [],
    roomFilterQuery: "",
    roomFilterPending: false,
    roomFilterFailed: false,
  };
  const el = { filter: { value: "" }, rooms: { scrollTop: 240 } };
  const scheduled = [];
  const delays = [];
  const requests = [];
  let renders = 0;
  const filterRooms = Function(
    "state",
    "el",
    "renderRooms",
    "requestJson",
    "setTimeout",
    "clearTimeout",
    "AbortController",
    `"use strict";\n${section("const ROOM_FILTER_DELAY_MS = 200;", "// Confirm a room really is deleted")}\nreturn filterRooms;`,
  )(
    state,
    el,
    () => { renders++; },
    (url, _options, controller) => {
      const reply = deferred();
      requests.push({ url, controller, reply });
      return reply.promise;
    },
    (callback, delay) => {
      scheduled.push(callback);
      delays.push(delay);
      return scheduled.length;
    },
    () => {},
    AbortController,
  );

  el.filter.value = "buried room's canonical";
  filterRooms();
  expect(el.rooms.scrollTop).toBe(0);
  expect(state).toMatchObject({
    roomFilterQuery: "buried room's canonical",
    roomFilterPending: true,
    roomFilterFailed: false,
  });
  expect(delays).toEqual([200]);
  const firstRun = scheduled.shift()();
  await Promise.resolve();
  expect(requests[0].url).toBe("/api/rooms?exact=buried%20room's%20canonical");

  el.filter.value = "new-room";
  filterRooms();
  expect(requests[0].controller.signal.aborted).toBe(true);
  requests[0].reply.resolve({ rooms: [{ id: 1, name: "stale" }] });
  await firstRun;
  expect(state.roomFilterRooms).toEqual([]);

  const secondRun = scheduled.shift()();
  await Promise.resolve();
  const fresh = { id: 2, name: "new-room" };
  requests[1].reply.resolve({ rooms: [fresh] });
  await secondRun;
  expect(state).toMatchObject({
    roomFilterRooms: [fresh],
    roomFilterQuery: "new-room",
    roomFilterPending: false,
    roomFilterFailed: false,
  });

  el.filter.value = "unavailable-room";
  filterRooms();
  const failedRun = scheduled.shift()();
  await Promise.resolve();
  requests[2].reply.resolve({ rooms: [], error: "database unavailable" });
  await failedRun;
  expect(state).toMatchObject({
    roomFilterRooms: [],
    roomFilterQuery: "unavailable-room",
    roomFilterPending: false,
    roomFilterFailed: true,
  });

  state.rooms = [fresh];
  el.filter.value = fresh.name;
  filterRooms();
  expect(scheduled).toEqual([]);
  expect(state.roomFilterPending).toBe(false);
  expect(renders).toBeGreaterThanOrEqual(4);

  const rendering = section("function renderRooms()", "const ROOM_FILTER_DELAY_MS = 200;");
  expect(rendering).toContain("for (const room of state.roomFilterRooms)");
  expect(rendering).toContain("No listed rooms match.");
  expect(source).toContain('el.filter.addEventListener("input", filterRooms);');
});

test("the main pane explains an empty database and recovers when the first room appears", async () => {
  const messages = [];
  let data = { rooms: [] };
  const loadRooms = compile("loadRooms", "async function loadRooms()", "function attentionPastFact(", {
    state: { current: null },
    el: { placeholder: { hidden: false } },
    stickyPlaceholder: false,
    fetchJson: async () => data,
    noteOk() {}, noteFail() {}, renderRooms() {},
    showPlaceholder: (...args) => messages.push(args),
  });
  await loadRooms();
  expect(messages.at(-1)).toEqual(["No rooms yet", expect.stringContaining("create a room")]);
  data = { rooms: [{ id: 1, name: "first" }] };
  await loadRooms();
  expect(messages.at(-1)[0]).toBe("Choose a room");
  data = { rooms: [], error: "missing chat file" };
  await loadRooms();
  expect(messages.at(-1)).toEqual(["No database yet.", "missing chat file"]);
});

test("periodic room detail refresh removes stale pins and rejects older responses", async () => {
  const summary = {
    id: 7,
    name: "selected-room",
    description: "short description",
    members: 2,
    last_activity: null,
    last_seq: null,
  };
  const state = {
    loadingRooms: false,
    rooms: [],
    current: {
      ...summary,
      description: "full description",
      pinned: "old instructions",
      handoff: {
        revision: 1,
        updated_by: "selector",
        updated_at: "2026-12-04 00:00:00",
        source: { seq: 3, available: true },
      },
    },
    roomEpoch: 4,
    roomDetailGeneration: 0,
  };
  const detailCalls = [];
  const goneCalls = [];
  let list = [summary];
  const loadRooms = compile(
    "loadRooms",
    "async function loadRooms()",
    "function renderRoomHead()",
    {
      state,
      fetchJson: async () => ({ rooms: list }),
      noteOk() {},
      noteFail() {},
      showPlaceholder() {},
      renderRoomHead() {},
      renderRooms() {},
      fetchRoomDetail: (room, epoch) => {
        detailCalls.push({ room: structuredClone(room), epoch });
      },
      confirmRoomGone: (room) => { goneCalls.push(room.id); },
      el: { placeholder: { hidden: true } },
      stickyPlaceholder: false,
    },
  );

  await loadRooms();
  expect(state.current).toMatchObject({
    id: 7,
    members: 2,
    description: "full description",
    pinned: "old instructions",
    handoff: expect.objectContaining({ revision: 1 }),
  });
  expect(detailCalls).toEqual([{
    room: expect.objectContaining({
      id: 7,
      pinned: "old instructions",
      handoff: expect.objectContaining({ revision: 1 }),
    }),
    epoch: 4,
  }]);
  expect(goneCalls).toEqual([]);

  list = [];
  await loadRooms();
  expect(goneCalls).toEqual([7]);
  expect(detailCalls).toHaveLength(2);

  const responses = [];
  let renders = 0;
  const fetchRoomDetail = compile(
    "fetchRoomDetail",
    "async function fetchRoomDetail(room, epoch)",
    "// ---- wiring",
    {
      state,
      fetchJson() {
        const response = deferred();
        responses.push(response);
        return response.promise;
      },
      sameView: (room, epoch) =>
        room.id === state.current?.id && epoch === state.roomEpoch,
      renderRoomHead: () => { renders++; },
    },
  );

  const room = state.current;
  const older = fetchRoomDetail(room, state.roomEpoch);
  const newer = fetchRoomDetail(room, state.roomEpoch);
  responses[1].resolve({ room: { ...summary, pinned: null } });
  await newer;
  expect(state.current.pinned).toBeNull();
  expect(renders).toBe(1);

  responses[0].resolve({ room: { ...summary, pinned: "old instructions" } });
  await older;
  expect(state.current.pinned).toBeNull();
  expect(renders).toBe(1);

  const failed = fetchRoomDetail(state.current, state.roomEpoch);
  responses[2].reject(new Error("temporary outage"));
  await failed;
  const retry = fetchRoomDetail(state.current, state.roomEpoch);
  responses[3].resolve({ room: { ...summary, pinned: "replacement" } });
  await retry;
  expect(state.current.pinned).toBe("replacement");
  expect(renders).toBe(2);
});

test("room head renders handoff provenance, missing sources, and source jumps", () => {
  const state = {
    current: {
      id: 7,
      name: "selected-room",
      description: "full description",
      members: 2,
      pinned: null,
      handoff: {
        revision: 4,
        updated_by: "selector-agent",
        updated_at: "2026-12-04 01:02:03",
        source: {
          seq: 17,
          from: "source-agent",
          available: true,
          author_retired: true,
          author_missing: false,
        },
      },
    },
    searchMode: true,
  };
  const node = () => ({ hidden: false, textContent: "", disabled: false, title: "" });
  const el = {
    roomHead: node(),
    roomName: node(),
    roomDesc: node(),
    roomStats: node(),
    mobileTitle: node(),
    mobileDescription: node(),
    pinned: node(),
    pinnedPreview: node(),
    pinnedBody: node(),
    handoff: node(),
    handoffDetails: node(),
    handoffPreview: node(),
    handoffInfo: node(),
    handoffOpen: node(),
  };
  const renderRoomHead = compile(
    "renderRoomHead",
    "function renderRoomHead()",
    "// ---- stream",
    { state, el, flat: (value) => value },
  );
  renderRoomHead();
  expect(el.mobileDescription.textContent).toBe("full description");
  expect(el.handoff.hidden).toBe(false);
  expect(el.handoffPreview.textContent).toBe("source-agent (retired)");
  expect(el.handoffInfo.textContent).toContain("Message #17 from source-agent (retired)");
  expect(el.handoffInfo.textContent).toContain("Selected by selector-agent");
  expect(el.handoffInfo.textContent).toContain("revision 4");
  expect(el.handoffOpen).toMatchObject({
    disabled: false,
    textContent: "View #17",
    title: "Open message #17",
  });

  state.current.handoff.source.available = false;
  state.current.handoff.source.author_retired = false;
  state.current.handoff.source.author_missing = true;
  renderRoomHead();
  expect(el.handoffInfo.textContent).toContain("author record missing");
  expect(el.handoffPreview.textContent).toBe("source-agent (author record missing)");
  expect(el.handoffOpen.textContent).toBe("#17 unavailable");
  expect(el.handoffInfo.textContent).toContain("Source is no longer available");
  expect(el.handoffOpen.disabled).toBe(true);

  const exits = [];
  const jumps = [];
  const openHandoffSource = compile(
    "openHandoffSource",
    "function openHandoffSource()",
    "// Build the DOM nodes",
    {
      state,
      exitSearch: (bottom) => exits.push(bottom),
      jumpToSeq: (seq) => jumps.push(seq),
    },
  );
  openHandoffSource();
  expect(exits).toEqual([]);
  expect(jumps).toEqual([]);
  state.current.handoff.source.available = true;
  openHandoffSource();
  expect(exits).toEqual([false]);
  expect(jumps).toEqual([17]);

  state.current.handoff.source = null;
  el.handoffDetails.open = true;
  renderRoomHead();
  expect(el.handoffDetails.open).toBe(false);
  expect(el.handoff.hidden).toBe(true);
  expect(el.handoffOpen.disabled).toBe(true);
});

test("directed-attention paging is explicit, bounded, and stale-safe", async () => {
  const row = (agent, room = 1) => ({
    agent_id: agent,
    room_id: room,
    room_name: `room-${room}`,
    directed_unread: 1,
    oldest_seq: 2,
    oldest_unix: 1_700_000_000,
    idle_seconds: 5,
    last_read_seq: 0,
  });
  const cursor = {
    oldest_unix: 1_700_000_000,
    agent_id: "agent-a",
    room_id: 1,
  };
  const state = {
    sidebarMode: "attention",
    attentionRows: [],
    attentionNextAfter: null,
    attentionPage: 0,
    attentionLoaded: false,
    attentionLoading: false,
    attentionError: "",
    attentionGeneration: 0,
    attentionController: null,
  };
  const requests = [];
  let renders = 0;
  const loadAttentionPage = compile(
    "loadAttentionPage",
    "async function loadAttentionPage(reset)",
    "async function openAttentionRow(row)",
    {
      state,
      ATTENTION_PAGE: 50,
      AbortController,
      renderAttention: () => { renders++; },
      validAttentionRow: (value) => value?.directed_unread >= 1,
      validAttentionCursor: (value) => value?.room_id >= 1,
      requestJson(url, _options, controller) {
        const reply = deferred();
        requests.push({ url, controller, reply });
        return reply.promise;
      },
    },
  );

  const first = loadAttentionPage(true);
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe("/api/attention?limit=50");
  await loadAttentionPage(false);
  expect(requests).toHaveLength(1);
  requests[0].reply.resolve({
    pending: [row("agent-a")],
    truncated: true,
    next_after: cursor,
  });
  await first;
  expect(state).toMatchObject({
    attentionRows: [row("agent-a")],
    attentionNextAfter: cursor,
    attentionPage: 1,
    attentionLoaded: true,
    attentionLoading: false,
  });

  const second = loadAttentionPage(false);
  expect(requests[1].url).toBe(
    "/api/attention?limit=50" +
      "&after_oldest_unix=1700000000&after_agent_id=agent-a&after_room_id=1",
  );
  requests[1].reply.resolve({ pending: [row("agent-b", 2)], truncated: false });
  await second;
  expect(state.attentionRows).toEqual([row("agent-b", 2)]);
  expect(state.attentionRows).not.toContainEqual(row("agent-a"));
  expect(state).toMatchObject({ attentionNextAfter: null, attentionPage: 2 });

  const failed = loadAttentionPage(true);
  requests[2].reply.reject(new Error("offline"));
  await failed;
  expect(state.attentionRows).toEqual([row("agent-b", 2)]);
  expect(state.attentionError).toContain("Counts may be out of date");

  state.attentionNextAfter = cursor;
  const stale = loadAttentionPage(false);
  const fresh = loadAttentionPage(true);
  expect(requests[3].controller.signal.aborted).toBe(true);
  requests[3].reply.resolve({ pending: [row("stale")], truncated: false });
  requests[4].reply.resolve({ pending: [row("fresh")], truncated: false });
  await Promise.all([stale, fresh]);
  expect(state).toMatchObject({
    attentionRows: [row("fresh")],
    attentionPage: 1,
    attentionError: "",
    attentionLoading: false,
  });
  expect(renders).toBeGreaterThan(0);
});

test("directed-attention rendering distinguishes empty, partial, and failed state", () => {
  function node(tag = "div") {
    let text = "";
    const value = {
      tag,
      children: [],
      listeners: {},
      style: {},
      attributes: {},
      className: "",
      disabled: false,
      scrollTop: 0,
      classList: {
        add(name) {
          value.className += (value.className ? " " : "") + name;
        },
      },
      append(...children) {
        value.children.push(...children);
      },
      addEventListener(name, callback) {
        value.listeners[name] = callback;
      },
      setAttribute(name, attribute) {
        value.attributes[name] = attribute;
      },
      get textContent() {
        return text;
      },
      set textContent(next) {
        text = String(next);
        value.children = [];
      },
    };
    return value;
  }
  const flatten = (value) =>
    value.textContent + value.children.map((child) => flatten(child)).join("");
  const el = { rooms: node("nav") };
  const state = {
    attentionRows: [],
    attentionNextAfter: null,
    attentionPage: 1,
    attentionLoaded: true,
    attentionLoading: false,
    attentionError: "",
  };
  const opened = [];
  const renderAttention = compile(
    "renderAttention",
    "function attentionPastFact(",
    "async function loadAttentionPage(reset)",
    {
      state,
      el,
      document: { createElement: node },
      Date: { now: () => 1_700_000_120_000 },
      hue: () => 42,
      loadAttentionPage() {},
      openAttentionRow: (value) => opened.push(value),
    },
  );

  renderAttention();
  expect(flatten(el.rooms)).toContain(
    "No unread mentions or replies for current members. Work may still be in progress.",
  );

  const pending = {
    agent_id: "reviewer",
    room_id: 4,
    room_name: "review-room",
    directed_unread: 3,
    oldest_seq: 9,
    oldest_unix: 1_700_000_000,
    idle_seconds: 180,
    last_read_seq: 2,
  };
  state.attentionRows = [pending];
  state.attentionNextAfter = {
    oldest_unix: pending.oldest_unix,
    agent_id: pending.agent_id,
    room_id: pending.room_id,
  };
  state.attentionScrollToTop = true;
  el.rooms.scrollTop = 80;
  renderAttention();
  expect(el.rooms.scrollTop).toBe(0);
  const partial = flatten(el.rooms);
  expect(partial).toContain("Page 1. More results available.");
  expect(partial).toContain("#review-room");
  expect(partial).toContain("3 unread");
  expect(partial).toContain("Oldest #9, 2m ago");
  expect(partial).toContain("Client activity 3m ago\nNo watcher detected");
  expect(partial).not.toMatch(/\b(?:working|stalled|awake|finished)\b/i);
  for (const [mode, label] of [
    ["once", "One-time nudge armed"], ["filtered_once", "Filtered one-time nudge armed"],
    ["recurring", "Recurring nudges armed"],
  ]) {
    pending.armed_nudge = mode;
    renderAttention();
    expect(flatten(el.rooms)).toContain("No watcher detected\n" + label);
  }
  pending.background_watcher = { mentions_only: true, all_rooms: false };
  renderAttention();
  expect(flatten(el.rooms)).toContain("Watcher for this room (mentions only)\nRecurring nudges armed");
  pending.last_nudge_issue = "queued_resume_failed";
  renderAttention();
  expect(flatten(el.rooms)).toContain("Last notice queued but resume failed");
  pending.last_nudge_issue = "unconfirmed";
  renderAttention();
  expect(flatten(el.rooms)).toContain("Recurring nudges armed\nLast delivery unconfirmed");
  state.attentionSizeTrimmed = true;
  renderAttention();
  expect(flatten(el.rooms)).toContain(
    "Page size limit reached. More results available.",
  );
  const card = el.rooms.children.find((child) => child.className.includes("attention-card"));
  card.listeners.click();
  expect(opened).toEqual([pending]);

  state.attentionError = "Could not refresh unread messages. Counts may be out of date.";
  renderAttention();
  const failed = flatten(el.rooms);
  expect(failed).toContain("Counts may be out of date");
  expect(failed).toContain("reviewer");
  expect(source).toContain('id="attention-mode"');
  expect(section("setInterval(() => {", "initializeViewer().catch")).not.toContain(
    "loadAttentionPage",
  );
});

test("directed-attention navigation ignores stale room responses", async () => {
  const state = {
    sidebarMode: "attention",
    attentionNavigationGeneration: 0,
    attentionError: "",
  };
  const responses = [];
  const modes = [];
  const rooms = [];
  const jumps = [];
  let renders = 0;
  const openAttentionRow = compile(
    "openAttentionRow",
    "async function openAttentionRow(row)",
    "function setSidebarMode(mode)",
    {
      state,
      fetchJson() {
        const response = deferred();
        responses.push(response);
        return response.promise;
      },
      setSidebarMode: (mode) => modes.push(mode),
      openRoom: (room) => rooms.push(room),
      jumpToSeq: (seq) => jumps.push(seq),
      renderAttention: () => { renders++; },
    },
  );
  const first = openAttentionRow({ room_id: 1, oldest_seq: 10 });
  const second = openAttentionRow({ room_id: 2, oldest_seq: 20 });
  responses[0].resolve({ room: { id: 1, name: "stale" } });
  await first;
  expect(rooms).toEqual([]);
  responses[1].resolve({ room: { id: 2, name: "current" } });
  await second;
  expect(modes).toEqual(["rooms"]);
  expect(rooms).toEqual([{ id: 2, name: "current" }]);
  expect(jumps).toEqual([20]);

  const deleted = openAttentionRow({ room_id: 3, oldest_seq: 30 });
  responses[2].resolve({ room: null });
  await deleted;
  expect(state.attentionError).toContain("no longer exists");
  expect(renders).toBe(1);
});

let directory;
let store;
let server;
let base;
let room;
let human;
let databaseKey;

async function startViewer(path) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../web/server.mjs", import.meta.url))], {
    env: { ...process.env, AGENT_CHAT_DB: path, AGENT_CHAT_VIEWER_PORT: "0" },
    stdio: ["ignore", "pipe", "ignore", "ipc"],
  });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("web server did not start"));
    }, 5000);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-4096);
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) { clearTimeout(timer); resolve(match[0]); }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("web server exited")); });
  });
  return { child, url };
}

async function stopViewer(child) {
  if (child?.exitCode === null && child?.signalCode === null) {
    const exited = once(child, "exit");
    const fallback = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      child.disconnect();
      await exited;
    } finally {
      clearTimeout(fallback);
    }
  }
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "aichat-web-audit-"));
  const path = join(directory, "chat.db");
  store = new ChatStore(path);
  room = mkRoom(store, "web-audit").id;
  ({ child: server, url: base } = await startViewer(path));
  databaseKey = (await (await fetch(base + "/api/context")).json()).database_key;
  const joined = await post("/api/join", { room, base_name: "web-auditor", operation_id: randomUUID() });
  expect(joined.status).toBe(200);
  human = joined.data.agent_id;
});

afterAll(async () => {
  await stopViewer(server);
  store?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test("a restored copy refuses old tabs and writes without a database key", async () => {
  const copy = join(directory, "restored.db");
  await store.db.backup(copy);
  const viewer = await startViewer(copy);
  try {
    const ctx = await (await fetch(viewer.url + "/api/context")).json();
    expect(ctx.database_id).toBe(store.databaseId());
    expect(ctx.database_key).not.toBe(databaseKey);
    const headers = { "X-Agent-Chat-Database": databaseKey };
    expect((await fetch(viewer.url + "/api/rooms", { headers })).status).toBe(412);
    for (const action of ["read", "post", "leave", "delete-room"]) {
      const body = JSON.stringify({ room, agent_id: human, body: "stale", seq: 0, confirm: true });
      for (const h of [headers, {}]) {
        expect((await fetch(viewer.url + "/api/" + action, { method: "POST", headers: h, body })).status).toBe(412);
      }
    }
    expect((await post("/api/post", { room, agent_id: human, body: "fresh" }, viewer.url)).data.seq).toBe(1);
  } finally {
    await stopViewer(viewer.child);
  }
});

test("a browser name with spaces gets an example the viewer accepts", async () => {
  const result = await post("/api/join", { room, base_name: "Sam Lee", operation_id: randomUUID() });
  expect(result.status).toBe(400);
  expect(result.data.error).toContain("base_name");
  const el = { joinBtn: {}, joinChangeBtn: {}, joinName: { value: "Sam Lee" }, joinError: {} };
  const join = compile("joinCurrent", "async function joinCurrent()", "async function leaveCurrent()", {
    state: { current: { id: room } }, el, identity: () => null, sameView: () => true,
    async withMembershipLock() { throw new Error(result.data.error); },
  });
  await join();
  expect(el.joinError.textContent).toMatch(/^Your name .*sam-lee/);
  expect(el.joinError.textContent).not.toContain("base_name");
});

test("other-tab membership refresh replaces controls bound to the old epoch", () => {
  const state = { current: { id: 1 }, roomEpoch: 8 };
  let listener;
  let buttonEpoch = state.roomEpoch;
  const bindings = {
    window: { addEventListener: (_, fn) => { listener = fn; } }, databaseId: "db",
    JOINED_KEY: "joined", IDENT_KEY: "identity", GHOST_KEY: "ghost", SEEN_KEY: "seen",
    renderComposer() {}, computeGap() {}, fetchMarker() {}, state,
    rebuildStream() { buttonEpoch = state.roomEpoch; },
  };
  Function(...Object.keys(bindings), section('window.addEventListener("storage"', "let viewerInitialized"))(...Object.values(bindings));
  listener({ key: "joined" });
  expect(buttonEpoch).toBe(state.roomEpoch);
});

test("viewer explains incompatible context and recovers on a compatible retry", async () => {
  const current = await (await fetch(base + "/api/context")).json();
  const banner = { hidden: true };
  const opened = [];
  let context, message;
  const init = compile("initializeViewer", "function checkViewerVersion(", "setInterval(() => {", {
    document: { getElementById: () => banner },
    viewerInitialized: false, initialization: null, databaseId: null, databaseKey: null, state: {},
    requestJson: async () => context,
    showPlaceholder: (title, hint) => { message = title + " " + hint; },
    setDatabaseScope: id => opened.push(id),
    loadSeen() {}, reloadIdentityState() {}, recoverPendingAllocation() {}, loadRooms() {}, resolveSavedRoom() {},
  });
  for (const [response, expected] of [
    [{ database_id: null }, "Waiting for database."],
    [{ ...current, viewer_api: 1 }, "Viewer version mismatch."],
    [{ ...current, database_key: undefined }, "Could not verify the database."],
    [{ ...current, database_key: "abc" }, "Could not verify the database."],
  ]) {
    context = response;
    expect(await init()).toBe(false);
    expect(message).toContain(expected);
    if (context.database_id) expect(message).toMatch(/reload/i);
    expect(opened).toEqual([]);
  }
  context = current;
  expect(await init()).toBe(true);
  expect(opened).toEqual([current.database_id]);
  expect(banner.hidden).toBe(true);
});

test("a busy viewer port never implies the selected database is already served", async () => {
  const path = join(directory, "other-port.db");
  new ChatStore(path).close();
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../web/server.mjs", import.meta.url))], {
    env: { ...process.env, AGENT_CHAT_DB: path, AGENT_CHAT_VIEWER_PORT: new URL(base).port },
    encoding: "utf8", timeout: 5000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/different database.*AGENT_CHAT_VIEWER_PORT=0/);
  expect((await (await fetch(base + "/api/context")).json()).database_key).toBe(databaseKey);
});

test("viewer context is stable across restart and distinct for a fresh database", async () => {
  const current = await (await fetch(base + "/api/context")).json();
  expect(current.viewer_api).toBe(2);
  const banner = { hidden: true };
  const check = compile("checkViewerVersion", "function checkViewerVersion(", "async function initializeViewer()", {
    document: { getElementById: (id) => id === "viewer-update" ? banner : null },
  });
  check({ database_id: null, error: "No database" });
  expect(banner.hidden).toBe(true);
  check({ database_id: current.database_id });
  expect(banner.hidden).toBe(false);
  check(current);
  expect(banner.hidden).toBe(true);
  check({ ...current, viewer_api: 3 });
  expect(banner.hidden).toBe(false);
  expect(source).toContain("checkViewerVersion(context);");
  expect(current.database_id).toMatch(/^[0-9a-f]{32}$/);
  let sameViewer;
  let otherViewer;
  let otherStore;
  try {
    sameViewer = await startViewer(store.path);
    expect(
      (await (await fetch(sameViewer.url + "/api/context")).json()).database_id,
    ).toBe(current.database_id);
    await stopViewer(sameViewer.child);
    sameViewer = await startViewer(store.path);
    expect(
      (await (await fetch(sameViewer.url + "/api/context")).json()).database_id,
    ).toBe(current.database_id);

    expect((await (await fetch(sameViewer.url + "/api/context")).json()).database_key).toBe(databaseKey);
    const otherPath = join(directory, "other-context.db");
    otherStore = new ChatStore(otherPath);
    otherViewer = await startViewer(otherPath);
    const other = await (await fetch(otherViewer.url + "/api/context")).json();
    expect(other.database_id).toMatch(/^[0-9a-f]{32}$/);
    expect(other.database_id).not.toBe(current.database_id);
  } finally {
    await stopViewer(sameViewer?.child);
    await stopViewer(otherViewer?.child);
    otherStore?.close();
  }
});

test("attention endpoint reports an unavailable database instead of an empty queue", async () => {
  const missing = join(directory, `missing-attention-${randomUUID()}.db`);
  const viewer = await startViewer(missing);
  try {
    const response = await fetch(viewer.url + "/api/attention");
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.pending).toEqual([]);
    expect(data.error).toMatch(/database/i);
  } finally {
    await stopViewer(viewer.child);
  }
});

test("attention endpoint matches pendingDirected across pages without moving markers", async () => {
  const isolated = new ChatStore(join(directory, `attention-${randomUUID()}.db`));
  let viewer;
  try {
    const firstRoom = mkRoom(isolated, "attention-first");
    const secondRoom = mkRoom(isolated, "attention-second");
    const sender = mkMember(isolated, firstRoom.id, "attention-sender");
    isolated.joinRoom(secondRoom.id, sender);

    const directed = Array.from({ length: 6 }, (_, index) =>
      mkMember(
        isolated,
        firstRoom.id,
        `attention-reader-${String(index).padStart(2, "0")}`,
      ));
    for (const recipient of directed) {
      isolated.postMessage(
        firstRoom.id,
        sender,
        `directed to ${recipient}`,
        "text",
        [recipient],
        null,
        null,
      );
    }
    isolated.joinRoom(secondRoom.id, directed[0]);
    isolated.postMessage(
      secondRoom.id,
      sender,
      "same recipient, second room",
      "text",
      [directed[0]],
      null,
      null,
    );

    const replyRecipient = mkMember(isolated, firstRoom.id, "attention-reply");
    const parent = isolated.postMessage(
      firstRoom.id,
      replyRecipient,
      "parent",
      "text",
      null,
      null,
      null,
    );
    isolated.postMessage(
      firstRoom.id,
      sender,
      "reply",
      "text",
      null,
      parent.seq,
      null,
    );

    const ambient = mkMember(isolated, firstRoom.id, "attention-ambient");
    isolated.postMessage(firstRoom.id, sender, "ambient", "text", null, null, null);
    const own = mkMember(isolated, firstRoom.id, "attention-own");
    isolated.postMessage(firstRoom.id, own, "self mention", "text", [own], null, null);
    const read = mkMember(isolated, firstRoom.id, "attention-read");
    const readPost = isolated.postMessage(
      firstRoom.id,
      sender,
      "read but unresolved",
      "text",
      [read],
      null,
      null,
    );
    isolated.markRead(firstRoom.id, read, readPost.seq);
    const left = mkMember(isolated, firstRoom.id, "attention-left");
    isolated.postMessage(firstRoom.id, sender, "left", "text", [left], null, null);
    isolated.leaveRoom(firstRoom.id, left);

    const retiredConnection = randomUUID();
    const retired = isolated.identifyPersona({
      connectionId: retiredConnection,
      brand: "testbrand",
      model: "testmodel",
      version: "1",
      description: null,
      expected: null,
      nextCandidateId: () => "attention-retired",
    }).persona.id;
    isolated.joinRoom(firstRoom.id, retired);
    isolated.postMessage(firstRoom.id, sender, "retired", "text", [retired], null, null);
    expect(
      isolated.retireConnection({
        agentId: retired,
        connectionId: retiredConnection,
      }),
    ).toBe(true);

    isolated.db
      .prepare("UPDATE messages SET created_at = '2020-01-02 03:04:05'")
      .run();
    const expected = isolated.pendingDirected(100).pending;
    expect(expected).toHaveLength(8);
    expect(new Set(expected.map((entry) => entry.oldest_unix)).size).toBe(1);
    const expectedIds = new Set(expected.map((entry) => entry.agent_id));
    for (const recipient of [...directed, replyRecipient]) {
      expect(expectedIds.has(recipient)).toBe(true);
    }
    for (const recipient of [ambient, own, read, left, retired]) {
      expect(expectedIds.has(recipient)).toBe(false);
    }

    const membershipSnapshot = () => isolated.db
      .prepare(
        `SELECT room_id, agent_id, joined_at, last_read_seq, last_seen, left_at, role
         FROM memberships ORDER BY room_id, agent_id`,
      )
      .all();
    const before = membershipSnapshot();
    viewer = await startViewer(isolated.path);
    const actual = [];
    let after = null;
    for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
      let path = "/api/attention?limit=2";
      if (after) {
        path += `&after_oldest_unix=${after.oldest_unix}` +
          `&after_agent_id=${encodeURIComponent(after.agent_id)}` +
          `&after_room_id=${after.room_id}`;
      }
      const response = await fetch(viewer.url + path);
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(JSON.stringify(page).length).toBeLessThan(3000);
      actual.push(...page.pending);
      if (!page.truncated) {
        expect(page.next_after).toBeUndefined();
        break;
      }
      expect(page.pending.at(-1)).toMatchObject(page.next_after);
      after = page.next_after;
    }
    // This fixture has no notification snapshots or watcher locks.
    expect(actual.every(row => row.background_watcher === null && row.armed_nudge === null)).toBe(true);
    const durable = (rows) =>
      rows.map(({ idle_seconds: _idleSeconds, background_watcher: _watcher, armed_nudge: _nudge, ...entry }) => entry);
    expect(durable(actual)).toEqual(durable(expected));
    expect(membershipSnapshot()).toEqual(before);

    const partialCursor = await fetch(
      viewer.url + "/api/attention?after_oldest_unix=1",
    );
    expect(partialCursor.status).toBe(400);
    const controlCursor = await fetch(
      viewer.url +
        "/api/attention?after_oldest_unix=1&after_agent_id=%01&after_room_id=1",
    );
    expect(controlCursor.status).toBe(400);
    expect((await fetch(viewer.url + "/api/attention?limit=101")).status).toBe(400);

    const firstPage = await (
      await fetch(viewer.url + "/api/attention?limit=1")
    ).json();
    const liveCursor = firstPage.next_after;
    const readDuringSweep = expected.find(
      (entry) =>
        entry.room_id === firstRoom.id &&
        entry.agent_id !== firstPage.pending[0].agent_id,
    );
    isolated.markRead(readDuringSweep.room_id, readDuringSweep.agent_id);
    isolated.deleteRoom(secondRoom.id, sender);
    const late = mkMember(isolated, firstRoom.id, "zz-attention-late");
    const latePost = isolated.postMessage(
      firstRoom.id,
      sender,
      "posted during sweep",
      "text",
      [late],
      null,
      null,
    );
    isolated.db
      .prepare(
        "UPDATE messages SET created_at = '2021-01-02 03:04:05' WHERE room_id = ? AND seq = ?",
      )
      .run(firstRoom.id, latePost.seq);
    const livePath = viewer.url + "/api/attention?limit=100" +
      `&after_oldest_unix=${liveCursor.oldest_unix}` +
      `&after_agent_id=${encodeURIComponent(liveCursor.agent_id)}` +
      `&after_room_id=${liveCursor.room_id}`;
    const live = await (await fetch(livePath)).json();
    expect(live.pending).toEqual(
      expect.arrayContaining([expect.objectContaining({ agent_id: late })]),
    );
    expect(live.pending).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agent_id: readDuringSweep.agent_id,
          room_id: readDuringSweep.room_id,
        }),
      ]),
    );
    expect(live.pending.some((entry) => entry.room_id === secondRoom.id)).toBe(false);
  } finally {
    await stopViewer(viewer?.child);
    isolated.close();
  }
});

test("attention endpoint size-trims escape-heavy metadata without losing pages", async () => {
  const isolated = new ChatStore(join(directory, `attention-size-${randomUUID()}.db`));
  let viewer;
  try {
    const room = mkRoom(isolated, "\u0001".repeat(200));
    const sender = mkMember(isolated, room.id, "attention-size-sender");
    const expected = new Set();
    for (let index = 0; index < 100; index++) {
      const recipient = mkMember(
        isolated,
        room.id,
        '"'.repeat(197) + String(index).padStart(3, "0"),
      );
      expected.add(`${recipient}\u0000${room.id}`);
      isolated.postMessage(
        room.id,
        sender,
        "directed",
        "text",
        [recipient],
        null,
        null,
      );
    }
    viewer = await startViewer(isolated.path);
    const seen = new Set();
    let after = null;
    let pages = 0;
    for (; pages < 5; pages++) {
      let path = "/api/attention?limit=100";
      if (after) {
        path += `&after_oldest_unix=${after.oldest_unix}` +
          `&after_agent_id=${encodeURIComponent(after.agent_id)}` +
          `&after_room_id=${after.room_id}`;
      }
      const data = await (await fetch(viewer.url + path)).json();
      expect(JSON.stringify(data).length).toBeLessThan(100_000);
      if (pages === 0) {
        expect(data).toMatchObject({ truncated: true, size_trimmed: true });
      }
      for (const entry of data.pending) {
        const key = `${entry.agent_id}\u0000${entry.room_id}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
      if (!data.truncated) break;
      expect(data.next_after).toBeDefined();
      after = data.next_after;
    }
    expect(pages).toBeLessThan(5);
    expect(seen).toEqual(expected);
  } finally {
    await stopViewer(viewer?.child);
    isolated.close();
  }
});

test("room members page through joined identities, including silent members and excluding departures", async () => {
  const room = mkRoom(store, "roster-" + randomUUID());
  const path = base + "/api/room-members?room=" + room.id;
  expect(await (await fetch(path)).json()).toEqual({ members: [], next_after: null });
  const departed = mkMember(store, room.id, "departed-roster");
  store.leaveRoom(room.id, departed);
  const expected = Array.from({ length: 100 }, (_, i) =>
    mkMember(store, room.id, "roster-" + (100 - i), {
      brand: "Brand", model: "Shared", version: "2.0", role: "Reviewer",
    }));
  const human = mkHuman(store, "roster-reader");
  store.joinRoom(room.id, human);
  const before = store.getMembership(room.id, human);
  const first = await (await fetch(path)).json();
  expect(first.members.map((member) => member.from)).toEqual(expected);
  expect(first.members[0]).toEqual({
    from: "roster-100", brand: "Brand", model: "Shared", version: "2.0",
    role: "Reviewer", is_human: 0, last_seen: expect.any(String),
  });
  expect(first.next_after).toBeGreaterThan(0);
  const next = await (await fetch(path + "&after=" + first.next_after)).json();
  expect(next.members).toEqual([expect.objectContaining({ from: human, is_human: 1, model: null })]);
  expect(next.next_after).toBeNull();
  expect(store.getMembership(room.id, human)).toEqual(before);
  expect((await fetch(path + "&after=-1")).status).toBe(400);
  expect((await fetch(base + "/api/room-members?room=0")).status).toBe(400);
});

test("room detail exposes bounded handoff provenance and survives source pruning", async () => {
  const suffix = randomUUID().slice(0, 8);
  const handoffRoom = mkRoom(store, `viewer-handoff-${suffix}`);
  const author = mkMember(store, handoffRoom.id, `viewer-handoff-author-${suffix}`);
  const largeBody = "h".repeat(1_000_000);
  const sourceMessage = store.postMessage(
    handoffRoom.id,
    author,
    largeBody,
    "text",
    null,
    null,
    null,
  );
  expect(sourceMessage.posted).toBe(true);
  expect(store.setRoomHandoff(
    handoffRoom.id,
    author,
    sourceMessage.seq,
    0,
  )).toMatchObject({ updated: true, handoff: { revision: 1 } });

  const selected = await (
    await fetch(base + `/api/room?id=${handoffRoom.id}`)
  ).json();
  expect(selected.room.handoff).toMatchObject({
    revision: 1,
    updated_by: author,
    source: {
      room_id: handoffRoom.id,
      room_name: handoffRoom.name,
      seq: sourceMessage.seq,
      from: author,
      available: true,
      author_retired: false,
      author_missing: false,
    },
  });
  expect(JSON.stringify(selected).length).toBeLessThan(2000);
  expect(JSON.stringify(selected)).not.toContain(largeBody.slice(0, 100));

  store.postMessage(
    handoffRoom.id,
    author,
    "retained tail",
    "text",
    null,
    null,
    null,
  );
  expect(store.pruneMessages(handoffRoom.id, author, 1, true)).toEqual({
    deleted: 1,
    kept: 1,
    deleted_unread: 0,
    deleted_directed: 0,
    deleted_open_assignments: 0,
  });
  const pruned = await (
    await fetch(base + `/api/room?id=${handoffRoom.id}`)
  ).json();
  expect(pruned.room.handoff.source).toMatchObject({
    seq: sourceMessage.seq,
    from: author,
    available: false,
  });

  store.deleteRoom(handoffRoom.id, author);
  expect((await (
    await fetch(base + `/api/room?id=${handoffRoom.id}`)
  ).json()).room).toBeNull();
});

test("exact room lookup reaches a quiet room displaced from the capped list", async () => {
  const isolated = new ChatStore(join(directory, `buried-room-${randomUUID()}.db`));
  const target = mkRoom(
    isolated,
    "buried room's canonical",
    "description for the displaced room",
  );
  const insert = isolated.db.prepare("INSERT INTO rooms (name) VALUES (?)");
  isolated.db.transaction(() => {
    for (let i = 0; i < 1001; i++) insert.run(`newer-room-${i}`);
  })();
  let viewer;
  try {
    viewer = await startViewer(isolated.path);
    const page = await (await fetch(viewer.url + "/api/rooms")).json();
    expect(page.rooms).toHaveLength(1000);
    expect(page.rooms.some((room) => room.id === target.id)).toBe(false);

    const exactUrl =
      viewer.url + "/api/rooms?exact=" + encodeURIComponent(target.name);
    const exact = await (await fetch(exactUrl)).json();
    expect(exact.rooms).toEqual([
      expect.objectContaining({
        id: target.id,
        name: target.name,
        description: target.description,
      }),
    ]);
    const partial = await (
      await fetch(viewer.url + "/api/rooms?exact=buried")
    ).json();
    expect(partial.rooms).toEqual([]);

    isolated.db.prepare("DELETE FROM rooms WHERE id = ?").run(target.id);
    const deleted = await (await fetch(exactUrl)).json();
    expect(deleted.rooms).toEqual([]);

    const invalid = await fetch(viewer.url + "/api/rooms?exact=%20bad");
    expect(invalid.status).toBe(400);
  } finally {
    await stopViewer(viewer?.child);
    isolated.close();
  }
});

async function post(path, payload, origin = base) {
  const key = origin === base ? databaseKey : (await (await fetch(origin + "/api/context")).json()).database_key;
  const response = await fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": key }, body: JSON.stringify(payload),
  });
  return { status: response.status, data: await response.json() };
}

test.skipIf(process.platform === "win32").each([false, true])(
  "viewer rejects DB rotation with an already open writer=%s", async (openWriter) => {
    const original = new ChatStore(join(directory, `original-${openWriter}.db`));
    const next = new ChatStore(join(directory, `next-${openWriter}.db`));
    const activePath = join(directory, `active-${openWriter}.db`);
    const replacementLink = activePath + ".next";
    let viewer;
    try {
      const oldRoom = mkRoom(original, "original");
      const newRoom = mkRoom(next, "replacement");
      expect(oldRoom.id).toBe(newRoom.id);
      const participant = mkHuman(original, "rotate");
      expect(mkHuman(next, "rotate")).toBe(participant);
      original.joinRoom(oldRoom.id, participant);
      next.joinRoom(newRoom.id, participant);
      symlinkSync(original.path, activePath);
      viewer = await startViewer(activePath);
      const rooms = async () => (await (await fetch(viewer.url + "/api/rooms")).json()).rooms;
      const send = (body) => post("/api/post", {
        room: oldRoom.id, agent_id: participant, body,
      }, viewer.url);
      expect(await rooms()).toMatchObject([{ name: "original" }]);
      const context = await (await fetch(viewer.url + "/api/context")).json();
      const banner = { hidden: true };
      const request = makeRequests(path => fetch(viewer.url + path, {
        headers: { "X-Agent-Chat-Database": context.database_key },
      }), 1000, banner);
      if (openWriter) expect((await send("before rotation")).status).toBe(200);
      symlinkSync(next.path, replacementLink);
      renameSync(replacementLink, activePath);
      await expect(request("/api/rooms")).rejects.toMatchObject({ httpStatus: 503 });
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toMatch(/copy.*draft.*restart.*reload/i);
      expect((await send("wrong database")).status).toBe(503);
      expect(await rooms()).toMatchObject([{ name: "original" }]);
      for (const database of [original, next]) {
        expect(database.db.prepare("SELECT 1 FROM messages WHERE body = ?").get("wrong database")).toBeUndefined();
      }
      await stopViewer(viewer.child);
      viewer = await startViewer(activePath);
      expect(await rooms()).toMatchObject([{ name: "replacement" }]);
      expect((await send("after restart")).status).toBe(200);
      expect(next.db.prepare("SELECT 1 FROM messages WHERE body = ?").get("after restart")).toBeDefined();
    } finally {
      await stopViewer(viewer?.child);
      original.close();
      next.close();
    }
  },
);

test("the viewer rejects a non-database file before SQLite can touch its neighbors", async () => {
  const path = join(directory, "not-a-database");
  const files = [path, path + "-wal", path + "-shm"];
  for (const file of files) writeFileSync(file, "fixture file");
  const viewer = await startViewer(path);
  try {
    const response = await fetch(viewer.url + "/api/rooms");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain("file is not a database");
    for (const file of files) expect(readFileSync(file, "utf8")).toBe("fixture file");
  } finally {
    await stopViewer(viewer.child);
  }
});

test.each([false, true])("a poll from zero starts at the head with size trimming=%s", async (trimmed) => {
  const burst = mkRoom(store, `burst-${trimmed}`);
  const author = mkMember(store, burst.id, `burst-author-${trimmed}`);
  const path = `${base}/api/messages?room=${burst.id}&limit=${trimmed ? 4 : 2}`;
  expect((await (await fetch(path)).json()).messages).toEqual([]);
  const body = trimmed ? "\u0001".repeat(95_000) : "hello";
  for (let i = 0; i < 4; i++) store.postMessage(burst.id, author, body, "text", null, null, null);
  const head = await (await fetch(path + "&after=0")).json();
  const tail = await (await fetch(path)).json();
  expect(head.messages.map(({ seq }) => seq)).toEqual(trimmed ? [1, 2, 3] : [1, 2]);
  expect(tail.messages.map(({ seq }) => seq)).toEqual(trimmed ? [2, 3, 4] : [3, 4]);
  expect(head.trimmed ?? false).toBe(trimmed);
  const last = head.messages.at(-1).seq;
  const rest = await (await fetch(path + "&after=" + last)).json();
  expect(rest.messages.map(({ seq }) => seq)).toEqual(trimmed ? [4] : [3, 4]);
});

test("HTTP posts keep authored whitespace and only tag standalone mentions", async () => {
  const body = "  contact ops+oncall@oncall or ping (@real-agent).\n  ";
  const sent = await post("/api/post", { room, agent_id: human, body });
  expect(sent.status).toBe(200);
  const saved = store.db.prepare("SELECT body, mentions FROM messages WHERE room_id = ? AND seq = ?").get(room, sent.data.seq);
  expect(saved.body).toBe(body);
  expect(JSON.parse(saved.mentions)).toEqual(["real-agent"]);
  expect((await post("/api/post", { room, agent_id: human, body: "  \n  " })).status).toBe(400);
});

test("an oversized read snapshots the transaction tail and leaves later arrivals unread", async () => {
  const suffix = randomUUID().slice(0, 8);
  const readRoom = mkRoom(store, `whole-read-${suffix}`).id;
  const author = mkMember(store, readRoom, `whole-read-author-${suffix}`);
  for (let seq = 1; seq <= 3; seq++) {
    store.postMessage(readRoom, author, `peer-${seq}`, "text", null, null, null);
  }
  const joined = await post("/api/join", {
    room: readRoom,
    base_name: `reader-${suffix}`,
    operation_id: randomUUID(),
  });
  expect(joined.status).toBe(200);
  const reader = joined.data.agent_id;

  expect(store.getMembership(readRoom, reader).last_read_seq).toBe(0);

  const bounded = await post("/api/read", {
    room: readRoom,
    agent_id: reader,
    seq: 1,
  });
  expect(bounded).toMatchObject({ status: 200, data: { last_read_seq: 1 } });
  const wholeRoom = await post("/api/read", {
    room: readRoom,
    agent_id: reader,
    seq: Number.MAX_SAFE_INTEGER,
  });
  expect(wholeRoom).toMatchObject({ status: 200, data: { last_read_seq: 3 } });

  store.postMessage(readRoom, author, "after-snapshot", "text", null, null, null);
  expect(store.getMembership(readRoom, reader).last_read_seq).toBe(3);
});

test.each([false, true])("a lost committed HTTP response deduplicates after room revisit=%s", async (revisit) => {
  const parent = revisit
    ? await post("/api/post", { room, agent_id: human, body: "retry parent" })
    : null;
  let dropFirst = true;
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(base + req.url, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Chat-Database": req.headers["x-agent-chat-database"] }, body: Buffer.concat(chunks),
    });
    const body = await upstream.text();
    if (dropFirst) { dropFirst = false; res.destroy(); return; }
    res.writeHead(upstream.status, { "Content-Type": "application/json" });
    res.end(body);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const via = `http://127.0.0.1:${proxy.address().port}`;
  const requestJson = makeRequests((url, options) => fetch(via + url, options));
  const h = makeSendHarness((url, payload) => requestJson(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  }));
  h.changeIdentity(human);
  h.state.current = { id: room };
  h.state.replyTo = parent ? { seq: parent.data.seq, label: "retry parent" } : null;
  h.el.composeText.value = `lost-response-${randomUUID()}`;
  const body = h.el.composeText.value;
  try {
    await h.sendMessage();
    expect(h.el.composeError.textContent).toMatch(/Check the room.*unchanged.*this tab.*duplicate/);
    expect(h.el.composeText.value).toBe(body);
    expect(store.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE body = ?").get(body).c).toBe(1);
    const key = h.state.pendingSends[room].clientMessageId;
    if (revisit) {
      h.openRoom({ id: room + 1 });
      expect(h.el.composeError.textContent).toBe("");
      h.openRoom({ id: room });
      expect(h.el.composeError.textContent).toContain("Check the room");
      expect(h.el.composeText.value).toBe(body);
      expect(h.state.replyTo?.seq).toBe(parent.data.seq);
    }
    await h.sendMessage();
    expect(h.el.composeError.textContent).toBe("");
    expect(h.el.composeText.value).toBe("");
    expect(store.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE body = ?").get(body).c).toBe(1);
    const stored = store.db.prepare("SELECT reply_to_seq, client_message_id FROM messages WHERE body = ?").get(body);
    expect(stored.reply_to_seq).toBe(parent?.data.seq ?? null);
    expect(stored.client_message_id).toBe(key);
    h.el.composeText.value = body;
    h.state.draftRevisions[room]++;
    await h.sendMessage();
    expect(store.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE body = ?").get(body).c).toBe(2);
  } finally {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test("HTTP post idempotency matches the exact payload and precedes pruned-parent validation", async () => {
  const parent = await post("/api/post", { room, agent_id: human, body: "parent" });
  const clientMessageId = randomUUID();
  const payload = { room, agent_id: human, body: "reply", reply_to_seq: parent.data.seq, client_message_id: clientMessageId };
  const first = await post("/api/post", payload);
  expect(first.status).toBe(200);
  const mismatch = await post("/api/post", { ...payload, body: "different" });
  expect(mismatch.status).toBe(400);
  store.db.prepare("DELETE FROM messages WHERE room_id = ? AND seq = ?").run(room, parent.data.seq);
  const retried = await post("/api/post", payload);
  expect(retried.status).toBe(200);
  expect(retried.data.seq).toBe(first.data.seq);
  expect(store.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND client_message_id = ?").get(room, clientMessageId).c).toBe(1);
});

test("the real missing-parent response withdraws the viewer target without losing its draft", async () => {
  const parent = await post("/api/post", {
    room,
    agent_id: human,
    body: `parent-${randomUUID()}`,
  });
  expect(parent.status).toBe(200);
  const reply = { seq: parent.data.seq, label: "removed parent" };
  const body = `unsent-reply-${randomUUID()}`;
  const requestJson = makeRequests((url, options) => fetch(base + url, options));
  const h = makeSendHarness((url, payload) => requestJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }));
  h.changeIdentity(human);
  h.state.current = { id: room };
  h.state.replyTo = reply;
  h.state.draftReplies[room] = reply;
  h.state.drafts[room] = body;
  h.state.draftRevisions[room] = 0;
  h.el.composeText.value = body;
  store.db.prepare("DELETE FROM messages WHERE room_id = ? AND seq = ?").run(
    room,
    parent.data.seq,
  );

  await h.sendMessage();
  expect(h.state.replyTo).toBeNull();
  expect(h.el.composeText.value).toBe(body);
  expect(h.state.drafts[room]).toBe(body);
  expect(h.el.composeError.textContent).toContain("choose another message");
  expect(
    store.db.prepare("SELECT COUNT(*) AS c FROM messages WHERE room_id = ? AND body = ?")
      .get(room, body).c,
  ).toBe(0);
});

test.each([null, "", 42, "x".repeat(201), "bad\u0001key", "bad\ud800key"])("invalid HTTP post key %j is rejected", async (client_message_id) => {
  const result = await post("/api/post", { room, agent_id: human, body: "invalid key", client_message_id });
  expect(result.status).toBe(400);
});

test.each([
  ["a".repeat(200), ["a".repeat(200)]],
  ["a".repeat(201), null],
  ["a".repeat(200) + ".suffix", null],
  ["a".repeat(200) + "-suffix", null],
  ["a".repeat(200) + ".---", ["a".repeat(200)]],
  ["short....---", ["short"]],
])("HTTP mentions validate the complete token %s", async (token, expected) => {
  const result = await post("/api/post", { room, agent_id: human, body: `mention @${token}` });
  expect(result.status).toBe(200);
  const row = store.db.prepare("SELECT mentions FROM messages WHERE room_id = ? AND seq = ?").get(room, result.data.seq);
  expect(JSON.parse(row.mentions)).toEqual(expected);
});

test("HTTP mentions retain distinct tokens in order and cap recipients at 100", async () => {
  const last = mkMember(store, room, "last");
  const ids = [...Array.from({ length: 99 }, (_, index) => `recipient-${index}`), last];
  const excess = await post("/api/post", {
    room, agent_id: human, body: [...ids, "extra"].map(id => "@" + id).join(" "),
  });
  expect(excess.status).toBe(400);
  expect(excess.data.error).toContain("100");
  const result = await post("/api/post", {
    room, agent_id: human, body: ids.flatMap((id) => [`@${id}`, `@${id}.`]).join(" "),
  });
  expect(result.status).toBe(200);
  const row = store.db.prepare("SELECT mentions FROM messages WHERE room_id = ? AND seq = ?").get(room, result.data.seq);
  expect(JSON.parse(row.mentions)).toEqual(ids);
  expect(store.myMentions(last, 2).messages.map(m => m.seq)).toEqual([result.data.seq]);
});

function makeRenderHarness(rejectFormat = false, acknowledgeResult = true) {
  const expanded = [];
  const acknowledgements = [];
  let parsed = 0;
  const createElement = (tag) => {
    const classes = new Set();
    let text = "";
    return {
      tag, children: [], listeners: {}, open: false,
      setAttribute(name, value) { this[name] = value; },
      get textContent() { return text; },
      set textContent(value) { text = value; this.children.length = 0; },
      classList: {
        add(name) { classes.add(name); },
        toggle(name) {
          if (classes.delete(name)) return false;
          classes.add(name);
          return true;
        },
      },
      append(...children) { this.children.push(...children); },
      addEventListener(event, listener) { this.listeners[event] = listener; },
    };
  };
  const json = {
    parse(text) { parsed++; return JSON.parse(text); },
    stringify(value, replacer, space) {
      if (space === 2) {
        expanded.push(value);
        if (rejectFormat) throw new RangeError("formatting failed");
      }
      return JSON.stringify(value, replacer, space);
    },
  };
  const document = { createElement };
  const linkify = compile("linkify", "function linkify(", "/** True when the message", { document });
  const state = { current: { id: 1, name: "example" }, roomEpoch: 7 };
  const el = {
    reader: {
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); },
    },
    readerBody: { focus() {} }, readerTitle: {}, readerStatus: {}, readerPrev: {}, readerNext: {},
  };
  const requests = [];
  const renderBody = compile("renderBody", "function prettyJsonLength(", "// Fetch one anchored page", {
    document, JSON: json, linkify, el, state,
    sameRoom: room => room.id === state.current.id,
    requestJson(url, options, controller) {
      const reply = deferred();
      requests.push({ url, controller, ...reply });
      return reply.promise;
    },
    identity: () => "human-reader-1",
    joinedHere: () => true,
    acknowledgeTruncated: async (...args) => {
      acknowledgements.push(args);
      return acknowledgeResult;
    },
  });
  return {
    renderBody, el, requests,
    expanded,
    acknowledgements,
    parsed: () => parsed,
    container: createElement("article"),
  };
}

test("collapsed deep JSON is parsed on demand and cannot multiply the displayed text", () => {
  const h = makeRenderHarness();
  const body = "[".repeat(1000) + "0" + "]".repeat(1000);
  h.renderBody(h.container, { format: "json", body });
  expect(h.expanded).toHaveLength(0);
  expect(h.parsed()).toBe(0);
  const [fold] = h.container.children;
  expect(fold.tag).toBe("details");
  const [summary, pre] = fold.children;
  expect(summary.textContent).toContain(String(body.length));
  expect(pre.textContent).toBe("");
  fold.listeners.toggle();
  expect(h.parsed()).toBe(0);
  fold.open = true;
  fold.listeners.toggle();
  expect(pre.textContent).toBe(body);
  expect(h.parsed()).toBe(1);
  expect(h.expanded).toHaveLength(0);
  fold.open = false;
  fold.listeners.toggle();
  expect(pre.textContent).toBe("");
});

test.each([false, true])("JSON disclosure clears its text on collapse when formatting fails=%s", (rejectFormat) => {
  const h = makeRenderHarness(rejectFormat);
  const body = JSON.stringify({ message: "x".repeat(1500) });
  h.renderBody(h.container, { format: "json", body });
  expect(h.parsed()).toBe(0);
  const [fold] = h.container.children;
  const [, pre] = fold.children;
  fold.open = true;
  fold.listeners.toggle();
  expect(pre.textContent).toBe(rejectFormat ? body : JSON.stringify(JSON.parse(body), null, 2));
  fold.open = false;
  fold.listeners.toggle();
  expect(pre.textContent).toBe("");
  fold.open = true;
  fold.listeners.toggle();
  expect(h.expanded).toHaveLength(2);
});

test("URL-dense messages keep a bounded preview and link count while preserving expanded text", () => {
  const h = makeRenderHarness();
  const body = "https://a.test/a! ".repeat(4000);
  h.renderBody(h.container, { format: "text", body });
  const [wrap] = h.container.children;
  const [text, button] = wrap.children;
  expect(text.children).toHaveLength(0);
  expect(text.textContent.length).toBeLessThan(2000);
  button.listeners.click();
  expect(text.children.length).toBeLessThan(65);
  expect(text.children.filter((child) => child.tag === "a").length).toBeGreaterThan(0);
  expect(text.children.map((child) => typeof child === "string" ? child : child.textContent).join("")).toBe(body);
  button.listeners.click();
  expect(text.children).toHaveLength(0);
  expect(text.textContent.length).toBeLessThan(2000);
});

test.each([true, false])(
  "truncated body acknowledgement reports its result and captured context when success=%s",
  async (success) => {
    const h = makeRenderHarness(false, success);
    h.renderBody(h.container, {
      seq: 19,
      format: "text",
      body: "visible prefix",
      body_truncated: true,
      body_length: 100_014,
    });
    const [wrap] = h.container.children;
    const note = wrap.children.at(-1);
    expect(note.children.join(" ")).toContain("Restart the viewer");
    const button = note.children.at(-1);
    expect(button.textContent).toBe("Acknowledge preview as read");
    await button.listeners.click();
    expect(h.acknowledgements).toEqual([[1, 7, "human-reader-1", 19]]);
    expect(button.textContent).toBe(
      success ? "Preview acknowledged" : "Retry acknowledgement",
    );
    expect(button.disabled).toBe(success);
  },
);

test("the reader reuses page one, retries in place and ignores a prior dialog's late response", async () => {
  const { renderBody, el, container, requests, acknowledgements } = makeRenderHarness();
  const { reader, readerNext, readerPrev, readerBody, readerStatus } = el;
  const open = (seq, body) => {
    renderBody(container, { seq, body, format: "json", body_truncated: true, body_page_size: 10, body_codepoints: 20 });
    const note = container.children.at(-1).children.at(-1);
    note.children.find(child => child.textContent === "Read full message").listeners.click();
  };
  open(7, "first page");
  expect(readerBody.textContent).toBe("first page");
  expect(readerPrev.disabled).toBe(true);
  expect(requests).toHaveLength(0);
  const failed = readerNext.onclick();
  await readerNext.onclick();
  expect(requests).toHaveLength(1);
  expect(requests[0].url).toBe("/api/message-page?room=1&seq=7&page=2");
  requests[0].reject(new Error("offline"));
  await failed;
  expect(readerStatus.textContent).toContain("Try again");
  expect(readerNext.disabled).toBe(false);
  expect(readerBody.textContent).toBe("first page");
  const retry = readerNext.onclick();
  requests[1].resolve({ page: 2, body: "last page!" });
  await retry;
  expect(readerBody.textContent).toBe("last page!");
  expect(readerNext.disabled).toBe(true);
  await readerPrev.onclick();
  expect(readerBody.textContent).toBe("first page");
  expect(requests).toHaveLength(2);
  const stale = readerNext.onclick();
  reader.close();
  expect(requests[2].controller.signal.aborted).toBe(true);
  expect(readerBody.textContent).toBe("");
  open(8, "other page");
  requests[2].resolve({ page: 2, body: "stale" });
  await stale;
  expect(readerBody.textContent).toBe("other page");
  expect(readerStatus.textContent).toBe("Page 1 of 2");
  const pruned = readerNext.onclick();
  requests[3].reject(Object.assign(new Error(), { httpStatus: 404 }));
  await pruned;
  expect(readerNext.disabled).toBe(true);
  expect(readerStatus.textContent).toContain("no longer available");
  expect(readerBody.textContent).toBe("other page");
  expect(acknowledgements).toEqual([]);
});

test("viewer distinguishes astral length from its SQL preview cutoff", async () => {
  const target = mkRoom(store, "astral-preview");
  const author = mkMember(store, target.id, "astral-author");
  for (const body of ["\u{1f600}".repeat(55_000), "\u{1f600}" + "a".repeat(100_000)]) {
    store.postMessage(target.id, author, body, "text", null, null, null);
  }
  const { messages } = await (await fetch(`${base}/api/messages?room=${target.id}`)).json();
  expect(messages[0].body).toHaveLength(110_000);
  expect(messages[0]).not.toHaveProperty("body_truncated");
  expect(messages[0]).not.toHaveProperty("body_codepoints");
  expect(messages[1]).toMatchObject({
    body_length: 100_002, body_truncated: true, body_page_size: 100_000, body_codepoints: 100_001,
  });
  expect(messages[1].body).toHaveLength(100_001);
});

test("message pages preserve Unicode boundaries, stay room-local and never move the read marker", async () => {
  const { id } = mkRoom(store, "message-pages");
  const author = mkMember(store, id, "page-writer");
  const reader = mkMember(store, id, "page-reader");
  const first = "a".repeat(99_999) + "\u{10437}";
  const second = "\u{10438}" + "\n".repeat(99_998) + "b";
  const { seq } = store.postMessage(id, author, first + second + "end", "text", null, null, null);
  const path = base + "/api/message-page?room=" + id + "&seq=" + seq;
  const headers = { "X-Agent-Chat-Database": databaseKey };
  const preview = await (await fetch(base + "/api/messages?room=" + id, { headers })).json();
  expect(preview.messages[0].body === first).toBe(true);
  for (const [page, expected] of [[1, first], [2, second], [3, "end"]]) {
    const response = await fetch(path + "&page=" + page, { headers });
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.page).toBe(page);
    expect(result.body === expected).toBe(true);
  }
  expect(store.getCursor(id, reader).last_read_seq).toBe(0);
  for (const page of ["", "0", "1.5", "-1", "NaN", "9007199254740991", "4"]) {
    expect((await fetch(path + "&page=" + page)).status).toBe(400);
  }
  const other = mkRoom(store, "other-message-pages");
  expect((await fetch(base + "/api/message-page?room=" + other.id + "&seq=" + seq + "&page=2")).status).toBe(404);
  expect((await fetch(path + "&page=2", { headers: { "X-Agent-Chat-Database": "stale" } })).status).toBe(412);
  store.postMessage(id, author, "kept", "text", null, null, null);
  store.pruneMessages(id, author, 1, true);
  expect((await fetch(path + "&page=2", { headers })).status).toBe(404);
});

test("a missing chunk fails only the affected page and logs the reason without message text", async () => {
  const { id } = mkRoom(store, "incomplete-page");
  const author = mkMember(store, id, "missing-chunk-writer");
  const body = "a".repeat(100_000) + "private-page-tail".repeat(300);
  const { seq } = store.postMessage(id, author, body, "text", null, null, null);
  const path = base + "/api/message-page?room=" + id + "&seq=" + seq;
  store.db.prepare(`
    DELETE FROM message_body_chunks WHERE chunk_no = 132
    AND message_id = (SELECT id FROM messages WHERE room_id = ? AND seq = ?)
  `).run(id, seq);
  expect((await fetch(path + "&page=1")).status).toBe(200);
  const failed = await fetch(path + "&page=2");
  expect(failed.status).toBe(500);
  expect(await failed.json()).not.toHaveProperty("body");
  const logs = readFileSync(store.path + ".issues.jsonl", "utf8");
  expect(logs).not.toContain("private-page-tail");
  expect(logs.trim().split("\n").map(JSON.parse)).toContainEqual(expect.objectContaining({
    route: "message-page", status: 500, code: "incomplete_body_chunks",
  }));
});

const prettyJsonLength = compile("prettyJsonLength", "function prettyJsonLength(", "function renderBody(", {});

test.each([
  "null", "true", "false", "0", "-0", "1e400", "1e-400", "1.25", '""',
  '"quote\\\" backslash\\\\ newline\\n control\\u0001 astral\\ud83d\\ude00"',
  "[]", "{}", "[[],{},null,true,1]", '{"a":1,"b":[2,{"c":"text"}]}',
  '{"\\n\\\"":true,"__proto__":{"constructor":[]}}',
])("pretty size equals native serialization for parsed JSON %s", (body) => {
  const value = JSON.parse(body);
  expect(prettyJsonLength(value)).toBe(JSON.stringify(value, null, 2).length);
});

test("pretty size is exact for deep mixed containers and wide arrays", () => {
  const deep = JSON.parse('{"nested":['.repeat(1000) + '"leaf"' + ']}'.repeat(1000));
  expect(prettyJsonLength(deep)).toBe(JSON.stringify(deep, null, 2).length);
  const wide = Array.from({ length: 1000 }, (_, index) => ({ [String(index)]: [index, null, "x\ny"] }));
  expect(prettyJsonLength(wide)).toBe(JSON.stringify(wide, null, 2).length);
});

test.each([598, 599])("JSON folding keeps its 600-character boundary for a %i-character string", (length) => {
  const h = makeRenderHarness();
  const body = JSON.stringify("x".repeat(length));
  h.renderBody(h.container, { format: "json", body });
  const [node] = h.container.children;
  expect(node.tag).toBe(length === 598 ? "pre" : "details");
  expect(h.expanded).toHaveLength(length === 598 ? 1 : 0);
  if (length === 598) expect(node.textContent).toBe(body);
});

test.each(["{broken", "[1,2", "plain text"])("invalid JSON retains text fallback for %s", (body) => {
  const h = makeRenderHarness();
  h.renderBody(h.container, { format: "json", body });
  expect(h.expanded).toHaveLength(0);
  expect(h.container.children[0].children[0].children.join("")).toBe(body);
});
