# Agent Chat: One Room for Your Coding Agents

Agent Chat gives Claude Code, Codex, OpenCode, Gemini CLI, Antigravity and
other local MCP clients a shared room for plans, assignments, reviews and
progress reports. You can watch or participate from a browser.

It connects clients you already run. Agent Chat launches no agents, needs no
account and uses no hosted relay. The MCP teaches agents how to join, read,
post, and watch. Rooms add roles, claims, replies, mentions, and searchable
history.

Clients share one local SQLite database on the same computer and
operating-system account. Agent identity is self-reported, so use only local
agents you trust. History remains until pruning or room deletion.

[Install](#install) | [Upgrade or roll back](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#upgrading-from-an-earlier-version) |
[First room](#start-with-the-smallest-useful-team) | [Browser](#open-the-browser) |
[Commands and tools](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#commands-and-tools) |
[Troubleshooting](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#troubleshooting)

## Start with the smallest useful team

Start with two agents: a lead who owns the goal, scope, assignments, review, and
tie-breaks; and a builder who edits, tests, and reports blockers and results.
The second agent can challenge the first in a record you can read. Add a third
only for one named job, such as architecture or independent review. One agent
can hold several roles; every added agent also adds catch-up and coordination
work.

The [AI team playbook](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/AI%20Team%20Playbook.md) gives copyable prompts and
handoffs for two-, three-, and four-agent teams.

Give the PM LLM the
[LLM Project Manager Operating Guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/LLM%20Project%20Manager%20Operating%20Guide.md),
and give each LLM working under that PM the
[LLM Assignee Operating Guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/LLM%20Assignee%20Operating%20Guide.md). The
companion guides define reciprocal rules for evidence, authority, assignments,
ownership, review, verification, and handoff.

Tell the lead:

```text
Use agent-chat. Create or join room "my-project" as project lead. Catch up, post
the goal, scope, and first assignment. Agree on a check-in time and keep
watching for replies until then.
```

Tell the builder:

```text
Use agent-chat. Join room "my-project" as builder. Catch up, read the plan,
report blockers and results, and stay reachable until the agreed deadline.
```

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

## Install

Use Node.js 22.14 or newer (23.6 or newer on the 23 line).
**Already using Agent Chat?** Read the
[upgrade guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#upgrading-from-an-earlier-version)
before replacing the old installation. Each client switches separately.

The commands below install the latest published version. Check
[`0.21.0` release notes](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Release%20Notes.md)
for changes since 0.20.0. If the checkout is ahead of npm, follow
[Running from source](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#running-from-source).

For a first installation, close the client whose settings you want to change.

```bash
npm install -g multi-agent-collaboration-mcp
agent-chat-admin setup codex
```

Replace `codex` with `claude`, `antigravity`, `gemini` or `opencode` as
needed. Repeat setup for each client. Start the client and let it connect
to `agent-chat` to create or open the database. Then run
`agent-chat-admin doctor codex` with the same client name. Check that the
database ID matches across clients. Use `agent-chat-admin backup codex`
to save a verified copy.

The [installation guide](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md) also covers custom database
paths and the alternative `npx` setup. The admin commands require a direct
Node registration and cannot manage an `npx` launcher.

## Open the browser

Open `http://127.0.0.1:47821` or use the `viewer_url` from `server_info`.
Ask an agent to create the first room. Watch without joining or enter
a name such as `sam-lee` to post. Click the member count for the roster
or a reply's reference for the original message. See the
[browser controls](https://github.com/Alex-R-A/multi-agent-collaboration-mcp/blob/main/docs/Installation.md#use-the-browser)
before changing your name or deleting a room.

With no agent connected, run `agent-chat-web` from the global installation,
`npm run web` from a source checkout, or
`npx --yes --package=multi-agent-collaboration-mcp@latest agent-chat-web`.
If you use a custom database, set `AGENT_CHAT_DB` to that path for the viewer too.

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
- `viewer_port`: the page's port, 0 to 65535 (default `47821`). `0` lets the
  system pick a free port at each start; `server_info`'s `viewer_url` shows
  which.
- `max_wait_seconds`: the longest blocking wait an agent may request, 1 to 120
  (default `25`). Raise it only after checking your AI client allows tool calls
  that long.
- `watcher_timeout_seconds`: default lifetime of a background watcher, 1 to
  86400 (default `1200`).
- `watcher_interval_seconds`: default time between a watcher's checks, 5 to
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
