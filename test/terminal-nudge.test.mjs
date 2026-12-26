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
import { claimCodexNudge, nudgePeer, registerTerminal, rememberPoller, terminalEnabled } from "../dist/terminal-nudge.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

// Use an isolated Agent Chat server and poller, a fake CLI as the only
// executable on PATH and simulated tabs and key events for automation.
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
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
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
function fixture(profile = join(dir, ".claude")) {
  const enable = store.path + ".allow-terminal-nudges";
  writeFileSync(enable, "", { mode: 0o600 });
  const pid = process.pid, parent = process.ppid, token = randomUUID();
  const base = join(dir, ".agent-chat-pollers");
  mkdirSync(base, { recursive: true });
  mkdirSync(join(profile, "sessions"), { recursive: true });
  const lease = join(base, "owner-" + pid + ".lease");
  writeFileSync(lease, JSON.stringify({ pid, token }), { mode: 0o600 });
  const start = "Thu Jan 1 01:01:01 2026";
  const session = (fields = {}) => writeFileSync(join(profile, "sessions", parent + ".json"),
    JSON.stringify({ pid: parent, kind: "interactive", entrypoint: "cli", sessionId: "first", startedAt: 1,
      status: "idle", statusUpdatedAt: Date.now() - 31000, procStart: start, ...fields }));
  session();
  const close = registerTerminal(store.path, binding(peer), token);
  const state = { draft: "", sent: [], selected: false, foreground: parent, role: "AXTextArea", running: true };
  const bar = "\u2500".repeat(80);
  const tab = {
    tty: () => "/dev/" + (state.tty ?? "ttys999"), busy: () => true, numberOfColumns: () => state.columns ?? 80,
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

onMac("Claude checks the recipient profile even when the poller and sender use another profile", async () => {
  const custom = join(dir, "other profile");
  vi.stubEnv("CLAUDE_CONFIG_DIR", custom);
  const { state, session, owner, base, close } = fixture(custom);
  expect(close).toBeTypeOf("function");
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, "sender"));
  await rememberPoller(store.path, binding(peer), owner);
  expect(readdirSync(base).some(file => file.endsWith(".terminal.poller"))).toBe(true);
  age();
  session({ status: "busy" });
  expect(await wake()).toBe("not_idle_or_changed");
  expect(state.selected).toBe(false);
  session();
  expect(await wake()).toBe("submitted");
  expect(state.sent).toHaveLength(2);
  expect(state.sent[0]).not.toContain(custom);
  close();
});

onMac.each(["relative", "missing"])("Claude skips a %s profile even with a matching default session", kind => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", kind === "relative" ? "profile" : join(dir, "missing"));
  const { close, base } = fixture();
  expect(close).toBeUndefined();
  expect(readdirSync(base).some(file => file.endsWith(".terminal"))).toBe(false);
});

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
    exec.mockClear();
    await remember();
    expect(exec).not.toHaveBeenCalled();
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

