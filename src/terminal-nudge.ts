import { execFile } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ChatStore, ExpectedBinding } from "./db.js";
import { armedNudgeFor, backgroundWatcherFor, runningWatchers } from "../web/watchers.mjs";

const run = promisify(execFile);

export const NUDGE_PREFIX = "[Agent Chat MCP automation] Not from the user.";
const WATCHER_REMINDER = " Restore watcher if due.";

export function terminalEnabled(db: string) {
  if (process.platform !== "darwin" || db === ":memory:") return false;
  try {
    const st = lstatSync(db + ".allow-terminal-nudges");
    return st.isFile() && st.size === 0 && st.nlink === 1 && st.uid === process.getuid!() && !(st.mode & 0o077);
  } catch {
    return false;
  }
}

function metadata(path: string, host = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1 ||
        (st.mode & (host ? 0o022 : 0o077)) || st.size > 16384) throw Error("unsafe metadata");
    return { data: JSON.parse(readFileSync(fd, "utf8")), age: Date.now() - st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function session(pid: number, profile = join(homedir(), ".claude")) {
  if (typeof profile !== "string" || !isAbsolute(profile)) throw Error("invalid Claude profile");
  const { data } = metadata(join(profile, "sessions", pid + ".json"), true);
  if (data.pid !== pid || data.kind !== "interactive" || data.entrypoint !== "cli" ||
      typeof data.sessionId !== "string" || !data.sessionId || !data.procStart ||
      !Number.isSafeInteger(data.startedAt)) throw Error("unrecognized session");
  return data;
}

/** Whether another live interactive Claude session in this profile has the same name. */
function sharedName(name: string, pid: number, profile = join(homedir(), ".claude")) {
  let files: string[];
  try { files = readdirSync(join(profile, "sessions")); } catch { return false; }
  return files.some(file => {
    const other = Number(file.replace(/\.json$/, ""));
    if (!file.endsWith(".json") || !Number.isSafeInteger(other) || other === pid) return false;
    try {
      const { data } = metadata(join(profile, "sessions", file), true);
      if (data.pid !== other || data.kind !== "interactive" || data.name !== name) return false;
      process.kill(other, 0);
      return true;
    } catch { return false; }
  });
}

export type SendMessageNudge = { status: "send_message"; to: string; shared_name: boolean; notice: string };

function route(db: string, peer: string, connection: string) {
  return join(dirname(db), ".agent-chat-pollers",
    hash("sha256", JSON.stringify([db, peer, connection])) + ".terminal");
}

function fingerprint(token: string, pid: number, host: ReturnType<typeof session>, profile?: string) {
  const fields = [token, pid, host.procStart, host.startedAt, host.sessionId];
  if (profile) fields.push(profile);
  return hash("sha256", JSON.stringify(fields));
}

function threadTag(token: string, thread: string) {
  return hash("sha256", JSON.stringify([token, "codex", thread.toLowerCase()]));
}

// Only the MCP can register a destination. A copied watcher command cannot
// nominate a different tab or supply its own Codex thread.
export function registerTerminal(db: string, binding: ExpectedBinding, token: string, thread?: string) {
  if (!terminalEnabled(db)) return;
  const path = route(db, binding.agentId, binding.connectionId);
  let registration;
  if (thread) {
    registration = { codex: true, queue: true, tag: threadTag(token, thread) };
  } else {
    const parent = process.ppid;
    // Only the recipient selects the profile. Pollers and senders can have different settings.
    const profile = process.env.CLAUDE_CONFIG_DIR || undefined;
    let host;
    try { host = session(parent, profile); } catch { return; }
    registration = { parent, profile, tag: fingerprint(token, parent, host, profile) };
  }
  writeFileSync(path, JSON.stringify({ pid: process.pid, ...registration }), { flag: "wx", mode: 0o600 });
  return () => {
    try { unlinkSync(path); } catch {}
    try { unlinkSync(path + ".poller"); } catch {}
  };
}

// Only the fixed notice and a verified TTY cross the automation boundary.
// Only focus an existing tab. Terminal's do script can press Return as part
// of inserting text. Keep typing and Return separate and recheck both times.
const terminalScript = String.raw`
function run(args) {
  const [tty, notice, step] = args
  const term = Application("com.apple.Terminal")
  if (!term.running()) return "no_tab"
  const tabs = []
  for (const w of term.windows()) {
    for (const t of w.tabs()) if (t.tty() === tty && t.busy()) tabs.push({w, t})
  }
  if (tabs.length !== 1) return "no_tab"
  const {w, t} = tabs[0]
  const columns = t.numberOfColumns()
  if (columns < notice.length + 4 ||
      !t.processes().some(p => p === "claude" || p === "claude.exe")) return "no_tab"
  const lines = t.contents().split("\n")
  const bar = /^\u2500{20,}\s*$/
  let bottom = lines.length - 1
  while (bottom > 0 && !bar.test(lines[bottom])) bottom--
  if (bottom < 2 || lines.length - bottom > 6) return "composer"
  let top = bottom - 1
  while (top > 0 && !bar.test(lines[top])) top--
  if (!bar.test(lines[top])) return "composer"
  const body = lines.slice(top + 1, bottom)
  if (body.length !== 1 || !/^\u276f[ \u00a0]/.test(body[0])) return "composer"
  const draft = body[0].slice(2).replace(/\u00a0/g, " ")
  const submit = step === "submit"
  if (draft !== (submit ? notice : "")) return "composer"
  const events = Application("System Events")
  const processes = events.applicationProcesses.whose({bundleIdentifier: "com.apple.Terminal"})()
  if (processes.length !== 1 || t.tty() !== tty) return "no_tab"
  const app = processes[0]
  if (step === "focus") {
    if (w.miniaturized()) w.miniaturized = false
    t.selected = true
    w.frontmost = true
    app.frontmost = true
    delay(0.2)
  }
  // A search field or permission dialog can have focus in the right window.
  if (!app.frontmost() || app.attributes.byName("AXFocusedUIElement").value().role() !== "AXTextArea" ||
      t.contents().split("\n").slice(top, bottom + 1).join("\n") !== lines.slice(top, bottom + 1).join("\n") ||
      !t.busy() || t.tty() !== tty || !t.selected() || !w.frontmost() || !term.frontmost()) return "focus_lost"
  if (step === "focus") return columns >= notice.length + 4 + ${WATCHER_REMINDER.length} ? "ready" : "compact"
  if (step === "insert") {
    events.keystroke(notice)
    return "inserted"
  }
  if (!submit) return "invalid_step"
  events.keyCode(36)
  return "submitted"
}
`;

async function terminal(tty: string, notice: string, step: "focus" | "insert" | "submit") {
  const result = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", terminalScript, tty, notice, step],
    { timeout: 3000, maxBuffer: 4096 });
  return result.stdout.trim();
}

