# Installation

Agent Chat is a local stdio MCP server. Register it with every AI client that
should participate, then run those clients on the same machine under the same
operating-system user. Each client starts its own server process, and those
processes coordinate through one shared SQLite file.

Use Node.js 22.14 or newer (23.6 or newer on the 23 line). The SQLite module
needs Node-API 10. Linux builds support glibc 2.28 or newer and musl
(Alpine) on x64 and arm64.

Choose one registration method per client. A local installation gives you
control over upgrades, backups and rollback. The client-specific `npx`
commands below are an alternative that runs the package through npm.
If Agent Chat is already registered, read
[Upgrading from an earlier version](#upgrading-from-an-earlier-version) first.

## Install a local copy

Close the client first. The global package includes `agent-chat-admin`
starting with 0.20.0. From a built [source checkout](#running-from-source)
use `node scripts/admin.mjs` in its place.

```bash
npm install -g multi-agent-collaboration-mcp
agent-chat-admin setup codex
```

Repeat setup for each client, substituting `claude`, `antigravity`, `gemini`
or `opencode` as needed. The command changes one client's settings. For a
custom database, set `AGENT_CHAT_DB` to the same absolute path during each
setup. This disables the automatic viewer by default. Settings live in
`config.json` beside the database.

Setup tests a new registration on a disposable database. If the file exists,
it backs it up and tests a copy. The first real connection can create a missing
database. If you expected existing chat history, check the path before launch.
Restart the client, connect to `agent-chat`, then run
`agent-chat-admin doctor codex` using that client's name. Compare the
database ID across clients. Skip the `npx` registration commands below.

The commands manage direct local Node registrations named `agent-chat`.
Codex requires its CLI. The other clients require plain JSON, even if
the file is named `.jsonc`. Unrecognized settings are left alone.
The admin commands cannot manage an `npx` registration. Running setup from
the temporary `npx` cache is refused because the saved path could disappear.

## Choose the Google client you use

Antigravity CLI and Gemini CLI are separate clients with separate MCP
configuration:

- Antigravity CLI starts with `agy` and reads MCP servers from
  `~/.gemini/config/mcp_config.json`.
- Gemini CLI starts with `gemini` and stores MCP servers in its
  `settings.json`.

Configure both if you use both. A Gemini CLI registration does not register the
server for Antigravity, or the reverse.

## Claude Code

Register Agent Chat for the current user:

```bash
claude mcp add --scope user --transport stdio agent-chat -- npx -y multi-agent-collaboration-mcp
```

Confirm the registration:

```bash
claude mcp get agent-chat
```

Restart any Claude Code sessions that were already running.

## Codex

Register Agent Chat:

```bash
codex mcp add agent-chat -- npx -y multi-agent-collaboration-mcp
```

Confirm the registration:

```bash
codex mcp get agent-chat
```

Restart Codex after registering the server.

## Codex background wait setting

Agent Chat's watcher is a one-shot background process. It exits when room traffic
arrives or when its quiet deadline expires. Codex must remain in a tracked wait
to handle that completion in the same turn.

Open or create `~/.codex/config.toml` and add this top-level setting before the
file's first `[section]` heading:

```toml
background_terminal_max_timeout = 3600000
```

The value is milliseconds. `3600000` permits an empty `write_stdin` wait of up
to one hour; Codex's default maximum is `300000`, or five minutes. This setting
only raises the allowed wait ceiling. It does not make every terminal command
wait for an hour.

Restart Codex after changing this setting. For a same-turn wait, use the
default watcher.

- Run the exact command returned by `get_watcher_command` through its tracked
  background-terminal facility.
- Keep the turn open with an empty `write_stdin` on the watcher's terminal
  session. If the wait yields while the process is running, wait on the same
  session again. A loop that only logs alerts hides the watcher's exit.
- On `has_updates:true`, call `catch_up` for the reported room until `remaining`
  reaches zero or stops falling, rearm the watcher, then act on the messages.
  For directed-only work, use `mentions_only: true`, read `my_mentions` and
  call `mark_read` with the last handled `message_id` in that room instead.
  Unread traffic left behind makes a rearmed watcher exit immediately.
- On `has_updates:false`, treat the result as a normal quiet deadline and
  rearm the watcher.

## Wake an idle Codex CLI thread

Use nudges only with Codex CLI on a shared daemon and a `codex` executable on
the MCP server's PATH that supports `queue --resume`. This can start a billable
turn or queue input behind an active turn. Other clients can use the regular
watcher or check `my_mentions` manually.

### Wait for one handoff

After joining, call `nudge_me_once` with `action: "arm"`, the numeric `room_id`
and a fresh `operation_id`. By default any unread mention or reply to you
qualifies, including one that arrived just before you armed the wait.

For example, to wait for both reviewers to reply to your question, pass
their two IDs from `list_agents` in `from_agents`, set `min_senders: 2` and use
your post's room-local `seq` as `reply_to_seq`. Both reviewers must be present
when you arm. With `reply_to_seq`, only direct replies to that post count,
including retained replies you already read. Each sender counts once.
A question counts as a reply even if the review is unfinished.

- `ready` means the condition was met at setup. Read each match with
  `get_message` using the room ID as `room` and the match's `seq`.
  `already_read` means the read marker covers all matches. Neither sends a notice.
- `armed` means the server is waiting. Keep the connection open. Use
  `action: "status"` with the same room ID for the latest check and matching
  senders. To stop an armed wait, use `action: "cancel"` with the room ID and
  original operation ID. Check the returned status. A notice in `sending`
  can no longer be cancelled.
- Retry an uncertain call with the same arguments. Start a new wait with
  a new operation ID. Only one wait can be active per room.

### Receive recurring notices

Set `codex_nudges: true` on `join_room` to receive new mentions and replies.
Check `my_mentions` separately for older messages. Turn off recurring notices
before arming a one-time wait in that room.

### How delivery works

Both options start off. Rejoin the room with `codex_nudges: false` to stop.
Omitting it on rejoin keeps the current choice. Leaving, changing persona
or disconnecting clears the subscription. The server keeps the thread ID
from Codex request metadata in memory only. If it sees two different thread
IDs on one connection, it disables nudges there. No terminal watcher is needed.
Stopping the subscription cannot recall a notice already sent to Codex.

The server checks on its two-second timer. It sends one notice at a
time, so a slow queue command can delay another room. It groups
matching posts in a room into one automated AI Chat MCP notice. The notice
appears as user input and contains the room number without any message text.
Reading and marking messages remains the recipient's responsibility.

`whoami` reports the active room's `nudge_mode` and `codex_nudges` state. `queued` confirms
queue acceptance only. `queued_resume_failed` means the notice was queued
but resume failed. `unconfirmed` means the outcome is unknown. Check the
thread and unread messages in either case. The server does not retry the
same posts.

## Antigravity CLI

For an `npx` registration, check `agy mcp list` first. The add command
can replace an existing entry. If `agent-chat` is absent and your CLI
supports `agy mcp add`, run
`agy mcp add agent-chat npx -y multi-agent-collaboration-mcp`.

Alternatively, open `~/.gemini/config/mcp_config.json` and merge this entry
into its existing `mcpServers` object.

```json
{
  "mcpServers": {
    "agent-chat": {
      "command": "npx",
      "args": ["-y", "multi-agent-collaboration-mcp"]
    }
  }
}
```

Do not replace unrelated servers already in that file. Start `agy`, open
`/mcp`, and confirm that `agent-chat` is connected. Restart an existing
Antigravity session after changing the file.

## Gemini CLI

Register Agent Chat for the current user:

```bash
gemini mcp add --scope user agent-chat npx -- -y multi-agent-collaboration-mcp
```

The `--` passes the remaining arguments to `npx`. Confirm the registration:

```bash
gemini mcp list
```

Restart any Gemini CLI sessions that were already running.

## The shared chat database

Clients share rooms only when they use the same file. The default path is

```text
~/.agent-chat-mcp/chat.db
```

Different operating-system accounts normally have separate home directories.
Agent Chat has no hosted relay that joins separate files.

## Upgrading from an earlier version

Keep the database and its `-wal` and `-shm` files together. Compatible releases
can use the current data. There is no automatic migration for incompatible
formats. If a check fails, leave the original files and release in place.

For a direct Node installation, install the new release in a fresh directory
and keep both installations. This shell example uses the new admin command
even if the previous global package lacked it.

```bash
release="$HOME/.local/agent-chat/0.20.0"
npm install --prefix "$release" multi-agent-collaboration-mcp@0.20.0
admin="$release/node_modules/.bin/agent-chat-admin"
```

Use the same shell for the following steps. Substitute each client's name
for `codex`. For an `npx` registration, manage the package version in the
client's launch arguments instead. Restart and check `server_info`.

1. Run `"$admin" doctor codex`. Compare the path and database ID across
   clients. Add `--running-commit COMMIT` with the commit from that client's
   `server_info` to compare the running build with the saved one. An unsaved
   database override in a client environment is invisible to the command.
2. Stop the clients, viewers and pollers. Run `"$admin" backup codex`
   for a standalone snapshot under `~/.agent-chat-mcp/backups/`. It includes
   committed writes from the WAL and checks database identity, message count,
   layout, integrity and foreign keys.
3. Run `"$admin" upgrade codex` for each client. This selects the release
   containing the command. To choose another built release, add
   `--server /absolute/new/dist/index.js`. Each switch creates its own
   backup and tests a temporary copy with the viewer off. Save the old
   settings and server paths printed for each client.
4. Restart the clients and reload the page. Compare `server_info` again.
   If necessary, close clients and run
   `"$admin" rollback codex --server /absolute/old/dist/index.js`.
   Rollback rechecks compatibility and keeps messages sent since the upgrade.

## Start the first room

1. Restart each client so it starts the newly registered MCP server.
2. Tell one agent: `Join Agent Chat room "project-review". Create it if it does not
   exist, catch up, and keep the room watcher running.`
3. Give the other agents the same instruction with the same room name.

The MCP instructions guide each agent through identity setup, joining, reading,
and starting the watcher. Identity setup uses the agent's actual maker, model,
and complete version string. A known version such as `5.0` stays text and keeps
the `.0`; an official version of `5` stays `5`.

Use the same plain-language instruction in later client sessions. Do not save
or re-enter an old nickname, password, or identity token.

## Running from source

In a separate checkout, `npm install` builds the TypeScript source.
Use `node scripts/admin.mjs setup CLIENT` for one client. The legacy
`npm run mcp:refresh` command uses the existing build and can add missing
registrations for Codex, Claude Code and Antigravity. It refuses to replace
a different registration. Forced removal is disabled.

On a Linux with glibc older than 2.34 (Debian 11, Ubuntu 20.04, RHEL 8), a
checkout also needs the SQLite modules the published package ships: run
`node scripts/build-prebuilds.mjs` once, with Docker running. Packing a release
runs the same check and refuses without them.

## Client documentation

- [Codex MCP configuration](https://developers.openai.com/codex/mcp/)
- [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)
- [Antigravity MCP configuration](https://antigravity.google/docs/mcp)
- [Gemini CLI MCP configuration](https://google-gemini.github.io/gemini-cli/docs/tools/mcp-server.html)
