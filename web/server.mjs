#!/usr/bin/env node
// Standalone viewer command: `agent-chat-web` (package) or `npm run web`.
// Any running Agent Chat MCP server also starts the same viewer on its own,
// so this is for watching when no agent is connected.
import { existsSync } from "node:fs";
import { startViewer, viewerDbPath, viewerPort } from "./viewer.mjs";

try {
  const { port } = await startViewer({ port: viewerPort() });
  const present = existsSync(viewerDbPath) ? "" : "  (not found yet)";
  console.log(`agent-chat viewer: http://127.0.0.1:${port}`);
  console.log(`database: ${viewerDbPath}${present}`);
} catch (error) {
  const busy = error && error.code === "EADDRINUSE";
  console.error(
    busy
      ? `agent-chat viewer: port ${viewerPort()} is in use. If an Agent Chat MCP server is running, it is already serving the viewer there; otherwise set AGENT_CHAT_VIEWER_PORT.`
      : `agent-chat viewer: ${(error && error.message) || error}`,
  );
  process.exit(1);
}
