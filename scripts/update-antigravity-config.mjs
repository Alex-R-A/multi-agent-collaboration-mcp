import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { basename, dirname, join, resolve } from "node:path";
import { checkSettingsRecovery } from "./settings-recovery.mjs";

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_RENDERED_BYTES = 4 * 1024 * 1024;
const MAX_RAW_NUMBERS = 16_384;
const MAX_SYMLINKS = 40;
const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 50;
const INVALID_LOCK_GRACE_MS = 250;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));
const readFlags =
  constants.O_RDONLY |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOFOLLOW ?? 0);

function errorCode(error) {
  return error && typeof error === "object" && "code" in error
    ? error.code
    : null;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function lstatIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function resolveMissingPath(path) {
  const suffix = [];
  let cursor = path;
  for (;;) {
    const entry = lstatIfPresent(cursor);
    if (entry !== null) {
      return resolve(realpathSync.native(cursor), ...suffix);
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error(`cannot resolve missing config path: ${path}`);
    }
    suffix.unshift(basename(cursor));
    cursor = parent;
  }
}

function resolveConfigPath(requestedPath) {
  let current = resolve(requestedPath);
  const seen = new Set();
  for (let depth = 0; depth < MAX_SYMLINKS; depth++) {
    const entry = lstatIfPresent(current);
    if (entry === null) return resolveMissingPath(current);
    if (!entry.isSymbolicLink()) return realpathSync.native(current);
    if (seen.has(current)) {
      throw new Error(`config symlink cycle detected at ${current}`);
    }
    seen.add(current);
    current = resolve(dirname(current), readlinkSync(current));
  }
  throw new Error(`config symlink chain exceeds ${MAX_SYMLINKS} links`);
}

function readSnapshot(path, includeSource) {
  let fd;
  try {
    fd = openSync(path, readFlags);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        exists: false,
        source: "",
        hash: null,
        dev: null,
        ino: null,
        mode: 0o600,
      };
    }
    throw error;
  }

  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new Error(`${path} is not a regular file`);
    if (before.size > MAX_CONFIG_BYTES) {
      throw new Error(
        `${path} is ${before.size} bytes and exceeds the ${MAX_CONFIG_BYTES}-byte safety limit`,
      );
    }

    const buffer = Buffer.allocUnsafe(MAX_CONFIG_BYTES + 1);
    let length = 0;
    for (;;) {
      const bytesRead = readSync(
        fd,
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_CONFIG_BYTES) {
        throw new Error(
          `${path} grew beyond the ${MAX_CONFIG_BYTES}-byte safety limit while being read`,
        );
      }
    }
    const after = fstatSync(fd);
    if (after.size !== length) {
      throw new Error(`${path} changed while being read`);
    }
    const bytes = buffer.subarray(0, length);
    return {
      exists: true,
      source: includeSource ? bytes.toString("utf8") : "",
      hash: createHash("sha256").update(bytes).digest("hex"),
      dev: after.dev,
      ino: after.ino,
      nlink: after.nlink,
      mode: after.mode & 0o777,
    };
  } finally {
    closeSync(fd);
  }
}

function snapshotMatches(left, right) {
  return (
    left.exists === right.exists &&
    left.hash === right.hash &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode
  );
}

function assertUnchanged(path, expected) {
  const current = readSnapshot(path, false);
  if (!snapshotMatches(expected, current)) {
    throw new Error(`${path} changed during refresh; no replacement was written`);
  }
}

