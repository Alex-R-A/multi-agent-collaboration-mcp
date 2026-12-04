#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BoundedLineTransform } from "../dist/bounded-lines.js";

const connectionId = randomUUID();
const probeStartedAt = new Date().toISOString();
let nickname = null;
let loginCalls = 0;

const SENSITIVE_KEY =
  /authorization|cookie|credential|password|secret|session|token|api[-_]?key/i;
const MAX_STRING_CHARS = 2_000;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 100;
const MAX_DEPTH = 6;
// The probe only reports small diagnostics. Bound the complete JSON frame
// before parsing or enumerating an arbitrarily wide metadata object.
const MAX_PROBE_FRAME_BYTES = 256 * 1024;
const RAW_REQUEST_META = Symbol("raw request metadata");

// The SDK validates incoming messages with Zod before invoking a tool. Zod
// omits __proto__ keys, which makes a wire-diagnostic probe incomplete. Keep
// SDK validation for the message itself and attach the bounded raw metadata through a
// non-enumerable symbol that cannot affect protocol fields.
class ProbeStdioServerTransport {
  constructor(input, output) {
    this.input = input;
    this.output = output;
    this.started = false;
    this.onData = (chunk) => {
      try {
        const line = chunk.toString("utf8").replace(/\r?\n$/, "");
        const raw = JSON.parse(line);
        const message = JSONRPCMessageSchema.parse(raw);
        const rawMeta = raw?.params?._meta;
        const validatedMeta = message?.params?._meta;
        if (
          rawMeta !== null &&
          typeof rawMeta === "object" &&
          validatedMeta !== null &&
          typeof validatedMeta === "object"
        ) {
          Object.defineProperty(validatedMeta, RAW_REQUEST_META, {
            value: rawMeta,
          });
        }
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error);
      }
    };
    this.onError = (error) => this.onerror?.(error);
  }

  async start() {
    if (this.started) throw new Error("connection probe transport already started");
    this.started = true;
    this.input.on("data", this.onData);
    this.input.on("error", this.onError);
  }

  async close() {
    this.input.off("data", this.onData);
    this.input.off("error", this.onError);
    if (this.input.listenerCount("data") === 0) this.input.pause();
    this.onclose?.();
  }

  send(message) {
    return new Promise((resolve) => {
      if (this.output.write(`${JSON.stringify(message)}\n`)) resolve();
      else this.output.once("drain", resolve);
    });
  }
}