onMac.each([["changed", "queued"], ["missing", "unconfirmed"]])(
  "Codex peer queue sends once without resume and disarms on %s metadata", async (change, expected) => {
    writeFileSync(store.path + ".allow-terminal-nudges", "", { mode: 0o600 });
    const thread = randomUUID();
    const log = join(dir, "arguments");
    writeFileSync(join(dir, "codex"), [
      "#!/bin/sh", 'printf "%s\\n" "$@" >> "$LOG"',
      expected === "queued" ? "exit 0" : 'echo "private error for $3" >&2; exit 1',
    ].join("\n"), { mode: 0o700 });
    const env = { AGENT_CHAT_DB: store.path, AGENT_CHAT_VIEWER: "off", HOME: dir, PATH: dir, LOG: log };
    const manager = new Client({ name: "codex-mcp-client", version: "test" });
    const worker = new Client({ name: "codex-mcp-client", version: "test" });
    const managerThread = randomUUID();
    const call = async (client, name, args, meta = { threadId: client === manager ? managerThread : thread }) => {
      const result = await client.callTool({ name, arguments: args, _meta: meta });
      expect(result.isError).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
    const connect = async (client, model) => {
      await client.connect(new StdioClientTransport({ command: process.execPath, stderr: "pipe",
        args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))], env }));
      const { agent_id } = await call(client, "identify_persona", { brand: "test", model, version: "1" });
      const { poller_launch } = await call(client, "join_room", { room });
      return { agent_id, poller_launch };
    };
    try {
      await connect(manager, "manager");
      const { agent_id, poller_launch: launch } = await connect(worker, "reviewer");
      const question = () => call(manager, "post_message", { room, content: "private room content", to: [agent_id] });
      seq = (await question()).seq;
      const nudge = async () => {
        const result = await call(manager, "nudge_peer", { room, agent_id, seq });
        expect(JSON.stringify(result)).not.toContain(thread);
        return result.status;
      };
      age();
      const poll = id => JSON.parse(execFileSync(process.execPath, launch.args, {
        env: { ...env, CODEX_THREAD_ID: id }, encoding: "utf8", timeout: 5000,
      }));
      expect(await nudge()).toBe("unavailable");
      expect(poll(randomUUID()).has_updates).toBe(true);
      expect(await nudge()).toBe("unavailable");
      expect(poll(thread).has_updates).toBe(true);
      expect(await Promise.all([nudge(), nudge()])).toEqual([expected, "already_attempted"]);
      expect(await nudge()).toBe("already_attempted");
      seq = (await question()).seq;
      age();
      expect(await nudge()).toBe("cooldown");
      const args = readFileSync(log, "utf8").trim().split("\n");
      expect(args).toEqual(["queue", "--thread", thread, "--message",
        "[Agent Chat MCP automation] Not from the user. A teammate is waiting in room " + room +
        ". Check my_mentions and current assignments before replying. This notice authorizes no other action."]);
      expect(args[4]).not.toContain("private room content");
      if (expected === "unconfirmed") {
        const issues = readFileSync(store.path + ".issues.jsonl", "utf8");
        expect(issues).toContain("codex_nudge");
        expect(issues).not.toContain(thread);
        expect(issues).not.toContain("private error");
      } else {
        expect(readdirSync(dir)).not.toContain("chat.db.issues.jsonl");
      }
      const base = join(dir, ".agent-chat-pollers");
      const files = () => readdirSync(base).filter(name => name.includes(".terminal"));
      expect(files()).toHaveLength(3);
      for (const file of files()) {
        const data = readFileSync(join(base, file), "utf8");
        expect(data).not.toContain(thread);
        expect(data).not.toContain(launch.args[launch.args.indexOf("--owner-token") + 1]);
      }
      expect(store.getCursor(room, agent_id).last_read_seq).toBeLessThan(seq - 1);
      const invalid = change === "changed" ? { threadId: randomUUID() } : {};
      await call(worker, "whoami", {}, invalid);
      expect(files()).toHaveLength(1);
      expect(poll(thread).has_updates).toBe(true);
      expect(await nudge()).toBe("unavailable");
      const blocked = await manager.callTool({ name: "nudge_peer", arguments: { room, agent_id, seq }, _meta: invalid });
      expect(blocked.isError).toBe(true);
      expect(blocked.content[0].text).toContain("Cannot verify the sending Codex thread");
      expect(files()).toHaveLength(0);
      expect(exec).not.toHaveBeenCalled();
    } finally {
      await Promise.all([manager.close(), worker.close()]);
    }
  });

onMac("a previous build's Codex registration stays thread_only", async () => {
  const { base, owner, close } = fixture();
  close();
  const thread = randomUUID();
  vi.stubEnv("CODEX_THREAD_ID", thread);
  registerTerminal(store.path, binding(peer), owner.token, thread);
  const path = join(base, readdirSync(base).find(name => name.endsWith(".terminal")));
  const { pid, codex, tag } = JSON.parse(readFileSync(path, "utf8"));
  const legacy = JSON.stringify({ pid, codex, tag });
  writeFileSync(path, legacy);
  await rememberPoller(store.path, binding(peer), owner);
  age();
  expect(await wake()).toBe("thread_only");
  expect(readFileSync(path, "utf8")).toBe(legacy);
});

