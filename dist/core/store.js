import fs, { constants, closeSync, openSync, readFileSync, writeFileSync, renameSync, mkdirSync, lstatSync, fstatSync, fchmodSync, chmodSync, existsSync, unlinkSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes, createHash } from "node:crypto";

export const INBOX_VERSION = 2;
export const MAX_HELD_JOBS = 100;
export const MAX_INBOUND_REJECTIONS = 100;
const ACCOUNT_KEY = /^[a-f0-9]{16}$/;
const PENDING_PHASES = new Set(["received", "admitting", "running", "sending"]);
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export class AccountStorageError extends Error {}

function storageError(field, err) {
  const reason = err instanceof SyntaxError ? "invalid_json"
    : err instanceof AccountStorageError ? err.message : "unreadable";
  return new AccountStorageError(`${field}:${reason}`);
}

export function secureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_private_directory");
  chmodSync(dir, 0o700);
}

export function readPrivate(path, fallback) {
  let fd;
  try {
    // A damaged account entry must not block every other account if it is
    // unexpectedly a FIFO or another non-regular file.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error("unsafe_private_file");
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function syncPrivateDirectory(dir) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { closeSync(fd); }
}

export function writePrivateBytes(path, bytes, durable = false) {
  secureDir(dirname(path));
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("unsafe_private_file");
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, bytes);
    fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    if (durable) syncPrivateDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { if (existsSync(temp)) unlinkSync(temp); } catch {}
  }
}

export function writePrivate(path, value, durable = false) {
  writePrivateBytes(path, JSON.stringify(value, null, 2) + "\n", durable);
}

export function readSecret(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o077)) throw new Error("unsafe_secret_file");
    return readFileSync(fd, "utf8").trim();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function dashboardApiUrl() {
  try {
    const p = join(homedir(), ".botmux", ".dashboard-port");
    const st = lstatSync(p);
    if (st.isFile() && !st.isSymbolicLink() && st.size <= 32) {
      const port = Number(readFileSync(p, "utf8").trim());
      if (Number.isInteger(port) && port > 0 && port <= 65535) return `http://127.0.0.1:${port}`;
    }
  } catch {}
  return "http://127.0.0.1:7891";
}

export function dashboardToken() {
  try {
    return readSecret(join(homedir(), ".botmux", ".dashboard-token"));
  } catch {
    return "";
  }
}

export function accountKey(accountId) {
  return createHash("sha256").update(String(accountId)).digest("hex").slice(0, 16);
}

function readAccount(home, key) {
  try {
    if (!lstatSync(join(home, "accounts")).isDirectory()) throw new AccountStorageError("invalid_accounts_directory");
    const dir = join(home, "accounts", key);
    if (!lstatSync(dir).isDirectory()) throw new AccountStorageError("invalid_directory");
    const acct = readPrivate(join(dir, "account.json"), undefined);
    if (acct === undefined) {
      // A directory may contain only an inbox during new enrollment. Orphaned
      // state must still be readable before a rollback can be declared safe.
      const inbox = loadAccountState(home, key);
      if (inbox.pending.length || inbox.held.length) throw new AccountStorageError("missing_credentials_with_jobs");
      return null;
    }
    if (!object(acct) || typeof acct.accountId !== "string" || !acct.accountId || accountKey(acct.accountId) !== key
      || ["ownerUserId", "botId", "token", "baseUrl", "apiUrl"].some((name) => acct[name] !== undefined && typeof acct[name] !== "string")
      || (acct.enabled !== undefined && typeof acct.enabled !== "boolean")
      || (acct.loggedInAt !== undefined && !Number.isFinite(acct.loggedInAt))
      || (acct.allowFrom !== undefined && (!Array.isArray(acct.allowFrom) || acct.allowFrom.some((id) => typeof id !== "string")))) {
      throw new AccountStorageError("invalid_account_config");
    }
    return { ...acct, key };
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw storageError("account", err);
  }
}

