// web/sqlite-native.mjs: which SQLite module each system gets, and the plain
// errors for the cases that would otherwise crash or print a loader trace.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { needsBundledSqlite, requireNodeApi, sqliteBindingPath } from "../web/sqlite-native.mjs";

test("only a glibc older than 2.34 needs the bundled module", () => {
  for (const v of ["2.28", "2.31", "2.33", "1.9", "2.9"]) expect({ v, need: needsBundledSqlite(v) }).toEqual({ v, need: true });
  // Numeric comparison: "2.4" is older than "2.34"; "2.100" and "3.0" are newer.
  expect(needsBundledSqlite("2.4")).toBe(true);
  for (const v of ["2.34", "2.35", "2.39", "2.100", "3.0"]) expect({ v, need: needsBundledSqlite(v) }).toEqual({ v, need: false });
  // Not glibc at all (macOS, Windows, musl) or unreadable: leave it to better-sqlite3.
  for (const v of [undefined, "", "musl", "x.y"]) expect(needsBundledSqlite(v)).toBe(false);
});

function fakeRoot({ arch = "x64", version = "13.2.0", withModule = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-chat-native-"));
  const dir = join(root, "prebuilds", `linux-${arch}`);
  mkdirSync(dir, { recursive: true });
  if (withModule) writeFileSync(join(dir, "better_sqlite3.node"), "fake");
  if (version !== null) writeFileSync(join(dir, "better-sqlite3.version"), `${version}\n`);
  return root;
}

test("sqliteBindingPath picks the bundled module only when it fits", () => {
  const root = fakeRoot();
  try {
    // New glibc, macOS/Windows/musl: undefined (better-sqlite3 chooses its own).
    expect(sqliteBindingPath({ glibc: "2.36", arch: "x64", root, installed: "13.2.0" })).toBe(undefined);
    // null means "not glibc"; undefined would fall back to this machine's real glibc.
    expect(sqliteBindingPath({ glibc: null, arch: "x64", root, installed: "13.2.0" })).toBe(undefined);
    // Old glibc, matching version: the bundled file.
    expect(sqliteBindingPath({ glibc: "2.31", arch: "x64", root, installed: "13.2.0" })).toBe(join(root, "prebuilds", "linux-x64", "better_sqlite3.node"));
    // Old glibc, a different installed better-sqlite3: refuse, naming both versions.
    expect(() => sqliteBindingPath({ glibc: "2.31", arch: "x64", root, installed: "13.3.0" })).toThrow(
      /glibc 2\.31.*built for better-sqlite3 13\.2\.0, but better-sqlite3 13\.3\.0 is installed/,
    );
    // Old glibc on an architecture with no bundled module: refuse plainly.
    expect(() => sqliteBindingPath({ glibc: "2.28", arch: "ppc64", root, installed: "13.2.0" })).toThrow(
      /glibc 2\.28, older than the 2\.34.*no SQLite module for linux-ppc64/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  for (const broken of [{ withModule: false }, { version: null }]) {
    const r = fakeRoot(broken);
    try {
      expect(() => sqliteBindingPath({ glibc: "2.31", arch: "x64", root: r, installed: "13.2.0" })).toThrow(/ships no SQLite module/);
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  }
});

test("a Node.js without Node-API 10 gets a plain error, not a segmentation fault", () => {
  expect(() => requireNodeApi(9, "v22.13.1")).toThrow(/needs Node\.js 22\.14 or newer \(Node-API 10\); this is Node\.js v22\.13\.1 \(Node-API 9\)/);
  expect(() => requireNodeApi(Number.NaN, "v0")).toThrow(/Node-API unknown/);
  expect(() => requireNodeApi(10, "v22.14.0")).not.toThrow();
  expect(() => requireNodeApi(11, "v26.0.0")).not.toThrow();
});
