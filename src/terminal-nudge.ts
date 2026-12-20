import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ChatStore, ExpectedBinding } from "./db.js";
import { armedNudgeFor, backgroundWatcherFor, runningWatchers } from "../web/watchers.mjs";

const run = promisify(execFile);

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

function session(pid: number) {
  const { data } = metadata(join(homedir(), ".claude", "sessions", pid + ".json"), true);
  if (data.pid !== pid || data.kind !== "interactive" || data.entrypoint !== "cli" ||
      typeof data.sessionId !== "string" || !data.sessionId || !data.procStart ||
      !Number.isSafeInteger(data.startedAt)) throw Error("unrecognized session");
  return data;
}

function route(db: string, peer: string, connection: string) {
  return join(dirname(db), ".agent-chat-pollers",
    hash("sha256", JSON.stringify([db, peer, connection])) + ".terminal");
}

function fingerprint(token: string, pid: number, host: ReturnType<typeof session>) {
  return hash("sha256", JSON.stringify([token, pid, host.procStart, host.startedAt, host.sessionId]));
}

// Pin the session at identification. A new conversation on the same TTY or
// even the same Claude process must not inherit the old conversation's route.
export function registerTerminal(db: string, binding: ExpectedBinding, token: string) {
  if (!terminalEnabled(db)) return;
  const parent = process.ppid;
  let host;
  try { host = session(parent); } catch { return; }
  const path = route(db, binding.agentId, binding.connectionId);
  writeFileSync(path, JSON.stringify({ pid: process.pid, parent, tag: fingerprint(token, parent, host) }),
    { flag: "wx", mode: 0o600 });
  return () => { try { unlinkSync(path); } catch {} };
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
  if (t.numberOfColumns() < notice.length + 4 ||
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
  if (step === "focus") return "ready"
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

async function foreground(pid: number, parent: number) {
  const { stdout } = await run("/bin/ps", ["-p", parent + "," + pid, "-o", "pid=,ppid=,uid=,pgid=,tpgid=,tty=,lstart=,ucomm="],
    { timeout: 1500, maxBuffer: 4096, env: { LC_ALL: "C", TZ: "UTC" } });
  const rows = stdout.trim().split("\n").map(line => line.trim().split(/\s+/));
  const host = rows.find(r => Number(r[0]) === parent);
  const child = rows.find(r => Number(r[0]) === pid);
  if (!host || !child || Number(child[1]) !== parent || !["claude", "claude.exe"].includes(host.at(-1)!) ||
      host[5] !== child[5] || !/^ttys\d+$/.test(host[5]) ||
      ![host, child].every(r => Number(r[2]) === process.getuid!() && Number(r[3]) === parent && Number(r[4]) === parent)) return;
  return { tty: "/dev/" + host[5], started: host.slice(6, 11).join(" ") };
}

export async function nudgePeer(store: ChatStore, sender: ExpectedBinding, room: number, peer: string, seq: number) {
  const db = store.path;
  if (!terminalEnabled(db)) return "disabled";
  const target = store.peerNudgeTarget(room, sender, peer, seq);
  if (!target) return "no_pending_message";
  if (!(target.age >= 120)) return "too_soon";
  const path = route(db, peer, target.connection_id);
  // Two simultaneous managers must never focus different tabs during input.
  const lock = join(dirname(path), "terminal-focus");
  try { mkdirSync(lock, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return "focus_busy";
    throw e;
  }
  let attempted = false;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return "unavailable";
    const { data } = metadata(path);
    const { pid, parent, tag } = data;
    if (![pid, parent].every(n => Number.isSafeInteger(n) && n > 1)) return "unavailable";
    if (data.last >= target.id) return "already_attempted";
    if (Date.now() - data.at < 300000) return "cooldown";
    const notice = "Agent Chat notice. Check my_mentions for room " + room + ". Restore watcher if due.";
    const check = async () => {
      const fg = await foreground(pid, parent);
      if (!fg || !terminalEnabled(db)) return;
      const host = session(parent);
      const lease = metadata(join(dirname(path), "owner-" + pid + ".lease"));
      if (lease.age < -5000 || lease.age > 15000 || lease.data.pid !== pid ||
          tag !== fingerprint(lease.data.token, parent, host) ||
          fg.started !== host.procStart.trim().replace(/\s+/g, " ") || host.status !== "idle" ||
          !(Date.now() - host.statusUpdatedAt >= 30000)) return;
      const watchers = runningWatchers(db);
      const pending = store.peerNudgeTarget(room, sender, peer, seq);
      if (pending?.id !== target.id || pending.connection_id !== target.connection_id ||
          store.recipientStatus(room, [peer], 1)[0].watching ||
          backgroundWatcherFor(watchers, peer, room) || armedNudgeFor(watchers, peer, room)) return;
      return fg.tty;
    };
    const tty = await check();
    if (!tty) return "not_idle_or_changed";
    const focused = await terminal(tty, notice, "focus");
    if (focused !== "ready") return focused === "composer" ? "no_empty_prompt" : "no_verified_focus";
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
