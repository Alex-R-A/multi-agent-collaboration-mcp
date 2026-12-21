import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REFRESH = join(ROOT, "scripts", "refresh-mcp.sh");
const UPDATER = join(ROOT, "scripts", "update-antigravity-config.mjs");
const SERVER = join(ROOT, "dist", "index.js");
const MAX_CONFIG_BYTES = 1024 * 1024;
const fixtures = [];

afterEach(() => {
  for (const path of fixtures.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function fixture(prefix) {
  const path = mkdtempSync(join(tmpdir(), prefix));
  fixtures.push(path);
  return path;
}

function executable(path, source) {
  writeFileSync(path, source);
  chmodSync(path, 0o700);
}

function updater(config, name = "agent-chat", options = {}) {
  return spawnSync(
    process.execPath,
    [
      ...(options.nodeArgs ?? []),
      UPDATER,
      config,
      name,
      process.execPath,
      SERVER,
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    },
  );
}

function updaterAsync(config, name) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [UPDATER, config, name, process.execPath, SERVER],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
    });
    child.on("error", (error) => resolve({ status: null, stderr: error.message }));
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

function agyBin(dir) {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  executable(join(bin, "agy"), "#!/bin/sh\nexit 0\n");
  return bin;
}

function refresh(config, bin, options = {}) {
  return spawnSync("/bin/bash", [REFRESH, ...(options.args ?? [])], {
    env: {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      AGENT_CHAT_AGY_CONFIG: config,
      AGENT_CHAT_NODE_BIN: options.nodeBin ?? process.execPath,
      AGENT_CHAT_MCP_NAME: options.name ?? "agent-chat",
      ...options.env,
    },
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

test("refresh help and unsupported options never contact clients or change settings", () => {
  const dir = fixture("refresh-help-");
  const config = join(dir, "config.json");
  const bin = agyBin(dir);
  writeFileSync(config, "{}");
  executable(join(bin, "codex"), '#!/bin/sh\necho contacted > "$AGENT_CHAT_AGY_CONFIG"\n');
  for (const [args, code] of [[["--help"], 0], [["-h"], 0], [["--force"], 2], [["--help", "extra"], 2]]) {
    const result = refresh(config, bin, { args });
    expect(result.status).toBe(code);
    expect(code ? result.stderr : result.stdout).toContain("Usage:");
    expect(readFileSync(config, "utf8")).toBe("{}");
  }
});

test("Antigravity refresh preserves numeric tokens and a literal __proto__ name", () => {
  const dir = fixture("refresh-numbers-");
  const config = join(dir, "config.json");
  writeFileSync(
    config,
    '{"lastSyncNs":1740000000000000001,"scaled":1.2300e+4,"negativeZero":-0,"mcpServers":{}}\n',
  );

  const result = updater(config, "__proto__");
  const source = readFileSync(config, "utf8");
  const parsed = JSON.parse(source);

  expect(result.status, result.stderr).toBe(0);
  expect(source).toContain("1740000000000000001");
  expect(source).toContain("1.2300e+4");
  expect(source).toMatch(/"negativeZero":\s*-0/);
  expect(Object.hasOwn(parsed.mcpServers, "__proto__")).toBe(true);
  expect(parsed.mcpServers.__proto__.command).toBe(process.execPath);
  expect(parsed.mcpServers.__proto__.args).toEqual([SERVER]);
});

test("Antigravity refresh preserves live and dangling symlinks and rejects cycles", () => {
  const dir = fixture("refresh-symlinks-");
  const targetDir = join(dir, "targets");
  const danglingLink = join(dir, "dangling.json");
  const danglingTarget = join(targetDir, "created.json");
  symlinkSync(join("targets", "created.json"), danglingLink);

  const dangling = updater(danglingLink, "dangling-server");
  expect(dangling.status, dangling.stderr).toBe(0);
  expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true);
  expect(readlinkSync(danglingLink)).toBe(join("targets", "created.json"));
  expect(JSON.parse(readFileSync(danglingTarget, "utf8")).mcpServers)
    .toHaveProperty("dangling-server");

  const liveTarget = join(dir, "live-target.json");
  const liveLink = join(dir, "live.json");
  writeFileSync(liveTarget, "{}\n");
  symlinkSync("live-target.json", liveLink);
  const live = updater(liveLink, "live-server");
  expect(live.status, live.stderr).toBe(0);
  expect(lstatSync(liveLink).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(liveTarget, "utf8")).mcpServers)
    .toHaveProperty("live-server");

  const cycleA = join(dir, "cycle-a.json");
  const cycleB = join(dir, "cycle-b.json");
  symlinkSync("cycle-b.json", cycleA);
  symlinkSync("cycle-a.json", cycleB);
  const cycle = updater(cycleA, "cycle-server");
  expect(cycle.status).toBe(1);
  expect(cycle.stderr).toMatch(/symlink cycle/);
  expect(lstatSync(cycleA).isSymbolicLink()).toBe(true);
  expect(lstatSync(cycleB).isSymbolicLink()).toBe(true);
});

test.each(["capture", "publish"])("Antigravity preserves an outside save during %s", phase => {
  const dir = fixture("refresh-late-");
  const config = join(dir, "config.json");
  const hook = join(dir, "save.mjs");
  writeFileSync(config, '{"original":1}');
  writeFileSync(hook, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const name = ${JSON.stringify(phase === "capture" ? "renameSync" : "linkSync")};
    const prior = fs[name];
    fs[name] = (source, target) => {
      if (name === "renameSync" ? target.endsWith("previous") : source.endsWith(".tmp")) {
        fs.writeFileSync(name === "renameSync" ? source : target, '{"outside":2}');
      }
      return prior(source, target);
    };
    syncBuiltinESMExports();
  `);
  const result = updater(config, "test", { nodeArgs: ["--import", hook] });
  expect(result.status).toBe(1);
  expect(readFileSync(config, "utf8")).toBe('{"outside":2}');
  if (phase === "publish") {
    const backup = result.stderr.match(/ with (.+previous)/)?.[1];
    expect(readFileSync(backup, "utf8")).toBe('{"original":1}');
  }
});

test(
  "concurrent Antigravity refreshes serialize their read-modify-write updates",
  async () => {
    const dir = fixture("refresh-concurrent-");
    const config = join(dir, "config.json");
    const padding = "x".repeat(900_000);
    writeFileSync(config, JSON.stringify({ padding, mcpServers: { preserved: {} } }));

    const [left, right] = await Promise.all([
      updaterAsync(config, "parallel-left"),
      updaterAsync(config, "parallel-right"),
    ]);
    const parsed = JSON.parse(readFileSync(config, "utf8"));

    expect(left.status, left.stderr).toBe(0);
    expect(right.status, right.stderr).toBe(0);
    expect(parsed.padding).toBe(padding);
    expect(parsed.mcpServers).toHaveProperty("preserved");
    expect(parsed.mcpServers).toHaveProperty("parallel-left");
    expect(parsed.mcpServers).toHaveProperty("parallel-right");
  },
  20_000,
);

test("Antigravity refresh reads only after acquiring the adjacent writer lock", async () => {
  const dir = fixture("refresh-lock-order-");
  const config = join(dir, "config.json");
  const lock = `${config}.agent-chat-refresh.lock`;
  writeFileSync(config, '{"mcpServers":{}}\n');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "test-holder" }));

  const pending = updaterAsync(config, "after-lock");
  await new Promise((resolve) => setTimeout(resolve, 100));
  writeFileSync(config, '{"mcpServers":{"external-update":{"command":"keep"}}}\n');
  unlinkSync(lock);
  const result = await pending;
  const parsed = JSON.parse(readFileSync(config, "utf8"));

  expect(result.status, result.stderr).toBe(0);
  expect(parsed.mcpServers).toHaveProperty("external-update");
  expect(parsed.mcpServers).toHaveProperty("after-lock");
});

test("CLI lookup errors preserve registrations while verified absence adds directly", () => {
  const dir = fixture("refresh-clients-");
  const bin = join(dir, "bin");
  const log = join(dir, "calls.log");
  mkdirSync(bin);
  writeFileSync(log, "");
  const client = `#!/bin/sh
client=\${0##*/}
printf '%s %s\\n' "$client" "$*" >> "$FAKE_LOG"
if [ "$1" = mcp ] && [ "$2" = get ]; then
  if [ "$FAKE_MODE" = transient ]; then
    printf 'temporary lookup failure\\n' >&2
    exit 75
  fi
  if [ "$client" = codex ]; then
    printf "Error: No MCP server named '%s' found.\\n" "$3" >&2
  else
    printf 'No MCP server named "%s". Configured servers: other\\n' "$3" >&2
  fi
  exit 1
fi
if [ "$1" = mcp ] && [ "$2" = add ]; then exit 0; fi
if [ "$1" = mcp ] && [ "$2" = remove ]; then exit 0; fi
exit 97
`;
  executable(join(bin, "codex"), client);
  executable(join(bin, "claude"), client);

  const force = refresh(join(dir, "unused.json"), bin, {
    env: { FAKE_LOG: log, AGENT_CHAT_FORCE_REREGISTER: "1" },
  });
  expect(force.status).toBe(2);
  expect(force.stderr).toContain("upgrade");
  const old = join(bin, "old-node");
  executable(old, "#!/bin/sh\nif [ \"$1\" = -p ]; then echo 22; else echo v22.12.0; fi\n");
  const unsupported = refresh(join(dir, "unused.json"), bin, { env: { FAKE_LOG: log }, nodeBin: old });
  expect(unsupported.status).toBe(2);
  expect(unsupported.stderr).toContain("Node-API 10");
  expect(readFileSync(log, "utf8")).toBe("");

  const transient = refresh(join(dir, "unused.json"), bin, {
    env: { FAKE_LOG: log, FAKE_MODE: "transient" },
  });
  const transientCalls = readFileSync(log, "utf8");
  expect(transient.status).toBe(1);
  expect(transientCalls).toMatch(/codex mcp get agent-chat/);
  expect(transientCalls).toMatch(/claude mcp get agent-chat/);
  expect(transientCalls).not.toMatch(/mcp (?:remove|add)/);
  expect(transient.stderr).toMatch(/left unchanged/);

  writeFileSync(log, "");
  const absent = refresh(join(dir, "unused.json"), bin, {
    env: { FAKE_LOG: log, FAKE_MODE: "absent" },
  });
  const absentCalls = readFileSync(log, "utf8");
  expect(absent.status, absent.stderr).toBe(0);
  expect(absentCalls).toMatch(/codex mcp add agent-chat/);
  expect(absentCalls).toMatch(/claude mcp add .*agent-chat/);
  expect(absentCalls).not.toMatch(/mcp remove/);
});

test("refresh rejects option-like and whitespace names before invoking clients", () => {
  const dir = fixture("refresh-names-");
  const bin = agyBin(dir);
  const config = join(dir, "config.json");
  for (const name of ["--help", "-h", "has space"]) {
    const result = refresh(config, bin, { name });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/AGENT_CHAT_MCP_NAME must use/);
  }

  const accepted = refresh(config, bin, { name: "__proto__" });
  expect(accepted.status, accepted.stderr).toBe(0);
  const parsed = JSON.parse(readFileSync(config, "utf8"));
  expect(Object.hasOwn(parsed.mcpServers, "__proto__")).toBe(true);
});

test("refresh ignores the old predictable temporary symlink attack", () => {
  const dir = fixture("refresh-temp-link-");
  const bin = agyBin(dir);
  const config = join(dir, "config.json");
  const target = join(dir, "precious.txt");
  const preload = join(dir, "fixed-date.cjs");
  const wrapper = join(dir, "node-wrapper.sh");
  const fixedTime = 1_700_000_000_000;
  writeFileSync(config, "{}\n");
  writeFileSync(target, "precious-data\n");
  writeFileSync(preload, `Date.now = () => ${fixedTime};\n`);
  executable(
    wrapper,
    `#!/bin/sh
if [ "$1" != "-p" ]; then
  ln -s ${shellQuote(target)} "$2.tmp-$$-${fixedTime}" 2>/dev/null || true
fi
NODE_OPTIONS=${shellQuote(`--require=${preload}`)} exec ${shellQuote(process.execPath)} "$@"
`,
  );

  const result = refresh(config, bin, { nodeBin: wrapper });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(target, "utf8")).toBe("precious-data\n");
  expect(lstatSync(config).isFile()).toBe(true);
  expect(JSON.parse(readFileSync(config, "utf8")).mcpServers)
    .toHaveProperty("agent-chat");
});

test(
  "Antigravity config size limit succeeds below and rejects above a 32 MiB heap",
  () => {
    const dir = fixture("refresh-size-");
    const below = join(dir, "below.json");
    const above = join(dir, "above.json");
    const prefix = '{"padding":"';
    const suffix = '"}';
    writeFileSync(
      below,
      prefix + "x".repeat(MAX_CONFIG_BYTES - prefix.length - suffix.length) + suffix,
    );
    const belowResult = updater(below, "bounded", {
      nodeArgs: ["--max-old-space-size=32"],
    });
    expect(belowResult.status, belowResult.stderr).toBe(0);
    expect(JSON.parse(readFileSync(below, "utf8")).mcpServers)
      .toHaveProperty("bounded");

    const dense = join(dir, "dense.json");
    const denseSource = `{"values":[${"0,".repeat(500_000)}0]}`;
    expect(Buffer.byteLength(denseSource)).toBeLessThan(MAX_CONFIG_BYTES);
    writeFileSync(dense, denseSource);
    const denseResult = updater(dense, "dense", {
      nodeArgs: ["--max-old-space-size=32"],
    });
    expect(denseResult.status, denseResult.stderr).toBe(0);

    const oversized =
      prefix + "y".repeat(MAX_CONFIG_BYTES + 1 - prefix.length - suffix.length) + suffix;
    writeFileSync(above, oversized);
    const aboveResult = updater(above, "too-large", {
      nodeArgs: ["--max-old-space-size=32"],
    });
    expect(aboveResult.status).toBe(1);
    expect(aboveResult.stderr).toMatch(/exceeds the 1048576-byte safety limit/);
    expect(readFileSync(above, "utf8")).toBe(oversized);
  },
  20_000,
);
