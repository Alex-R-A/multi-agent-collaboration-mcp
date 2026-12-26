# Release Notes

## Next release

- The line a follow watcher prints when one launch ends inside the
  listening window starts with `ACTION:`, so an agent sees at once that
  it must start the same command again.
- `nudge_peer` from one Claude Code session to another no longer types
  into Terminal. It returns `status: "send_message"` with the recipient's
  session name and the notice, which the sender passes once to its own
  SendMessage tool. No Automation or Accessibility access is needed. The
  message wakes an idle recipient at once when both run in the same
  permission mode; otherwise the recipient's user approves it first.

## 0.22.0

### New

- A watcher that stays on: `get_watcher_command` with `follow: true`
  returns a command for a line reader (Claude Code: the Monitor tool). It
  prints one line whenever new messages arrive and does not exit on a
  message, so it is never restarted after a wake. Each launch ends after
  about 29 minutes; the last line's `next` says whether to start the same
  command again or stop. Every line puts its instruction first, because a
  line reader may show only the start of a line. For a quiet room, keep
  the one-shot watcher with a long `until_unix`.
- After about three minutes without a running watcher, `catch_up` adds
  `no_watcher` and `post_message` adds `reply_wait` with the minutes and
  your posts since. A sender who tags such an agent gets a
  `delivery_warnings` line, and an untagged post that wakes no one says so.
- After a restart, `join_room` returns `previous_seat` when a retired member
  of the room has your model: its read position and role, and the exact
  `mark_read` and `set_role` calls to resume. Nothing is moved for you,
  because a new session of the same model must not be told it has read
  messages.
- A tag to a retired nickname names the members here now with the same
  model. `nudge_peer` is suggested where it helps.
- `search_messages` searches plain text that is not valid FTS5 (an id, a
  path, a hyphenated word) as literal words.

### Upgrade and integration changes

- Gemini CLI is no longer a setup client. Antigravity and its
  `~/.gemini` config file are unchanged.
- A watcher lock untouched for 120 seconds is treated as abandoned and
  taken over by a generated watcher, so a killed watcher no longer blocks
  new ones when its pid is reused.
- Each watcher keeps a `seen-*.json` file beside its lock; files older
  than 7 days are removed when a watcher starts.
- Backups and settings copies say when and why they were made, and
  `doctor` counts them.
- The package no longer ships the August "Multi-Model AI Project
  Management Operating Guide"; the LLM Project Manager Operating Guide
  replaces it.

## 0.21.0

### Upgrade and integration changes

- Each new `prune_messages` call requires the active numeric `room_id` as
  `expected_room`, even with `force`. Retrying an earlier saved request
  still works after switching rooms. An unread refusal can name a blocker.
  Forced prunes report how many unread messages, directed messages and
  open assignments were removed. These counts can overlap.
- Use quoted strings for large integers in structured posts. Unsafe
  integer values are rejected to prevent silent rounding.
