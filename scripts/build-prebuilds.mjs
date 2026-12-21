#!/usr/bin/env node
// Release step: compile better-sqlite3's SQLite module for Linux systems whose glibc is older
// than 2.34 (Debian 11, Ubuntu 20.04, RHEL 8), whose own prebuilt binary cannot load there.
// The same installed better-sqlite3 version is compiled from its bundled, unmodified source
// inside Red Hat's UBI 8 image (glibc 2.28) by build-sqlite.sh, for linux-arm64 and linux-x64,
// into prebuilds/, with prebuilds/SHA256SUMS. Run on a machine with Docker; not run at install.
//
//   node scripts/build-prebuilds.mjs           build both architectures
//   node scripts/build-prebuilds.mjs --check   verify prebuilds/ for packing (scripts/prepare.mjs)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "prebuilds");
const nodeImage = "node:22-bullseye";
const ubi = "registry.access.redhat.com/ubi8/ubi@sha256:97884199d05727fd9d36ce51885a80a2f96a4184b45045be9f44d244b90af1d9";
function sqliteVersion() {
  return JSON.parse(readFileSync(join(root, "node_modules/better-sqlite3/package.json"), "utf8")).version;
}
const targets = [["linux-arm64", "linux/arm64"], ["linux-x64", "linux/amd64"]];
const files = targets.flatMap(([dir]) => [`${dir}/better_sqlite3.node`, `${dir}/better-sqlite3.version`]);

function checksums() {
  return files.map((f) => `${createHash("sha256").update(readFileSync(join(out, f))).digest("hex")}  ${f}`);
}

export function checkPrebuilds() {
  const problems = [];
  for (const f of files) if (!existsSync(join(out, f))) problems.push(`missing prebuilds/${f}`);
  if (problems.length === 0) {
    const installed = sqliteVersion();
    const sums = existsSync(join(out, "SHA256SUMS")) ? readFileSync(join(out, "SHA256SUMS"), "utf8") : "";
    if (sums !== `${checksums().join("\n")}\n`) problems.push("prebuilds/ does not match prebuilds/SHA256SUMS");
    for (const [dir] of targets) {
      const built = readFileSync(join(out, dir, "better-sqlite3.version"), "utf8").trim();
      if (built !== installed) problems.push(`prebuilds/${dir} was built from better-sqlite3 ${built}, but ${installed} is installed`);
    }
  }
  return problems;
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.slice(0, 4).join(" ")} ... failed`);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--check")) {
    const help = args.length === 1 && ["--help", "-h"].includes(args[0]);
    const usage = "Usage: node scripts/build-prebuilds.mjs [--check]\n" +
      "Without arguments, build both Linux modules using Docker. Use --check to verify existing files.\n";
    (help ? process.stdout : process.stderr).write(usage);
    process.exitCode = help ? 0 : 2;
    return;
  }
  if (args[0] === "--check") {
    const problems = checkPrebuilds();
    if (problems.length > 0) {
      process.stderr.write(`build-prebuilds: ${problems.join("; ")}. Run node scripts/build-prebuilds.mjs before packing.\n`);
      process.exit(1);
    }
    return;
  }
  const installed = sqliteVersion();
  for (const [dir, platform] of targets) {
    mkdirSync(join(out, dir), { recursive: true });
    // UBI 8 has no Node 22: take the official build from the Node image of the same architecture.
    const node = mkdtempSync(join(tmpdir(), "agent-chat-node-"));
    try {
      run("docker", ["run", "--rm", "--platform", platform, "-v", `${node}:/n`, nodeImage, "cp", "-R", "/usr/local/bin", "/usr/local/lib", "/usr/local/include", "/n/"]);
      run("docker", ["run", "--rm", "--platform", platform,
        "-v", `${root}/node_modules/better-sqlite3:/in/better-sqlite3:ro`,
        "-v", `${root}/node_modules/node-addon-api:/in/node-addon-api:ro`,
        "-v", `${root}/scripts/build-sqlite.sh:/build.sh:ro`,
        "-v", `${node}:/opt/node:ro`, "-v", `${join(out, dir)}:/out`, ubi, "bash", "/build.sh"]);
    } finally {
      rmSync(node, { recursive: true, force: true });
    }
    writeFileSync(join(out, dir, "better-sqlite3.version"), `${installed}\n`);
  }
  writeFileSync(join(out, "SHA256SUMS"), `${checksums().join("\n")}\n`);
  process.stdout.write(`build-prebuilds: built better-sqlite3 ${installed} for ${targets.map(([d]) => d).join(", ")}\n`);
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); }
  catch (error) {
    process.stderr.write(`build-prebuilds: ${error.message}\n`);
    process.exitCode = 1;
  }
}
