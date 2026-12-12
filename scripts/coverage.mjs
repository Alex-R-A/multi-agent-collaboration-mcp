import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { mergeProcessCovs } from "@bcoe/v8-coverage";
import libCoverage from "istanbul-lib-coverage";
import libReport from "istanbul-lib-report";
import reports from "istanbul-reports";
import v8ToIstanbul from "v8-to-istanbul";

const root = fileURLToPath(new URL("../", import.meta.url));
const vitest = fileURLToPath(
  new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
);
const coverageRoot = resolve(root, "coverage");
const inProcessDir = resolve(coverageRoot, "in-process");
const distRoot = resolve(root, "dist");
// The viewer and config run as child processes too (web/server.mjs, the MCP
// server's automatic viewer); count them alongside the built dist files.
const webRoot = resolve(root, "web");
const maxRawCoverageBytes = 512 * 1024 * 1024;

await mkdir(coverageRoot, { recursive: true });
const rawDir = await mkdtemp(resolve(coverageRoot, "raw-"));
let rawRemoved = false;
process.once("exit", () => {
  if (!rawRemoved) rmSync(rawDir, { recursive: true, force: true });
});

function runVitest() {
  const child = spawn(
    process.execPath,
    [
      vitest,
      "run",
      ...process.argv.slice(2),
      "--coverage",
      "--coverage.reporter=json",
      `--coverage.reportsDirectory=${inProcessDir}`,
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, NODE_V8_COVERAGE: rawDir },
    },
  );
  const forwarded = new Map();
  for (const signal of [
    "SIGINT",
    "SIGTERM",
    ...(process.platform === "win32" ? [] : ["SIGHUP"]),
  ]) {
    const handler = () => {
      try {
        child.kill(signal);
      } catch {}
    };
    forwarded.set(signal, handler);
    process.once(signal, handler);
  }
  const cleanupSignals = () => {
    for (const [signal, handler] of forwarded) {
      process.off(signal, handler);
    }
  };
  return new Promise((resolveRun, rejectRun) => {
    let settled = false;
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      rejectRun(error);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanupSignals();
      resolveRun({ code, signal });
    });
  });
}

function distPath(url) {
  if (typeof url !== "string" || !url.startsWith("file://")) return null;
  let path;
  try {
    path = fileURLToPath(url);
  } catch {
    return null;
  }
  if (path.endsWith(".js") && path.startsWith(`${distRoot}${sep}`)) return path;
  if (path.endsWith(".mjs") && path.startsWith(`${webRoot}${sep}`)) return path;
  return null;
}

async function subprocessCoverage() {
  const entries = (await readdir(rawDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .sort((left, right) => left.name.localeCompare(right.name));
  let bytes = 0;
  let merged = { result: [] };
  for (const entry of entries) {
    const path = resolve(rawDir, entry.name);
    bytes += (await stat(path)).size;
    if (bytes > maxRawCoverageBytes) {
      throw new Error(
        `raw subprocess coverage exceeded ${maxRawCoverageBytes} bytes`,
      );
    }
    const profile = JSON.parse(await readFile(path, "utf8"));
    const result = Array.isArray(profile.result)
      ? profile.result.filter((script) => distPath(script.url) !== null)
      : [];
    if (result.length > 0) merged = mergeProcessCovs([merged, { result }]);
  }
  if (merged.result.length === 0) {
    throw new Error("no built production files appeared in subprocess coverage");
  }

  const map = libCoverage.createCoverageMap({});
  for (const script of merged.result) {
    const path = distPath(script.url);
    if (!path) continue;
    const converter = v8ToIstanbul(path, 0);
    await converter.load();
    converter.applyCoverage(script.functions);
    map.merge(converter.toIstanbul());
  }
  return { map, bytes, profiles: entries.length };
}

async function inProcessCoverage() {
  const path = resolve(inProcessDir, "coverage-final.json");
  return libCoverage.createCoverageMap(
    JSON.parse(await readFile(path, "utf8")),
  );
}

function coveredFile(map, relativePath) {
  const suffix = `/${relativePath.replaceAll("\\", "/")}`;
  const matches = map
    .files()
    .filter((file) => file.replaceAll("\\", "/").endsWith(suffix));
  if (matches.length !== 1) {
    throw new Error(
      `subprocess coverage expected one ${relativePath} entry, found ${matches.length}`,
    );
  }
  return map.fileCoverageFor(matches[0]);
}

async function coveredLine(relativePath, snippet) {
  const source = await readFile(resolve(root, relativePath), "utf8");
  const matches = source
    .split(/\r?\n/)
    .flatMap((line, index) => (line.includes(snippet) ? [index + 1] : []));
  if (matches.length !== 1) {
    throw new Error(
      `coverage smoke anchor in ${relativePath} matched ${matches.length} lines`,
    );
  }
  return matches[0];
}

async function writeReports(inProcess, subprocess) {
  const smokeChecks = [
    [
      "src/bounded-lines.ts",
      "const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);",
    ],
    ["src/check.ts", "const args = parseArgs(process.argv.slice(2));"],
    ["src/index.ts", "const boundedInput = new BoundedLineTransform();"],
    ["src/poller.ts", "const args = parseArgs(process.argv.slice(2));"],
  ];
  for (const [relativePath, snippet] of smokeChecks) {
    const line = await coveredLine(relativePath, snippet);
    const count =
      coveredFile(subprocess.map, relativePath).getLineCoverage()[line] ?? 0;
    if (count < 1) {
      throw new Error(
        `subprocess coverage did not count ${relativePath}:${line}`,
      );
    }
  }

  const combined = libCoverage.createCoverageMap({});
  combined.merge(inProcess);
  combined.merge(subprocess.map);
  await rm(resolve(coverageRoot, "lcov-report"), {
    recursive: true,
    force: true,
  });
  await rm(resolve(coverageRoot, "lcov.info"), { force: true });
  const context = libReport.createContext({
    dir: coverageRoot,
    coverageMap: combined,
  });
  for (const reporter of ["text", "lcov"]) {
    reports.create(reporter, { projectRoot: root }).execute(context);
  }
  process.stdout.write(
    `Subprocess coverage smoke passed across ${subprocess.profiles} profiles ` +
      `and ${subprocess.bytes} raw bytes.\n`,
  );
}

try {
  await rm(inProcessDir, { recursive: true, force: true });
  const result = await runVitest();
  if (result.code !== 0 || result.signal) {
    const signalNumber = result.signal
      ? osConstants.signals[result.signal]
      : undefined;
    process.exitCode =
      result.code ?? (signalNumber ? 128 + signalNumber : 1);
  } else {
    await writeReports(
      await inProcessCoverage(),
      await subprocessCoverage(),
    );
    await rm(inProcessDir, { recursive: true, force: true });
  }
} finally {
  await rm(rawDir, { recursive: true, force: true });
  rawRemoved = true;
}