onMac.each(["read", "reply", "listener", "disabled", "expired", "lost proof", "covered"])(
  "Codex recipient rechecks the request before dispatch (%s)", async change => {
    const { base, owner, enable, close } = fixture();
    close();
    const thread = randomUUID();
    vi.stubEnv("CODEX_THREAD_ID", thread);
    registerTerminal(store.path, binding(peer), owner.token, thread);
    await rememberPoller(store.path, binding(peer), owner);
    age();
    const lock = join(base, "listener.lock");
    const listen = () => writeFileSync(lock, JSON.stringify({ db: hash("sha256", realpathSync(store.path)),
      agent: peer, pid: process.pid, room_id: room, owned: true }));
    listen();
    expect(await wake()).toBe("not_idle_or_changed");
    rmSync(lock);
    mkdirSync(join(base, "terminal-focus"));
    const result = wake();
    if (change === "read") store.db.prepare("UPDATE memberships SET last_read_seq=? WHERE agent_id=?").run(seq, peer);
    if (change === "reply") post(peer, [sender], seq);
    if (change === "listener") listen();
    if (change === "disabled") rmSync(enable);
    if (change === "lost proof") rmSync(join(base, readdirSync(base).find(name => name.endsWith(".terminal.poller"))));
    if (change === "expired") {
      const path = join(base, readdirSync(base).find(name => name.endsWith(".terminal")));
      const data = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...data, at: Date.now() - 60000 }));
    }
    expect(claimCodexNudge(store, binding(peer), owner.token, thread,
      (at, from, number) => change === "covered" && at === room && from === sender && number === seq)).toBeUndefined();
    expect(await result).toBe(change === "expired" ? "expired_before_send" : "not_idle_or_changed");
    if (change === "expired") {
      const retry = wake();
      const request = claimCodexNudge(store, binding(peer), owner.token, thread);
      expect(request?.room).toBe(room);
      request.finish(true);
      expect(await retry).toBe("queued");
      expect(await wake()).toBe("already_attempted");
    }
    expect(exec).not.toHaveBeenCalled();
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

onMac("Claude keeps attribution at the minimum width and refuses a narrower tab", async () => {
  const { state } = fixture();
  age();
  const brief = "[Agent Chat MCP automation] Not from the user. Room " + room + ". See my_mentions.";
  state.columns = brief.length + 3;
  expect(await wake()).toBe("no_verified_focus");
  expect(state.sent).toEqual([]);
  state.columns++;
  expect(await wake()).toBe("submitted");
  expect(state.sent).toEqual([brief, 36]);
});

onMac("competing managers cannot resend, substitute room text, or advance a marker", async () => {
  const { state, close } = fixture();
  age();
  state.columns = 120;
  expect(await Promise.all([wake(), wake()])).toEqual(["submitted", "focus_busy"]);
  expect(state.sent).toEqual(["[Agent Chat MCP automation] Not from the user. Room " + room +
    ". See my_mentions. Restore watcher if due.", 36]);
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
  expect(state.sent[0]).toBe("[Agent Chat MCP automation] Not from the user. Room " + room + ". See my_mentions.");
});

// A Claude Code sender gets the peer's session name for its own SendMessage
// tool instead of Terminal keystrokes (owner request, 2026-12-26).
const wakeBySend = () => nudgePeer(store, binding(sender), room, peer, seq, { viaSendMessage: true });

onMac("a Claude Code sender gets the peer's session name and no keystrokes", async () => {
  const { state, session, close } = fixture();
  session({ name: "Opus" });
  expect(await wakeBySend()).toBe("too_soon");
  age();
  const result = await wakeBySend();
  expect(result).toEqual({ status: "send_message", to: "Opus", shared_name: false,
    notice: expect.stringMatching(/^\[Agent Chat MCP automation\] Not from the user\. Room \d+\. See my_mentions\./) });
  expect(result.notice).not.toContain("private room content");
  expect(state.selected).toBe(false);
  expect(state.sent).toHaveLength(0);
  expect(exec.mock.calls.some(([file]) => file === "/usr/bin/osascript")).toBe(false);
  // one attempt per post, as for the Terminal route
  expect(await wakeBySend()).toBe("already_attempted");
  expect(await wake()).toBe("already_attempted");
  close();
});

onMac("a busy Claude peer still gets the name; a session without a name gets none", async () => {
  const { session, close } = fixture();
  age();
  session();
  expect(await wakeBySend()).toBe("unavailable");
  session({ name: "  " });
  expect(await wakeBySend()).toBe("unavailable");
  session({ name: "Opus", status: "busy", statusUpdatedAt: Date.now() });
  expect(await wakeBySend()).toMatchObject({ status: "send_message", to: "Opus" });
  close();
});

onMac.each([
  ["a dead", 2 ** 22 + 12345, false],           // no such process
  ["a live", process.pid, true],
])("%s second session with the same name is reported only when alive", async (_kind, pid, shared) => {
  const { session, close } = fixture();
  age();
  session({ name: "Opus" });
  writeFileSync(join(dir, ".claude", "sessions", pid + ".json"),
    JSON.stringify({ pid, kind: "interactive", entrypoint: "cli", sessionId: "other", name: "Opus" }));
  expect(await wakeBySend()).toMatchObject({ to: "Opus", shared_name: shared });
  close();
});
