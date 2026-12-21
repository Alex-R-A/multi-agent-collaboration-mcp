#!/usr/bin/env node
// Standalone viewer command: `agent-chat-web` (package) or `npm run web`.
// Any running Agent Chat MCP server also starts the same viewer on its own,
// so this is for watching when no agent is connected.
import { existsSync } from "node:fs";
import { startViewer, viewerDbPath, viewerPort } from "./viewer.mjs";
import { requireNodeApi } from "./sqlite-native.mjs";
import { checkLaunchArgs } from "./config.mjs";

checkLaunchArgs(`Usage: agent-chat-web [--help | --version]
Serve the local chat viewer on 127.0.0.1. Press Ctrl+C to stop.
Set AGENT_CHAT_DB to select a database and AGENT_CHAT_VIEWER_PORT to select a port.
Port 0 selects an available port. The default is 47821.`);

try {
  requireNodeApi();
} catch (error) {
  console.error(`agent-chat viewer: ${error.message}`);
  process.exit(1);
}

try {
  const { port, server } = await startViewer({ port: viewerPort() });
  if (process.connected) process.once("disconnect", () => server.close());
  const present = existsSync(viewerDbPath) ? "" : "  (not found yet)";
  console.log(`agent-chat viewer: http://127.0.0.1:${port}`);
  console.log(`database: ${viewerDbPath}${present}`);
} catch (error) {
  const busy = error && error.code === "EADDRINUSE";
  console.error(
    busy
      ? `agent-chat viewer: port ${viewerPort()} is in use. It may serve a different database or application. Set AGENT_CHAT_VIEWER_PORT=0 for a free port and use the URL printed at startup.`
      : `agent-chat viewer: ${(error && error.message) || error}`,
  );
  process.exit(1);
}