function fingerprint(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function sanitize(value, depth = 0) {
  if (value === null || value === undefined) return value ?? null;
  if (depth >= MAX_DEPTH) return "[depth limit]";
  if (typeof value === "string") {
    return value.length <= MAX_STRING_CHARS
      ? value
      : `${value.slice(0, MAX_STRING_CHARS)}...[truncated ${value.length - MAX_STRING_CHARS} chars]`;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof URL) {
    const safe = new URL(value);
    if (safe.username) safe.username = "[redacted]";
    if (safe.password) safe.password = "[redacted]";
    for (const key of safe.searchParams.keys()) {
      if (SENSITIVE_KEY.test(key)) safe.searchParams.set(key, "[redacted]");
    }
    return safe.toString();
  }
  if (Array.isArray(value)) {
    const entries = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((entry) => sanitize(entry, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      entries.push(`[truncated ${value.length - MAX_ARRAY_ITEMS} items]`);
    }
    return entries;
  }
  if (typeof value === "object") {
    const safe = Object.create(null);
    let count = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (count++ === MAX_OBJECT_KEYS) {
        let marker = "_truncated_keys";
        while (Object.hasOwn(safe, marker)) marker += "_";
        safe[marker] = true;
        break;
      }
      const entry = value[key];
      safe[key] = SENSITIVE_KEY.test(key)
        ? {
            redacted: true,
            sha256: fingerprint(
              typeof entry === "string" ? entry : JSON.stringify(entry),
            ),
          }
        : sanitize(entry, depth + 1);
    }
    return safe;
  }
  return String(value);
}

function safeAuthInfo(authInfo) {
  if (!authInfo) return null;
  return {
    client_id: authInfo.clientId,
    scopes: sanitize(authInfo.scopes),
    expires_at: authInfo.expiresAt ?? null,
    resource: sanitize(authInfo.resource),
    token: {
      redacted: true,
      sha256: fingerprint(authInfo.token),
    },
    extra: sanitize(authInfo.extra),
  };
}

const server = new McpServer(
  {
    name: "agent-chat-connection-probe",
    version: "0.1.0",
  },
  {
    instructions:
      "Call connection_login. Repeated calls through one MCP connection return " +
      "the same connection_id and nickname. Separately launched MCP processes " +
      "return different values.",
  },
);

server.registerTool(
  "connection_login",
  {
    title: "Inspect MCP connection identity",
    description:
      "Assign and report this MCP server process's connection identity. The " +
      "first call assigns it; later calls reuse it.",
    inputSchema: z.object({}).strict(),
  },
  async (_args, extra) => {
    const assignedNow = nickname === null;
    if (assignedNow) nickname = `connection-${connectionId}`;
    loginCalls += 1;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              connection_id: connectionId,
              nickname,
              assigned_now: assignedNow,
              login_calls: loginCalls,
              observed_at: new Date().toISOString(),
              process: {
                pid: process.pid,
                parent_pid: process.ppid,
                probe_started_at: probeStartedAt,
                working_directory: process.cwd(),
                executable: process.execPath,
                title: process.title,
                node_version: process.version,
                platform: process.platform,
                architecture: process.arch,
                hostname: hostname(),
                uid: process.getuid?.() ?? null,
                gid: process.getgid?.() ?? null,
                stdin_is_tty: process.stdin.isTTY === true,
                stdout_is_tty: process.stdout.isTTY === true,
              },
              mcp: {
                transport: "stdio",
                transport_session_id:
                  extra.sessionId === undefined
                    ? null
                    : {
                        redacted: true,
                        sha256: fingerprint(extra.sessionId),
                      },
                client_reported_info: sanitize(
                  server.server.getClientVersion(),
                ),
                client_reported_capabilities: sanitize(
                  server.server.getClientCapabilities(),
                ),
                request: {
                  jsonrpc_request_id: extra.requestId,
                  task_id: extra.taskId ?? null,
                  task_requested_ttl: extra.taskRequestedTtl ?? null,
                  metadata: sanitize(
                    extra._meta?.[RAW_REQUEST_META] ?? extra._meta,
                  ),
                  http:
                    extra.requestInfo === undefined
                      ? null
                      : {
                          url: sanitize(extra.requestInfo.url),
                          headers: sanitize(extra.requestInfo.headers),
                        },
                  auth: safeAuthInfo(extra.authInfo),
                },
                field_sources: {
                  connection_id:
                    "Generated by this probe process; not supplied by MCP.",
                  client_reported_info:
                    "initialize.params.clientInfo supplied by the MCP client.",
                  client_reported_capabilities:
                    "initialize.params.capabilities supplied by the MCP client.",
                  transport_session_id:
                    "RequestHandlerExtra.sessionId when the transport supplies one.",
                },
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

let shutdownPromise;
const input = new BoundedLineTransform(MAX_PROBE_FRAME_BYTES);
function shutdown(exitCode) {
  if (shutdownPromise) return shutdownPromise;
  process.exitCode = exitCode;
  process.stdin.unpipe(input);
  process.stdin.destroy();
  input.destroy();
  shutdownPromise = server.close().catch(() => undefined);
  return shutdownPromise;
}

input.once("error", (error) => {
  process.stderr.write(`connection probe failed: ${error.message}\n`);
  void shutdown(1);
});
input.once("end", () => void shutdown(0));
process.stdin.once("error", (error) => input.destroy(error));
process.stdout.once("error", () => void shutdown(1));
process.stderr.once("error", () => void shutdown(1));
process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));

try {
  await server.connect(new ProbeStdioServerTransport(input, process.stdout));
  process.stdin.pipe(input);
  process.stderr.write(
    `connection probe ready (connection_id: ${connectionId}, pid: ${process.pid})\n`,
  );
} catch (error) {
  process.stderr.write(
    `connection probe failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
