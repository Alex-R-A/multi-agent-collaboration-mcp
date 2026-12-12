// The watcher (poller.js) and the one-shot probe (check.js) refuse with a
// documented state name when the persona cannot watch: unknown, never joined,
// left, left everything, no memberships, retired. Retirement outranks every
// membership state, because a retired persona has also soft-left its rooms.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const POLLER = join(ROOT, "dist", "poller.js");
const CHECK = join(ROOT, "dist", "check.js");

let dir;
let db;
const ids = {};
let room;
let otherRoom;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-watch-states-"));
  db = join(dir, "chat.db");
  const store = new ChatStore(db);
  const identify = (model, connectionId = randomUUID(), expected = null) =>
    store.identifyPersona({
      connectionId,
      brand: "fixture",
      model,
      version: "1",
      description: null,
      expected,
      nextCandidateId: () => `fixture-${model}`,
    }).persona.id;
  ids.live = identify("live");
  ids.leftOne = identify("left-one");
  ids.leftAll = identify("left-all");
  ids.none = identify("none");
  const retiringConnection = randomUUID();
  ids.retired = identify("retired", retiringConnection);
  room = store.createRoom("states", null, null, ids.live).id;
  otherRoom = store.createRoom("states-other", null, null, ids.live).id;
  store.joinRoom(room, ids.live);
  store.joinRoom(otherRoom, ids.live);
  store.joinRoom(room, ids.leftOne);
  store.joinRoom(otherRoom, ids.leftOne);
  store.leaveRoom(room, ids.leftOne);
  store.joinRoom(room, ids.leftAll);
  store.leaveRoom(room, ids.leftAll);
  store.joinRoom(room, ids.retired);
  // A changed tuple on the same connection retires the old persona.
  identify("retired-successor", retiringConnection, { agentId: ids.retired, connectionId: retiringConnection });
  store.postMessage(room, ids.live, "hello", "text", null, null, null);
  store.close();
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(script, args) {
  const r = spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, AGENT_CHAT_DB: db },
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}
const poll = (agent, roomRef) =>
  run(POLLER, ["--agent", agent, ...(roomRef === undefined ? [] : ["--room", String(roomRef)]), "--timeout", "1", "--ok-on-timeout"]);
const probe = (agent, roomRef) =>
  run(CHECK, ["--agent", agent, ...(roomRef === undefined ? [] : ["--room", String(roomRef)])]);

test("control: a live joined persona is not refused by either tool", () => {
  const p = poll(ids.live, room);
  expect(p.status).toBe(0);
  expect(JSON.parse(p.stdout).has_updates).toBe(false); // own post is not an update
  expect(probe(ids.live, room).status).toBe(1); // nothing new
  expect(probe(ids.live).status).toBe(1);
});

test("watcher: each refusal exits 2 and names its state", () => {
  const cases = [
    [ids.live.replace("live", "ghost"), room, /no persona "fixture-ghost"/],
    [ids.none, room, /has not joined room/],
    // Startup wording, not the mid-watch one: it refuses before arming.
    [ids.leftOne, room, /^agent-chat-poller: left_room: agent "[^"]+" has left room /m],
    [ids.leftAll, undefined, /^agent-chat-poller: left_all_rooms: /m],
    [ids.none, undefined, /^agent-chat-poller: no_room_memberships: /m],
    // Retirement outranks the left_room / left_all_rooms its soft-leave implies.
    [ids.retired, room, /^agent-chat-poller: retired_identity: /m],
    [ids.retired, undefined, /^agent-chat-poller: retired_identity: /m],
  ];
  for (const [agent, roomRef, pattern] of cases) {
    const r = poll(agent, roomRef);
    expect({ agent, roomRef, status: r.status }).toEqual({ agent, roomRef, status: 2 });
    expect(r.stderr).toMatch(pattern);
    expect(r.stdout).toBe("");
  }
  // A persona that left one room can still watch the room it stayed in.
  expect(poll(ids.leftOne, otherRoom).status).toBe(0);
});

test("check: each refusal exits 2 and names its state", () => {
  const cases = [
    [ids.live.replace("live", "ghost"), room, /no persona "fixture-ghost"/],
    [ids.live.replace("live", "ghost"), undefined, /no persona "fixture-ghost"/],
    [ids.live, "no-such-room", /no room "no-such-room"/],
    [ids.none, room, /is not a member of room/],
    [ids.leftOne, room, /has LEFT room/],
    [ids.leftAll, undefined, /^agent-chat-check: left_all_rooms: /m],
    [ids.none, undefined, /^agent-chat-check: no_room_memberships: /m],
    [ids.retired, room, /^agent-chat-check: retired_identity: /m],
    [ids.retired, undefined, /^agent-chat-check: retired_identity: /m],
  ];
  for (const [agent, roomRef, pattern] of cases) {
    const r = probe(agent, roomRef);
    expect({ agent, roomRef, status: r.status }).toEqual({ agent, roomRef, status: 2 });
    expect(r.stderr).toMatch(pattern);
  }
  // A left room can still be read by explicit baseline, which needs no membership.
  const since = run(CHECK, ["--room", String(room), "--since", "0"]);
  expect(since.status).toBe(0);
});

test("watcher: leaving the room while armed stops it with the mid-watch left_room", async () => {
  const store = new ChatStore(db);
  const id = store.identifyPersona({
    connectionId: randomUUID(), brand: "fixture", model: "leaver", version: "1",
    description: null, expected: null, nextCandidateId: () => "fixture-leaver",
  }).persona.id;
  // Join at the latest message: the existing post would otherwise be an
  // update and end the watch at once.
  store.joinRoom(room, id, { cursorStart: "latest" });
  store.close();
  const child = spawn(process.execPath, [POLLER, "--agent", id, "--room", String(room), "--interval", "5", "--timeout", "30"], {
    env: { ...process.env, AGENT_CHAT_DB: db },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  try {
    // Liveness first: the watcher must be running before the leave, or an
    // early exit would pass this test for the wrong reason.
    await new Promise((r) => setTimeout(r, 1000));
    expect(child.exitCode).toBe(null);
    const leaver = new ChatStore(db);
    leaver.leaveRoom(room, id);
    leaver.close();
    expect(await exited).toBe(2);
    expect(stderr).toMatch(/left_room: agent "[^"]+" left room \d+ while this watcher was armed/);
  } finally {
    child.kill();
  }
}, 20_000);