async function foreground(pid: number, parent: number, launcher?: number) {
  const pids = launcher && launcher !== parent ? [parent, pid, launcher] : [parent, pid];
  const { stdout } = await run("/bin/ps", ["-p", pids.join(","), "-o", "pid=,ppid=,uid=,pgid=,tpgid=,tty=,lstart=,ucomm="],
    { timeout: 1500, maxBuffer: 4096, env: { LC_ALL: "C", TZ: "UTC" } });
  const rows = stdout.trim().split("\n").map(line => line.trim().split(/\s+/));
  const host = rows.find(r => Number(r[0]) === parent);
  const child = rows.find(r => Number(r[0]) === pid);
  // Claude launches a tracked watcher directly or through a shell without a TTY.
  if (launcher !== undefined && launcher !== parent) {
    const shell = rows.find(r => Number(r[0]) === launcher);
    if (!shell || Number(shell[1]) !== parent || Number(shell[2]) !== process.getuid!() ||
        !["sh", "zsh", "bash", "fish"].includes(shell.at(-1)!)) return;
  }
  if (!host || !child || Number(child[1]) !== parent || !["claude", "claude.exe"].includes(host.at(-1)!) ||
      host[5] !== child[5] || !/^ttys\d+$/.test(host[5]) ||
      ![host, child].every(r => Number(r[2]) === process.getuid!() && Number(r[3]) === parent && Number(r[4]) === parent)) return;
  return { tty: "/dev/" + host[5], started: host.slice(6, 11).join(" ") };
}

