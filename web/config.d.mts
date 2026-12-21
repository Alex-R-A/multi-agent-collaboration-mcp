// Types for config.mjs, so the TypeScript MCP server can import it.
export declare const DEFAULT_VIEWER_PORT: number;
export declare const DEFAULT_MAX_WAIT_SECONDS: number;
export declare const HARD_MAX_WAIT_SECONDS: number;
export declare function windowsCodexTarget(env: NodeJS.ProcessEnv, args: string[]): { file: string; args: string[] };
export declare function checkLaunchArgs(serverUsage?: string): void;
export declare function resolveDbPath(env?: NodeJS.ProcessEnv): string;
export declare function configPath(env?: NodeJS.ProcessEnv): string | null;
export interface AgentChatConfig {
  configPath: string | null;
  dbPath: string;
  viewerMode: "on" | "off" | "default";
  viewerPort: number;
  maxWaitSeconds: number;
  watcherTimeoutSeconds: number | undefined;
  watcherIntervalSeconds: number | undefined;
}
export declare function loadConfig(env?: NodeJS.ProcessEnv): AgentChatConfig;
