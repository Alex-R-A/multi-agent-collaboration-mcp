import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const POLLER = join(ROOT, "dist", "poller.js");
const FIRST_LOCK_READ_EMPTY_MARKER = "AICHAT_TEST_FIRST_LOCK_READ_EMPTY";
const FIRST_LOCK_READ_EMPTY_PRELOAD = `data:text/javascript;base64,${Buffer.from(`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const originalOpenSync = fs.openSync;
const originalReadSync = fs.readSync;
const target = process.env.AICHAT_TEST_INTERCEPT_LOCK_PATH;
let intercepted = false;
let targetFd = null;
fs.openSync = function (path, ...args) {
  const fd = Reflect.apply(originalOpenSync, fs, [path, ...args]);
  if (path === target) targetFd = fd;
  return fd;
};
fs.readSync = function (fd, ...args) {
  if (!intercepted && fd === targetFd) {
    intercepted = true;
    process.stderr.write("${FIRST_LOCK_READ_EMPTY_MARKER}\\n");
    return 0;
  }
  return Reflect.apply(originalReadSync, fs, [fd, ...args]);
};
syncBuiltinESMExports();
`).toString("base64")}`;
const FROZEN_DATE_PRELOAD = `data:text/javascript;base64,${Buffer.from(`
Date.now = () => 1;
`).toString("base64")}`;

