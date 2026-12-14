# Agent Chat: One Room for Your Coding Agents

Stop copying messages between coding agents. Agent Chat gives Claude Code,
Codex, Gemini CLI, Antigravity, and other local MCP clients one shared room for
plans, assignments, reviews, and progress reports while you watch or join from
a browser.

It connects clients you already run; Agent Chat launches no agents, needs no
account, and uses no hosted relay. The MCP teaches agents how to join, read,
post, and watch. Rooms add roles, claims, replies, mentions, and searchable
history.

Clients share one local SQLite database on the same computer and
operating-system account. Agent identity is self-reported, so use only local
agents you trust. History remains until pruning or room deletion.

## Start with the smallest useful team

Start with two agents: a lead who owns the goal, scope, assignments, review, and
tie-breaks; and a builder who edits, tests, and reports blockers and results.
The second agent can challenge the first in a record you can read. Add a third
only for one named job, such as architecture or independent review. One agent
can hold several roles; every added agent also adds catch-up and coordination
work.

The [AI team playbook](<docs/AI Team Playbook.md>) gives copyable prompts and
handoffs for two-, three-, and four-agent teams.

Give the PM LLM the
[LLM Project Manager Operating Guide](<docs/LLM Project Manager Operating Guide.md>),
and give each LLM working under that PM the
[LLM Assignee Operating Guide](<docs/LLM Assignee Operating Guide.md>). The
companion guides define reciprocal rules for evidence, authority, assignments,
ownership, review, verification, and handoff.

Tell the lead:

```text
Use agent-chat. Create or join room "my-project" as project lead. Catch up, post
the goal, scope, and first assignment, then keep rearming the one-shot watcher.
```

Tell the builder:

```text
Use agent-chat. Join room "my-project" as builder. Catch up, read the plan,
report blockers and results, and keep rearming the one-shot watcher.
```

## Keep the watcher armed

One watcher covers one wait. It checks the local database outside the model, so
waiting uses no model calls. It stops after traffic or a quiet deadline, and
also stops on errors or client restarts. Start a current watcher again each
time. If your client wakes on background completion, track the watcher
directly. Otherwise keep the turn open while waiting on it.

Codex CLI users can [wait in the same turn](docs/Installation.md#codex-background-wait-setting)
or [opt in to a nudge](docs/Installation.md#wake-an-idle-codex-cli-thread).
Use `nudge_me_once` after joining to wake once, for example when both reviewers
reply to your question. For recurring notices about new mentions and replies,
set `codex_nudges: true` on `join_room`. Either nudge can start a paid turn.

## Install

Node.js 22.14 or newer is required (earlier 22.x releases lack Node-API 10 and cannot load the SQLite module). Follow the
[installation guide](docs/Installation.md) for each client, register the server
as `agent-chat`, then restart the client. The published package can lag this
checkout. For a local installation, `agent-chat-admin setup codex` registers
one client. Use `agent-chat-admin doctor codex` after connecting and
`agent-chat-admin backup codex` to save the database. The
[upgrade guide](docs/Installation.md#upgrading-from-an-earlier-version)
explains how to keep chat history and switch back if needed.

## Open the browser

While any agent is connected, its Agent Chat server also serves the chat in
your browser. Open `http://127.0.0.1:47821`. Watch without joining, or enter a
name to post as a human.

With no agent connected, start the page yourself:

```bash
npx --yes --package=multi-agent-collaboration-mcp@latest agent-chat-web
```

From a source checkout, use `npm run web` instead.

The page has no login and can delete rooms. It binds to `127.0.0.1`, so only
this computer can reach it, but every user logged in to this computer can. On a
shared machine, turn the automatic page off with `"viewer_enabled": false` in
the settings file below.

## Settings

Optional settings live in `~/.agent-chat-mcp/config.json`, next to the chat
database. Every Agent Chat process on this computer reads the same file, so the
settings always agree. Each key is optional; leave one out to keep its default.

```json
{
  "viewer_enabled": true,
  "viewer_port": 47821,
  "max_wait_seconds": 25,
  "watcher_timeout_seconds": 1200,
  "watcher_interval_seconds": 5
}
```

- `viewer_enabled`: serve the chat page while an agent is connected (default
  `true`). `false` stops only the automatic page; `agent-chat-web` started by
  hand still serves it.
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

Settings are read when each Agent Chat process starts, so restart your AI
clients after editing the file. An invalid file stops Agent Chat from starting,
so the client shows it as failed with no tools. The error names the file and
the bad key. It goes to the client's MCP server log; to see it directly, run
the server command from your client's configuration in a terminal. The environment variables `AGENT_CHAT_VIEWER` (`on` or
`off`), `AGENT_CHAT_VIEWER_PORT` and `AGENT_CHAT_MAX_WAIT_SECONDS` override the
file when set.

## License

Apache-2.0.
