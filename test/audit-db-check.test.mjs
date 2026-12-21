import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { ChatStore, checkedDatabasePath } from "../src/db.ts";
import { openDatabase } from "../web/sqlite-native.mjs";
import { checkDbFiles } from "../web/viewer.mjs";
import { mkAgent, mkRoom } from "./persona-helpers.mjs";

const AGENT_CHAT_APPLICATION_ID = 0x41494348;

test.each(["", " ", " :memory: "])("anonymous SQLite path %j remains supported", (path) => {
  const store = new ChatStore(path);
  try {
    expect(store.listRooms().rooms).toEqual([]);
  } finally {
    store.close();
  }
});

test("a file-backed store exposes the canonical path it opened", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-canonical-path-"));
  const requested = join(dir, "chat.db");
  const store = new ChatStore(requested);
  try {
    expect(store.path).toBe(realpathSync(requested));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a resolved filename cannot be trimmed to a different database", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-path-"));
  const file = join(dir, "two words.db");
  const alias = join(dir, "current.db");
  try {
    new ChatStore(file).close();
    const padded = file + " ";
    writeFileSync(padded, readFileSync(file));
    chmodSync(padded, 0o640);
    symlinkSync(padded, alias);
    expect(() => new ChatStore(alias).close()).toThrow(/trailing whitespace/);
    expect(statSync(padded).mode & 0o777).toBe(0o640);
    const { dev, ino } = statSync(padded, { bigint: true });
    expect(() => checkDbFiles({ path: padded, dev, ino })).toThrow(/trailing whitespace/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("database ownership and browser scope identifiers are durable and distinct", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-database-identity-"));
  const firstPath = join(dir, "first.db");
  const secondPath = join(dir, "second.db");
  let first;
  let second;
  let reopened;
  try {
    first = new ChatStore(firstPath);
    second = new ChatStore(secondPath);
    const firstId = first.db
      .prepare("SELECT database_id FROM database_identity WHERE singleton = 1")
      .pluck()
      .get();
    const secondId = second.db
      .prepare("SELECT database_id FROM database_identity WHERE singleton = 1")
      .pluck()
      .get();
    expect(firstId).toMatch(/^[0-9a-f]{32}$/);
    expect(secondId).toMatch(/^[0-9a-f]{32}$/);
    expect(secondId).not.toBe(firstId);
    first.close();
    first = null;
    reopened = new ChatStore(firstPath);
    expect(
      reopened.db
        .prepare("SELECT database_id FROM database_identity WHERE singleton = 1")
        .pluck()
        .get(),
    ).toBe(firstId);
    const header = readFileSync(firstPath).subarray(0, 72);
    expect(header.readUInt32BE(68)).toBe(AGENT_CHAT_APPLICATION_ID);
  } finally {
    reopened?.close();
    first?.close();
    second?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pre-existing empty file remains a valid initialization input", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-empty-database-"));
  const path = join(dir, "empty.db");
  let store;
  try {
    writeFileSync(path, "");
    store = new ChatStore(path);
    expect(store.listRooms().rooms).toEqual([]);
    expect(readFileSync(path).readUInt32BE(68)).toBe(AGENT_CHAT_APPLICATION_ID);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["-wal", "-shm", "-journal"])("preserves %s recovery files beside missing and empty databases", suffix => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-recovery-"));
  try {
    for (const missing of [true, false]) {
      const path = join(dir, missing ? "missing.db" : "empty.db");
      if (!missing) writeFileSync(path, "");
      writeFileSync(path + suffix, "preserve");
      const mode = statSync(path + suffix).mode;
      expect(() => new ChatStore(path).close()).toThrow(/recovery file/);
      expect(existsSync(path)).toBe(!missing);
      if (!missing) expect(statSync(path).size).toBe(0);
      expect(readFileSync(path + suffix, "utf8")).toBe("preserve");
      expect(statSync(path + suffix).mode).toBe(mode);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent first starts serialize database ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-concurrent-ownership-"));
  const path = join(dir, "chat.db");
  const dbModule = new URL("../dist/db.js", import.meta.url).href;
  const childCode = `
    import { ChatStore } from ${JSON.stringify(dbModule)};
    process.stdout.write("ready\\n");
    process.stdin.once("data", () => {
      try {
        new ChatStore(process.argv[1]).close();
        process.stdout.write("ok\\n");
      } catch (error) {
        process.stderr.write(String(error?.stack || error));
        process.exitCode = 1;
      }
    });
  `;
  const children = Array.from({ length: 2 }, () => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "--eval", childCode, path],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`startup timed out: ${stderr}`)), 5_000);
      child.stdout.on("data", () => {
        if (!stdout.includes("ready\n")) return;
        clearTimeout(timer);
        resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (!stdout.includes("ready\n")) reject(new Error(`startup exited ${code}: ${stderr}`));
      });
    });
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    return { child, ready, exited, output: () => ({ stdout, stderr }) };
  });
  try {
    await Promise.all(children.map(({ ready }) => ready));
    for (const { child } of children) child.stdin.end("start\n");
    expect(await Promise.all(children.map(({ exited }) => exited))).toEqual([0, 0]);
    for (const entry of children) {
      expect(entry.output()).toMatchObject({ stdout: expect.stringContaining("ok\n"), stderr: "" });
    }
    const store = new ChatStore(path);
    try {
      expect(store.listRooms().rooms).toEqual([]);
    } finally {
      store.close();
    }
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "an unrelated valid SQLite database is rejected without any mutation",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-foreign-sqlite-"));
    const path = join(dir, "business.db");
    let store;
    try {
      const business = new Database(path);
      business.exec(
        "CREATE TABLE business_records (id INTEGER PRIMARY KEY, value TEXT NOT NULL);" +
          "INSERT INTO business_records (value) VALUES ('preserve-me')",
      );
      business.pragma("journal_mode = DELETE");
      business.close();
      chmodSync(path, 0o644);
      const before = readFileSync(path);
      const beforeMode = statSync(path).mode & 0o777;
      const sidecars = ["-wal", "-shm", "-journal"];
      expect(sidecars.map((suffix) => existsSync(path + suffix))).toEqual([
        false,
        false,
        false,
      ]);

      expect(() => checkedDatabasePath(path)).toThrow(/not an Agent Chat database/);
      expect(() => {
        store = new ChatStore(path);
      }).toThrow(/not an Agent Chat database/);

      expect(readFileSync(path).equals(before)).toBe(true);
      expect(statSync(path).mode & 0o777).toBe(beforeMode);
      expect(sidecars.map((suffix) => existsSync(path + suffix))).toEqual([
        false,
        false,
        false,
      ]);
      const observer = new Database(path, { readonly: true, fileMustExist: true });
      try {
        expect(observer.pragma("journal_mode", { simple: true })).toBe("delete");
        expect(
          observer
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
            .pluck()
            .all(),
        ).toEqual(["business_records"]);
        expect(observer.prepare("SELECT * FROM business_records").all()).toEqual([
          { id: 1, value: "preserve-me" },
        ]);
      } finally {
        observer.close();
      }
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "preflight repairs database permissions once without touching unchanged files",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-preflight-mode-"));
    const store = new ChatStore(join(dir, "chat.db"));
    try {
      const files = [store.path, store.path + "-wal", store.path + "-shm"];
      const stamps = () => files.map(file => statSync(file, { bigint: true }).ctimeNs);
      for (const file of files) chmodSync(file, 0o640);
      checkedDatabasePath(store.path);
      for (const file of files) expect(statSync(file).mode & 0o7777).toBe(0o600);
      const privateTimes = stamps();
      await new Promise(resolve => setTimeout(resolve, 25));
      checkedDatabasePath(store.path);
      expect(stamps()).toEqual(privateTimes);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "store and viewer preflight preserve the main file lock until the writer rolls back",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-main-lock-"));
    const store = new ChatStore(join(dir, "chat.db"));
    const path = store.path;
    const { dev, ino } = statSync(path, { bigint: true });
    const contender = () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
        import { openDatabase } from ${JSON.stringify(new URL("../web/sqlite-native.mjs", import.meta.url).href)};
        const db = openDatabase(process.argv[1], { timeout: 0, fileMustExist: true });
        try {
          db.exec("BEGIN IMMEDIATE; ROLLBACK");
          process.stdout.write("acquired");
        } catch (error) {
          process.stdout.write(error.code);
        } finally {
          db.close();
        }
      `, path], { encoding: "utf8", timeout: 10_000 });
      expect(child.status, child.stderr).toBe(0);
      return child.stdout;
    };
    try {
      // WAL's additional shared-memory locks can mask a lost main-file lock.
      expect(store.db.pragma("journal_mode = DELETE", { simple: true })).toBe("delete");
      const second = openDatabase(path, { fileMustExist: true });
      try {
        store.db.exec("BEGIN IMMEDIATE");
        expect(contender()).toBe("SQLITE_BUSY");
        const other = join(dir, "other.db");
        writeFileSync(other, "unrelated");
        const changed = () => checkDbFiles({ path: other, dev, ino });
        expect(changed).toThrow(/path changed/);
        checkDbFiles({ path, dev, ino });
        expect(changed).toThrow(/path changed/);
        expect(contender()).toBe("SQLITE_BUSY");
        second.close();
        second.close();
        checkedDatabasePath(path);
        expect(contender()).toBe("SQLITE_BUSY");
        store.db.exec("ROLLBACK");
        expect(contender()).toBe("acquired");
      } finally {
        second.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a second ChatStore in one process does not drop the first one's -shm locks",
  () => {
    // checkedDatabasePath used to open and close the -shm sidecar. POSIX locks
    // belong to the process, so that close dropped the -shm locks of every
    // connection this process already had; a fresh reader in another process
    // then failed with SQLITE_PROTOCOL while a writer here held the lock.
    const dir = mkdtempSync(join(tmpdir(), "aichat-shm-locks-"));
    try {
      const first = new ChatStore(join(dir, "chat.db"));
      const second = new ChatStore(first.path);
      const holder = new Database(first.path);
      holder.exec("BEGIN IMMEDIATE");
      try {
        const reader = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import Database from ${JSON.stringify(new URL("../node_modules/better-sqlite3/lib/index.js", import.meta.url).href)};
             const d = new Database(process.argv[1], { fileMustExist: true });
             d.pragma("busy_timeout = 2000");
             process.stdout.write(String(d.prepare("SELECT COUNT(*) AS c FROM rooms").get().c));`,
            first.path,
          ],
          { encoding: "utf8", timeout: 10_000 },
        );
        expect(reader.stderr).toBe("");
        expect(reader.status).toBe(0);
        expect(reader.stdout).toBe("0");
      } finally {
        holder.exec("ROLLBACK");
        holder.close();
        second.close();
        first.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "permission hardening does not drop a live writer's WAL locks",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-wal-locks-"));
    const requested = join(dir, "chat.db");
    const seed = new ChatStore(requested);
    const path = seed.path;
    seed.close();

    const dbModule = new URL("../dist/db.js", import.meta.url).href;
    const childCode = `
      import { randomUUID } from "node:crypto";
      import { ChatStore } from ${JSON.stringify(dbModule)};
      const store = new ChatStore(process.argv[1]);
      process.stdout.write("ready\\n");
      process.stdin.once("data", () => {
        const agent = store.identifyPersona({
          connectionId: randomUUID(),
          brand: "test",
          model: "writer",
          version: "1",
          description: null,
          expected: null,
          nextCandidateId: () => "wal-writer",
        }).persona;
        const room = store.createRoom("wal-visible", null, null, agent.id);
        store.joinRoom(room.id, agent.id, {});
        process.stdout.write("written\\n");
      });
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "--eval", childCode, path],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const childClosed = new Promise((resolve) => child.once("exit", resolve));
    let stdout = "";
    let stderr = "";
    const lines = [];
    const waiters = [];
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (;;) {
        const newline = stdout.indexOf("\n");
        if (newline < 0) break;
        const line = stdout.slice(0, newline);
        stdout = stdout.slice(newline + 1);
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else lines.push(line);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const nextLine = () =>
      lines.length > 0
        ? Promise.resolve(lines.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error(`child output timed out: ${stderr}`)),
              5_000,
            );
            waiters.push((line) => {
              clearTimeout(timer);
              resolve(line);
            });
          });

    try {
      expect(await nextLine()).toBe("ready");
      const firstReader = new Database(path);
      const initialRooms = firstReader.prepare("SELECT id FROM rooms").all();
      firstReader.close();
      expect(initialRooms).toEqual([]);

      child.stdin.write("write\n");
      expect(await nextLine()).toBe("written");

      const observer = new Database(path, { readonly: true });
      try {
        expect(observer.prepare("SELECT name FROM rooms").all()).toEqual([
          { name: "wal-visible" },
        ]);
        expect(
          observer
            .prepare("SELECT agent_id FROM memberships")
            .all(),
        ).toEqual([{ agent_id: "wal-writer" }]);
      } finally {
        observer.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await childClosed;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

if (process.platform !== "win32") {
  test.each(["unrelated contents", "SQLite format 3"])("invalid database %j leaves file and neighbors untouched", (contents) => {
    const dir = mkdtempSync(join(tmpdir(), "aichat-invalid-database-"));
    const path = join(dir, "unrelated.txt");
    const paths = [path, `${path}-wal`, `${path}-shm`];
    let store;
    try {
      for (const file of paths) {
        writeFileSync(file, contents);
        chmodSync(file, 0o644);
      }
      expect(() => { store = new ChatStore(path); }).toThrow(/not a database/);
      for (const program of ["check", "poller"]) {
        const result = spawnSync(process.execPath, [
          fileURLToPath(new URL(`../dist/${program}.js`, import.meta.url)), "--agent", "fixture", "--db", path,
        ], { encoding: "utf8", timeout: 2000 });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("file is not a database");
      }
      for (const file of paths) {
        expect(statSync(file).mode & 0o777).toBe(0o644);
        expect(readFileSync(file, "utf8")).toBe(contents);
      }
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test.skipIf(process.platform === "win32")("MCP startup rejects a non-regular database before reading it", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-database-type-"));
  try {
    const fifo = join(dir, "pipe.db");
    expect(spawnSync("mkfifo", [fifo], { timeout: 1000 }).status).toBe(0);
    const invalid = join(dir, "directory");
    mkdirSync(invalid);
    for (const path of [fifo, invalid]) {
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL("../dist/index.js", import.meta.url)),
      ], { env: { ...process.env, AGENT_CHAT_DB: path }, encoding: "utf8", timeout: 2000 });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("database path must be a regular file");
      expect(existsSync(dir + ".issues.jsonl")).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses a hard-linked database without opening a second WAL", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-database-alias-"));
  let store;
  let aliasStore;
  try {
    const path = join(dir, "chat.db");
    const alias = join(dir, "alias.db");
    store = new ChatStore(path);
    const room = mkRoom(store, "original");
    linkSync(path, alias);
    expect(() => { aliasStore = new ChatStore(alias); }).toThrow(/must not be hard-linked/);
    expect(existsSync(alias + "-wal")).toBe(false);
    expect(store.getRoom(room.id)?.name).toBe("original");
  } finally {
    aliasStore?.close();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses an unsafe existing sidecar without modifying its other name", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-sidecar-file-"));
  let store;
  try {
    const path = join(dir, "chat.db");
    new ChatStore(path).close();
    const fixture = join(dir, "separate.txt");
    writeFileSync(fixture, "unrelated file", { mode: 0o644 });
    const mode = statSync(fixture).mode;
    linkSync(fixture, path + "-wal");
    expect(() => { store = new ChatStore(path); }).toThrow(/unsafe SQLite sidecar/);
    expect(readFileSync(fixture, "utf8")).toBe("unrelated file");
    expect(statSync(fixture).mode).toBe(mode);
    expect(statSync(path + "-wal").ino).toBe(statSync(fixture).ino);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WAL startup caps the total wait while a rollback-mode reader holds the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-wal-open-budget-"));
  let locker;
  let reopened;
  try {
    const path = join(dir, "chat.db");
    const seed = new ChatStore(path);
    mkRoom(seed, "rollback");
    seed.db.pragma("journal_mode = DELETE");
    seed.close();
    locker = new Database(path, { fileMustExist: true });
    locker.exec("BEGIN");
    expect(locker.prepare("SELECT name FROM rooms").get().name).toBe("rollback");
    const started = performance.now();
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../dist/index.js", import.meta.url)),
    ], { env: { ...process.env, AGENT_CHAT_DB: path }, encoding: "utf8", timeout: 3900 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SQLITE_BUSY|database is locked/);
    expect(performance.now() - started).toBeLessThan(3800);
    locker.close();
    locker = null;
    reopened = new ChatStore(path);
    expect(reopened.db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(reopened.listRooms().rooms).toMatchObject([{ name: "rollback" }]);
  } finally {
    reopened?.close();
    locker?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent-scoped pending sweep preserves global ordering and pagination", () => {
  const store = new ChatStore(":memory:");
  try {
    const sender = mkAgent(store, "sender");
    const viewer = mkAgent(store, "z-viewer");
    const rooms = Array.from({ length: 3 }, (_, i) => mkRoom(store, `room-${i}`));
    for (const room of rooms) {
      store.joinRoom(room.id, sender);
      store.joinRoom(room.id, viewer);
      store.postMessage(room.id, sender, "target", "text", [viewer], null, null);
    }
    for (let i = 0; i < 105; i++) {
      const other = mkAgent(store, `a-other-${String(i).padStart(3, "0")}`);
      store.joinRoom(rooms[0].id, other);
      store.postMessage(rooms[0].id, sender, "other", "text", [other], null, null);
    }
    const expected = store.pendingDirected(200).pending.filter((row) => row.agent_id === viewer);
    const actual = [];
    let after;
    for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
      const page = store.pendingDirected(1, after, viewer);
      expect(page.pending.every((row) => row.agent_id === viewer)).toBe(true);
      actual.push(...page.pending);
      if (!page.next_after) break;
      expect(page.truncated).toBe(true);
      after = page.next_after;
    }
    // Idle durations can cross a clock second between reads; compare the
    // durable delivery fields that define ordering and pagination.
    const durable = (rows) => rows.map(({ idle_seconds: _idleSeconds, ...row }) => row);
    expect(durable(actual)).toEqual(durable(expected));
    expect(actual).toHaveLength(3);
    expect(store.pendingDirected(200).pending).toHaveLength(108);
    expect(store.pendingDirected(10, undefined, "missing").pending).toEqual([]);
  } finally {
    store.close();
  }
});

test("message slicing preserves codepoint lengths and progress at small caps", () => {
  const store = new ChatStore(":memory:");
  try {
    const author = mkAgent(store, "author");
    const room = mkRoom(store, "slices");
    store.joinRoom(room.id, author);
    const body = "A\u{1f600}\u0001B".repeat(12);
    const posted = store.postMessage(room.id, author, body, "text", null, null, null);
    for (const cap of [1, 2, 3, 9]) {
      let offset = 0;
      let reconstructed = "";
      for (let page = 0; page < body.length; page++) {
        const result = store.getMessage(room.id, posted.seq, offset, cap);
        expect(result.length).toBe([...body].length);
        expect(result.offset).toBe(offset);
        expect(result.next_offset).toBeGreaterThan(offset);
        reconstructed += result.content;
        offset = result.next_offset;
        if (!result.truncated) break;
      }
      expect(reconstructed).toBe(body);
      expect(offset).toBe([...body].length);
    }
    expect(store.getMessage(room.id, posted.seq, 1000, 3)).toMatchObject({
      content: "", length: 48, offset: 1000, next_offset: 1000, truncated: false,
    });
  } finally {
    store.close();
  }
});

test("mentions-only check reports all unread messages in each firing room", () => {
  const dir = mkdtempSync(join(tmpdir(), "aichat-audit-check-"));
  const path = join(dir, "chat.db");
  const store = new ChatStore(path);
  try {
    const reader = mkAgent(store, "reader");
    const writer = mkAgent(store, "writer");
    const firing = mkRoom(store, "firing");
    const ambient = mkRoom(store, "ambient");
    for (const room of [firing, ambient]) {
      store.joinRoom(room.id, reader);
      store.joinRoom(room.id, writer);
      store.postMessage(room.id, writer, "broadcast", "text", null, null, null);
    }
    store.postMessage(firing.id, writer, "directed", "text", [reader], null, null);
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../dist/check.js", import.meta.url)),
      "--agent", reader, "--mentions-only", "--db", path,
    ], { encoding: "utf8", timeout: 5000, env: { ...process.env, AGENT_CHAT_DB: path } });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      unread: 3,
      unread_mentions: 1,
      rooms_with_updates: [{ room_id: firing.id, name: "firing", unread: 2, directed: 1 }],
    });
    expect(store.getCursor(firing.id, reader).last_read_seq).toBe(0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
