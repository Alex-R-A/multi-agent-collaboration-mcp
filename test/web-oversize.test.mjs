// Oversized posts get a readable 413 even when many arrive at once (the
// viewer used to answer while the client was still writing, so a busy client
// could see EPIPE instead), and a body past the discard cap drops only that
// connection.
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ChatStore } from "../dist/db.js";

test("concurrent oversized posts each get a readable 413; an endless body is cut off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-oversize-"));
  const db = join(dir, "chat.db");
  new ChatStore(db).close();
  process.env.AGENT_CHAT_DB = db;
  // viewer.mjs reads AGENT_CHAT_DB when first loaded; this file has its own
  // module cache, so the path set above is the one it sees.
  const { startViewer } = await import("../web/viewer.mjs");
  const { server, port } = await startViewer({ port: 0 });
  const base = `http://127.0.0.1:${port}`;
  try {
    // Deterministic form of the race: send an over-cap first part, pause, then
    // send the rest. The 413 must arrive only after the whole body was sent,
    // and the late write must not fail (the old viewer answered and closed
    // mid-body, so the second write hit EPIPE or ECONNRESET).
    const paused = await new Promise((resolve) => {
      const events = [];
      const req = request({ host: "127.0.0.1", port, path: "/api/post", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": 2 * 800_000 } });
      req.on("response", (res) => {
        events.push(`response ${res.statusCode}`);
        res.resume();
        res.on("end", () => resolve(events));
      });
      req.on("error", (e) => {
        events.push(`error ${e.code}`);
        resolve(events);
      });
      req.write(Buffer.alloc(800_000, 97));
      setTimeout(() => {
        req.end(Buffer.alloc(800_000, 97), () => events.push("sent all"));
      }, 300);
    });
    expect(paused).toEqual(["sent all", "response 413"]);

    const big = JSON.stringify({ room: 1, agent_id: "human-x-1", body: "a".repeat(800_000) });
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        fetch(`${base}/api/post`, { method: "POST", headers: { "Content-Type": "application/json" }, body: big })
          .then(async (r) => ({ status: r.status, error: (await r.json()).error }))
          .catch((e) => ({ status: "failed", error: String(e.cause?.code ?? e) })),
      ),
    );
    expect(results.filter((r) => r.status !== 413)).toEqual([]);
    expect(results.every((r) => /too large/.test(r.error))).toBe(true);

    // Past the 16 MB discard cap the connection is dropped, not drained.
    const cutOff = await new Promise((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/post", method: "POST", headers: { "Content-Type": "application/json" } });
      req.on("response", (res) => resolve(`response ${res.statusCode}`));
      req.on("error", (e) => resolve(`error ${e.code}`));
      const chunk = Buffer.alloc(1024 * 1024, 97);
      let sent = 0;
      const pump = () => {
        while (sent < 40) {
          sent++;
          if (!req.write(chunk)) return req.once("drain", pump);
        }
        req.end();
      };
      pump();
    });
    expect(cutOff).toMatch(/^error /);
    expect((await fetch(`${base}/api/rooms`)).status).toBe(200);
  } finally {
    await new Promise((r) => server.close(r));
    delete process.env.AGENT_CHAT_DB;
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
