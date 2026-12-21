import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test, vi } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PREPARE = join(ROOT, "scripts", "prepare.mjs");
const RUN_SUITE = join(ROOT, "test", "run-suite.mjs");
const STAMP = join(ROOT, "scripts", "stamp-build.mjs");
const TSCONFIG = join(ROOT, "tsconfig.json");
const VITEST_FIXTURE = join(ROOT, "node_modules", "vitest", "vitest.mjs");
const runSuiteSource = readFileSync(RUN_SUITE, "utf8");

function runSuiteSourceBetween(start, end) {
  const from = runSuiteSource.indexOf(start);
  const to = runSuiteSource.indexOf(end, from);
  if (from < 0 || to <= from) {
    throw new Error(`test supervisor source markers not found: ${start}`);
  }
  return runSuiteSource.slice(from, to);
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function copyBuildScripts(root) {
  const scripts = join(root, "scripts");
  mkdirSync(scripts, { recursive: true });
  copyFileSync(PREPARE, join(scripts, "prepare.mjs"));
  copyFileSync(STAMP, join(scripts, "stamp-build.mjs"));
}

function makeStampFixture(root, dependencies = {}) {
  copyBuildScripts(root);
  mkdirSync(join(root, "dist"), { recursive: true });
  writeJson(join(root, "package.json"), {
    name: "build-fixture",
    version: "1.0.0",
    type: "module",
    dependencies,
  });
  writeFileSync(join(root, "dist", "index.js"), "export const current = true;\n");
}

function runNode(script, options = {}) {
  return spawnSync(
    process.execPath,
    [...(options.nodeArgs ?? []), script, ...(options.args ?? [])],
    {
      cwd: options.cwd ?? dirname(script),
      env: { ...process.env, ...options.env },
      encoding: "utf8",
      timeout: options.timeout ?? 30_000,
    },
  );
}

function readBuildInfo(root) {
  return JSON.parse(readFileSync(join(root, "dist", "build-info.json"), "utf8"));
}

test("runtime web changes affect build identity while restamps and docs do not", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-chat-runtime-"));
  try {
    makeStampFixture(root);
    mkdirSync(join(root, "web"));
    const stamp = () => {
      const result = runNode(join(root, "scripts/stamp-build.mjs"));
      expect(result.status, result.stderr).toBe(0);
      // npm pack --json reserves stdout for its machine-readable result.
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("fatal:");
      expect(readBuildInfo(root).commit).toBe("unknown");
      return readBuildInfo(root).artifact_hash;
    };
    const module = join(root, "web/config.mjs");
    writeFileSync(module, "export const x = 1;");
    const first = stamp();
    writeFileSync(join(root, "README.md"), "docs");
    expect(stamp()).toBe(first);
    writeFileSync(module, "export const x = 2;");
    const second = stamp();
    expect(second).not.toBe(first);
    expect(stamp()).toBe(second);
    writeFileSync(join(root, "web/index.html"), "viewer");
    expect(stamp()).not.toBe(second);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("npm lists individual runtime files and omits development scripts", () => {
  const { files, bin } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const { file_hashes } = readBuildInfo(ROOT);
  for (const command of Object.values(bin)) {
    // npm can rewrite a CRLF shebang after the file has been stamped.
    expect(readFileSync(join(ROOT, command), "utf8").split("\n", 1)[0], command).toBe("#!/usr/bin/env node");
  }
  for (const file of files) {
    expect(file).toMatch(/^[\w-]+\/[\w./ -]+$/);
    // A source checkout can run tests before building the Linux binaries.
    if (!file.startsWith("prebuilds/")) expect(lstatSync(join(ROOT, file)).isFile()).toBe(true);
    if (/^(dist|web|scripts)\//.test(file) && file !== "dist/build-info.json") {
      expect(file_hashes[file], file).toBe(createHash("sha256").update(readFileSync(join(ROOT, file))).digest("hex"));
    }
  }
  expect(files.filter(file => file.startsWith("scripts/")).sort()).toEqual([
    "scripts/admin.mjs", "scripts/prepare.mjs", "scripts/settings-recovery.mjs",
  ]);
  const native = ["x64", "arm64"].flatMap(arch => [
    "prebuilds/linux-" + arch + "/better_sqlite3.node",
    "prebuilds/linux-" + arch + "/better-sqlite3.version",
  ]);
  expect(files.filter(file => file.startsWith("prebuilds/")).sort()).toEqual(["prebuilds/SHA256SUMS", ...native].sort());
  expect(files).toEqual(expect.arrayContaining([
    ...Object.values(bin), "dist/build-info.json", "web/index.html",
    ...readdirSync(join(ROOT, "src")).filter(f => f.endsWith(".ts")).map(f => "dist/" + f.slice(0, -3) + ".js"),
    ...readdirSync(join(ROOT, "web")).filter(f => f.endsWith(".mjs")).map(f => "web/" + f),
  ]));
});

test.skipIf(process.platform === "win32")("prebuild checks follow the entry link and both Docker failures clean up", () => {
  const root = mkdtempSync(join(tmpdir(), "agent-chat-prebuild-"));
  try {
    const tmp = join(root, "temp");
    const script = join(root, "scripts/build-prebuilds.mjs");
    const link = join(root, "linked.mjs");
    mkdirSync(dirname(script));
    mkdirSync(tmp);
    mkdirSync(join(root, "node_modules/better-sqlite3"), { recursive: true });
    writeJson(join(root, "node_modules/better-sqlite3/package.json"), { version: "1" });
    copyFileSync(join(ROOT, "scripts/build-prebuilds.mjs"), script);
    symlinkSync(script, link);
    const env = { PATH: root, TMPDIR: tmp };
    for (const [args, code] of [[["--help"], 0], [["--typo"], 2], [["--check", "extra"], 2]]) {
      const result = runNode(script, { args, env });
      expect(result.status).toBe(code);
      expect(code ? result.stderr : result.stdout).toContain("Usage:");
      expect(existsSync(join(root, "prebuilds"))).toBe(false);
    }
    for (const path of [script, link]) {
      const result = runNode(path, { args: ["--check"], env });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("missing prebuilds/");
    }
    for (const second of [false, true]) {
      writeFileSync(join(root, "docker"), `#!/bin/sh
echo call >> calls
${second ? 'case "$*" in *"/n/") exit 0;; esac' : ""}
exit 1
`, { mode: 0o700 });
      writeFileSync(join(root, "calls"), "");
      expect(runNode(script, { env }).status).toBe(1);
      expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toHaveLength(second ? 2 : 1);
      expect(readdirSync(tmp)).toEqual([]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("test supervisor owns Windows Vitest trees with the Job wrapper", () => {
  const child = { pid: 123 };
  const spawnChild = vi.fn(() => child);
  const wrapped = { file: "C:\\Windows\\powershell.exe", args: ["encoded-launch"] };
  const launchWindows = vi.fn(() => wrapped);
  const spawnTestProcess = Function(
    "spawn", "process", "VITEST", "ROOT", "windowsJobLaunch", "grouped",
    `"use strict";\n${runSuiteSourceBetween("function spawnTestProcess", "function displayPath")}\nreturn spawnTestProcess;`,
  )(spawnChild, process, VITEST_FIXTURE, ROOT, launchWindows, true);
  const file = "C:\\repo\\test\\fixture.test.mjs";

  expect(spawnTestProcess(file, false)).toBe(child);
  expect(launchWindows).toHaveBeenCalledWith(process.execPath, [VITEST_FIXTURE, "run", file]);
  expect(spawnChild).toHaveBeenLastCalledWith(wrapped.file, wrapped.args, {
    cwd: ROOT,
    stdio: "inherit",
    detached: false,
    env: { ...process.env, AGENT_CHAT_MAX_WAIT_SECONDS: "25" },
  });

  expect(spawnTestProcess(file, true)).toBe(child);
  expect(launchWindows).toHaveBeenCalledOnce();
  expect(spawnChild).toHaveBeenLastCalledWith(process.execPath, [VITEST_FIXTURE, "run", file], {
    cwd: ROOT,
    stdio: "inherit",
    detached: true,
    env: { ...process.env, AGENT_CHAT_MAX_WAIT_SECONDS: "25" },
  });
  expect(runSuiteSource).toContain("const child = spawnTestProcess(file);");
});

test("prepare resolves a compiler hoisted to a workspace ancestor", () => {
  const workspace = mkdtempSync(join(tmpdir(), "aichat-hoisted-compiler-"));
  try {
    const app = join(workspace, "packages", "app");
    const compiler = join(workspace, "node_modules", "typescript");
    mkdirSync(join(app, "src"), { recursive: true });
    mkdirSync(join(app, "dist"), { recursive: true });
    mkdirSync(join(compiler, "bin"), { recursive: true });
    copyBuildScripts(app);
    writeJson(join(app, "package.json"), {
      name: "hoisted-compiler-fixture",
      version: "1.0.0",
      type: "module",
      dependencies: {},
    });
    writeFileSync(join(app, "src", "index.ts"), "export const source = true;\n");
    writeFileSync(join(app, "dist", "index.js"), "export const source = true;\n");
    writeJson(join(compiler, "package.json"), {
      name: "typescript",
      version: "0.0.0-fixture",
    });
    writeFileSync(
      join(compiler, "bin", "tsc"),
      `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outDir = args[args.indexOf("--outDir") + 1];
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "index.js"), "export const source = true;\\n");
fs.writeFileSync("compiler-ran.txt", "yes");
fs.writeFileSync("compiler-args.json", JSON.stringify(args));
`,
    );

    const invalid = runNode(join(app, "scripts", "prepare.mjs"), {
      cwd: app,
      args: ["--unknown"],
    });
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toContain("usage: prepare.mjs [--source-maps]");
    expect(existsSync(join(app, "compiler-ran.txt"))).toBe(false);

    writeJson(join(app, ".aichat-build.lock"), {
      pid: process.pid,
      token: "held-by-test-parent",
    });
    const blocked = runNode(join(app, "scripts", "prepare.mjs"), { cwd: app });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("another build lock belongs to live pid");
    expect(existsSync(join(app, "compiler-ran.txt"))).toBe(false);
    rmSync(join(app, ".aichat-build.lock"));

    writeJson(join(app, ".aichat-build.lock"), {
      pid: 0,
      token: "invalid-holder",
    });
    const stale = runNode(join(app, "scripts", "prepare.mjs"), { cwd: app });
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("stale or invalid build lock");
    expect(existsSync(join(app, "compiler-ran.txt"))).toBe(false);
    rmSync(join(app, ".aichat-build.lock"));

    const result = runNode(join(app, "scripts", "prepare.mjs"), { cwd: app });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(app, "compiler-ran.txt"), "utf8")).toBe("yes");
    const ordinaryArgs = JSON.parse(
      readFileSync(join(app, "compiler-args.json"), "utf8"),
    );
    expect(ordinaryArgs.slice(2)).toEqual([]);
    expect(readBuildInfo(app).artifact_hash).toMatch(/^[0-9a-f]{64}$/);

    for (const name of ["notes.db", "manual.js", "private", "unknown.js.map"]) {
      if (name === "unknown.js.map") writeFileSync(join(app, "dist/build-info.json"), "interrupted");
      const previous = readFileSync(join(app, "dist/build-info.json"));
      const extra = join(app, "dist", name);
      if (name === "private") mkdirSync(extra);
      const data = name === "private" ? join(extra, "keep") : extra;
      writeFileSync(data, "preserve");
      const refused = runNode(join(app, "scripts", "prepare.mjs"), { cwd: app });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("Unexpected file or directory in dist: " + name);
      expect(readFileSync(data, "utf8")).toBe("preserve");
      expect(readFileSync(join(app, "dist/build-info.json"))).toEqual(previous);
      expect(existsSync(join(app, ".aichat-build.lock"))).toBe(false);
      rmSync(extra, { recursive: true });
    }

    writeFileSync(join(app, "dist/index.js.map"), "{}");
    const mapped = runNode(join(app, "scripts", "prepare.mjs"), {
      cwd: app,
      args: ["--source-maps"],
    });
    expect(mapped.status, mapped.stderr).toBe(0);
    expect(readBuildInfo(app).outputs).toEqual(["index.js"]);
    const mappedArgs = JSON.parse(
      readFileSync(join(app, "compiler-args.json"), "utf8"),
    );
    expect(mappedArgs.slice(2)).toEqual([
      "--sourceMap",
      "true",
      "--sourceRoot",
      "../src",
    ]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("prepare explains how to install a missing compiler and preserves other resolution errors", () => {
  const root = mkdtempSync(join(tmpdir(), "aichat-missing-compiler-"));
  try {
    copyBuildScripts(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "dist"));
    mkdirSync(join(root, "node_modules", "typescript"), { recursive: true });
    writeJson(join(root, "package.json"), {
      name: "missing-compiler-fixture",
      version: "1.0.0",
      type: "module",
      dependencies: {},
    });
    // Prevent the fixture from finding a real compiler above the temp directory.
    writeJson(join(root, "node_modules", "typescript", "package.json"), {
      name: "typescript", exports: { "./bin/tsc": "./absent.cjs" },
    });
    const missing = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("npm ci --include=dev");
    expect(existsSync(join(root, ".aichat-build.lock"))).toBe(false);
    expect(readdirSync(join(root, "dist"))).toEqual([]);
    writeJson(join(root, "node_modules", "typescript", "package.json"), {
      name: "typescript",
      version: "0.0.0-blocked",
      type: "module",
      exports: { ".": "./index.js" },
    });
    writeFileSync(join(root, "node_modules", "typescript", "index.js"), "");

    const result = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not defined by \"exports\"");
    expect(existsSync(join(root, ".aichat-build.lock"))).toBe(false);
    expect(
      readdirSync(join(root, "dist")).some((name) =>
        name.startsWith(".aichat-build-"),
      ),
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed TypeScript build preserves the last executable and stamp", () => {
  const root = mkdtempSync(join(ROOT, ".aichat-build-test-"));
  try {
    copyBuildScripts(root);
    copyFileSync(TSCONFIG, join(root, "tsconfig.json"));
    mkdirSync(join(root, "src"));
    writeJson(join(root, "package.json"), {
      name: "failed-build-fixture",
      version: "1.0.0",
      type: "module",
      dependencies: {},
    });
    writeFileSync(
      join(root, "src", "index.ts"),
      'const value: string = "working";\nconsole.log(value.toUpperCase());\n',
    );
    const good = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(good.status, good.stderr).toBe(0);
    const firstHash = readBuildInfo(root).artifact_hash;
    const repeated = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(readBuildInfo(root).artifact_hash).toBe(firstHash);
    const executable = readFileSync(join(root, "dist", "index.js"));
    const stamp = readFileSync(join(root, "dist", "build-info.json"));

    writeFileSync(
      join(root, "src", "index.ts"),
      "const value: string = 1;\nconsole.log(value.toUpperCase());\n",
    );
    const failed = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(failed.status).not.toBe(0);
    expect(readFileSync(join(root, "dist", "index.js"))).toEqual(executable);
    expect(readFileSync(join(root, "dist", "build-info.json"))).toEqual(stamp);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed staged stamp preserves the prior executable and stamp", () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const workspace = mkdtempSync(join(tmpdir(), "aichat-failed-stamp-"));
  try {
    const app = join(workspace, "packages", "app");
    const compiler = join(workspace, "node_modules", "typescript");
    mkdirSync(join(app, "src"), { recursive: true });
    mkdirSync(join(app, "dist"), { recursive: true });
    mkdirSync(join(compiler, "bin"), { recursive: true });
    copyBuildScripts(app);
    writeJson(join(app, "package.json"), {
      name: "failed-stamp-fixture",
      version: "1.0.0",
      type: "module",
      dependencies: {},
    });
    writeFileSync(join(app, "src", "index.ts"), "export const value = 2;\n");
    writeFileSync(join(app, "dist", "index.js"), "export const value = 1;\n");
    writeFileSync(join(app, "dist", "build-info.json"), "complete-old-stamp\n");
    writeJson(join(compiler, "package.json"), {
      name: "typescript",
      version: "0.0.0-fixture",
    });
    writeFileSync(
      join(compiler, "bin", "tsc"),
      `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outDir = args[args.indexOf("--outDir") + 1];
fs.writeFileSync(path.join(outDir, "index.js"), "export const value = 2;\\n");
fs.chmodSync(path.join(outDir, "index.js"), 0);
`,
    );
    const executable = readFileSync(join(app, "dist", "index.js"));
    const stamp = readFileSync(join(app, "dist", "build-info.json"));

    const failed = runNode(join(app, "scripts", "prepare.mjs"), { cwd: app });
    expect(failed.status).not.toBe(0);
    expect(readFileSync(join(app, "dist", "index.js"))).toEqual(executable);
    expect(readFileSync(join(app, "dist", "build-info.json"))).toEqual(stamp);
    expect(
      readdirSync(join(app, "dist")).some((name) =>
        name.startsWith(".aichat-build-"),
      ),
    ).toBe(false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a successful build removes output for a deleted TypeScript module", () => {
  const root = mkdtempSync(join(ROOT, ".aichat-build-test-"));
  try {
    copyBuildScripts(root);
    copyFileSync(TSCONFIG, join(root, "tsconfig.json"));
    mkdirSync(join(root, "src"));
    writeJson(join(root, "package.json"), {
      name: "stale-output-fixture",
      version: "1.0.0",
      type: "module",
      dependencies: {},
    });
    writeFileSync(
      join(root, "src", "index.ts"),
      'import { value } from "./old.js";\nconsole.log(value);\n',
    );
    writeFileSync(join(root, "src", "old.ts"), 'export const value = "old";\n');
    const first = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(first.status, first.stderr).toBe(0);
    expect(existsSync(join(root, "dist", "old.js"))).toBe(true);

    renameSync(join(root, "src", "old.ts"), join(root, "src", "new.ts"));
    writeFileSync(join(root, "src", "new.ts"), 'export const value = "new";\n');
    writeFileSync(
      join(root, "src", "index.ts"),
      'import { value } from "./new.js";\nconsole.log(value);\n',
    );
    const second = runNode(join(root, "scripts", "prepare.mjs"), { cwd: root });
    expect(second.status, second.stderr).toBe(0);
    expect(existsSync(join(root, "dist", "new.js"))).toBe(true);
    expect(existsSync(join(root, "dist", "old.js"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the artifact hash includes a hoisted runtime dependency version", () => {
  const workspace = mkdtempSync(join(tmpdir(), "aichat-hoisted-runtime-"));
  try {
    const app = join(workspace, "packages", "app");
    const dependency = join(workspace, "node_modules", "fixture-runtime");
    mkdirSync(dependency, { recursive: true });
    makeStampFixture(app, { "fixture-runtime": "^1.0.0" });
    writeFileSync(join(dependency, "index.js"), "export const value = true;\n");
    const manifest = (version) =>
      writeJson(join(dependency, "package.json"), {
        name: "fixture-runtime",
        version,
        type: "module",
        exports: { ".": "./index.js" },
      });

    manifest("1.0.1");
    const first = runNode(join(app, "scripts", "stamp-build.mjs"), { cwd: app });
    expect(first.status, first.stderr).toBe(0);
    const firstHash = readBuildInfo(app).artifact_hash;
    manifest("1.0.2");
    const second = runNode(join(app, "scripts", "stamp-build.mjs"), { cwd: app });
    expect(second.status, second.stderr).toBe(0);
    expect(readBuildInfo(app).artifact_hash).not.toBe(firstHash);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("build commit provenance rejects an ignored vendor and accepts a tracked package", () => {
  const repository = mkdtempSync(join(tmpdir(), "aichat-stamp-provenance-"));
  const git = (...args) =>
    spawnSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      timeout: 10_000,
    });
  try {
    expect(git("init", "-q").status).toBe(0);
    expect(git("config", "user.email", "build-test@example.invalid").status).toBe(0);
    expect(git("config", "user.name", "Build Test").status).toBe(0);
    writeFileSync(join(repository, ".gitignore"), "vendor/\n");
    expect(git("add", ".gitignore").status).toBe(0);
    expect(git("commit", "-qm", "fixture root").status).toBe(0);

    const ignored = join(repository, "vendor", "app");
    makeStampFixture(ignored);
    mkdirSync(join(ignored, "src"));
    writeFileSync(join(ignored, "src", "index.ts"), "export const current = true;\n");
    const ignoredRun = runNode(join(ignored, "scripts", "stamp-build.mjs"), {
      cwd: ignored,
    });
    expect(ignoredRun.status, ignoredRun.stderr).toBe(0);
    expect(readBuildInfo(ignored).commit).toBe("unknown");

    const tracked = join(repository, "packages", "app");
    makeStampFixture(tracked);
    mkdirSync(join(tracked, "src"));
    writeFileSync(join(tracked, "src", "index.ts"), "export const current = true;\n");
    expect(git("add", "packages/app").status).toBe(0);
    expect(git("commit", "-qm", "tracked package").status).toBe(0);
    const head = git("rev-parse", "--short", "HEAD").stdout.trim();
    const trackedRun = runNode(join(tracked, "scripts", "stamp-build.mjs"), {
      cwd: tracked,
    });
    expect(trackedRun.status, trackedRun.stderr).toBe(0);
    expect(readBuildInfo(tracked).commit).toBe(head);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("stamp replacement does not follow symlink or hard-link aliases", () => {
  const root = mkdtempSync(join(tmpdir(), "aichat-atomic-stamp-"));
  try {
    makeStampFixture(root);
    const stamp = join(root, "dist", "build-info.json");
    const marker = join(root, "marker.txt");
    writeFileSync(marker, "precious-data");

    if (process.platform !== "win32") {
      symlinkSync(marker, stamp);
      const symlinkRun = runNode(join(root, "scripts", "stamp-build.mjs"), {
        cwd: root,
      });
      expect(symlinkRun.status, symlinkRun.stderr).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe("precious-data");
      expect(lstatSync(stamp).isSymbolicLink()).toBe(false);
      rmSync(stamp);
    }

    linkSync(marker, stamp);
    const hardLinkRun = runNode(join(root, "scripts", "stamp-build.mjs"), {
      cwd: root,
    });
    expect(hardLinkRun.status, hardLinkRun.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("precious-data");
    expect(readBuildInfo(root).artifact_hash).toMatch(/^[0-9a-f]{64}$/);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const previous = "complete-old-stamp\n";
      writeFileSync(stamp, previous);
      chmodSync(join(root, "dist"), 0o555);
      const failed = runNode(join(root, "scripts", "stamp-build.mjs"), {
        cwd: root,
      });
      chmodSync(join(root, "dist"), 0o755);
      expect(failed.status).not.toBe(0);
      expect(readFileSync(stamp, "utf8")).toBe(previous);
    }
  } finally {
    try {
      chmodSync(join(root, "dist"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("artifact hashing does not read a generated JavaScript file as one buffer", () => {
  const root = mkdtempSync(join(tmpdir(), "aichat-stream-hash-"));
  try {
    makeStampFixture(root);
    const artifact = Buffer.alloc(2 * 1024 * 1024, 0x61);
    writeFileSync(join(root, "dist", "index.js"), artifact);
    const preload = join(root, "reject-whole-js-read.mjs");
    writeFileSync(
      preload,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = fs.readFileSync;
fs.readFileSync = function (path, ...args) {
  if (String(path).endsWith(".js")) throw new Error("whole JS read rejected");
  return original.call(this, path, ...args);
};
syncBuiltinESMExports();
`,
    );
    const result = runNode(join(root, "scripts", "stamp-build.mjs"), {
      cwd: root,
      nodeArgs: ["--import", preload],
    });
    expect(result.status, result.stderr).toBe(0);

    const expected = createHash("sha256");
    expected.update(JSON.stringify({ version: "1.0.0", dependencies: [] }));
    expected.update("\0");
    expected.update("dist/index.js");
    expected.update("\0");
    expected.update(artifact);
    expected.update("\0");
    expect(readBuildInfo(root).artifact_hash).toBe(expected.digest("hex"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