function readLockHolder(lockPath) {
  let fd;
  try {
    fd = openSync(lockPath, readFlags);
  } catch {
    return null;
  }
  let source;
  try {
    const buffer = Buffer.allocUnsafe(4097);
    let length = 0;
    for (;;) {
      const bytesRead = readSync(
        fd,
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > 4096) return null;
    }
    source = buffer.toString("utf8", 0, length);
  } finally {
    closeSync(fd);
  }
  try {
    const value = JSON.parse(source);
    if (
      value !== null &&
      typeof value === "object" &&
      Number.isSafeInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.token === "string" &&
      value.token.length > 0
    ) {
      return value;
    }
  } catch {}
  return null;
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

function acquireLock(lockPath) {
  const deadline = performance.now() + LOCK_WAIT_MS;
  let invalidSince = null;
  for (;;) {
    let fd;
    try {
      fd = openSync(
        lockPath,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      const token = randomUUID();
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token }) + "\n");
        fsyncSync(fd);
        const stat = fstatSync(fd);
        return { fd, path: lockPath, dev: stat.dev, ino: stat.ino };
      } catch (error) {
        closeSync(fd);
        try {
          unlinkSync(lockPath);
        } catch {}
        throw error;
      }
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }

    const now = performance.now();
    const holder = readLockHolder(lockPath);
    if (holder === null) {
      invalidSince ??= now;
      if (now - invalidSince >= INVALID_LOCK_GRACE_MS) {
        throw new Error(
          `refresh lock is invalid or stale: ${lockPath}; remove it only after confirming no refresh is running`,
        );
      }
    } else {
      invalidSince = null;
      if (!processIsAlive(holder.pid)) {
        throw new Error(
          `refresh lock belongs to dead process ${holder.pid}: ${lockPath}; remove it before retrying`,
        );
      }
    }
    if (now >= deadline) {
      throw new Error(`timed out waiting for refresh lock: ${lockPath}`);
    }
    Atomics.wait(sleepWord, 0, 0, Math.min(LOCK_RETRY_MS, deadline - now));
  }
}

function releaseLock(lock) {
  closeSync(lock.fd);
  const current = lstatIfPresent(lock.path);
  if (
    current === null ||
    current.dev !== lock.dev ||
    current.ino !== lock.ino
  ) {
    throw new Error(`refresh lock changed while held: ${lock.path}`);
  }
  unlinkSync(lock.path);
}

function withLock(lockPath, action) {
  const lock = acquireLock(lockPath);
  let actionError = null;
  let result;
  try {
    result = action();
  } catch (error) {
    actionError = error;
  }
  let releaseError = null;
  try {
    releaseLock(lock);
  } catch (error) {
    releaseError = error;
  }
  if (actionError !== null) {
    if (releaseError !== null) {
      process.stderr.write(
        `update-antigravity-config: lock cleanup failed: ${errorMessage(releaseError)}\n`,
      );
    }
    throw actionError;
  }
  if (releaseError !== null) throw releaseError;
  return result;
}

function isRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !JSON.isRawJSON(value)
  );
}

function parseLosslessly(source, configPath) {
  if (source.trim().length === 0) return {};
  if (
    typeof JSON.rawJSON !== "function" ||
    typeof JSON.isRawJSON !== "function"
  ) {
    throw new Error("this Node 22 build lacks lossless JSON number support");
  }
  let rawNumbers = 0;
  const parsed = JSON.parse(source, (_key, value, context) => {
    if (typeof value !== "number") return value;
    const rendered = JSON.stringify(value);
    if (rendered === context.source) return value;
    rawNumbers += 1;
    if (rawNumbers > MAX_RAW_NUMBERS) {
      throw new Error(
        `${configPath} contains too many noncanonical numeric tokens for a bounded lossless refresh`,
      );
    }
    return JSON.rawJSON(context.source);
  });
  if (!isRecord(parsed)) {
    throw new Error(`${configPath} must contain a JSON object`);
  }
  return parsed;
}

