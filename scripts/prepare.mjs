// npm runs the `prepare` script in two very different places: a git-dependency
// install (src/ present: build it) and inside an extracted PUBLISHED tarball
// (src/ and tsconfig.json deliberately not shipped; dist/ already is).
// Running tsc unconditionally made `npm install` fail inside the tarball.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

if (!existsSync(new URL("../src", import.meta.url))) {
  process.exit(0); // packaged tarball: dist is prebuilt, nothing to do
}
const prepareArgs = process.argv.slice(2);
if (
  prepareArgs.length > 1 ||
  (prepareArgs.length === 1 && prepareArgs[0] !== "--source-maps")
) {
  throw new Error("usage: prepare.mjs [--source-maps]");
}
const sourceMaps = prepareArgs[0] === "--source-maps";
const root = fileURLToPath(new URL("..", import.meta.url));
const requireFromRoot = createRequire(new URL("../package.json", import.meta.url));
let compiler;
try {
  compiler = requireFromRoot.resolve("typescript/bin/tsc");
} catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  console.error("Building Agent Chat from source requires TypeScript. Run npm ci --include=dev in the checkout.");
  process.exit(1);
}
const buildLockPath = join(root, ".aichat-build.lock");
const buildToken = randomUUID();
let ownsBuildLock = false;

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function acquireBuildLock() {
  try {
    writeFileSync(
      buildLockPath,
      `${JSON.stringify({ pid: process.pid, token: buildToken })}\n`,
      { flag: "wx", mode: 0o600 },
    );
    ownsBuildLock = true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    let holder;
    try {
      holder = JSON.parse(readFileSync(buildLockPath, "utf8"));
    } catch {
      throw new Error(
        `build lock is unreadable at ${buildLockPath}; ` +
          "inspect it and remove it only if no build is active",
      );
    }
    if (
      Number.isSafeInteger(holder.pid) &&
      holder.pid > 0 &&
      processIsAlive(holder.pid)
    ) {
      throw new Error(
        `another build lock belongs to live pid ${String(holder.pid)}; ` +
          `lock: ${buildLockPath}`,
      );
    }
    throw new Error(
      `stale or invalid build lock records pid ${String(holder.pid)} at ` +
        `${buildLockPath}; confirm no build is active, then remove the lock`,
    );
  }
}

function releaseBuildLock() {
  if (!ownsBuildLock) return;
  try {
    const holder = JSON.parse(readFileSync(buildLockPath, "utf8"));
    if (holder.token === buildToken) unlinkSync(buildLockPath);
  } catch {}
  ownsBuildLock = false;
}

acquireBuildLock();
process.once("exit", releaseBuildLock);
const dist = join(root, "dist");
if (existsSync(dist)) {
  const stat = lstatSync(dist);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`build output path is not a real directory: ${dist}`);
  }
} else {
  mkdirSync(dist);
}
// Compile into a clean directory INSIDE ignored dist so a failed compiler or
// stamper cannot alter the current executable and cannot dirty Git provenance.
const stagingDist = mkdtempSync(join(dist, ".aichat-build-"));
const stageName = basename(stagingDist);
const nextDist = join(root, `${stageName}-next`);
const backupDist = join(root, `${stageName}-previous`);
process.once("exit", () => {
  try {
    if (existsSync(stagingDist)) {
      rmSync(stagingDist, { recursive: true, force: true });
    }
  } catch {}
});
// Invoke the two build programs directly. `npm run build` adds an npm process
// and a shell between this watchdog and tsc; killing only that parent on a
// timeout can leave the compiler running. These direct children do not spawn
// long-lived descendants (stamp-build's git probes have their own 10s caps).
const steps = [
  {
    script: compiler,
    args: [
      "--outDir",
      stagingDist,
      ...(sourceMaps
        ? ["--sourceMap", "true", "--sourceRoot", "../src"]
        : []),
    ],
  },
  {
    script: fileURLToPath(new URL("./stamp-build.mjs", import.meta.url)),
    args: ["--dist", stagingDist],
  },
];

const grouped = process.platform !== "win32";
let active = null;
function killActive() {
  if (!active?.pid) return;
  try {
    if (grouped) process.kill(-active.pid, "SIGKILL");
    else active.kill("SIGKILL");
  } catch {}
}
function stopFromSignal(code) {
  killActive();
  process.exit(code);
}
process.once("SIGHUP", () => stopFromSignal(129));
process.once("SIGINT", () => stopFromSignal(130));
process.once("SIGTERM", () => stopFromSignal(143));
process.once("exit", killActive);

