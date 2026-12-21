#!/usr/bin/env bash
# Add missing registrations without rebuilding or replacing an existing server.
set -uo pipefail

if (( $# )); then
  usage="Usage: npm run mcp:refresh
Add missing Codex, Claude Code and Antigravity registrations for the existing build.
Use agent-chat-admin setup CLIENT to configure just one client."
  if [[ $# == 1 && ( $1 == --help || $1 == -h ) ]]; then
    echo "$usage"
    exit 0
  fi
  echo "$usage" >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_PATH="$ROOT_DIR/dist/index.js"
MCP_NAME="${AGENT_CHAT_MCP_NAME:-agent-chat}"
NODE_BIN="${AGENT_CHAT_NODE_BIN:-${npm_node_execpath:-}}"
FORCE_REREGISTER="${AGENT_CHAT_FORCE_REREGISTER:-0}"

if [[ -z "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node || true)"
fi

if [[ -z "$MCP_NAME" ]]; then
  echo "refresh-mcp: AGENT_CHAT_MCP_NAME cannot be empty" >&2
  exit 2
fi
if [[ ! "$MCP_NAME" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,199}$ ]]; then
  echo "refresh-mcp: AGENT_CHAT_MCP_NAME must use 1-200 ASCII letters, digits, underscores, dots, or hyphens and cannot start with a hyphen or dot" >&2
  exit 2
fi
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "refresh-mcp: Node.js was not found; install Node 22.14+ or set AGENT_CHAT_NODE_BIN" >&2
  exit 2
fi
if [[ "$FORCE_REREGISTER" != "0" ]]; then
  echo "refresh-mcp: force removal is disabled. Use agent-chat-admin upgrade CLIENT instead." >&2
  exit 2
fi
if [[ ! -f "$SERVER_PATH" ]]; then
  echo "refresh-mcp: $SERVER_PATH not found; run 'npm run build' first" >&2
  exit 2
fi

supported="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0]) >= 22 && Number(process.versions.napi) >= 10' 2>/dev/null || true)"
if [[ "$supported" != "true" ]]; then
  echo "refresh-mcp: Node 22.14+ with Node-API 10 required (found: $("$NODE_BIN" --version 2>/dev/null || echo unknown))" >&2
  exit 2
fi

refreshed=0
failed=0
skipped=0

add_registration() {
  local label=$1
  shift
  echo "[$label] adding '$MCP_NAME' -> $NODE_BIN $SERVER_PATH"
  if "$@"; then
    refreshed=$((refreshed + 1))
  else
    echo "[$label] failed to add '$MCP_NAME'" >&2
    failed=$((failed + 1))
  fi
}

# Both supported CLIs print one command and one args line for stdio servers.
# Parse those fields and require exact values: a substring check accepts stale
# targets such as dist/index.js.old or an unrelated extra argument that merely
# mentions this checkout. Unknown future output formats fail closed.
registration_targets_checkout() {
  local registration=$1
  local line
  local registered_command=""
  local registered_args=""
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      command:\ *) registered_command="${line#command: }" ;;
      Command:\ *) registered_command="${line#Command: }" ;;
      args:\ *) registered_args="${line#args: }" ;;
      Args:\ *) registered_args="${line#Args: }" ;;
    esac
  done <<< "$registration"
  [[ "$registered_command" == "$NODE_BIN" && "$registered_args" == "$SERVER_PATH" ]]
}

# A failed lookup is not proof that a registration is absent. Only the exact
# missing-name result shared by the installed clients permits a non-destructive
# add; every other failure leaves existing user configuration untouched.
lookup_registration() {
  local label=$1
  shift
  registration_output="$("$@" 2>&1)"
  registration_status=$?
  if [[ "$registration_status" -eq 0 ]]; then
    registration_state="present"
  elif [[ "$label" == "Codex" && "$registration_status" -eq 1 &&
          "$registration_output" == *"No MCP server named '$MCP_NAME' found."* ]]; then
    registration_state="absent"
  elif [[ "$label" == "Claude" && "$registration_status" -eq 1 &&
          "$registration_output" == *"No MCP server named \"$MCP_NAME\"."* ]]; then
    registration_state="absent"
  else
    registration_state="error"
  fi
}

if command -v codex >/dev/null 2>&1; then
  lookup_registration "Codex" codex mcp get "$MCP_NAME"
  if [[ "$registration_state" == "present" ]] &&
     registration_targets_checkout "$registration_output"; then
    echo "[Codex] existing '$MCP_NAME' registration already targets this checkout"
    refreshed=$((refreshed + 1))
  elif [[ "$registration_state" == "present" ]]; then
    echo "[Codex] existing '$MCP_NAME' registration does not point at $SERVER_PATH; left unchanged. Use agent-chat-admin upgrade codex for a local installation." >&2
    failed=$((failed + 1))
  elif [[ "$registration_state" == "absent" ]]; then
    add_registration "Codex" \
      codex mcp add "$MCP_NAME" -- "$NODE_BIN" "$SERVER_PATH"
  else
    echo "[Codex] failed to inspect '$MCP_NAME' (exit $registration_status); left unchanged" >&2
    failed=$((failed + 1))
  fi
else
  echo "[Codex] skipped: 'codex' is not installed" >&2
  skipped=$((skipped + 1))
fi

# Antigravity (agy) has no MCP-management CLI. It discovers global servers in
# ~/.gemini/config/mcp_config.json, which is separate from Gemini CLI's user
# settings. Update that JSON atomically and preserve every unrelated field and
# server. AGENT_CHAT_AGY_CONFIG provides an isolated path for tests.
if command -v agy >/dev/null 2>&1; then
  if [[ -n "${AGENT_CHAT_AGY_CONFIG:-}" ]]; then
    AGY_CONFIG="$AGENT_CHAT_AGY_CONFIG"
  elif [[ -n "${HOME:-}" ]]; then
    AGY_CONFIG="$HOME/.gemini/config/mcp_config.json"
  else
    AGY_CONFIG=""
  fi
  if [[ -z "$AGY_CONFIG" ]]; then
    echo "[Antigravity/agy] failed: HOME is unset; set AGENT_CHAT_AGY_CONFIG" >&2
    failed=$((failed + 1))
  elif [[ "$AGY_CONFIG" != /* ]]; then
    echo "[Antigravity/agy] failed: config path must be absolute: $AGY_CONFIG" >&2
    failed=$((failed + 1))
  else
    echo "[Antigravity/agy] refreshing '$MCP_NAME' in $AGY_CONFIG"
    if "$NODE_BIN" "$ROOT_DIR/scripts/update-antigravity-config.mjs" \
      "$AGY_CONFIG" "$MCP_NAME" "$NODE_BIN" "$SERVER_PATH"
    then
      refreshed=$((refreshed + 1))
    else
      echo "[Antigravity/agy] failed to refresh '$MCP_NAME'" >&2
      failed=$((failed + 1))
    fi
  fi
else
  echo "[Antigravity/agy] skipped: 'agy' is not installed" >&2
  skipped=$((skipped + 1))
fi

if command -v claude >/dev/null 2>&1; then
  lookup_registration "Claude" claude mcp get "$MCP_NAME"
  if [[ "$registration_state" == "present" ]] &&
     registration_targets_checkout "$registration_output"; then
    echo "[Claude] existing '$MCP_NAME' registration already targets this checkout"
    refreshed=$((refreshed + 1))
  elif [[ "$registration_state" == "present" ]]; then
    echo "[Claude] existing '$MCP_NAME' registration does not point at $SERVER_PATH; left unchanged. Use agent-chat-admin upgrade claude for a local installation." >&2
    failed=$((failed + 1))
  elif [[ "$registration_state" == "absent" ]]; then
    add_registration "Claude" \
      claude mcp add --scope user --transport stdio \
        "$MCP_NAME" -- "$NODE_BIN" "$SERVER_PATH"
  else
    echo "[Claude] failed to inspect '$MCP_NAME' (exit $registration_status); left unchanged" >&2
    failed=$((failed + 1))
  fi
else
  echo "[Claude] skipped: 'claude' is not installed" >&2
  skipped=$((skipped + 1))
fi

echo
echo "MCP refresh complete: $refreshed refreshed, $skipped skipped, $failed failed."
echo "Restart or reconnect already-running CLI sessions so they spawn the new server build."

if [[ "$failed" -gt 0 ]]; then
  exit 1
fi
if [[ "$refreshed" -eq 0 ]]; then
  exit 2
fi
