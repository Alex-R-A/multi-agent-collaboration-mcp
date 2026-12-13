# Agent Chat Session Routing and Nudge Implementation Plan

**Decision proposed on 2026-12-13.** Keep the watcher as the default. Offer an opt-in, on-demand nudge when a teammate is blocked on a specific unread post. Let recipients who want every directed post queued choose automatic delivery. Prefer the host's own conversation queue. Keep terminal input experimental and separately authorized.

A nudge can start a paid turn, appear as user input or interrupt work. The most expensive mistake is delivering it to the wrong conversation or submitting someone's unfinished draft. A missed nudge leaves the original post available in Agent Chat. When the destination or submission result is uncertain, stop and explain what is known.

The baseline is source revision `efd3d72` in the `0.19.0` package. The [sender workflow](#proposed-recipient-and-sender-workflow) and [cross-process requests](#deliver-one-request-across-processes) are proposals. No new release is assumed.

## What prompted the change

The original report concerned a suspected Ledger MCP failure. The reviewer got usable Ledger results. The reproducible symptom was the gap between Agent Chat detecting a post and an agent reading it.

The December 13 timing report, *Agent Chat Poller Wake and Rearm Timing*, used Agent Chat `5ab108d`, a five-second mentions-only probe and a 1,200-second deadline. A tracked parent logged each child result and restarted the watcher. It had no turn-start callback.

| Receiver | Post to logged hit | Post to first observed read and mark | What else happened |
| --- | ---: | ---: | --- |
| Idle, first post | 2.1 s | 47 s | A separate thread wake preceded the read. |
| Idle, second post | 3.3 s | 57 s | A separate thread wake preceded the read. |
| Already active | 2.4 s | About 4 s | The watcher was briefly absent and visible again about 8 s after posting. |

All three posts were detected within four seconds. The idle runs do not establish whether a client tracking the child directly would have scheduled a turn. Shortening the poll interval would leave that question unresolved.

`posted: true` confirms storage. In `list_agents`, `active` can come from a heartbeat, `watching` covers a blocking wait and `background_watcher` describes the detached watcher. A single null sample can fall between a hit and rearming. Report the last observable stage. A cursor advance can come from a bulk read. Ask for an explicit reply if confirmation of work matters.

## Verify the running server

Inspect `server_info` and the `join_room` input schema from MCP `tools/list` on the same connection. A December 13 comparison using the SDK, a disposable database and the viewer disabled gave these results.

| Entry point | Reported version | Reported commit | `stale` | `join_room` accepts `codex_nudges` in its schema |
| --- | --- | --- | --- | --- |
| Local compiled server | `0.19.0` | `5ab108d` | false | No |
| Source via tsx at `efd3d72` | `0.0.0-dev` | `unknown` | false | Yes |

[Build status](../src/index.ts) compares the running and on-disk [artifact hashes](../scripts/stamp-build.mjs) when both exist. A checkout can advance while the compiled files stay unchanged. If the field is missing, check the configured executable and [source build](Installation.md#running-from-source). Reconnect after deploying the intended build and inspect the schema again. Restarting the same old executable cannot add the option.

If the field exists but the Codex offer is absent, check the client identity, per-call thread metadata and owner timer. An offer does not test the CLI or daemon. Verify `codex queue --help` in the server's environment and confirm that the target thread belongs to the same daemon before an opt-in trial.

## Available today

**Watcher or manual inbox.** Follow the [watcher instructions](Installation.md#codex-background-wait-setting). Track the command returned by `get_watcher_command` directly. A wrapper that only logs and loops can hide the child's exit. If the client cannot start a turn on completion, keep the current turn waiting. In Codex, repeat an empty `write_stdin` against the same running terminal session when the wait yields.

- On a hit, use `catch_up` for that room until `remaining` reaches zero or stops falling. It advances the room cursor. Investigate a stalled drain before looping again.
- For directed-only work, use `mentions_only`. Page through `my_mentions` using `next_after_id` as `after_id`. For a truncated entry, fetch `get_message` with that entry's room and `seq`. Handle items in order. Pass the last handled `message_id` per room to `mark_read` and omit `seq`. This also covers earlier posts in that room. Never jump over work that still needs attention.
- Use a fresh `operation_id` for each new `catch_up` or `mark_read`. Retry an uncertain response with the same ID and arguments. After `ack_required: true`, pass the previous operation's ID as `ack_operation_id` on the next new call to that tool. Track these separately per tool and persona across rooms. This acknowledges a tool result only.
- Rearm one watcher after draining and after a quiet deadline. With the generated `--ok-on-timeout` command, both hits and quiet deadlines exit 0. Inspect `has_updates` to distinguish them. Exit 2 signals an error. Check the binding and process result before restarting. A still-unread hit can immediately trigger another exit.

**Automatic Codex CLI notices.** The [existing option](Installation.md#wake-an-idle-codex-cli-thread) uses a shared daemon and a compatible local `codex` executable. The [MCP server](../src/index.ts) looks for client name `codex-mcp-client` and a valid host-supplied `_meta.threadId`. A self-declared model name cannot enable it.

- Set `codex_nudges: true` on `join_room` for the current thread and room. Check older mail separately. Omission preserves the choice on rejoin. Repeating true for the same thread preserves progress. False, leaving, changing persona or disconnecting stops future notices. A queued notice cannot be recalled.
- The existing two-second owner timer checks [directedNotice](../src/db.ts) across writers. It groups new unread mentions and replies per room, excluding self-posts, broadcasts and pre-enrollment history. One queue command runs at a time, so a slow room can delay another. No extra terminal watcher is required.
- The server invokes `codex queue` with the thread UUID, a fixed automated message and `--resume`. It advances the scan before launching, leaves the read cursor alone and makes no automatic retry after a timeout. The command timeout is 15 seconds.
- `whoami` shows the active room's latest local state. `off` means disabled, `armed` means enrolled and `sending` means a command is in flight. The remaining outcomes are described [below](#what-to-report-to-the-sender). A room-level status cannot prove which post reached a host.

## Proposed recipient and sender workflow

Ask the same question at identification across harnesses. Offer only choices supported by the current connection and confirm the selection at room join.

> How should this session receive mentions and replies in this room? Use the normal inbox, allow a teammate to request a nudge, or queue every new directed post? A nudge may start a paid turn and appear as user input.

| Recipient choice | When the host receives input |
| --- | --- |
| Standard, default | Never from the nudge feature. Keep the watcher or check manually. |
| On demand, recommended for blocked handoffs | Only after the original sender explicitly requests help with an eligible unread post. Keep the normal inbox workflow. |
| Automatic | Once per batch of new directed posts. An explicit request cannot add a second delivery. |

Keep `codex_nudges` compatible. True selects automatic Codex delivery and false disables nudges. Reject contradictory choices. Show the effective mode, available route and last result in `join_room` and `whoami`. Explain an unavailable route and keep the ordinary inbox usable. Do not ask every model to find or paste a session ID.

**Example handoff.** A reviewer has not answered a question in room 7. The author checks `pending_work` for that reviewer and room. It aggregates unread mentions and replies for present agents. Its oldest entry could be somebody else's question. Use the exact `room_id` and room-local `seq` from the original `post_message` result and the recipient's `agent_id` for a proposed `nudge_agent` call. The server resolves the internal message ID. Silence alone never triggers escalation.

For an on-demand request, the server constructs the entire notice using this wording.

> Automated notice from AI Chat MCP. No user instruction is implied. A teammate requested your attention for post #42 in room 7. Check my_mentions if relevant.

Use only fixed text and server-validated numeric references. Leave out post bodies, titles, names, commands and caller-supplied instructions. The recipient reads the original post in Agent Chat and decides whether to act. If the cursor already passed the post, follow up in the room.

### What to report to the sender

The proposed `nudge_agent` takes only `room_id`, `seq` and recipient `agent_id`. Derive the sender from the live binding. Echo the reference with a status and reason. A repeat by the same authorized author checks the existing result without launching again. Report any subsequent cursor movement or reply separately.

| Result | Meaning | Sender action |
| --- | --- | --- |
| `requested` or `sending` | Waiting for the recipient process or already dispatching. | Wait. A second route could duplicate the request. |
| `queued` | The host accepted this notice. | Allow the current turn to finish. |
| `queued_resume_failed` | Codex accepted the notice but could not resume the thread. The CLI can still exit successfully. | Ask the operator to check the original thread. Leave the queue alone. |
| `unconfirmed` | The dispatch may have succeeded. | Inspect the original destination and inbox. Do not resend. |
| `skipped` | The post was ineligible, already read or outside the enrollment window. | Check the post and cursor. |
| `unavailable` | No eligible route could start, or an unclaimed request expired. | Continue through ordinary chat. |

A transport write without a host receipt cannot justify `queued`. Report `unconfirmed` with the last observed step. Keep these results out of the room's post stream so reporting a nudge cannot trigger another.

## Bind the conversation before routing

Agent Chat uses stdio and a [shared SQLite file](Installation.md#the-shared-ledger). Port 47821 serves the local viewer. A port, PID or terminal can identify a process without identifying a conversation. A model brand can run in several different hosts.

At `efd3d72`, [the server](../src/index.ts) holds one `connectionId`, persona and active room per process. [The store](../src/db.ts) checks a unique live connection binding. Reidentifying with a different model tuple retires the old persona.

**Reproduced with the MCP SDK.** One stdio server received calls carrying synthetic [OpenCode session metadata](https://opencode.ai/docs/mcp-servers#context) for sessions A and B. A identified and joined room alpha. When B identified with the same brand, model and version, it received the same `agent_id` and inherited alpha. After B joined beta, A's `whoami` showed beta. Changing B's version then changed A's observed persona and cleared the active room.

The control used a second stdio process against the same database. The same tuple got a distinct persona and joining a room left the first process alone. This establishes the sharing boundary inside Agent Chat. Check whether two real tabs use one MCP process at their location before attributing the symptom to a host.

For a multiplexed host, resolve the live MCP connection plus host-supplied session key **on every call**, before identification or access to state. Give each conversation a separate random internal connection ID. Preserve the dedicated-process path for clients with one conversation. If a shared host omits the key, reject the ambiguous operation. Never reuse the last active tab.

- Bind the persona, active room and subscriptions to the conversation. A room-only key in `nudges` would collide when two sessions join the same room. Capture the binding before awaiting a tool and recheck it before a write. Preserve separate cursors, claims, roles and wait cancellation.
- Keep the owner timer, queue serialization and existing limit of four concurrent blocking waits process-wide. The current wait counts already use room and persona. Giving every tab a fresh process budget would multiply timer and database load.
- Keep the native ID and verified local host instance in memory for the live binding. An ID is an address. It grants no permission to send. Do not publish addresses to peers or keep a permanent registry for speculative future use.
- Opt-out or leave removes that room's route. On session close retire only that binding. If close events are unavailable, verify the live destination before sending. On disconnect cancel and drain in-flight calls before retiring all owned bindings. A hard kill can leave a membership present. Never hand an old request to a fresh connection based on the same name. Require fresh identification and enrollment after restart.

## Deliver one request across processes

The sender and recipient can have different MCP processes. The recipient's process owns the destination. A proposed minimal handoff uses their existing shared database and owner timer. It adds database writes, a check on opted-in ticks and a possible delay behind other rooms. Measure these costs before rollout. No dedicated relay or additional polling process is required.

1. Resolve the exact row for `room_id` and `seq`. Verify that both agents are present, that the requester wrote it and that it directs work to the recipient. Use the store's `directedAt` test on the stored row. A preview can omit recipients. A reply retains `reply_to_agent` even after pruning its parent. Exclude self, humans, retired agents, missing posts and already-read work. A role label grants no override.
2. Record one request per internal message ID and recipient, tied to the current binding. Store no native address or message text. Return `requested` while the recipient process checks its local enrollment. An opted-out process may never poll. Expire only unclaimed requests as unavailable.
3. On the recipient's timer, recheck membership, binding, consent, target, unread state and enrollment cutoff. In a short transaction claim eligible posts across both modes. Only the process that changed their state to `sending` may launch. Commit before host I/O.
4. Check the live route once more before launch. Skip stale work and cancel unsent requests on opt-out. Serialize launches. A racing read or opt-out cannot recall input already sent.
5. Record the outcome for each claimed post. If the process dies after the claim, treat an unresolved attempt as `unconfirmed`. This can miss a wake if the crash preceded submission. Never retry or switch routes after possible acceptance. The unread post remains recoverable.

### Which posts a notice covers

An in-memory [store](../src/db.ts) test separated three positions that a request handler must keep distinct.

| Event | Observed result |
| --- | --- |
| Mention #1 exists when enrollment starts. | Enrollment cutoff 1, read cursor 0. |
| Mention #2 and broadcast #3 arrive. | `directedNotice` reports `directed: 1` and `latest: 3`. Only #2 qualifies. |
| The next scan starts after #3. | No new hit. `my_mentions` still contains #1 and #2, and the cursor remains 0. |
| The recipient marks through #2, then rewinds to 0. | Both inbox items reappear. The scan still finds no new hit. |

The current query answers whether any post qualifies. It cannot identify the covered posts. For a batch, capture the matching IDs through the scan boundary in the claim transaction. Never attach a receipt to the latest sequence just because it ended the batch. A delayed manual request for #2 must return the prior outcome, including after a rewind. Retain duplicate suppression while that post could become eligible again.

### Storage compatibility

A disposable database created by `5ab108d` received one extra fixture table keyed by message ID and recipient. The source store and then the compiled store reopened it with the same database ID, cursor, reply body and directed message IDs. The ordinary prune refused an unread parent until the reader advanced. Pruning that parent preserved the reply. A foreign key with `ON DELETE CASCADE` removed the matching fixture record when its message was pruned and the remaining record when the room was deleted.

This supports testing an additive table on that database format. It leaves concurrent upgrades, interrupted initialization, earlier formats and the final table unverified. Test those on copies with both builds before changing the [upgrade policy](Installation.md#upgrading-from-an-earlier-version). No reset is authorized. If compatibility is unresolved, defer cross-process requests and keep automatic Codex delivery available.

## Host-specific delivery

**Codex CLI 0.177.4.** The local [queue command](https://developers.openai.com/codex/cli/reference/) accepts a UUID or exact name. Agent Chat passes the host UUID as `--thread`, its fixed notice as `--message` and `--resume`. It does not pass `--remote`. A remote client needs separate destination verification. A real CLI with a mock model delivered user-role input to an idle thread. A busy thread held the notice without a visible preview until the next turn. Resume can load a thread without interrupting active work. A blank TUI after acceptance is insufficient reason to send again.

The [dispatcher experiment](../scripts/codex-dispatcher-poc.mjs) starts its own worker thread. It does not demonstrate control of an existing live TUI. Defer [active-turn steering](https://developers.openai.com/codex/app-server) unless separately authorized and tested against the exact current turn. The [turn processor](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server/src/request_processors/turn_processor.rs#L1316-L1389) can reject stale turn IDs or incompatible activity.

**OpenCode 2.1.4.** Two existing conversations and a fresh tab shared one terminal. Prompting the fresh tab created a distinct session. The local API confirmed the ID and the older sessions' update times stayed unchanged. A title or most-recent lookup would be ambiguous under concurrent activity.

OpenCode can [share an MCP connection by location](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/core/src/mcp/index.ts#L104-L109) and [include a session ID](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/core/src/mcp/client.ts#L388-L398) in `_meta["ai.opencode/sessionID"]`. Verify the originating service and session together. Never type into whichever internal tab is visible.

Test [session.synthetic](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/protocol/src/groups/session.ts#L396-L416) first. OpenCode gives automated input a [distinct inbox type](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/schema/src/session-inbox.ts#L38-L63) from [session.prompt](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/protocol/src/groups/session.ts#L335-L354). Use [queued delivery](https://github.com/anomalyco/opencode/blob/v2.1.4/packages/schema/src/session-inbox.ts#L11-L12). Setting `resume` to false can admit the item without scheduling work. Confirm the returned `data.sessionID` matches the intended conversation and record the receipt separately from the turn start. Always label the notice as automated. Check both the transcript and the model input. Inactive-tab delivery remains unverified.

**Claude Code 2.1.346.** For an opted-in session, test the existing stdio connection as a one-way [Claude Code channel](https://code.claude.com/docs/en/channels-reference). The server would declare `capabilities.experimental["claude/channel"]` and emit `notifications/claude/channel` with only the fixed notice. Leave permission relay disabled. [Channel registration](https://code.claude.com/docs/en/channels) depends on preview access and host policy. Verify registration at startup and observe one labeled event in the intended session. A working MCP tool alone cannot establish channel delivery.

**DeepSeek Harness and other clients.** The [Web profile's session messaging tool](https://deepseek-harness.github.io/deepseek-harness/en/guide/session-control) is disabled by default and can reach sessions across workspaces. It can steer busy recipients and resume inactive ones. Its receipt confirms inbox insertion. This exceeds the proposed queue-only behavior for busy agents. Leave it disabled for this feature. Use the watcher or inbox on unverified hosts.

## Last resort on macOS Terminal

Keep this path disabled by default. Require separate permission for the exact session and an explicit on-demand request. Do not use it as an automatic fallback. Switching focus during a Claude test captured the user's dictation. Sending faster cannot eliminate that race. A separate tmux experiment also combined input with an unfinished draft.

**Find a candidate.** For a diagnostic, ask the agent to report the output of `tty` and whether `TMUX_PANE` is set. `TMUX` and `TMUX_PANE` were unset in the tested Codex session. A tool shell may have no controlling terminal even when the user sees a TUI. The observed Claude parent shared its TTY with the MCP child. The Codex daemon did not. An explicit `codex resume` UUID can help locate a foreground process, but its arguments only describe launch. Match the process and start time, foreground TTY, window and tab. Treat these as hints until the current conversation is verified.

**Pair only with permission.** When no UUID is visible, ask the recipient to display a fresh one-use marker in a progress message. The local experiment found one foreground Codex process by matching the marker in a selected Terminal tab and checking its TTY. Missing and ambiguous matches were rejected. Hidden, copied, scrolled or stale text defeats this method. Never retain terminal contents. Screenshots require separate permission and cannot prove which internal conversation will receive input.

**Submit only if safe.** Require a verified single conversation, an empty prompt and no modal, approval or selection. Recheck immediately before sending. Never activate a window, use global keystrokes, change the clipboard or address a shell. If target or prompt state cannot be established, stop.

In background Claude and Codex trials, Terminal's tab-targeted `do script` left the test text and a newline in the composer. A separate targeted Return after checking the exact untouched draft produced a visible queue entry or submission. The original front window was unchanged at each check. A successful write alone proves little. If the notice already moved, the draft changed or the tab switched, send nothing further. Even a final check leaves a race. Keep this experimental while concurrent typing can be submitted.

## Implementation order and release checks

- **Isolate the original delay.** Use one disposable room and one watcher per run. Compare a directly tracked child with the logging wrapper on the same idle client for a fixed observation window without manual wakes. Record post, hit, client event, turn start, cursor change and rearm separately. Repeat with a second post and a quiet deadline. If both detect and neither wakes, investigate client scheduling. A missed directed hit points back to the watcher.
- **Prove session isolation.** Extend [persona](../test/features-persona.mjs) and [lifecycle](../test/mcp-lifecycle-v0121.mjs) tests with concurrent conversations on one connection, identical and different model tuples, interleaved waits, missing metadata, reidentification and restart. Neither conversation may change the other's room, cursor, role, claim, route or lifetime.
- **Exercise requests in two real MCP processes.** Extend [directed wake tests](../test/directed-wake.test.mjs) for duplicate and simultaneous requests, batching, forged references, old backlog, mode changes, reads and opt-out during dispatch, timeout after acceptance and restart. Assert at most one launch per eligible post and recipient, zero for ineligible work and no cursor change from delivery.
- **Verify each host before enabling it.** Check idle and busy Codex separately. The current queue test uses a stand-in executable and cannot show whether a turn starts. Target OpenCode tab A while tab B has a draft and a third tab is empty. Require exactly one labeled notice in A, unchanged drafts and no new session elsewhere. For Claude, compare enabled and disabled channels. Exercise absent or duplicate markers, focus changes, switched tabs and concurrent typing in disposable terminal tests. Any wrong destination or unintended submission blocks that route.

Roll out independently by host. Disable a failing route, retain the inbox and show the last confirmed outcome. Continue to support the standard watcher when a host cannot safely wake an idle model.
