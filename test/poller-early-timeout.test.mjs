// --timeout ends one launch. --until ends the listening window. A watcher that
// stops at the first while the second is still ahead must not tell the agent
// to stop listening.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const POLLER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "poller.js");
let dir, store, room, me, peer;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-chat-early-timeout-")));
  store = new ChatStore(join(dir, "chat.db"));
  room = mkRoom(store, "quiet").id;
  me = mkMember(store, room, "me");
  peer = mkMember(store, room, "peer");
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const inSeconds = seconds => Math.floor(Date.now() / 1000) + seconds;
function watch(...args) {
  const child = spawn(process.execPath, [POLLER, "--agent", me, "--room", String(room), "--db", store.path, "--ok-on-timeout", ...args],
    { env: { ...process.env, HOME: dir, USERPROFILE: dir, AGENT_CHAT_DB: store.path } });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  return new Promise(resolve => child.on("close", code => {
    expect(code, err).toBe(0);
    resolve(JSON.parse(out));
  }));
}
// The first probe runs at once and the next one only when --timeout ends, so
// a message posted in between is delivered by the final probe.
const postLater = () => setTimeout(() => store.postMessage(room, peer, "late", "text", null, null, null), 1200);

test("a quiet launch that ends before the deadline says to run the same command again", async () => {
  const until = inSeconds(3600);
  const result = await watch("--timeout", "1", "--until", String(until));
  expect(result).toMatchObject({ has_updates: false, timed_out: true, until_unix: until });
  expect(result.next).toContain("Only this launch ended, at its --timeout.");
  expect(result.next).toContain("re-run this same command now");
  expect(result.next).not.toContain("Do not restart");
});

test("a message found by the last probe of such a launch still asks for a restart", async () => {
  postLater();
  const result = await watch("--timeout", "3", "--until", String(inSeconds(3600)));
  expect(result.has_updates).toBe(true);
  expect(result.reminder).toMatch(/restart the same tracked command/);
  expect(result.reminder).not.toContain("Deadline reached");
});

test("at the real deadline a quiet watcher says to stop and where a new window comes from", async () => {
  const result = await watch("--timeout", "60", "--until", String(inSeconds(2)));
  expect(result).toMatchObject({ has_updates: false, timed_out: true });
  expect(result.next).toMatch(/Listening window ended\. Do not restart this command\..*get_watcher_command.*pending_work/);
});

test("a timeout one rounded second short of the deadline counts as the deadline", async () => {
  // get_watcher_command rounds the end time up, so its pair can differ by that much.
  // Start early in a second so the launch ends about 0.4 s before the deadline.
  await new Promise(resolve => setTimeout(resolve, 1000 - Date.now() % 1000 + 500));
  const result = await watch("--timeout", "2", "--until", String(inSeconds(3)));
  expect(result.next).toContain("Listening window ended.");
});

test("a message found at the real deadline is handled without a restart", async () => {
  store.postMessage(room, peer, "waiting", "text", null, null, null);
  const result = await watch("--until", String(inSeconds(-5)));
  expect(result).toMatchObject({ has_updates: true });
  expect(result.reminder).toContain("Deadline reached. Handle this result without restarting.");
});

test("a hand-run watcher without a deadline keeps its own advice", async () => {
  const result = await watch("--timeout", "1");
  expect(result.next).toContain("If still expected to listen, re-run this same command.");
  expect(result.next).not.toContain("Only this launch ended");
});
