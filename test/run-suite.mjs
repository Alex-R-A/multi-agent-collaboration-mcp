// Bounded sequential Vitest supervisor. Every file gets a POSIX process group
// or Windows Job so a timeout cannot orphan nested MCP/web children.
import { spawn } from "node:child_process";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";
import { windowsJobLaunch } from "../scripts/windows-job.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const VITEST = fileURLToPath(
  new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
);
const TEST_TIMEOUT_MS = 30_000;
// The bound stops a hung file from stalling the suite. features-persona spawns
// watcher children whose reactions are gated by the poller's five-second probe
// interval, so its higher bound is product-driven rather than a blanket escape.
const TIMEOUT_OVERRIDES_MS = {
  // Sequential CLI invocations include real backup and stdio release probes.
  "test/admin.test.mjs": 60_000,
  "test/features-persona.mjs": 90_000,
  // Sequential one-time nudge cases wait through multiple 2 s lease ticks.
  "test/nudge-once.test.mjs": 60_000,
  // The session suite runs real watchers through deadlines and heartbeat retries.
  "test/session-tools.test.mjs": 60_000,
  // Watcher reliability cases wait out product timings: the 6 s stale-owner
  // grace, the 5 s heartbeat retry and the 5 s probe interval.
  "test/poller-reliability.test.mjs": 120_000,
  // One case keeps a real watcher running past the 30 s lock-freshness window.
  "test/background-watcher.test.mjs": 120_000,
  // Starts real watchers and waits through their five-second lock touch.
  "test/poller-abandoned-lock.test.mjs": 90_000,
  // Real --follow watchers through a 12 s launch and several probe intervals.
  "test/follow-watcher.test.mjs": 90_000,
  // Waits 37 s for a long-interval watcher to refresh its seen file.
  "test/seen-file-long-interval.test.mjs": 90_000,
};

let active = null;
const grouped = process.platform !== "win32";

function spawnTestProcess(file, groupProcesses = grouped) {
  const args = [VITEST, "run", file];
  const launch = groupProcesses
    ? { file: process.execPath, args }
    : windowsJobLaunch(process.execPath, args);
  return spawn(launch.file, launch.args, {
    cwd: ROOT,
    stdio: "inherit",
    detached: groupProcesses,
    // Keep suite behavior deterministic even when an operator has opted a
    // deployed MCP into longer waits. Tests covering the opt-in override this
    // explicitly in their child environment.
    env: { ...process.env, AGENT_CHAT_MAX_WAIT_SECONDS: "25" },
  });
}

function displayPath(path) {
  return relative(ROOT, path).split(sep).join("/");
}

function killActive(signal = "SIGKILL") {
  if (!active?.pid) return;
  try {
    if (grouped) process.kill(-active.pid, signal);
    else active.kill(signal);
  } catch {}
}

async function discoverFiles() {
  const context = await createVitest("test", {
    root: ROOT,
    run: true,
    watch: false,
  });
  try {
    const specifications = await context.getRelevantTestSpecifications();
    return [...new Set(specifications.map((specification) => specification.moduleId))].sort(
      (left, right) => displayPath(left).localeCompare(displayPath(right)),
    );
  } finally {
    await context.close();
  }
}

function run(file) {
  const name = displayPath(file);
  const timeoutMs = TIMEOUT_OVERRIDES_MS[name] ?? TEST_TIMEOUT_MS;
  return new Promise((resolve) => {
    const child = spawnTestProcess(file);
    active = child;
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killActive();
    }, timeoutMs);
    child.on("error", (error) => {
      spawnError = error;
      killActive();
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      // Repeat cleanup before starting the next file. On POSIX this reaps any
      // surviving group members; on Windows the wrapper's exit closed its Job.
      killActive();
      active = null;
      resolve({ file: name, code, signal, timedOut, spawnError, timeoutMs });
    });
  });
}

function stopFromSignal(code) {
  killActive();
  process.exit(code);
}
process.once("SIGINT", () => stopFromSignal(130));
process.once("SIGTERM", () => stopFromSignal(143));
process.once("SIGHUP", () => stopFromSignal(129));
process.once("exit", () => killActive());

const files = await discoverFiles();
if (files.length === 0) {
  process.stderr.write("test runner: no test files discovered\n");
  process.exitCode = 1;
} else {
  let failed = false;
  for (const file of files) {
    process.stdout.write(`\n=== ${displayPath(file)} ===\n`);
    const result = await run(file);
    if (result.code !== 0 || result.timedOut || result.spawnError) {
      const reason = result.timedOut
        ? `timed out after ${result.timeoutMs}ms`
        : result.spawnError
          ? `spawn failed: ${result.spawnError.message}`
          : `exited ${result.code ?? result.signal}`;
      process.stderr.write(`test runner: ${result.file} ${reason}\n`);
      failed = true;
      break;
    }
  }
  process.exitCode = failed ? 1 : 0;
}
