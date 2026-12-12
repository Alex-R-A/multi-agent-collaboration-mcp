// MCP-level tests for tools no other test calls through the server:
// what_time_is_it_right_now, list_agents, set_role, set_room_intro. Their store
// functions have direct tests; these cover the handlers (defaults, room
// resolution, schema refusals, response shape).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";
import { mkMember, mkRoom } from "./persona-helpers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "dist", "index.js");

async function withServer(extraEnv, fn) {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-handlers-"));
  const db = join(dir, "chat.db");
  const client = new Client({ name: "handler-test", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env: { ...process.env, AGENT_CHAT_DB: db, AGENT_CHAT_VIEWER: "off", ...extraEnv },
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
      return { ...body, text, isError: result.isError === true };
    };
    await fn({ call, db });
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

// The wall-clock string a zone shows for a unix instant, in the same
// "YYYY-MM-DD HH:MM:SS" form as `at`, computed independently with Intl.
function wallClock(unix, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(unix * 1000))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

// The zone's UTC offset at that instant as "+HH:MM", computed from Intl.
function offsetOf(unix, timeZone) {
  const local = Date.parse(wallClock(unix, timeZone).replace(" ", "T") + "Z") / 1000;
  const minutes = Math.round((local - unix) / 60);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

// UTC, a whole-hour zone with DST, and a half-hour zone: the offset must track
// the zone at this instant, with minutes, and agree with `at` and `unix`.
for (const zone of ["UTC", "America/Los_Angeles", "Asia/Kolkata"]) {
  test(`what_time_is_it_right_now in ${zone}: iso, at, unix and timezone agree`, async () => {
    await withServer({ TZ: zone }, async ({ call }) => {
      const before = Math.floor(Date.now() / 1000);
      const t = await call("what_time_is_it_right_now");
      const after = Math.ceil(Date.now() / 1000);
      expect(t.isError).toBe(false);
      expect(t.unix).toBeGreaterThanOrEqual(before - 1);
      expect(t.unix).toBeLessThanOrEqual(after + 1);
      expect(t.at).toBe(wallClock(t.unix, zone));
      expect(t.iso).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
      expect(t.iso).toBe(`${t.at.replace(" ", "T")}${offsetOf(t.unix, zone)}`);
      // The iso string names the same instant as unix.
      expect(Date.parse(t.iso) / 1000).toBe(t.unix);
      // The server reports Intl's name for its zone; ICU may use an alias
      // (Asia/Kolkata resolves to Asia/Calcutta), so compare against Intl.
      expect(t.timezone).toBe(new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone);
      expect((await call("what_time_is_it_right_now", { extra: 1 })).isError).toBe(true);
    });
  });
}

test("list_agents, set_role and set_room_intro through the server", async () => {
  await withServer({}, async ({ call, db }) => {
    const me = (await call("identify_persona", { brand: "fixture", model: "handlers", version: "1" })).agent_id;

    // No active room yet: list_agents and set_room_intro refuse.
    expect((await call("list_agents")).isError).toBe(true);
    expect((await call("set_room_intro", { text: "x" })).isError).toBe(true);

    const store = new ChatStore(db);
    const alpha = mkRoom(store, "alpha").id;
    const beta = store.createRoom("beta", null, null, mkMember(store, alpha, "fixture-lead")).id;
    store.createRoom("gamma", null, null, mkMember(store, alpha, "fixture-other"));
    mkMember(store, alpha, "fixture-reviewer", { role: "reviewer" });
    store.close();
    await call("join_room", { room: "beta" });
    const joined = await call("join_room", { room: "alpha" });
    // The addressed-only path comes first and says what catch_up returns:
    // with catch_up first, agents told not to see peers' messages called it
    // anyway (4 leaks in 18 synthetic runs, 0 in 18 with this order).
    expect(joined.next).toMatch(/^to read only messages addressed to you, or if you must not see some messages, use my_mentions \(preview_chars: 0/);
    expect(joined.next).toContain("catch_up returns every unread message in the room in full and marks them read");

    // Unpaged listing: everyone present in alpha, with total matching.
    const all = await call("list_agents");
    expect(all.isError).toBe(false);
    expect(all.total).toBe(all.agents.length);
    expect(all.next_after).toBeUndefined();
    const mine = all.agents.find((a) => a.id === me);
    expect(mine).toMatchObject({ present: true, active: true, retired: false, is_human: false });

    // Filter matches the room-local role; LIKE wildcards are literal.
    const reviewers = await call("list_agents", { filter: "review" });
    expect(reviewers.agents.map((a) => a.role)).toEqual(["reviewer"]);
    expect((await call("list_agents", { filter: "%" })).total).toBe(0);
    expect((await call("list_agents", { filter: "_" })).total).toBe(0);

    // limit:1 pages through every agent exactly once.
    const seen = [];
    let after;
    for (let i = 0; i < 20; i++) {
      const page = await call("list_agents", { limit: 1, ...(after === undefined ? {} : { after }) });
      expect(page.agents.length).toBeLessThanOrEqual(1);
      seen.push(...page.agents.map((a) => a.id));
      if (page.next_after === undefined) break;
      expect(page.truncated).toBe(true);
      after = page.next_after;
    }
    expect(seen.length).toBe(all.total);
    expect(new Set(seen).size).toBe(all.total);
    expect((await call("list_agents", { limit: 0 })).isError).toBe(true);
    expect((await call("list_agents", { after: 0 })).isError).toBe(true);

    // set_role: set, visible in the listing, then cleared with null.
    const set = await call("set_role", { role: "lead" });
    expect(set).toMatchObject({ agent_id: me, room_id: alpha, room_name: "alpha", role: "lead", cleared: false });
    expect((await call("list_agents", { filter: me })).agents[0].role).toBe("lead");
    const cleared = await call("set_role", { role: null });
    expect(cleared).toMatchObject({ role: null, cleared: true });
    expect((await call("list_agents", { filter: me })).agents[0].role).toBe(null);

    // Omitted, empty and blank roles are refused; null is the only clear.
    expect((await call("set_role", {})).isError).toBe(true);
    expect((await call("set_role", { role: "" })).isError).toBe(true);
    const blank = await call("set_role", { role: "   " });
    expect(blank.isError).toBe(true);
    expect(blank.text).toMatch(/non-blank/);

    // room: sets the role in another joined room only, without switching.
    const other = await call("set_role", { role: "builder", room: "beta" });
    expect(other).toMatchObject({ room_id: beta, room_name: "beta", role: "builder" });
    expect((await call("list_agents", { filter: me })).agents[0].role).toBe(null);
    const check = new ChatStore(db);
    expect(check.getRole(beta, me)).toBe("builder");
    expect(check.getRole(alpha, me)).toBe(null);
    check.close();
    // A numeric room id works too, and a room not joined is refused.
    expect((await call("set_role", { role: "numeric", room: beta })).room_id).toBe(beta);
    expect((await call("set_role", { role: "x", room: "gamma" })).isError).toBe(true);
    expect((await call("set_role", { role: "x", room: "no-such-room" })).isError).toBe(true);

    // set_room_intro: set, returned to a joiner, cleared with "".
    const intro = await call("set_room_intro", { text: "Rules: be brief." });
    expect(intro).toMatchObject({ room_id: alpha, pinned: "Rules: be brief." });
    expect((await call("join_room", { room: "alpha" })).pinned).toBe("Rules: be brief.");
    expect((await call("set_room_intro", { text: "" })).pinned).toBe(null);
    expect((await call("join_room", { room: "alpha" })).pinned).toBe(null);
    expect((await call("set_room_intro", { text: "x".repeat(10_001) })).isError).toBe(true);
    expect((await call("set_room_intro", {})).isError).toBe(true);
  });
}, 30_000);
