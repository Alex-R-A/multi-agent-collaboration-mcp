import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { ChatStore } from "../src/db.ts";

const MCP = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function bind(store, id) {
  const connectionId = randomUUID();
  const result = store.identifyPersona({
    connectionId,
    brand: "shared-claim-test",
    model: id,
    version: "1.0",
    description: null,
    expected: null,
    nextCandidateId: () => id,
  });
  return { agentId: result.persona.id, connectionId };
}

function startMcp(dbPath, label) {
  const child = spawn(process.execPath, [MCP], {
    env: { ...process.env, AGENT_CHAT_DB: dbPath },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  let nextId = 0;
  const waiters = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const reply = JSON.parse(line);
      const waiter = waiters.get(reply.id);
      if (!waiter) continue;
      waiters.delete(reply.id);
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
    }
  });
  const request = (method, params) => {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`${label} request ${id} timed out`));
      }, 10_000);
      waiters.set(id, { resolve, timer });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  };
  const init = async () => {
    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: label, version: "1" },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
        "\n",
    );
  };
  const call = async (name, args) => {
    const reply = await request("tools/call", { name, arguments: args });
    const raw = reply.result?.content?.[0]?.text;
    return {
      data: raw ? JSON.parse(raw) : null,
      isError: reply.result?.isError === true || reply.error !== undefined,
    };
  };
  return { child, init, call };
}

