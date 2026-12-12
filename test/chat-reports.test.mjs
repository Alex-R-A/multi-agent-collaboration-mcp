// Bug reports and feature requests about Agent Chat itself: filing through MCP
// is attributed to the bound persona, retries replay, the inbox lives outside
// rooms, and field/growth caps hold at the store.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore, CHAT_REPORT_LIMITS } from "../dist/db.js";
import { mkAgent, mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");
const REPORT = "report_chat_bug_or_request_feature";
const LIST = "list_chat_bugs_and_feature_requests";

test("MCP: file, replay, conflict, list, page, filter; no room traffic", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "chat-reports-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db },
        stderr: "ignore",
      }),
    );
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { text };
      }
      return { ...body, isError: result.isError === true };
    };

    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain(REPORT);
    expect(names).toContain(LIST);

    const bug = {
      operation_id: randomUUID(),
      kind: "bug",
      title: "catch_up returned a stale page",
      description: "Called catch_up twice; the second page repeated seq 4.",
      tool_name: "catch_up",
      observed: "seq 4 twice",
      expected: "seq 4 once",
    };
    const unbound = await call(REPORT, bug);
    expect(unbound.isError).toBe(true);
    expect(unbound.error).toMatch(/no persona bound/);

    const me = await call("identify_persona", { brand: "fixture", model: "reporter", version: "1" });
    await call("create_room", { name: "work" });
    await call("join_room", { room: "work" });

    const filed = await call(REPORT, bug);
    expect(filed.isError).toBe(false);
    expect(filed.replayed).toBe(false);
    expect(filed.kind).toBe("bug");
    expect(filed.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    const retry = await call(REPORT, bug);
    expect(retry).toMatchObject({ report_id: filed.report_id, replayed: true, created_at: filed.created_at });

    const changed = await call(REPORT, { ...bug, observed: "seq 4 three times" });
    expect(changed.isError).toBe(true);
    expect(changed.error).toMatch(/different arguments/);

    const feature = await call(REPORT, {
      operation_id: randomUUID(),
      kind: "feature",
      title: "Room templates",
      description: "Let create_room copy another room's intro.",
    });
    expect(feature.report_id).toBeGreaterThan(filed.report_id);

    const all = await call(LIST);
    expect(all.total).toBe(2);
    expect(all.reports.map((r) => r.report_id)).toEqual([feature.report_id, filed.report_id]);
    expect(all.next_before_id).toBeUndefined();
    expect(all.reports[1]).toMatchObject({
      ...Object.fromEntries(Object.entries(bug).filter(([k]) => k !== "operation_id")),
      reporter: me.agent_id,
      brand: "fixture",
      model: "reporter",
      version: "1",
    });
    expect(typeof all.reports[1].server_version).toBe("string");
    expect(all.reports[0]).toMatchObject({ tool_name: null, observed: null, expected: null });

    const first = await call(LIST, { limit: 1 });
    expect(first.reports.map((r) => r.report_id)).toEqual([feature.report_id]);
    expect(first.next_before_id).toBe(feature.report_id);
    const second = await call(LIST, { limit: 1, before_id: first.next_before_id });
    expect(second.reports.map((r) => r.report_id)).toEqual([filed.report_id]);
    expect(second.next_before_id).toBeUndefined();

    const bugsOnly = await call(LIST, { kind: "bug" });
    expect(bugsOnly.total).toBe(1);
    expect(bugsOnly.reports.map((r) => r.kind)).toEqual(["bug"]);

    const badKind = await call(REPORT, { ...bug, operation_id: randomUUID(), kind: "question" });
    expect(badKind.isError).toBe(true);

    // Filing posts nothing: no message row exists anywhere, and both
    // reports are in chat_reports.
    const raw = new Database(db, { readonly: true });
    expect(raw.prepare("SELECT COUNT(*) AS c FROM messages").get().c).toBe(0);
    expect(raw.prepare("SELECT COUNT(*) AS c FROM chat_reports").get().c).toBe(2);
    raw.close();
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("store: content guards, per-persona cap, total cap, retired persona", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-store-"));
  const path = join(dir, "chat.db");
  const store = new ChatStore(path);
  try {
    const room = mkRoom(store, "r").id;
    const a = mkMember(store, room, "fixture-a-000001");
    const base = { kind: "bug", title: "t", description: "d" };
    const file = (agent, extra = {}) =>
      store.reportChatIssue(agent, { ...base, operation_id: randomUUID(), ...extra }, "test");

    expect(() => file(a, { title: "bad\u0000title" })).toThrow(/NUL/);
    expect(() => file(a, { description: "   " })).toThrow(/blank/);
    expect(() => file(a, { observed: "" })).toThrow(/blank/);
    expect(() => file(a, { title: "x".repeat(CHAT_REPORT_LIMITS.title + 1) })).toThrow(/exceeds/);
    expect(() => file(a, { kind: "question" })).toThrow(/kind/);
    expect(() => file(a, { title: "\ud800" })).toThrow();
    // Boundary: exactly at the cap is accepted.
    expect(file(a, { title: "x".repeat(CHAT_REPORT_LIMITS.title) }).replayed).toBe(false);

    const op = randomUUID();
    store.reportChatIssue(a, { ...base, operation_id: op }, "test");
    for (let i = 2; i < CHAT_REPORT_LIMITS.per_agent; i++) file(a);
    expect(store.listChatReports().total).toBe(CHAT_REPORT_LIMITS.per_agent);
    expect(() => file(a)).toThrow(/already filed 50/);
    // A retry of an existing report still replays at the cap.
    expect(store.reportChatIssue(a, { ...base, operation_id: op }, "test").replayed).toBe(true);
    // Another persona is not blocked by a's cap, and may reuse a's operation_id.
    const b = mkAgent(store, "fixture-b-000002");
    expect(store.reportChatIssue(b, { ...base, operation_id: op }, "test").replayed).toBe(false);

    // Retired persona cannot file.
    const retire = new Database(path);
    retire.prepare("UPDATE agents SET retired_at = datetime('now'), connection_id = NULL WHERE id = ?").run(b);
    retire.close();
    expect(() => file(b)).toThrow(/retired/);

    // Total cap: fill the table directly, then any new report is refused.
    const raw = new Database(path);
    const have = raw.prepare("SELECT COUNT(*) AS c FROM chat_reports").get().c;
    const ins = raw.prepare(
      `INSERT INTO chat_reports (agent_id, operation_id, kind, title, description, server_version)
       VALUES ('filler', ?, 'bug', 't', 'd', 'test')`,
    );
    raw.transaction(() => {
      for (let i = have; i < CHAT_REPORT_LIMITS.total; i++) ins.run(`fill-${i}`);
    })();
    raw.close();
    const c = mkAgent(store, "fixture-c-000003");
    expect(() => file(c)).toThrow(/inbox is full/);

    // A page of maximum-size reports is trimmed to the byte budget, keeps
    // progressing, and covers every row exactly once.
    const big = new Database(path);
    big.prepare("UPDATE chat_reports SET description = ? WHERE agent_id = 'filler' AND report_id > (SELECT MAX(report_id) - 40 FROM chat_reports)")
      .run("y".repeat(CHAT_REPORT_LIMITS.description));
    big.close();
    const page = store.listChatReports({ limit: 100 });
    expect(page.size_trimmed).toBe(true);
    expect(JSON.stringify(page).length).toBeLessThan(100_000);
    const next = store.listChatReports({ limit: 100, before_id: page.next_before_id });
    expect(next.reports[0].report_id).toBe(page.next_before_id - 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("store: a byte-trimmed page under `limit` still hands back a cursor", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-reports-trim-"));
  const store = new ChatStore(join(dir, "chat.db"));
  try {
    const room = mkRoom(store, "r").id;
    const a = mkMember(store, room, "fixture-a-000001");
    const ids = [];
    for (let i = 0; i < 20; i++) {
      ids.push(
        store.reportChatIssue(
          a,
          { operation_id: `op-${i}`, kind: "feature", title: `t${i}`, description: "y".repeat(CHAT_REPORT_LIMITS.description) },
          "test",
        ).report_id,
      );
    }
    // 20 rows of ~8 KB exceed the listing budget although limit (100) does not.
    const seen = [];
    let before;
    for (let guard = 0; guard < 25; guard++) {
      const page = store.listChatReports({ limit: 100, before_id: before });
      expect(page.reports.length).toBeGreaterThan(0);
      seen.push(...page.reports.map((r) => r.report_id));
      if (page.next_before_id === undefined) break;
      expect(page.size_trimmed).toBe(true);
      before = page.next_before_id;
    }
    expect(seen).toEqual([...ids].reverse());
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
