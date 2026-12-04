import { spawn } from "node:child_process";
import { once } from "node:events";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { BoundedLineTransform } from "../dist/bounded-lines.js";

import { describe, expect, it, vi } from "vitest";

const boundMessage =
  "MCP stdio line content exceeds the configured 8-byte limit (LF delimiter excluded)";

describe("BoundedLineTransform", () => {
  it("emits one frame per LF-delimited line", async () => {
    const input = new BoundedLineTransform(32);
    const frames = [];
    input.on("data", (chunk) => frames.push(chunk.toString("utf8")));

    input.write('{"jsonrpc":"2.0",');
    input.write('"id":1}\n{}\npartial');
    input.end();

    await once(input, "end");
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBe('{"jsonrpc":"2.0","id":1}\n');
    expect(frames[1]).toBe("{}\n");
  });

  it("counts limit in bytes and allows an exact boundary", async () => {
    const input = new BoundedLineTransform(8);
    const frames = [];
    input.on("data", (chunk) => frames.push(chunk.toString("utf8")));

    input.end("12345678\n");
    await once(input, "end");

    expect(frames).toHaveLength(1);
    expect(frames[0]).toBe("12345678\n");
  });

  it("rejects a line that exceeds the bound across chunks", async () => {
    const input = new BoundedLineTransform(8);
    const failed = once(input, "error");

    input.write("1234");
    input.write("5678");
    input.end("9");

    const [error] = await failed;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "MCP stdio line content exceeds the configured 8-byte limit (LF delimiter excluded)",
    );
  });

  it("emits earlier complete frames before a later oversized frame errors", async () => {
    const input = new BoundedLineTransform(8);
    const frames = [];
    input.on("data", (chunk) => frames.push(chunk.toString("utf8")));
    const failed = once(input, "error");

    input.end("ok\n123456789");

    const [error] = await failed;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(boundMessage);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toBe("ok\n");
  });

  it("supports multibyte UTF-8 payloads in byte accounting", async () => {
    const input = new BoundedLineTransform(4);
    const frames = [];
    input.on("data", (chunk) => frames.push(chunk.toString("utf8")));
    input.write("あb\n");
    input.write("あ\n");
    input.end();

    await once(input, "end");
    expect(frames).toHaveLength(2);
    expect(frames[0]).toBe("あb\n");
    expect(frames[1]).toBe("あ\n");
  });

  it("rejects a multibyte frame that exceeds the byte limit", async () => {
    const input = new BoundedLineTransform(4);
    const failed = once(input, "error");

    input.end("ああ\n");

    const [error] = await failed;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(
      "MCP stdio line content exceeds the configured 4-byte limit (LF delimiter excluded)",
    );
  });

  it("does not emit a partial frame without a terminating newline", async () => {
    const input = new BoundedLineTransform(128);
    const frames = [];
    input.on("data", (chunk) => frames.push(chunk.toString("utf8")));

    input.end("partial-without-newline");
    await once(input, "end");
    expect(frames).toHaveLength(0);
  });
});

function startProbe(args = []) {
  const child = spawn(process.execPath, [
    "--max-old-space-size=32",
    fileURLToPath(new URL("../scripts/connection-probe.mjs", import.meta.url)),
    ...args,
  ], { stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "close");
  const lines = readline.createInterface({ input: child.stdout });
  const replies = [];
  let diagnostics = "";
  lines.on("line", (line) => replies.push(JSON.parse(line)));
  child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-2000); });
  child.stdin.on("error", () => {});
  const timer = setTimeout(() => child.kill("SIGKILL"), 4000);
  return {
    child, exited, replies, diagnostics: () => diagnostics,
    send(message) { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); },
    async close() {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      lines.close();
    },
  };
}

it("the connection probe caps metadata and keeps its marker separate from client keys", async () => {
  const probe = startProbe(["--example-key=fixture-value"]);
  try {
    probe.send({
      id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", clientInfo: { name: "test", version: "1" }, capabilities: {} },
    });
    await vi.waitFor(() => expect(probe.replies.find((reply) => reply.id === 1)?.result).toBeDefined(), { timeout: 2500 });
    probe.send({ method: "notifications/initialized" });
    const meta = Object.fromEntries([
      ["constructor", "a literal key"],
      ["prototype", "another literal key"],
      ["_truncated_keys", "client value"],
      ["__proto__", { nested: "top-level sentinel" }],
      [
        "nested",
        Object.fromEntries([["__proto__", "nested sentinel"]]),
      ],
      ...Array.from({ length: 120 }, (_, i) => [`key_${i}`, i]),
    ]);
    probe.send({ id: 2, method: "tools/call", params: { name: "connection_login", arguments: {}, _meta: meta } });
    let payload;
    await vi.waitFor(() => {
      payload = probe.replies.find((reply) => reply.id === 2)?.result?.content?.[0]?.text;
      expect(payload).toBeDefined();
    }, { timeout: 2500 });
    expect(payload).not.toContain("fixture-value");
    const result = JSON.parse(payload);
    expect(result.process).not.toHaveProperty("argv");
    const observed = result.mcp.request.metadata;
    expect(observed.constructor).toBe("a literal key");
    expect(observed.prototype).toBe("another literal key");
    expect(Object.hasOwn(observed, "__proto__")).toBe(true);
    expect(observed.__proto__).toEqual({ nested: "top-level sentinel" });
    expect(Object.hasOwn(observed.nested, "__proto__")).toBe(true);
    expect(observed.nested.__proto__).toBe("nested sentinel");
    expect(observed._truncated_keys).toBe("client value");
    expect(observed._truncated_keys_).toBe(true);
    expect(Object.keys(observed)).toHaveLength(101);
    expect(observed).not.toHaveProperty("key_119");
    probe.child.stdin.end();
    expect(await probe.exited).toEqual([0, null]);
  } finally {
    await probe.close();
  }
});

it("the connection probe closes an over-limit partial frame before stdin ends", async () => {
  const probe = startProbe();
  try {
    const fragment = Buffer.alloc(16 * 1024, 0x20);
    for (let i = 0; i < 17; i++) probe.child.stdin.write(fragment);
    expect(await probe.exited).toEqual([1, null]);
    expect(probe.diagnostics()).toContain("262144-byte limit");
    expect(probe.replies).toEqual([]);
  } finally {
    await probe.close();
  }
});
