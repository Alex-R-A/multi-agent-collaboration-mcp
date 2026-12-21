import { execFileSync } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ChatStore } from "../dist/db.js";
import { nudgePeer, registerTerminal, rememberPoller, terminalEnabled } from "../dist/terminal-nudge.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

// Only the isolated Agent Chat server and poller run as child processes.
// Run the exact automation script against simulated tabs and key events.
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
    tty: () => "/dev/" + (state.tty ?? "ttys999"), busy: () => true, numberOfColumns: () => 80,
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
      const row = [process.getuid(), parent, state.foreground, state.tty ?? "ttys999", start].join(" ");
      const shell = args[1].endsWith(",765432") ? "\n765432 " + (state.shellParent ?? parent) +
        " " + process.getuid() + " 765432 0 ?? " + start + " zsh" : "";
      return cb(null, { stdout: parent + " 1 " + row + " claude.exe\n" + pid + " " + parent + " " + row + " node" + shell });
    }
    if (file !== "/usr/bin/osascript") throw Error("unexpected command");
    const stdout = runInNewContext(args[3] + "\nrun(argv)", {
      Application: name => name === "com.apple.Terminal" ? term : events, argv: args.slice(4), delay() {},
    });
    cb(null, { stdout });
  });
  return { state, close, lease, session, enable, base, owner: { pid, token } };
}

onMac("a shell-launched poller pins the Claude tty across re-arms without resetting attempts", async () => {
  const { state, owner, base, close } = fixture();
  const remember = () => rememberPoller(store.path, binding(peer), owner);
  const proofs = () => readdirSync(base).filter(name => name.endsWith(".terminal.poller"));
  const parent = process.ppid;
  try {
    vi.stubGlobal("process", Object.create(process, { ppid: { value: 765432 } }));
    state.shellParent = 1;
    await remember();
    expect(proofs()).toHaveLength(0);
    state.shellParent = parent;
    await remember();
    expect(proofs()).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
  age();
  state.tty = "ttys998";
  await remember();
  expect(await wake()).toBe("not_idle_or_changed");
  expect(state.selected).toBe(false);
  state.tty = "ttys999";
  expect(await wake()).toBe("submitted");
  await remember();
  expect(await wake()).toBe("already_attempted");
  expect(state.sent).toHaveLength(2);
  close();
  expect(proofs()).toHaveLength(0);
});

onMac("unsafe registration logs only the failure and leaves message delivery intact", () => {
  const { base, owner } = fixture();
  const path = join(base, readdirSync(base).find(file => file.endsWith(".terminal")));
  chmodSync(path, 0o644);
  const thread = randomUUID();
  const result = execFileSync(process.execPath, [
    fileURLToPath(new URL("../dist/poller.js", import.meta.url)), "--agent", peer, "--room", String(room),
    "--owner-pid", String(owner.pid), "--owner-token", owner.token, "--mentions-only", "--include-messages",
  ], { env: { HOME: dir, PATH: dir, AGENT_CHAT_DB: store.path, CODEX_THREAD_ID: thread }, encoding: "utf8", timeout: 5000 });
  expect(JSON.parse(result).messages[0].content).toBe("private room content");
  const log = readFileSync(store.path + ".issues.jsonl", "utf8").trim();
  expect(JSON.parse(log)).toMatchObject({ source: "poller", event: "poller_registration_failed", room_id: room });
  for (const secret of [owner.token, thread, "private room content"]) expect(log).not.toContain(secret);
  expect(readdirSync(base).some(file => file.endsWith(".terminal.poller"))).toBe(false);
});

onMac.each(["changed", "missing"])("Codex poller exit retains only a thread match until metadata is %s", async change => {
  writeFileSync(store.path + ".allow-terminal-nudges", "", { mode: 0o600 });
  const thread = randomUUID();
  const env = { AGENT_CHAT_DB: store.path, AGENT_CHAT_VIEWER: "off", HOME: dir, PATH: dir };
  const client = new Client({ name: "codex-mcp-client", version: "test" });
  const call = async (name, args, meta = { threadId: thread }) => {
    const result = await client.callTool({ name, arguments: args, _meta: meta });
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, stderr: "pipe",
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], env }));
    peer = (await call("identify_persona", { brand: "test", model: "reviewer", version: "1" })).agent_id;
    const { poller_launch: launch } = await call("join_room", { room });
    seq = post(sender, [peer]);
    age();
    const poll = id => JSON.parse(execFileSync(process.execPath, launch.args, {
      env: { ...env, CODEX_THREAD_ID: id }, encoding: "utf8", timeout: 5000,
    }));
    expect(await wake()).toBe("unavailable");
    expect(poll(randomUUID()).has_updates).toBe(true);
    expect(await wake()).toBe("unavailable");
    expect(poll(thread).has_updates).toBe(true);
    expect(await wake()).toBe("thread_only");
    const base = join(dir, ".agent-chat-pollers");
    const files = () => readdirSync(base).filter(name => name.includes(".terminal"));
    expect(files()).toHaveLength(2);
    for (const file of files()) {
      const data = readFileSync(join(base, file), "utf8");
      expect(data).not.toContain(thread);
      expect(data).not.toContain(launch.args[launch.args.indexOf("--owner-token") + 1]);
    }
    expect(store.getCursor(room, peer).last_read_seq).toBeLessThan(seq);
    await call("whoami", {}, change === "changed" ? { threadId: randomUUID() } : {});
    expect(files()).toHaveLength(0);
    expect(poll(thread).has_updates).toBe(true);
    expect(await wake()).toBe("unavailable");
    expect(exec).not.toHaveBeenCalled();
  } finally {
    await client.close();
  }
});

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