function createFixture(label) {
  const dir = mkdtempSync(join(tmpdir(), "aichat-poller-lock-"));
  const pollerTmp = join(dir, "poller-tmp");
  const dbPath = join(dir, "chat.db");
  let store;
  try {
    mkdirSync(pollerTmp, { mode: 0o700 });
    store = new ChatStore(dbPath);
    const room = mkRoom(store, label).id;
    const agent = mkAgent(store, "me");
    store.joinRoom(room, agent, {});

    const canonicalDbPath = realpathSync(dbPath);
    const lockName =
      createHash("sha256")
        .update(
          JSON.stringify([
            canonicalDbPath,
            agent,
            room,
            "diagnostic",
            false,
          ]),
        )
        .digest("hex") + ".lock";
    const lockDir = join(dirname(canonicalDbPath), ".agent-chat-pollers");
    mkdirSync(lockDir, { mode: 0o700 });

    return {
      agent,
      dbPath,
      dir,
      lockDir,
      lockPath: join(lockDir, lockName),
      pollerTmp,
      room,
      store,
    };
  } catch (error) {
    try {
      store?.close();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function pollerArgs(fixture, timeoutSeconds) {
  return [
    POLLER,
    "--agent",
    fixture.agent,
    "--room",
    String(fixture.room),
    "--db",
    fixture.dbPath,
    "--interval",
    "5",
    "--timeout",
    String(timeoutSeconds),
  ];
}

function pollerEnv(fixture, extra = {}) {
  return {
    ...process.env,
    TMPDIR: fixture.pollerTmp,
    TMP: fixture.pollerTmp,
    TEMP: fixture.pollerTmp,
    ...extra,
  };
}

function destroyFixture(fixture) {
  try {
    fixture.store.close();
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

test("indeterminate watcher lock metadata is handled without unsafe recovery", () => {
  const fixture = createFixture("poller-lock-indeterminate");
  let lockFd;

  try {
    // Hold the file open at the exact point between exclusive publication and
    // metadata write. A concurrent launch must preserve exclusion without
    // inventing a stale owner or advising deletion.
    lockFd = openSync(fixture.lockPath, "wx", 0o600);
    const result = spawnSync(
      process.execPath,
      pollerArgs(fixture, 1),
      {
        encoding: "utf8",
        env: pollerEnv(fixture),
        timeout: 5_000,
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "watcher lock metadata could not be read or validated",
    );
    expect(result.stderr).toContain("may be initializing or stale");
    expect(result.stderr).toContain("Retry without removing it");
    expect(result.stderr).toContain(`lock: ${fixture.lockPath}`);
    expect(result.stderr).not.toContain("stale watcher lock");
    expect(result.stderr).not.toContain("remove only");
    expect(existsSync(fixture.lockPath)).toBe(true);
    expect(readFileSync(fixture.lockPath, "utf8")).toBe("");
  } finally {
    if (lockFd !== undefined) closeSync(lockFd);
    destroyFixture(fixture);
  }
});

test("oversized watcher lock metadata is rejected without an unbounded read", () => {
  const fixture = createFixture("poller-lock-oversized");
  try {
    writeFileSync(fixture.lockPath, "x".repeat(1025), { mode: 0o600 });
    const result = spawnSync(process.execPath, pollerArgs(fixture, 1), {
      encoding: "utf8",
      env: pollerEnv(fixture),
      timeout: 5_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(
      "watcher lock metadata could not be read or validated",
    );
    expect(readFileSync(fixture.lockPath, "utf8")).toHaveLength(1025);
  } finally {
    destroyFixture(fixture);
  }
});

test.skipIf(process.platform === "win32")(
  "FIFO watcher metadata is rejected without blocking",
  () => {
    const fixture = createFixture("poller-lock-fifo");
    try {
      const made = spawnSync("mkfifo", [fixture.lockPath], {
        encoding: "utf8",
        timeout: 2_000,
      });
      expect(made.error).toBeUndefined();
      expect(made.status).toBe(0);
      const result = spawnSync(process.execPath, pollerArgs(fixture, 1), {
        encoding: "utf8",
        env: pollerEnv(fixture),
        timeout: 2_000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(
        "watcher lock metadata could not be read or validated",
      );
    } finally {
      destroyFixture(fixture);
    }
  },
);

test.skipIf(process.platform === "win32")(
  "pre-existing writable watcher directory is rejected",
  () => {
    const fixture = createFixture("poller-lock-writable-directory");
    try {
      chmodSync(fixture.lockDir, 0o777);
      const result = spawnSync(process.execPath, pollerArgs(fixture, 1), {
        encoding: "utf8",
        env: pollerEnv(fixture),
        timeout: 2_000,
      });

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("group- or world-writable");
    } finally {
      destroyFixture(fixture);
    }
  },
);

test("an absolute deadline crossed during a probe ends the listening window", () => {
  const fixture = createFixture("poller-until-clock");
  try {
    const jump = "const now = Date.now; setTimeout(() => { Date.now = () => now() + 120000 }, 600).unref()";
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(jump),
      ...pollerArgs(fixture, 30), "--until", String(Math.floor(Date.now() / 1000) + 60), "--ok-on-timeout",
    ], {
      encoding: "utf8",
      env: { ...pollerEnv(fixture), AGENT_CHAT_POLLER_TEST_PROBE_STALL_MS: "1000" },
      timeout: 4500,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ has_updates: false, timed_out: true });
  } finally {
    destroyFixture(fixture);
  }
}, 7000);

test("finite timeout uses monotonic time when the wall clock stops", () => {
  const fixture = createFixture("poller-monotonic-timeout");
  try {
    const started = performance.now();
    const result = spawnSync(
      process.execPath,
      ["--import", FROZEN_DATE_PRELOAD, ...pollerArgs(fixture, 1)],
      {
        encoding: "utf8",
        env: pollerEnv(fixture),
        timeout: 3_000,
      },
    );
    const elapsed = performance.now() - started;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(124);
    expect(elapsed).toBeLessThan(2_500);
  } finally {
    destroyFixture(fixture);
  }
});

test("transient lock metadata is reread without weakening ownership", () => {
  const fixture = createFixture("poller-lock-transient");
  const published = JSON.stringify({
    pid: process.pid,
    token: "published-owner",
  });

  try {
    writeFileSync(fixture.lockPath, published, { mode: 0o600 });

    const contender = spawnSync(
      process.execPath,
      ["--import", FIRST_LOCK_READ_EMPTY_PRELOAD, ...pollerArgs(fixture, 1)],
      {
        encoding: "utf8",
        env: pollerEnv(fixture, {
          AICHAT_TEST_INTERCEPT_LOCK_PATH: fixture.lockPath,
        }),
        timeout: 5_000,
      },
    );

    expect(contender.error).toBeUndefined();
    expect(contender.status).toBe(2);
    expect(contender.stderr).toContain(FIRST_LOCK_READ_EMPTY_MARKER);
    expect(contender.stderr).toContain(
      `watcher lock references live pid ${process.pid}`,
    );
    expect(contender.stderr).not.toContain(
      "watcher lock metadata could not be read or validated",
    );
    expect(readFileSync(fixture.lockPath, "utf8")).toBe(published);
  } finally {
    destroyFixture(fixture);
  }
});