async function runStep({ script, args }) {
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: "inherit",
      detached: grouped,
      // prepare.mjs may be invoked by absolute path from any directory. Keep
      // tsc's project discovery inside this repository rather than compiling a
      // caller's unrelated (and potentially huge) working tree.
      cwd: root,
    });
    active = child;
    let timedOut = false;
    let spawnError = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killActive();
    }, 120_000);
    child.once("error", (error) => {
      spawnError = error;
      killActive();
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      killActive();
      active = null;
      resolve({ code, signal, timedOut, spawnError });
    });
  });
}

let stepsPassed = true;
for (const step of steps) {
  const result = await runStep(step);
  if (result.code !== 0 || result.timedOut || result.spawnError) {
    const reason = result.timedOut
      ? "timed out after 120000ms"
      : result.spawnError
        ? `spawn failed: ${result.spawnError.message}`
        : `exited ${result.code ?? result.signal}`;
    process.stderr.write(`build step ${step.script} ${reason}\n`);
    process.exitCode = 1;
    stepsPassed = false;
    break;
  }
}

function publishStagedDist() {
  renameSync(stagingDist, nextDist);
  let previous;
  try {
    previous = readdirSync(dist, { withFileTypes: true });
    const generated = new Set(readdirSync(nextDist));
    // A deleted module or a previous source-map build can leave legitimate
    // output absent from the new build. Never infer ownership from .js alone.
    if (previous.some(entry => entry.name === "build-info.json" && entry.isFile())) {
      try {
        const stamp = JSON.parse(readFileSync(join(dist, "build-info.json"), "utf8"));
        if (Array.isArray(stamp?.outputs)) {
          for (const file of stamp.outputs) if (typeof file === "string" && file.endsWith(".js")) generated.add(file);
        }
      } catch (error) {
        // A rebuild can repair malformed metadata, but cannot use it to
        // establish ownership of any additional files.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    for (const entry of previous) {
      const sourceMap = entry.name.endsWith(".js.map") && generated.has(entry.name.slice(0, -4));
      if (!entry.isFile() || !(sourceMap || generated.has(entry.name))) {
        throw new Error("Unexpected file or directory in dist: " + entry.name +
          ". Move it outside dist before rebuilding. Previous build preserved.");
      }
    }
    renameSync(dist, backupDist);
  } catch (error) {
    rmSync(nextDist, { recursive: true, force: true });
    throw error;
  }
  try {
    renameSync(nextDist, dist);
  } catch (publishError) {
    try {
      renameSync(backupDist, dist);
      rmSync(nextDist, { recursive: true, force: true });
    } catch (restoreError) {
      throw new AggregateError(
        [publishError, restoreError],
        `build publication failed and the prior dist could not be restored; ` +
          `recovery directories: ${backupDist}, ${nextDist}`,
      );
    }
    throw publishError;
  }
  try {
    // If another process created a new file after inspection, retain it.
    for (const entry of previous) unlinkSync(join(backupDist, entry.name));
    rmdirSync(backupDist);
  } catch (error) {
    process.stderr.write(
      `warning: new build published but old output cleanup failed at ` +
        `${backupDist}: ${error.message}\n`,
    );
  }
}

if (stepsPassed) {
  try {
    publishStagedDist();
  } catch (error) {
    process.stderr.write(`build publication failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
if (existsSync(stagingDist)) {
  rmSync(stagingDist, { recursive: true, force: true });
}

// Packing only (npm pack / npm publish), after the build above: refuse a
// package whose bundled SQLite modules are missing, altered or built for a
// different better-sqlite3, and one that contains this machine's home path
// (a generated file once published its owner's username and folders).
if (
  process.exitCode === undefined &&
  (process.env.npm_command === "pack" || process.env.npm_command === "publish")
) {
  const { checkPrebuilds } = await import("./build-prebuilds.mjs");
  const problems = checkPrebuilds();
  const { homedir } = await import("node:os");
  const home = homedir();
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  // npm can include ignored local files under a listed directory.
  for (const entry of [...manifest.files, "package.json", "README.md", "LICENSE"]) {
    const path = join(root, entry);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      problems.push(`${entry} must name an existing regular file`);
    } else if (readFileSync(path).includes(home)) {
      problems.push(`${entry} contains this machine's home path`);
    }
  }
  if (problems.length > 0) {
    process.stderr.write(`pack refused: ${problems.join("; ")}\n`);
    process.exitCode = 1;
  }
}
