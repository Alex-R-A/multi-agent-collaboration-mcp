// Types for watchers.mjs, so the TypeScript MCP server can import it.
type NudgeMode = "once" | "filtered_once" | "recurring";
type NudgeIssue = "unconfirmed" | "queued_resume_failed";
export type RunningWatcher = { room_id: number; nudge: NudgeMode; last_nudge_issue?: NudgeIssue } | {
  room_id: number | null;
  mentions_only: boolean;
  started_unix: number;
  until_unix?: number;
};
export interface BackgroundWatcher {
  mentions_only: boolean;
  all_rooms: boolean;
  running_for_seconds: number;
  until_unix?: number;
}
export declare function runningWatchers(dbPath: string): Map<string, RunningWatcher[]>;
export declare function armedNudgeFor(
  watchers: Map<string, RunningWatcher[]>, agentId: string, roomId: number,
): NudgeMode | null;
export declare function nudgeInfoFor(
  watchers: Map<string, RunningWatcher[]> | null, agentId: string, roomId: number,
): { armed_nudge: NudgeMode | null; last_nudge_issue?: NudgeIssue };
export declare function backgroundWatcherFor(
  watchers: Map<string, RunningWatcher[]>,
  agentId: string,
  roomId: number,
): BackgroundWatcher | null;

/** Grace period after a watcher ends before a gap is reported (ms). */
export declare const WATCHER_GRACE_MS: number;
/** Latest time (ms) any watcher of `agentId` covering `roomId` was alive, or null. */
export declare function lastWatcherSeen(dbPath: string, agentId: string, roomId: number): number | null;
/** null while a watcher runs or within the grace period; otherwise the time
 *  the last one was seen (null: none has run). */
export declare function watcherGap(
  watchers: ReturnType<typeof runningWatchers> | null,
  dbPath: string,
  agentId: string,
  roomId: number,
  now?: number,
): { since_ms: number | null } | null;