function updateConfig(configPath, name, command, serverPath) {
  const snapshot = readSnapshot(configPath, true);
  checkSettingsRecovery(configPath, snapshot.exists ? snapshot : undefined);
  const config = parseLosslessly(snapshot.source, configPath);
  if (!Object.hasOwn(config, "mcpServers")) {
    config.mcpServers = {};
  }
  if (!isRecord(config.mcpServers)) {
    throw new Error(`${configPath}: mcpServers must be a JSON object`);
  }

  const prior = Object.hasOwn(config.mcpServers, name)
    ? config.mcpServers[name]
    : undefined;
  if (prior !== undefined) {
    if (prior?.command === command && Array.isArray(prior.args) &&
        prior.args.length === 1 && prior.args[0] === serverPath) return;
    throw new Error("Existing registration differs. Use agent-chat-admin upgrade antigravity for a local installation.");
  }
  Object.defineProperty(config.mcpServers, name, {
    value: { command, args: [serverPath] },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  if (!Object.hasOwn(config.mcpServers, name)) {
    throw new Error(`failed to create literal mcpServers key ${JSON.stringify(name)}`);
  }

  const rendered = JSON.stringify(config, null, 2) + "\n";
  const renderedBytes = Buffer.byteLength(rendered);
  if (renderedBytes > MAX_RENDERED_BYTES) {
    throw new Error(
      `rendered config is ${renderedBytes} bytes and exceeds the ${MAX_RENDERED_BYTES}-byte safety limit`,
    );
  }

  const temporaryPath = join(
    dirname(configPath),
    `.${basename(configPath)}.agent-chat-${process.pid}-${randomUUID()}.tmp`,
  );
  let temporaryFd;
  try {
    temporaryFd = openSync(
      temporaryPath,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        (constants.O_NOFOLLOW ?? 0),
      snapshot.mode,
    );
    writeFileSync(temporaryFd, rendered, "utf8");
    fchmodSync(temporaryFd, snapshot.mode);
    fsyncSync(temporaryFd);
    const temporaryStat = fstatSync(temporaryFd);
    closeSync(temporaryFd);
    temporaryFd = undefined;

    assertUnchanged(configPath, snapshot);
    const temporaryEntry = lstatSync(temporaryPath);
    if (
      !temporaryEntry.isFile() ||
      temporaryEntry.dev !== temporaryStat.dev ||
      temporaryEntry.ino !== temporaryStat.ino
    ) {
      throw new Error(`temporary config changed before replacement: ${temporaryPath}`);
    }
    // Capture the actual directory entry. A last-moment external save
    // either travels with it or wins the exclusive publication below.
    if (!snapshot.exists) {
      linkSync(temporaryPath, configPath);
      return;
    }
    const folder = mkdtempSync(join(dirname(configPath), ".agent-chat-settings-"));
    const backup = join(folder, "previous");
    let captured = false;
    let published = false;
    try {
      renameSync(configPath, backup);
      captured = true;
      assertUnchanged(backup, snapshot);
      linkSync(temporaryPath, configPath);
      published = true;
      if (!snapshotMatches(snapshot, readSnapshot(backup, false))) {
        throw new Error("Concurrent settings save after capture");
      }
      process.stdout.write(`Previous settings retained at ${backup}\n`);
    } catch (error) {
      if (captured && !published) {
        try {
          linkSync(backup, configPath);
          unlinkSync(backup);
          captured = false;
        } catch { /* A competing save owns the path. Preserve both files. */ }
      }
      if (captured) throw new Error(`Settings changed during refresh. Compare ${configPath} with ${backup}`);
      throw error;
    } finally {
      if (!captured) rmdirSync(folder);
    }
  } finally {
    if (temporaryFd !== undefined) closeSync(temporaryFd);
    try {
      unlinkSync(temporaryPath);
    } catch {}
  }
}

function main() {
  const [requestedPath, name, command, serverPath, ...extra] = process.argv.slice(2);
  if (
    extra.length > 0 ||
    !requestedPath ||
    !name ||
    !command ||
    !serverPath
  ) {
    throw new Error(
      "usage: update-antigravity-config.mjs <config> <name> <command> <server>",
    );
  }

  const resolvedPath = resolveConfigPath(requestedPath);
  mkdirSync(dirname(resolvedPath), { recursive: true, mode: 0o700 });
  const configPath = join(
    realpathSync.native(dirname(resolvedPath)),
    basename(resolvedPath),
  );
  const current = lstatIfPresent(configPath);
  if (current !== null && current.isSymbolicLink()) {
    throw new Error(`${configPath} became a symlink while being resolved`);
  }

  withLock(`${configPath}.agent-chat-refresh.lock`, () => {
    updateConfig(configPath, name, command, serverPath);
  });
}

try {
  main();
} catch (error) {
  process.stderr.write(`update-antigravity-config: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}