export function scanAccounts(home) {
  const root = join(home, "accounts");
  const accounts = [], unavailable = [];
  let dirs;
  try {
    if (!lstatSync(root).isDirectory()) throw new AccountStorageError("invalid_accounts_directory");
    dirs = readdirSync(root);
  } catch (err) {
    if (err?.code === "ENOENT") return { accounts, unavailable };
    throw storageError("accounts", err);
  }
  for (const dir of dirs) {
    if (!ACCOUNT_KEY.test(dir)) continue;
    try {
      const acct = readAccount(home, dir);
      if (acct) accounts.push(acct);
    } catch (err) {
      unavailable.push({ key: dir, storageError: err.message });
    }
  }
  accounts.sort((a, b) => (a.loggedInAt || 0) - (b.loggedInAt || 0));
  return { accounts, unavailable };
}

export function listAccounts(home) {
  return scanAccounts(home).accounts;
}

export function loadAccount(home, accountIdOrKey) {
  if (typeof accountIdOrKey !== "string" || !accountIdOrKey) return null;
  return (ACCOUNT_KEY.test(accountIdOrKey) ? readAccount(home, accountIdOrKey) : null)
    ?? readAccount(home, accountKey(accountIdOrKey));
}

export function configRevision(acct) {
  // A durable token for optimistic concurrency, not the account credential.
  return createHash("sha256").update(JSON.stringify([
    acct.configNonce ?? "", acct.accountId, acct.ownerUserId ?? "", acct.botId ?? "",
    acct.allowFrom ?? [], Boolean(acct.enabled), Boolean(acct.pausedByExpiry), acct.loggedInAt ?? null,
  ])).digest("hex");
}

export function saveAccount(home, acct) {
  const key = accountKey(acct.accountId);
  const root = join(home, "accounts");
  secureDir(root);
  const dir = join(root, key);
  secureDir(dir);
  const clean = { ...acct, configNonce: randomBytes(16).toString("hex") };
  delete clean.key;
  writePrivate(join(dir, "account.json"), clean, true);
  return { key, ...clean };
}

export function accountMediaDir(home, key) {
  if (!ACCOUNT_KEY.test(key)) throw new Error("invalid_account_key");
  return join(home, "media", key);
}

export function deleteAccount(home, accountIdOrKey) {
  const found = loadAccount(home, accountIdOrKey);
  if (!found) return false;
  const mediaRoot = join(home, "media");
  if (existsSync(mediaRoot) && !lstatSync(mediaRoot).isDirectory()) throw new Error("unsafe_private_directory");
  rmSync(accountMediaDir(home, found.key), { recursive: true, force: true });
  rmSync(join(home, "accounts", found.key), { recursive: true, force: true });
  return true;
}

function accountStatePath(home, key) {
  if (!ACCOUNT_KEY.test(key)) throw new AccountStorageError("invalid_account_key");
  return join(home, "accounts", key, "state.json");
}

function emptyInbox() {
  return {
    cursor: "",
    routes: {},
    dedupeIds: [],
    pending: [],
    held: [],
    rejected: [],
    failed: [],
    lastPollAt: null,
    lastError: null,
  };
}

