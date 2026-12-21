import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const stat = path => lstatSync(path, { throwIfNoEntry: false });

// Both commands park the original in an unnamed backup folder. Only admin
// stages "next" there. Refresh stages a named sibling of the destination.
export function checkSettingsRecovery(path, current) {
  if (current?.nlink === 1) return;
  const parent = dirname(path);
  if (!stat(parent)) return;
  const prefix = "." + basename(path) + ".agent-chat-";
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    const location = join(parent, entry.name);
    let staged;
    if (entry.isDirectory() && entry.name.startsWith(".agent-chat-settings-")) {
      // Completed backups contain previous alone. A first install interrupted
      // before publication has only next and no previous settings to recover.
      if (!current && !stat(join(location, "previous"))?.isFile()) continue;
      staged = join(location, "next");
    } else if (entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".tmp")) {
      staged = location;
    } else continue;
    const next = stat(staged);
    if (!next?.isFile() || (current && (next.dev !== current.dev || next.ino !== current.ino))) continue;
    throw new Error("Unfinished settings update near " + path +
      ". Wait for any active setup or refresh to finish. If interrupted, inspect " + staged +
      " and any .agent-chat-settings-*/previous backups before retrying. Settings unchanged.");
  }
}
