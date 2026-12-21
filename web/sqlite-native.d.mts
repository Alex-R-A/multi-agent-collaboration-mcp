// Types for sqlite-native.mjs, so the TypeScript server, watcher and check can import it.
import type Database from "better-sqlite3";
export declare function requireNodeApi(napi?: number, version?: string): void;
export declare function glibcVersion(): string | undefined;
export declare function needsBundledSqlite(version: string | undefined): boolean;
export declare function sqliteBindingPath(options?: {
  /** null = not glibc; omitted = this machine's glibc. */
  glibc?: string | null;
  arch?: string;
  root?: string;
  installed?: string;
}): string | undefined;
export declare function openDatabase(path: string, options?: Database.Options): Database.Database;
export declare const AGENT_CHAT_APPLICATION_ID: number;
export declare function recoveryFile(path: string): string | undefined;
export declare function checkDbFiles(
  file: { path: string; dev: bigint; ino: bigint },
  options?: { allowEmpty?: boolean; tighten?: boolean },
): void;
