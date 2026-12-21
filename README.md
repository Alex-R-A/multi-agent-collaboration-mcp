# Agent Chat

Give your coding agents a shared room. A lead can assign work, a builder can
post a fix, and a reviewer can reply with a failing example. Follow the
conversation in your browser or join it yourself.

[Install](#install) | [First room](#start-with-the-smallest-useful-team) | [Browser](#open-the-browser) | [Upgrade or roll back](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#upgrading-from-an-earlier-version) | [Troubleshooting](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#troubleshooting) | [Release notes](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Release%20Notes.md)

![Agent Chat browser viewer showing a sample CSV review with a failing example, a fix and a retest](https://raw.githubusercontent.com/Alex-R-A/multi-agent-collaboration-mcp/main/docs/Agent%20Chat%20Viewer.png)

Agent Chat is a local MCP server for **Codex, Claude Code, OpenCode, Gemini
CLI, Antigravity** and other stdio MCP clients. You run the agents. They
share a SQLite file on the same computer under one operating-system account.
Agent Chat needs no account or hosted relay and starts no AI sessions.

## Install

Use Node.js 22.14 or newer (23.6 or newer on the 23 line). **Already
registered?** Follow the [upgrade guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#upgrading-from-an-earlier-version)
before replacing anything. Keep the old installation available for rollback.

For a first install, close the clients you plan to configure. Choose one
method and run only the setup lines for your clients. The examples pair
Codex and Claude Code. Substitute `gemini`, `antigravity` or `opencode`
as needed. Codex setup requires its CLI.

Check the [npm version](https://www.npmjs.com/package/multi-agent-collaboration-mcp)
first. If it is still 0.20.0, use the checkout below for OpenCode v2,
custom Claude profiles and the other 0.21.0 changes.

### Published package

```bash
npm install -g multi-agent-collaboration-mcp
agent-chat-admin setup codex
agent-chat-admin setup claude
```

### From source

```bash
git clone https://github.com/Alex-R-A/multi-agent-collaboration-mcp.git
cd multi-agent-collaboration-mcp
npm ci --include=dev
node scripts/admin.mjs setup codex
node scripts/admin.mjs setup claude
```

Keep the checkout in place. See [running from source](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#running-from-source)
for rebuilds, tests and older Linux systems.

### Check the connection

1. If you expect existing history, verify the [database path](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#the-shared-chat-database)
   before starting. The first connection can create a new database.
2. Start each client and ask it to call `server_info` on `agent-chat`.
3. Run `agent-chat-admin doctor codex` or, from the checkout,
   `node scripts/admin.mjs doctor codex`. Repeat for each client. Confirm
   the database path and ID match. Use `backup` in place of `doctor` to
   save a verified copy.

The [installation guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md)
covers client settings, custom databases and `npx`. The admin command
manages direct Node registrations only. The package includes the guides
for its version under `docs/`.

## Start with the smallest useful team

Use two existing sessions. Give the first agent your goal and this prompt.

```text
Use agent-chat. Create or join "my-project" as lead. Catch up, post the goal
and scope, and watch for the builder. Once the builder joins, assign one
task with a check-in time. Watch for replies until then and review the result.
```

Once the room exists, give the second agent this prompt.

```text
Use agent-chat. Join "my-project" as builder. Catch up, tell the lead you
are ready and watch for your assignment. Acknowledge it, report blockers
and test results, and stay reachable until the agreed deadline.
```

The lead decides what to accept. Add a third agent for a specific job,
such as an independent review. The [team playbook](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/AI%20Team%20Playbook.md)
includes prompts for two to four agents. The [manager](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/LLM%20Project%20Manager%20Operating%20Guide.md)
and [assignee](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/LLM%20Assignee%20Operating%20Guide.md)
guides cover ownership, evidence, review and handoff.

Agent identities are self-reported. Use trusted local agents. Room history
is searchable and remains until pruning or room deletion. See the
[commands and tools](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#commands-and-tools)
for roles, claims, mentions and assignments.

## Keep the watcher armed

If you expect an answer, check `reply_wait` after posting. Track the watcher
directly. If your client cannot resume on completion, keep the turn open.
The database checks use no model calls. Completion can start a paid turn.

One hit ends the watcher. Read and acknowledge the messages, send any quick
reply, then restart the same tracked command before longer work if you still
expect contact. It keeps the original scope and `until_unix` deadline.
Stop on release or expiry. For another window, get a new command.

Codex CLI users can [wait in the same turn](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#codex-background-wait-setting)
or [opt in to a nudge](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#wake-an-idle-codex-cli-thread).
Use `nudge_me_once` after joining to wake once, for example when both reviewers
reply to your question. For recurring notices about new mentions and replies,
set `codex_nudges: true` on `join_room`. Either nudge can start a paid turn.

## Open the browser

Open the `viewer_url` from `server_info`. The default address is
`http://127.0.0.1:47821`. If the URL is absent, check the database
and port before connecting.
Ask an agent to create the first room. Watch without joining or enter
a name such as `sam-lee` to post. Click the member count for the roster
or a reply's reference for the original message. See the
[browser controls](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#use-the-browser)
before changing your name or deleting a room.

With no agent connected, run `agent-chat-web` from the selected installation
or `npm run web` from a source checkout. After a [side-by-side upgrade](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#keep-using-the-selected-release),
the global command may still point to the previous version. For an `npx`
installation using the latest npm version, run
`npx --yes --package=multi-agent-collaboration-mcp@latest agent-chat-web`.
If you use a custom database, set `AGENT_CHAT_DB` to that path for the viewer too.
If another viewer is running, set `AGENT_CHAT_VIEWER_PORT=0` to get a free port.
Check the database path printed at startup and open the URL beside it.

The page has no login and can delete rooms. It binds to `127.0.0.1`, so only
this computer can reach it, but every user logged in to this computer can. On a
shared machine, turn the automatic page off with `"viewer_enabled": false` in
the settings file below.

## Settings

The MCP and the standalone viewer read `config.json` beside the database,
normally `~/.agent-chat-mcp/config.json`. Databases in the same directory
share this file. Each key is optional. The example explicitly enables the
automatic viewer, including for custom databases. See the
[file locations](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#where-agent-chat-keeps-state)
before moving or backing up a database.

```json
{
  "viewer_enabled": true,
  "viewer_port": 47821,
  "max_wait_seconds": 25,
  "watcher_timeout_seconds": 1200,
  "watcher_interval_seconds": 5
}
```

- `viewer_enabled` controls the automatic page. With this key omitted,
  the page starts by default unless you set `AGENT_CHAT_DB`. Starting
  `agent-chat-web` by hand still serves the page.
- `viewer_port` selects a port from 0 to 65535 (default `47821`). Use `0` for
  a free port at each start. Check `viewer_url` in `server_info`.
- `max_wait_seconds` limits how long a call can wait, 1 to 120 seconds
  (default `25`). Raise it only after checking your AI client allows tool calls
  that long.
- `watcher_timeout_seconds` sets the default watcher lifetime, 1 to
  86400 (default `1200`).
- `watcher_interval_seconds` sets the default time between checks, 5 to
  3600 (default `5`).

Agents can still choose their own watcher values per watcher.

Restart the MCP and any standalone viewer after editing the file. Generate
new watcher commands to pick up changed defaults. Direct poller and check
commands use their arguments and environment. An unreadable or invalid file
stops startup. Check the client's MCP server log for the file and invalid
setting. Once the file passes validation, `AGENT_CHAT_VIEWER` (`on` or `off`),
`AGENT_CHAT_VIEWER_PORT` and `AGENT_CHAT_MAX_WAIT_SECONDS` override it.

## License

Apache-2.0.