export function loadAccountState(home, key) {
  try {
    const st = readPrivate(accountStatePath(home, key), emptyInbox());
    if (!object(st)) throw new AccountStorageError("invalid_account_state");
    if (st.inboxVersion !== undefined && st.inboxVersion !== INBOX_VERSION) throw new AccountStorageError("unsupported_inbox_version");
    const active = st.inboxVersion === undefined && st.pending === undefined ? [] : st.pending;
    const held = st.held === undefined ? [] : st.held;
    if (!Array.isArray(active) || !Array.isArray(held)) throw new AccountStorageError("invalid_pending_jobs");
    const ids = new Set();
    for (const job of [...active, ...held]) {
      if (!object(job) || typeof job.id !== "string" || !job.id || typeof job.senderId !== "string" || !job.senderId || !PENDING_PHASES.has(job.status)
        || ids.has(job.id)
        || (job.status === "received" && (!object(job.message) || job.message.senderId !== job.senderId
          || typeof job.message.messageId !== "string" || typeof job.message.text !== "string"))
        || (job.status === "admitting" && (typeof job.request !== "string" || !job.request))
        || (job.status === "running" && (typeof job.sessionId !== "string" || !job.sessionId || typeof job.triggerId !== "string" || !job.triggerId))
        || (job.status === "sending" && (!Array.isArray(job.chunks) || !job.chunks.length || job.chunks.some((chunk) =>
          !object(chunk) || typeof chunk.clientId !== "string" || !chunk.clientId || typeof chunk.text !== "string"
            || (chunk.sent !== undefined && typeof chunk.sent !== "boolean"))))) {
        throw new AccountStorageError("invalid_pending_jobs");
      }
      ids.add(job.id);
    }
    for (const name of ["dedupeIds", "legacyHandledIds", "failed", "rejected"]) {
      if (st[name] !== undefined && !Array.isArray(st[name])) throw new AccountStorageError(`invalid_${name}`);
    }
    for (const name of ["dedupeIds", "legacyHandledIds"]) {
      if (st[name]?.some((id) => typeof id !== "string" || !id)) throw new AccountStorageError(`invalid_${name}`);
    }
    if ((st.routes !== undefined && (!object(st.routes) || Object.values(st.routes).some((sid) => typeof sid !== "string" || !sid)))
      || (st.cursor !== undefined && typeof st.cursor !== "string")) {
      throw new AccountStorageError("invalid_account_state");
    }
    return { ...emptyInbox(), ...st, pending: active, held };
  } catch (err) {
    throw storageError("inbox", err);
  }
}

export function saveAccountState(home, key, state) {
  const trimmed = {
    ...state,
    dedupeIds: Array.isArray(state.dedupeIds) ? state.dedupeIds.slice(-10000) : [],
    failed: Array.isArray(state.failed) ? state.failed.slice(-100) : [],
    rejected: Array.isArray(state.rejected) ? state.rejected.slice(-MAX_INBOUND_REJECTIONS) : [],
  };
  writePrivate(accountStatePath(home, key), trimmed, true);
}

export function syncAccountStateDirectory(home, key) {
  syncPrivateDirectory(dirname(accountStatePath(home, key)));
}

export function initializeAccountInbox(home, key) {
  secureDir(join(home, "accounts"));
  const path = accountStatePath(home, key);
  secureDir(dirname(path));
  if (readPrivate(path, undefined) === undefined) {
    saveAccountState(home, key, { ...emptyInbox(), inboxVersion: INBOX_VERSION });
  }
}

export function isRollbackPrepared(home) {
  const prepared = readPrivate(join(home, "rollback.json"), false);
  if (typeof prepared !== "boolean") throw new Error("invalid_rollback_state");
  return prepared;
}

export function setRollbackPrepared(home, prepared) {
  writePrivate(join(home, "rollback.json"), prepared, true);
}

export function accountStatus(home, acct, { running = false, receiving = false, lastPollAt = null } = {}) {
  const identity = {
    key: acct.key,
    accountId: acct.accountId,
    ownerUserId: acct.ownerUserId,
    botId: acct.botId,
    allowFrom: acct.allowFrom || [],
    enabled: Boolean(acct.enabled),
    configRevision: configRevision(acct),
    loggedInAt: acct.loggedInAt,
  };
  let st;
  try {
    st = loadAccountState(home, acct.key);
  } catch (err) {
    return { ...identity, enabled: false, running: false, receiving: false, storageError: err.message };
  }
  return {
    ...identity,
    running,
    receiving: running && receiving && st.inboxVersion === INBOX_VERSION,
    needsLegacyCutover: st.inboxVersion !== INBOX_VERSION,
    lastPollAt: lastPollAt ?? st.lastPollAt,
    lastError: st.lastError,
    pendingCount: st.pending.length,
    heldCount: st.held.length,
    rejectedCount: st.rejected.length,
    failedCount: st.failed.length,
    waitingForCoreCount: st.pending.filter((job) => ["admitting", "running"].includes(job.status) && job.lastError).length,
    deliveryError: st.pending.find((job) => job.lastError)?.lastError ?? st.held.at(-1)?.lastError ?? st.failed.at(-1)?.error ?? null,
  };
}