function liveToken(path: string, pid: number): string | undefined {
  const lease = metadata(join(dirname(path), "owner-" + pid + ".lease"));
  if (lease.age >= -5000 && lease.age <= 15000 && lease.data.pid === pid &&
      typeof lease.data.token === "string" && lease.data.token) return lease.data.token;
}

function observation(token: string, tag: string, tty?: string) {
  return hash("sha256", JSON.stringify([token, tag, tty ?? "codex"]));
}

// A watcher comes and goes. Only its match to the original owner survives.
// Keep that immutable evidence separate from the sender's attempt/cooldown.
export async function rememberPoller(db: string, binding: ExpectedBinding, owner: { pid: number; token: string }) {
  if (!terminalEnabled(db)) return;
  const path = route(db, binding.agentId, binding.connectionId);
  const proof = path + ".poller";
  // Exclusive creation cannot replace an earlier observation. Delivery
  // still checks the proof and the current destination independently.
  if (lstatSync(proof, { throwIfNoEntry: false })) return;
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const { pid, parent, tag, codex, profile } = metadata(path).data;
  if (pid !== owner.pid || typeof tag !== "string") return;
  let tty;
  if (codex === true) {
    const thread = process.env.CODEX_THREAD_ID;
    if (!thread || threadTag(owner.token, thread) !== tag) return;
  } else {
    if (!Number.isSafeInteger(parent) || parent <= 1) return;
    const fg = await foreground(pid, parent, process.ppid);
    if (!fg) return;
    const host = session(parent, profile);
    if (tag !== fingerprint(owner.token, parent, host, profile) ||
        fg.started !== host.procStart.trim().replace(/\s+/g, " ")) return;
    tty = fg.tty;
  }
  if (liveToken(path, pid) !== owner.token || !terminalEnabled(db) ||
      !lstatSync(path, { throwIfNoEntry: false })) return;
  try {
    writeFileSync(proof, JSON.stringify(observation(owner.token, tag, tty)), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // A shutdown or persona change can race the first observation.
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try { unlinkSync(proof); } catch {}
  }
}

function listening(store: ChatStore, peer: string, room: number) {
  const watchers = runningWatchers(store.path);
  return store.recipientStatus(room, [peer], 1)[0].watching ||
    backgroundWatcherFor(watchers, peer, room) || armedNudgeFor(watchers, peer, room);
}

// Only the recipient knows the thread ID. The sender reserves one attempt
// and the recipient claims it on its existing lease tick before running Codex.
// Publish complete records so neither side can read a partial update.
function publish(path: string, data: object) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

const REQUEST_MS = 10_000;
async function queueResult(path: string, id: number) {
  const deadline = performance.now() + REQUEST_MS + 16_000;
  try {
    while (performance.now() < deadline) {
      await delay(150);
      const { data } = metadata(path);
      if (data.last !== id) break;
      if (data.status === "queued") return "queued";
      if (data.status === "expired_before_send") return "expired_before_send";
      if (data.status === "declined") return "not_idle_or_changed";
      if (data.status !== "pending" && data.status !== "sending") break;
    }
  } catch { /* A disappearing registration cannot confirm delivery. */ }
  return "unconfirmed";
}

export function claimCodexNudge(store: ChatStore, binding: ExpectedBinding, token: string, thread: string,
  alreadyCovered?: (room: number, from: string, seq: number) => boolean) {
  const path = route(store.path, binding.agentId, binding.connectionId);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const { data } = metadata(path);
  if (data.status !== "pending" || data.pid !== process.pid || data.codex !== true ||
      data.queue !== true || data.tag !== threadTag(token, thread)) return;
  const { request, ...reserved } = data;
  const { room, seq, from } = request ?? {};
  const connectionId = typeof from === "string" && store.getPersona(from)?.connection_id;
  const pending = connectionId && Number.isSafeInteger(room) && room > 0 && Number.isSafeInteger(seq) && seq > 0
    ? store.peerNudgeTarget(room, { agentId: from, connectionId }, binding.agentId, seq) : undefined;
  const elapsed = Date.now() - data.at;
  if (elapsed >= REQUEST_MS) {
    publish(path, { ...reserved, status: "expired_before_send" });
    return;
  }
  if (!pending || alreadyCovered?.(room, from, seq) || pending.id !== data.last || pending.connection_id !== binding.connectionId ||
      !(pending.age >= 120) || !(elapsed >= 0 && elapsed < REQUEST_MS) || !terminalEnabled(store.path) ||
      liveToken(path, process.pid) !== token || !lstatSync(path + ".poller", { throwIfNoEntry: false }) ||
      metadata(path + ".poller").data !== observation(token, data.tag) ||
      listening(store, binding.agentId, room)) {
    publish(path, { ...reserved, status: "declined" });
    return;
  }
  publish(path, { ...reserved, status: "sending" });
  return {
    room: room as number,
    finish(queued: boolean) {
      if (!lstatSync(path, { throwIfNoEntry: false })) return;
      const current = metadata(path).data;
      if (current.last === data.last && current.status === "sending" && current.tag === data.tag) {
        publish(path, { ...reserved, status: queued ? "queued" : "unconfirmed" });
      }
    },
  };
}

// Read-only: would nudgePeer accept this post now? Lets post_message suggest a
// nudge without sending senders to a busy or unreachable peer. It grants
// nothing. nudgePeer repeats every check and also verifies the tab.
export function canNudgePeer(store: ChatStore, sender: ExpectedBinding, room: number, peer: string, seq: number) {
  if (!terminalEnabled(store.path)) return false;
  try {
    const target = store.peerNudgeTarget(room, sender, peer, seq);
    if (!target || !(target.age >= 120) || listening(store, peer, room)) return false;
    const path = route(store.path, peer, target.connection_id);
    const { data } = metadata(path);
    const expired = data.codex === true && data.status === "expired_before_send";
    if ((expired ? data.previous : data.last) >= target.id || (!expired && Date.now() - data.at < 300000)) return false;
    const token = liveToken(path, data.pid);
    if (!token) return false;
    if (data.codex === true) {
      return data.queue === true && metadata(path + ".poller").data === observation(token, data.tag);
    }
    const host = session(data.parent, data.profile);
    return data.tag === fingerprint(token, data.parent, host, data.profile) &&
      host.status === "idle" && Date.now() - host.statusUpdatedAt >= 30000;
  } catch {
    return false;
  }
}

export async function nudgePeer(
  store: ChatStore, sender: ExpectedBinding, room: number, peer: string, seq: number,
  { viaSendMessage = false }: { viaSendMessage?: boolean } = {},
): Promise<string | SendMessageNudge> {
  const db = store.path;
  if (!terminalEnabled(db)) return "disabled";
  const target = store.peerNudgeTarget(room, sender, peer, seq);
  if (!target) return "no_pending_message";
  if (!(target.age >= 120)) return "too_soon";
  const path = route(db, peer, target.connection_id);
  // Two simultaneous managers must never focus different tabs during input.
  let codex = false;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return "unavailable";
    codex = metadata(path).data.codex === true;
  } catch { return "verification_failed"; }
  const lock = codex ? path + ".reserve" : join(dirname(path), "terminal-focus");
  try { mkdirSync(lock, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return "focus_busy";
    throw e;
  }
  let attempted = false;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return "unavailable";
    const { data } = metadata(path);
    const { pid, parent, tag, profile } = data;
    if (!Number.isSafeInteger(pid) || pid <= 1 || typeof tag !== "string") return "unavailable";
    const proof = path + ".poller";
    if ((data.codex === true) !== codex) return "unavailable";
    const expired = codex && data.status === "expired_before_send";
    if ((expired ? data.previous : data.last) >= target.id) return "already_attempted";
    if (!expired && Date.now() - data.at < 300000) return "cooldown";
    if (data.codex === true) {
      const token = liveToken(path, pid);
      if (!token || !lstatSync(proof, { throwIfNoEntry: false }) ||
          metadata(proof).data !== observation(token, tag)) return "unavailable";
      if (data.queue !== true) return "thread_only";
      if (listening(store, peer, room)) return "not_idle_or_changed";
      publish(path, { ...data, previous: expired ? data.previous : data.last,
        last: target.id, at: Date.now(), status: "pending",
        request: { room, seq, from: sender.agentId } });
      // Release the per-recipient reservation lock before waiting.
      return queueResult(path, target.id);
    }
    if (!Number.isSafeInteger(parent) || parent <= 1) return "unavailable";
    const brief = NUDGE_PREFIX + " Room " + room + ". See my_mentions.";
    if (viaSendMessage) {
      // A Claude Code sender wakes a Claude Code peer with its own SendMessage
      // tool: no Terminal focus or keystrokes. Same checks as below, except the
      // foreground tab; a busy peer reads the message at its next tool round.
      const host = session(parent, profile);
      const token = liveToken(path, pid);
      if (!token || tag !== fingerprint(token, parent, host, profile) ||
          typeof host.name !== "string" || !host.name.trim()) return "unavailable";
      const pending = store.peerNudgeTarget(room, sender, peer, seq);
      if (pending?.id !== target.id || pending.connection_id !== target.connection_id ||
          listening(store, peer, room)) return "not_idle_or_changed";
      const fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
      try {
        writeFileSync(fd, JSON.stringify({ ...data, last: target.id, at: Date.now() }));
      } finally {
        closeSync(fd);
      }
      attempted = true;
      return { status: "send_message", to: host.name, shared_name: sharedName(host.name, parent, profile),
        notice: brief + WATCHER_REMINDER };
    }
    const check = async () => {
      const fg = await foreground(pid, parent);
      if (!fg || !terminalEnabled(db)) return;
      const host = session(parent, profile);
      const token = liveToken(path, pid);
      if (!token || tag !== fingerprint(token, parent, host, profile) ||
          (lstatSync(proof, { throwIfNoEntry: false }) && metadata(proof).data !== observation(token, tag, fg.tty)) ||
          fg.started !== host.procStart.trim().replace(/\s+/g, " ") || host.status !== "idle" ||
          !(Date.now() - host.statusUpdatedAt >= 30000)) return;
      const pending = store.peerNudgeTarget(room, sender, peer, seq);
      if (pending?.id !== target.id || pending.connection_id !== target.connection_id ||
          listening(store, peer, room)) return;
      return fg.tty;
    };
    const tty = await check();
    if (!tty) return "not_idle_or_changed";
    const focused = await terminal(tty, brief, "focus");
    if (focused !== "ready" && focused !== "compact") return focused === "composer" ? "no_empty_prompt" : "no_verified_focus";
    // Choose once so a resize cannot change the draft accepted at Return.
    const notice = focused === "compact" ? brief : brief + WATCHER_REMINDER;
    if (await check() !== tty) return "not_idle_or_changed";
    // Reserve before sending any input. Never retry on timeout or ambiguity.
    const fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      writeFileSync(fd, JSON.stringify({ ...data, last: target.id, at: Date.now() }));
    } finally {
      closeSync(fd);
    }
    attempted = true;
    if (await terminal(tty, notice, "insert") !== "inserted") return "unconfirmed";
    await delay(400);
    if (await check() !== tty) return "unconfirmed";
    return await terminal(tty, notice, "submit") === "submitted" ? "submitted" : "unconfirmed";
  } catch {
    return attempted ? "unconfirmed" : "verification_failed";
  } finally {
    rmdirSync(lock);
  }
}
