export declare const PROCESS_STARTED_AT: string;
export declare function issueCode(error: unknown): string | undefined;
export declare function writeIssue(
  dbPath: string, source: "mcp" | "poller" | "viewer", event: string, detail?: Record<string, unknown>,
): void;