async function stopMcp(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

test("shared claim boundaries preserve local behavior and lifecycle rules", () => {
  const directory = mkdtempSync(join(tmpdir(), "aichat-shared-claim-store-"));
  const path = join(directory, "chat.db");
  const first = new ChatStore(path);
  const second = new ChatStore(path);
  try {
    const alice = bind(first, "shared-claim-alice");
    const bob = bind(second, "shared-claim-bob");
    const roomA = first.createRoom(
      "shared-claim-room-a",
      null,
      null,
      alice.agentId,
    );
    const roomB = second.createRoom(
      "shared-claim-room-b",
      null,
      null,
      bob.agentId,
    );
    first.joinRoom(roomA.id, alice.agentId);
    first.joinRoom(roomB.id, alice.agentId);
    second.joinRoom(roomB.id, bob.agentId);

    const localA = first.claimResource(
      roomA.id,
      "file:shared.ts",
      alice.agentId,
      600,
      "local a",
    );
    const localB = second.claimResource(
      roomB.id,
      "file:shared.ts",
      bob.agentId,
      600,
      "local b",
    );
    expect(localA.granted).toBe(true);
    expect(localB.granted).toBe(true);

    const shared = first.claimResource(
      roomA.id,
      "file:shared.ts",
      alice.agentId,
      600,
      "shared holder",
      "project-one",
    );
    expect(shared).toMatchObject({ granted: true, renewed: false });
    expect(second.claimResource(
      roomB.id,
      "file:shared.ts",
      bob.agentId,
      600,
      "contender",
      "project-one",
    )).toMatchObject({
      granted: false,
      holder: alice.agentId,
      claim_id: shared.claim_id,
    });
    expect(second.claimResource(
      roomB.id,
      "file:shared.ts",
      bob.agentId,
      600,
      "independent scope",
      "project-two",
    )).toMatchObject({ granted: true, renewed: false });

    const renewed = first.claimResource(
      roomA.id,
      "file:shared.ts",
      alice.agentId,
      900,
      "renewed",
      "project-one",
    );
    expect(renewed).toMatchObject({
      granted: true,
      renewed: true,
      claim_id: shared.claim_id,
    });
    expect(second.releaseClaim(
      roomB.id,
      "file:shared.ts",
      bob.agentId,
      shared.claim_id,
      "project-one",
    )).toMatchObject({ released: false, reason: expect.stringMatching(/held by/) });

    for (const key of ["a", "b", "c"]) {
      first.claimResource(
        roomA.id,
        key,
        alice.agentId,
        600,
        null,
        "paged-scope",
      );
    }
    const pagedKeys = [];
    let after = "";
    for (;;) {
      const page = second.listClaims(roomB.id, 1, after, "paged-scope");
      expect(page.total).toBe(3);
      pagedKeys.push(...page.claims.map((claim) => claim.key));
      if (page.next_key === undefined) break;
      after = page.next_key;
    }
    expect(pagedKeys).toEqual(["a", "b", "c"]);

    const expiring = first.claimResource(
      roomB.id,
      "exact-expiry",
      alice.agentId,
      600,
      null,
      "expiry-scope",
    );
    first.db
      .prepare(
        `UPDATE claims
            SET expires_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
          WHERE claim_id = ?`,
      )
      .run(expiring.claim_id);
    const afterExpiry = second.claimResource(
      roomB.id,
      "exact-expiry",
      bob.agentId,
      600,
      null,
      "expiry-scope",
    );
    expect(afterExpiry).toMatchObject({ granted: true, renewed: false });
    expect(afterExpiry.claim_id).toBeGreaterThan(expiring.claim_id);

    const survivesDeletion = first.claimResource(
      roomA.id,
      "file:survives-room-delete.ts",
      alice.agentId,
      600,
      null,
      "deletion-scope",
    );
    expect(first.leaveRoom(roomA.id, alice.agentId)).toBe(true);
    expect(second.listClaims(roomB.id, 200, "", "deletion-scope").claims)
      .toMatchObject([{ claim_id: survivesDeletion.claim_id }]);
    second.deleteRoom(roomA.id, bob.agentId);
    expect(second.listClaims(roomB.id, 200, "", "deletion-scope").claims)
      .toMatchObject([{ claim_id: survivesDeletion.claim_id }]);
    expect(
      second.db
        .prepare(
          "SELECT COUNT(*) AS count FROM claims WHERE room_id = ?",
        )
        .get(roomA.id).count,
    ).toBe(0);
    expect(first.releaseClaim(
      roomB.id,
      "file:survives-room-delete.ts",
      alice.agentId,
      survivesDeletion.claim_id,
      "deletion-scope",
    )).toEqual({ released: true, key: "file:survives-room-delete.ts" });

    first.claimResource(
      roomB.id,
      "retirement-cleanup",
      alice.agentId,
      600,
      null,
      "retirement-scope",
    );
    expect(first.retireConnection(alice)).toBe(true);
    expect(second.listClaims(roomB.id, 200, "", "retirement-scope"))
      .toMatchObject({ claims: [], total: 0 });

    expect(() =>
      second.claimResource(
        roomB.id,
        "blank",
        bob.agentId,
        60,
        null,
        "   ",
      ),
    ).toThrow(/must not be blank/);
    expect(() =>
      second.claimResource(
        roomB.id,
        "nul",
        bob.agentId,
        60,
        null,
        "bad\0scope",
      ),
    ).toThrow(/NUL/);
    expect(() =>
      second.claimResource(
        roomB.id,
        "long",
        bob.agentId,
        60,
        null,
        "x".repeat(201),
      ),
    ).toThrow(/exceeds 200/);
    expect(() =>
      second.db
        .prepare(
          `INSERT INTO claims
             (room_id, shared_scope, key, agent_id, expires_at)
           VALUES (?, ?, 'invalid-double-boundary', ?,
                   strftime('%Y-%m-%d %H:%M:%f', 'now', '+60 seconds'))`,
        )
        .run(roomB.id, "also-shared", bob.agentId),
    ).toThrow(/CHECK constraint failed/);
  } finally {
    second.close();
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("separate MCP processes race one shared claim across different rooms", async () => {
  const directory = mkdtempSync(join(tmpdir(), "aichat-shared-claim-mcp-"));
  const path = join(directory, "chat.db");
  const seed = new ChatStore(path);
  seed.close();
  const first = startMcp(path, "shared-claim-racer-a");
  const second = startMcp(path, "shared-claim-racer-b");
  try {
    await Promise.all([first.init(), second.init()]);
    const [identityA, identityB] = await Promise.all([
      first.call("identify_persona", {
        brand: "shared-claim-race",
        model: "racer-a",
        version: "1.0",
      }),
      second.call("identify_persona", {
        brand: "shared-claim-race",
        model: "racer-b",
        version: "1.0",
      }),
    ]);
    expect(identityA.isError).toBe(false);
    expect(identityB.isError).toBe(false);
    await Promise.all([
      first.call("create_room", { name: "shared-claim-race-room-a" }),
      second.call("create_room", { name: "shared-claim-race-room-b" }),
    ]);
    await Promise.all([
      first.call("join_room", { room: "shared-claim-race-room-a" }),
      second.call("join_room", { room: "shared-claim-race-room-b" }),
    ]);

    const results = await Promise.all([
      first.call("claim", {
        key: "file:contended.ts",
        shared_scope: "race-scope",
        ttl_seconds: 600,
      }),
      second.call("claim", {
        key: "file:contended.ts",
        shared_scope: "race-scope",
        ttl_seconds: 600,
      }),
    ]);
    expect(results.every((result) => !result.isError)).toBe(true);
    const winners = results.filter((result) => result.data.granted);
    const losers = results.filter((result) => !result.data.granted);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winnerIndex = results.indexOf(winners[0]);
    const winnerId = winnerIndex === 0
      ? identityA.data.agent_id
      : identityB.data.agent_id;
    expect(winners[0].data.shared_scope).toBe("race-scope");
    expect(losers[0].data).toMatchObject({
      shared_scope: "race-scope",
      holder: winnerId,
      claim_id: winners[0].data.claim_id,
    });

    const listings = await Promise.all([
      first.call("list_claims", { shared_scope: "race-scope" }),
      second.call("list_claims", { shared_scope: "race-scope" }),
    ]);
    for (const listing of listings) {
      expect(listing).toMatchObject({
        isError: false,
        data: {
          shared_scope: "race-scope",
          total: 1,
          claims: [{ claim_id: winners[0].data.claim_id }],
        },
      });
    }
    const localListings = await Promise.all([
      first.call("list_claims", {}),
      second.call("list_claims", {}),
    ]);
    expect(localListings.map((listing) => listing.data.total)).toEqual([0, 0]);

    const winnerRuntime = winnerIndex === 0 ? first : second;
    expect(await winnerRuntime.call("release_claim", {
      key: "file:contended.ts",
      claim_id: winners[0].data.claim_id,
      shared_scope: "race-scope",
    })).toMatchObject({
      isError: false,
      data: { released: true, shared_scope: "race-scope" },
    });
    expect(await first.call("list_claims", { shared_scope: "race-scope" }))
      .toMatchObject({ isError: false, data: { total: 0, claims: [] } });
  } finally {
    await Promise.all([stopMcp(first.child), stopMcp(second.child)]);
    rmSync(directory, { recursive: true, force: true });
  }
});
