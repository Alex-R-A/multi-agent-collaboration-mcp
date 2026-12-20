import { hash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChatStore } from "../dist/db.js";
import { nudgePeer, registerTerminal, terminalEnabled } from "../dist/terminal-nudge.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

// No external process can receive input from these tests. Run the exact
// automation script against a simulated tab, including its draft checks.
const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async original => ({ ...await original(), execFile: exec }));

let dir, store, room, sender, peer, seq;
const binding = agentId => ({ agentId, connectionId: store.getPersona(agentId).connection_id });
const post = (from, to, reply = null) =>
  store.postMessage(room, from, "private room content", "text", to, reply, null).seq;
const age = () => store.db.exec("UPDATE messages SET created_at=datetime('now','-120 seconds')");
const wake = () => nudgePeer(store, binding(sender), room, peer, seq);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-chat-terminal-"));
  vi.stubEnv("HOME", dir);
  store = new ChatStore(join(dir, "chat.db"));
  room = mkRoom(store, "test").id;
  sender = mkMember(store, room, "manager");
  peer = mkMember(store, room, "worker");
  seq = post(sender, [peer]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  exec.mockReset();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("requires the bound original sender, a directed message and a pending reply", async () => {
  expect(await wake()).toBe("disabled");
  const target = () => store.peerNudgeTarget(room, binding(sender), peer, seq);
  expect(target()).toMatchObject({ connection_id: binding(peer).connectionId });
  expect(store.peerNudgeTarget(room, binding(mkMember(store, room, "other")), peer, seq)).toBeUndefined();
  expect(store.peerNudgeTarget(room, { agentId: sender, connectionId: randomUUID() }, peer, seq)).toBeUndefined();
  post(peer, [sender]);
  expect(target()).toBeUndefined();
  seq = post(sender, null);
  expect(target()).toBeUndefined();
  seq = post(sender, null, post(peer, null));
  expect(target()).toBeDefined();
  store.db.prepare("UPDATE memberships SET last_read_seq=? WHERE agent_id=?").run(seq, peer);
  expect(target()).toBeUndefined();
  seq = post(sender, [peer]);
  expect(target()).toBeDefined();
  store.leaveRoom(room, peer);
  expect(target()).toBeUndefined();
  expect(exec).not.toHaveBeenCalled();
});

const onMac = test.runIf(process.platform === "darwin");
function fixture() {
  const enable = store.path + ".allow-terminal-nudges";
  writeFileSync(enable, "", { mode: 0o600 });
  const pid = process.pid, parent = process.ppid, token = randomUUID();
  const base = join(dir, ".agent-chat-pollers");
  mkdirSync(base, { recursive: true });
  mkdirSync(join(dir, ".claude", "sessions"), { recursive: true });
  const lease = join(base, "owner-" + pid + ".lease");
  writeFileSync(lease, JSON.stringify({ pid, token }), { mode: 0o600 });
  const start = "Thu Jan 1 01:01:01 2026";
  const session = (fields = {}) => writeFileSync(join(dir, ".claude", "sessions", parent + ".json"),
    JSON.stringify({ pid: parent, kind: "interactive", entrypoint: "cli", sessionId: "first", startedAt: 1,
      status: "idle", statusUpdatedAt: Date.now() - 31000, procStart: start, ...fields }));
  session();
  const close = registerTerminal(store.path, binding(peer), token);
  const state = { draft: "", sent: [], selected: false, foreground: parent, role: "AXTextArea", running: true };
  const bar = "\u2500".repeat(80);
  const tab = {
    tty: () => "/dev/ttys999", busy: () => true, numberOfColumns: () => 80,
    get selected() { return () => state.selected; },
    set selected(value) { state.selected = value; },
    processes: () => ["claude"], contents: () => [bar, "\u276f\u00a0" + state.draft, bar, "status"].join("\n"),
  };
  const win = {
    tabs: () => state.ambiguous ? [tab, tab] : [tab], miniaturized: () => false,
    get frontmost() { return () => state.window; },
    set frontmost(value) { state.window = value; },
  };
  const app = {
    get frontmost() { return () => state.active; },
    set frontmost(value) { state.active = value; },
    attributes: { byName: () => ({ value: () => ({ role: () => state.role }) }) },
  };
  const term = { windows: () => [win], running: () => state.running, frontmost: () => state.active };
  const events = {
    applicationProcesses: { whose: () => () => [app] },
    keystroke: text => {
      if (!state.selected || !state.window || !state.active) throw Error("wrong focus");
      state.sent.push(text);
      state.draft = text + (state.changed ? "new input" : "");
      if (state.switchTab) state.selected = false;
    },
    keyCode: key => state.sent.push(key),
  };
  exec.mockImplementation((file, args, _options, cb) => {
    if (file === "/bin/ps") {
      const row = [process.getuid(), parent, state.foreground, "ttys999", start].join(" ");
      return cb(null, { stdout: parent + " 1 " + row + " claude.exe\n" + pid + " " + parent + " " + row + " node" });
    }
    if (file !== "/usr/bin/osascript") throw Error("unexpected command");
    const stdout = runInNewContext(args[3] + "\nrun(argv)", {
      Application: name => name === "com.apple.Terminal" ? term : events, argv: args.slice(4), delay() {},
    });
    cb(null, { stdout });
  });
  return { state, close, lease, session, enable, base };
}

onMac("refuses stale, busy, replaced, watched or ambiguous targets and existing drafts", async () => {
  const { state, session, lease, base, enable } = fixture();
  chmodSync(enable, 0o644);
  expect(terminalEnabled(store.path)).toBe(false);
  chmodSync(enable, 0o600);
  expect(await wake()).toBe("too_soon");
  age();
  session({ status: "busy" });
  expect(await wake()).toBe("not_idle_or_changed");
  session({ sessionId: "different" });
  expect(await wake()).toBe("not_idle_or_changed");
  session();
  state.foreground = 0;
  expect(await wake()).toBe("not_idle_or_changed");
  state.foreground = process.ppid;
  state.running = false;
  expect(await wake()).toBe("no_verified_focus");
  state.running = true;
  state.ambiguous = true;
  expect(await wake()).toBe("no_verified_focus");
  state.ambiguous = false;
  state.draft = "draft";
  expect(await wake()).toBe("no_empty_prompt");
  expect(state.selected).toBe(false);
  state.draft = "";
  state.role = "AXSearchField";
  expect(await wake()).toBe("no_verified_focus");
  state.role = "AXTextArea";
  const lock = join(base, "fixture.lock");
  writeFileSync(lock, JSON.stringify({ db: hash("sha256", realpathSync(store.path)), agent: peer,
    owned: true, pid: process.pid, room_id: room }));
  expect(await wake()).toBe("not_idle_or_changed");
  rmSync(lock);
  utimesSync(lease, 1, 1);
  expect(await wake()).toBe("not_idle_or_changed");
  expect(state.sent).toEqual([]);
});

onMac("competing managers cannot resend, substitute room text, or advance a marker", async () => {
  const { state, close } = fixture();
  age();
  expect(await Promise.all([wake(), wake()])).toEqual(["submitted", "focus_busy"]);
  expect(state.sent).toEqual(["Agent Chat notice. Check my_mentions for room " + room + ". Restore watcher if due.", 36]);
  expect(store.getCursor(room, peer).last_read_seq).toBe(0);
  expect(await wake()).toBe("already_attempted");
  seq = post(sender, [peer]);
  age();
  expect(await wake()).toBe("cooldown");
  close();
  expect(await wake()).toBe("unavailable");
});

onMac.each(["changed", "switchTab"])("no Return after a change to the draft or focus (%s)", async change => {
  const { state } = fixture();
  age();
  state[change] = true;
  expect(await wake()).toBe("unconfirmed");
  expect(await wake()).toBe("already_attempted");
  expect(state.sent).toHaveLength(1);
  expect(state.sent[0]).toMatch(/^Agent Chat notice/);
});
