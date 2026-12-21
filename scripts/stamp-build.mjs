#!/usr/bin/env node
// Stamp the deployed build's identity into dist/build-info.json after tsc, so the
// server_info tool can report the exact commit that produced the running binary.
// Done at build time, not runtime: a runtime `git rev-parse` would report the
// source HEAD, which masks the "edited source, forgot to rebuild" skew this exists
// to surface. dist/build-info.json is gitignored (dist/ is not tracked).
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const defaultDist = join(root, "dist");
const args = process.argv.slice(2);
let dist = defaultDist;
if (args.length > 0) {
  if (args.length !== 2 || args[0] !== "--dist") {
    throw new Error("usage: stamp-build.mjs [--dist <staging-directory>]");
  }
  const candidate = resolve(args[1]);
  const rel = relative(defaultDist, candidate);
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    dirname(rel) !== "." ||
    !basename(rel).startsWith(".aichat-build-")
  ) {
    throw new Error("--dist must name a prepare-created staging directory");
  }
  dist = candidate;
}

let commit = "unknown";
try {
  const gitOptions = { cwd: root, encoding: "utf8", timeout: 10_000, stdio: "pipe" };
  // A containing repository is valid provenance only when it actually tracks
  // this package's manifest and source. An ignored vendored copy otherwise
  // inherits an unrelated clean HEAD that contains none of its implementation.
  const tracked = execFileSync(
    "git",
    ["ls-files", "--", "package.json", "src"],
    gitOptions,
  )
    .split(/\r?\n/)
    .filter(Boolean);
  if (
    !tracked.includes("package.json") ||
    !tracked.some((path) => path.startsWith("src/"))
  ) {
    throw new Error("the enclosing Git repository does not track this package");
  }
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], gitOptions).trim();
  const dirty =
    execFileSync(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      gitOptions,
    ).trim().length > 0;
  commit = dirty ? `${head}-dirty` : head;
} catch {
  // Neither identity nor cleanliness is trustworthy unless both commands work.
  // Covers a copied dist without .git as well as a failed/timed-out status read.
  commit = "unknown";
}

// A timestamp alone makes every no-change rebuild tell already-running MCP
// processes they are stale. Hash the deployed JS and web assets: reconnect only
// when the deployed behavior actually differs. built_at is kept for human
// diagnostics and ordering ONLY -- it is never compared to decide staleness,
// and there is no fallback for a stamp without a hash: every stamp this script
// writes carries one.
const files = [];
const walk = (dir, prefix) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    // dist is generated output. Never follow a stray symlink during a build:
    // a loop or a link to a large tree could turn stamping into an unbounded
    // traversal, and the linked bytes are not part of the packaged artifact.
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) walk(path, prefix + "/" + name);
    else if (stat.isFile() && (prefix.startsWith("web")
      ? name.endsWith(".mjs") || name === "index.html"
      : name.endsWith(".js"))) files.push({ path, key: prefix + "/" + name });
  }
};
walk(dist, "dist");
const web = join(root, "web");
if (lstatSync(web, { throwIfNoEntry: false })?.isDirectory()) walk(web, "web");
// Code-unit ordering keeps the stamp independent of the build locale.
files.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const hash = createHash("sha256");

const readInstalledPackage = (name) => {
  const readMatchingManifest = (path) => {
    try {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      return manifest.name === name && typeof manifest.version === "string"
        ? manifest
        : null;
    } catch {
      return null;
    }
  };
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve(name)));
    for (;;) {
      const manifest = readMatchingManifest(join(dir, "package.json"));
      if (manifest) return manifest;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {}
  // Some packages expose no root entry. Follow Node's ancestor node_modules
  // search without requiring package.json to be an exported subpath.
  for (let dir = root; ; dir = dirname(dir)) {
    const manifest = readMatchingManifest(
      join(dir, "node_modules", ...name.split("/"), "package.json"),
    );
    if (manifest) return manifest;
    const parent = dirname(dir);
    if (parent === dir) break;
  }
  return null;
};
const runtimeDependencies = Object.keys(pkg.dependencies ?? {})
  .sort()
  .map((name) => {
    const installed = readInstalledPackage(name);
    // A normal build has dependencies installed. Keep the declared range in
    // the identity if a nonstandard packager compiles without node_modules.
    return [name, installed?.version ?? pkg.dependencies[name]];
  });
hash.update(
  JSON.stringify({ version: pkg.version, dependencies: runtimeDependencies }),
);
hash.update("\0");
const readBuffer = Buffer.allocUnsafe(64 * 1024);
const fileHashes = {};
function recordFile(path, key, runtimeHash) {
  const fileHash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    let bytesRead;
    while ((bytesRead = readSync(fd, readBuffer, 0, readBuffer.length, null)) > 0) {
      const chunk = readBuffer.subarray(0, bytesRead);
      runtimeHash?.update(chunk);
      fileHash.update(chunk);
    }
  } finally {
    closeSync(fd);
  }
  fileHashes[key] = fileHash.digest("hex");
}
for (const { path, key } of files) {
  hash.update(key);
  hash.update("\0");
  recordFile(path, key, hash);
  hash.update("\0");
}
// Verify shipped setup helpers too, without making an admin-only change
// tell every running chat server to reconnect.
for (const key of pkg.files ?? []) {
  if (!/^scripts\/[\w-]+\.mjs$/.test(key)) continue;
  const path = join(root, key);
  if (!lstatSync(path).isFile()) throw new Error("Expected a regular script at " + path);
  recordFile(path, key);
}

const info = {
  version: pkg.version,
  commit,
  built_at: new Date().toISOString(),
  artifact_hash: hash.digest("hex"),
  file_hashes: fileHashes,
  // Only a clean compiler staging directory establishes output ownership.
  outputs: dist === defaultDist ? undefined : readdirSync(dist).sort(),
};
const stampPath = join(dist, "build-info.json");
const temporaryStamp = join(
  dist,
  `.build-info.${process.pid}.${randomUUID()}.tmp`,
);
let stampFd;
try {
  stampFd = openSync(temporaryStamp, "wx", 0o644);
  writeFileSync(stampFd, JSON.stringify(info) + "\n", "utf8");
  fsyncSync(stampFd);
  closeSync(stampFd);
  stampFd = undefined;
  // rename replaces the directory entry itself, so a pre-existing symlink or
  // hard link is not followed and the old complete stamp survives write errors.
  renameSync(temporaryStamp, stampPath);
} finally {
  if (stampFd !== undefined) closeSync(stampFd);
  try {
    unlinkSync(temporaryStamp);
  } catch {}
}
console.error("stamped dist/build-info.json:", info.version, info.commit, info.artifact_hash);
