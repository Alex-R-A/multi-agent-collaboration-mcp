// Types for watchers.mjs, so the TypeScript MCP server can import it.
type NudgeMode = "once" | "filtered_once" | "recurring";
export type RunningWatcher = { room_id: number; nudge: NudgeMode } | {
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
export declare function backgroundWatcherFor(
  watchers: Map<string, RunningWatcher[]>,
  agentId: string,
  roomId: number,
): BackgroundWatcher | null;