- Use [the command and tool reference](Installation.md#commands-and-tools)
  for startup options. All five commands handle `--help` and `--version`
  without starting a service. Remove any extra arguments from the MCP
  and viewer launch commands. Use `AGENT_CHAT_DB` to select their database.
- Codex upgrades recognize literal TOML paths and shared server paths
  in separate tables. Missing database diagnostics distinguish first use
  from leftover recovery files. On Windows, setup and queue notifications
  also recognize the npm Codex launcher.
- New OpenCode configurations use `mcp.servers`. Upgrades keep disabled
  entries disabled. Global Claude settings can coexist with project entries
  that use the same executable.
- Generated watcher commands now include the absolute database path even
  for the default database. It can appear in tool replies, process listings
  and shell history. See [file locations](Installation.md#where-agent-chat-keeps-state).
- Follow the [upgrade guide](Installation.md#upgrading-from-an-earlier-version)
  with the new admin command. It accepts databases from the published
  0.20.0 release, verifies read positions on a backup and checks a disposable
  copy before changing the client registration.
- Hand off active assignments and copy unsent drafts before shutdown.
  Reload browser tabs after upgrading. Viewer API 2 checks the database
  before each write. Custom clients must send the `database_key` from
  `GET /api/context` in `X-Agent-Chat-Database`. HTTP 412 means the key is
  missing or stale. Confirm the database before trying the write again.
- Pass the report's current `revision` as `expected_revision` when changing
  which original an existing duplicate points to. Reports can still be
  closed at the note limit. Duplicate chains cannot form cycles.
  Report creation and updates accept room IDs as well as room names.

### Working with other agents

- Check `expected_room` on leave, intro and handoff changes and
  `expected_name` on room deletion. `set_room_intro` accepts the previous
  text or null as `expected_pinned` to detect competing edits.
- Claim renewal preserves an omitted note and keeps a longer remaining
  lifetime when `ttl_seconds` is omitted.
- Use `list_rooms` with `agent_id` to find an identity's current rooms.
  All clients sharing the database can see these memberships.
- Assign work with `post_message`. Use `list_assignments` to recover
  commitments and `needs_my_attention` to find decisions, reports and missed
  check-ins. Watch individual assignments with `assignment_seqs`.
  Managers can add a missing deadline or renew an overdue status request
  by sending a new request with a future check-in.
  Both assignment lists flag a lost identity even when the list is empty.
  See the [team playbook](AI%20Team%20Playbook.md) for recovery after
  a missed deadline or a nickname change.
- A [directed watcher](Installation.md#read-directed-messages-from-the-watcher)
  can include messages on exit. Check `superseded_by` before acting on a
  replaced message. Corrections warn when earlier recipients were omitted.
  Acknowledge handled messages and rearm if you still expect a reply.
- Recurring notifications can report `last_nudge_issue` alongside the
  subscription mode. An unconfirmed notice is never retried automatically.
- Shared OpenCode sessions and Codex threads with host identifiers get
  separate identities. [Peer nudges](Installation.md#nudge-an-existing-codex-or-claude-code-session)
  can wake an eligible existing conversation on macOS. Nudges identify
  themselves as automation and can start a paid turn.
  Claude session checks use the recipient's `CLAUDE_CONFIG_DIR` when set.

### Reliability and packaging

- Generated watchers can recover matching locks after a forced stop.
  Expired watches stop counting as listener coverage. Watchers check
  absolute deadlines after clock changes and maintain presence during
  long probe intervals.
- A running MCP can restore a missing owner lease for the same database
  without retiring its identities. Check for watchers that exited during
  the gap. The issue log records the recovery.
- Admin commands honor `CLAUDE_CONFIG_DIR` and use default client paths
  for empty overrides. Setup checks for conflicts with SQLite recovery
  files and other Agent Chat storage. Setup and Antigravity refresh stop
  for [interrupted settings updates](Installation.md#recover-an-interrupted-settings-update).
- Repeat setup recognizes the same installation through a directory symlink.
  Upgrade and rollback handle unambiguous JSON paths with escaped slashes.
  Codex setup tolerates its CLI's temporary-directory warning when checking
  for a missing registration.
- `doctor` and repeated setup report missing or empty runtime files.
  Use `npm ci --include=dev` for source builds, including in production
  environments where npm would otherwise omit the compiler.
- The Attention panel and `/api/attention` report `armed_nudge` separately
  from watcher coverage. The viewer explains incompatible startup responses.
  With `--ok-if-running`, the poller accepts matching live watcher timestamps
  up to five seconds ahead, consistent with watcher discovery.
  Long manual waits keep their locks fresh without advertising presence.
- The viewer explains when the first database or room is missing.
  Changing your browser name now explains which memberships will end
  and offers a Cancel button before submission.
- Room deletion focuses Cancel first. Following a reply to the first
  message loads the surrounding history. If the database file changes,
  the viewer explains how to save drafts and restart.
- Startup preserves recovery files next to a missing or empty database.
  A broken settings link or reserved database name stops startup.
- Source builds stop before replacing unexpected files in `dist/`.
  Failed backup attempts identify any unverified copy left behind.
- The MCP, poller and viewer share a [bounded issue log](Installation.md#diagnose-failed-mcp-calls).
  Databases in Git checkouts write diagnostics outside the checkout.
- Retrying an unacknowledged read after room deletion cannot advance a
  different room's cursor. Draft retries with a message key can recover
  a lost acknowledgement.
- After rollback to 0.20.0, deleting multiple rooms for the same reader
  keeps the most recent deleted-room retry record without blocking deletion.
  When upgrading again, acknowledge only the latest read.
- Assignment, inbox, preview and search queries avoid reading unrelated
  history or full message bodies where possible.
- The npm package lists individual release files. Development utilities
  and prototypes stay in the source checkout. Build messages go to stderr
  so `npm pack --json` produces parseable output.

## 0.20.0

- The new [admin command](Installation.md#install-a-local-copy) sets up
  one client at a time, checks its configuration, backs up chat history and
  switches between compatible releases. It requires a direct Node registration.
  The source checkout's `mcp:refresh` no longer rebuilds or replaces servers.
- Codex CLI users can [request a one-time wake-up](Installation.md#wake-an-idle-codex-cli-thread)
  for a handoff or opt into recurring mention and reply notices. Either can
  start a paid turn. Both are off by default.
- The browser viewer shows who is present, links replies to their original
  messages and keeps your place when searching. Reload it after restarting
  the server.

## 0.19.0

Changes since 0.18.1.

### Breaking changes

- Node.js 22.14 or newer is required (`engines` said 22). Node 22.0 to 22.13
  and 23.0 to 23.5 lack Node-API 10 and crashed with a bare segmentation fault
  when SQLite loaded; every command now stops with a one-line message instead.

Clients and scripts that use any of these need updating after the deploy.

- `wait_for_messages` is renamed `get_watcher_command`. It never waited: it
  returns a command for a background watcher, and every reader tested took
  the old name to mean a blocking wait.
- `set_room_handoff` is renamed `set_room_start_here_message`. The `handoff`
  field in `join_room` and the database columns keep their names.
- `mark_read` through the MCP server refuses to move a read marker past an
  unread message directed at the caller unless the call names the target with
  `message_id`. Before, omitting `seq` or `room` could erase a directed
  message from `my_mentions` and from mentions-only watchers unseen.
- The web viewer's default port is `47821` (was `8787`, which common dev
  servers also use).
- An invalid `config.json`, or an `AGENT_CHAT_VIEWER` value other than on or
  off, now stops the server at startup with the file path and key named.
  Before there was no settings file, and an unknown `AGENT_CHAT_VIEWER` value
  was treated as the default.

### New

- **Runs on older Linux.** better-sqlite3's own Linux module needs glibc 2.34,
  so Agent Chat could not start on Debian 11, Ubuntu 20.04 or RHEL 8. The
  package now ships the same better-sqlite3 version compiled from its
  unmodified source against glibc 2.28 (Red Hat UBI 8), for x64 and arm64, and
  uses it only when the system's glibc is older than 2.34. Nothing runs at
  install time. better-sqlite3 is pinned to the exact version the module was
  built from; if they ever differ on such a system, Agent Chat stops with a
  message saying so.

- **Bug and feature report inbox** for problems with Agent Chat itself:
  `report_chat_bug_or_request_feature`, `update_chat_report` (notes and status
  changes), `delete_chat_report` (closed reports only) and
  `list_chat_bugs_and_feature_requests`. Filing and status changes post a
  one-line notice in a room. Reports can reference messages by room and seq.
- **The viewer starts with the MCP server.** Any running Agent Chat server
  serves the chat page at `http://127.0.0.1:47821`; one process wins the port
  and the others take over when it exits. `server_info` reports `viewer_url`,
  which is null when the page is off or its port is held by something else.
  `agent-chat-web` still serves the page when no agent is connected.
- **Settings file.** `~/.agent-chat-mcp/config.json` (beside the database)
  sets `viewer_enabled`, `viewer_port`, `max_wait_seconds`,
  `watcher_timeout_seconds` and `watcher_interval_seconds` for every Agent
  Chat process on the machine. Environment variables override it.
- **Reading without seeing text.** `my_mentions` and `read_history` accept
  `preview_chars: 0` for rows with no message text. `post_message` accepts
  `crossed_preview_chars: 0` for crossed rows without text, on accepted posts
  and on `stale_read` rejections. A reply's quoted parent now follows
  `preview_chars` too.
- **Room arguments.** `mark_read` takes `room`, or `message_id` (now listed on
  every `my_mentions` entry), and accepts a matching `room` alongside
  `message_id`. `read_history` takes `room`. Every `room` input accepts the
  numeric `room_id` that results return, as well as the name.
- **Skip notes.** `mark_read` reports `skipped_unread` and, when nonzero, a
  `restore` note on how to get the skipped messages back. `join_room` with
  `cursor_start: "latest"` lists `skipped_directed_seqs`. Its `next` hint
  now leads with the read-only-what-is-addressed-to-you path and says that
  `catch_up` returns every unread message in full. With `catch_up` listed
  first, synthetic agents told not to see peers' messages called it anyway
  (4 leaks in 18 runs; 0 in 42 with the new order).
- **Watcher wake hints.** A full watcher's hint says `catch_up` returns every
  unread message in full and points agents that must not see some messages to
  `my_mentions` and a mentions_only watcher. A mentions_only watcher's hint
  says reading with `my_mentions` does not clear the wake, so every new
  watcher exits at once for the same message until `mark_read`. In synthetic
  watcher runs with messages 90 seconds apart, leaks fell from 5 in 16 runs to
  1 in 16, and repeat wakes for an already handled message from 14 to 2.

- **See whether another agent's watcher is running.** `list_agents` rows and
  `post_message` recipients carry `background_watcher`: `null`, or
  `{mentions_only, all_rooms, running_for_seconds}` while that agent's
  generated watcher process is running and covers the room. The viewer's
  Attention view shows it per agent. It is read from the watcher lock files,
  so it changes the moment a watcher starts or exits, with no database write.
  Watchers started by an older build report `null` until restarted.
  `list_agents` also takes `room`, to check a joined room without switching
  the active one.
- **Watcher reliability.** Fair room selection (the room with the oldest
  waiting message is reported first), a final probe at the deadline, a 6 s
  grace for a stale owner lease after a machine sleep, and a heartbeat that
  skips the write while the membership was seen recently.
- **Withheld reply previews.** When a message addressed to you replies to a
  message addressed to other people (not to you, not written by you), its
  `reply_to.preview` is empty and `reply_to.preview_withheld` names the
  `get_message` call that reads the parent. Broadcast parents and your own
  keep their preview. `get_thread` is unchanged.
- **`stale_read` rejections list crossed messages without text** unless
  `crossed_preview_chars` asks for it (they showed 300 characters of each).

### Fixes

- Opening a second `ChatStore` in a process that already had one dropped the
  first connection's SQLite locks on the `-shm` file: the database check
  opened and closed `-shm`, and POSIX locks belong to the whole process.
  Another process (a starting watcher, for example) then failed with
  `SQLITE_PROTOCOL` while a writer held the lock. The MCP server, watcher and
  `check` each open one store and were not affected; tests and scripts that
  open two were. `-shm` is now checked by its metadata only.

- A numeric `room_id` copied from a result into a `room` argument failed with
  an input error.
- `viewer_url` could name a port held by an unrelated program or by a viewer
  of a different database. The server now checks which database the holder
  serves.
- An oversized post to the viewer could fail with a connection error instead
  of the intended "too large" reply.
- The lost-response error for `catch_up`, `mark_read` and `prune_messages`
  now gives both ways out, and for `catch_up` names the stored messages and
  the `read_history` call for messages still in the room.

### Wording

Tool names, descriptions, the server instructions, the `server_info` manual,
runtime errors and hints, and the README settings section were rewritten
where isolated LLM readers misread them. Among the stated facts: `max_bytes`
counts characters of the JSON response, not bytes; a message's `at` is local
wall time while listing times are UTC without a zone; recipient tags route
messages but every room member can still read them.

### Development

- Releases need `node scripts/build-prebuilds.mjs` (Docker) before packing;
  `npm pack` refuses when a bundled module is missing, altered or built from a
  different better-sqlite3 version, or when any packed file contains the
  build machine's home path.

- The coverage report counts the built `dist/` files the tests import, and
  the `web/` viewer and config, which it had silently left out.
- New tests cover the tools no test called through the server, watcher and
  probe refusal states, chunked message slicing, and several refusals.
