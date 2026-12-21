import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = dirname(fileURLToPath(import.meta.url));
const CHECK = join(ROOT, "..", "dist", "check.js");
const POLLER = join(ROOT, "..", "dist", "poller.js");

// The poller can write a diagnostic before it even opens SQLite.
let sandbox;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "aichat-argument-"));
});
afterAll(() => {
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

function run(command, args) {
  const result = spawnSync("node", [command, ...args], {
    encoding: "utf8",
    env: { ...process.env, AGENT_CHAT_DB: join(sandbox, "chat.db") },
    timeout: 5_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

describe("CLI argument validation for check", () => {
  it("rejects empty agent values and missing scope dependencies", () => {
    const emptyAgent = run(CHECK, ["--agent", ""]);
    expect(emptyAgent.status).toBe(2);
    expect(emptyAgent.stderr).toContain("requires a non-empty value");

    const dir = mkdtempSync(join(tmpdir(), "aichat-argument-check-"));
    try {
      const missing = join(dir, "missing.db");
      const missingAgent = run(CHECK, ["--room", "main", "--db", missing]);
      expect(missingAgent.status).toBe(2);
      expect(missingAgent.stderr).toContain("--agent is required");
      const absent = run(CHECK, ["--room", "main", "--since", "0", "--db", missing]);
      expect(absent.status).toBe(2);
      expect(absent.stderr).toContain("db not found");
      expect(existsSync(missing)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const mentionsOnlyNeedsAgent = run(CHECK, ["--mentions-only", "--room", "main"]);
    expect(mentionsOnlyNeedsAgent.status).toBe(2);
    expect(mentionsOnlyNeedsAgent.stderr).toContain("--mentions-only requires --agent");
  });

  it("rejects malformed --since inputs and unsupported usage", () => {
    const sinceNoRoom = run(CHECK, ["--agent", "hero", "--since", "3"]);
    expect(sinceNoRoom.status).toBe(2);
    expect(sinceNoRoom.stderr).toContain("--since requires --room");

    const sinceNotNumeric = run(CHECK, [
      "--agent",
      "hero",
      "--room",
      "main",
      "--since",
      "3.14",
    ]);
    expect(sinceNotNumeric.status).toBe(2);
    expect(sinceNotNumeric.stderr).toContain("--since must be a non-negative integer");
  });

  it("rejects unknown flags and keeps help output stable", () => {
    const unknown = run(CHECK, ["--hero"]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown argument: --hero");

    const help = run(CHECK, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
  });
});

describe("CLI argument validation for poller", () => {
  it("routes early failures only to a single explicit database", () => {
    const target = join(sandbox, "target.db");
    const ambient = join(sandbox, "chat.db.issues.jsonl");
    const before = existsSync(ambient) ? readFileSync(ambient, "utf8") : "";
    for (const args of [["--interval", "0", "--db", target], ["--db=" + target, "--interval", "0"],
      ["--db", target, "--interval", "0", "--db", target + "2"]]) {
      expect(run(POLLER, args).status).toBe(2);
    }
    const entries = readFileSync(target + ".issues.jsonl", "utf8").trim().split("\n").map(JSON.parse);
    expect(entries.map(e => e.field)).toEqual(["--interval", "--interval"]);
    expect(existsSync(target + "2.issues.jsonl")).toBe(false);
    expect(existsSync(ambient) ? readFileSync(ambient, "utf8") : "").toBe(before);
  });

  it("rejects missing and malformed arguments", () => {
    const missingAgent = run(POLLER, ["--timeout", "1"]);
    expect(missingAgent.status).toBe(2);
    expect(missingAgent.stderr).toContain("--agent is required");
    const issues = readFileSync(join(sandbox, "chat.db.issues.jsonl"), "utf8");
    expect(issues.trim().split("\n").map(line => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ source: "poller", event: "poller_failed", phase: "arguments", field: "--agent" }),
    );

    const emptyAgent = run(POLLER, ["--agent", ""]);
    expect(emptyAgent.status).toBe(2);
    expect(emptyAgent.stderr).toContain("requires a non-empty value");

    const unsupportedSince = run(POLLER, ["--agent", "hero", "--since", "1"]);
    expect(unsupportedSince.status).toBe(2);
    expect(unsupportedSince.stderr).toContain("--since is intentionally unsupported");
  });

  it("rejects invalid range and inline flag usage", () => {
    const lowInterval = run(POLLER, ["--agent", "hero", "--interval", "4"]);
    expect(lowInterval.status).toBe(2);
    expect(lowInterval.stderr).toContain("between 5 and 3600");

    const nonNumericOwner = run(POLLER, ["--agent", "hero", "--owner-pid", "nope"]);
    expect(nonNumericOwner.status).toBe(2);
    expect(nonNumericOwner.stderr).toContain("must be an integer");

    const ownerPidOnly = run(POLLER, ["--agent", "hero", "--owner-pid", "1"]);
    expect(ownerPidOnly.status).toBe(2);
    expect(ownerPidOnly.stderr).toContain(
      "--owner-pid and --owner-token must be supplied together",
    );

    const ownerTokenOnly = run(POLLER, [
      "--agent",
      "hero",
      "--owner-token",
      "00000000-0000-4000-8000-000000000000",
    ]);
    expect(ownerTokenOnly.status).toBe(2);
    expect(ownerTokenOnly.stderr).toContain(
      "--owner-pid and --owner-token must be supplied together",
    );

    const malformedOwnerToken = run(POLLER, [
      "--agent",
      "hero",
      "--owner-pid",
      "1",
      "--owner-token",
      "not-a-uuid",
    ]);
    expect(malformedOwnerToken.status).toBe(2);
    expect(malformedOwnerToken.stderr).toContain("must be a UUID v4");

    const mentionsWithValue = run(POLLER, [
      "--agent",
      "hero",
      "--mentions-only=1",
    ]);
    expect(mentionsWithValue.status).toBe(2);
    expect(mentionsWithValue.stderr).toContain("--mentions-only takes no value");

    const timeoutWithValue = run(POLLER, [
      "--agent",
      "hero",
      "--ok-on-timeout=1",
    ]);
    expect(timeoutWithValue.status).toBe(2);
    expect(timeoutWithValue.stderr).toContain("--ok-on-timeout takes no value");
  });

  it("reports help with exit 0", () => {
    const help = run(POLLER, ["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Usage:");
  });
});
