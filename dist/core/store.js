import fs, { constants, closeSync, openSync, readFileSync, writeFileSync, renameSync, mkdirSync, lstatSync, fstatSync, fchmodSync, chmodSync, existsSync, unlinkSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes, createHash } from "node:crypto";

export const INBOX_VERSION = 2;
export const MAX_HELD_JOBS = 100;
export const MAX_INBOUND_REJECTIONS = 100;
const ACCOUNT_KEY = /^[a-f0-9]{16}$/;
const REPLACEMENT_ID = /^\.rebind-([a-f0-9]{16})-([a-f0-9]{16})-[a-f0-9]{32}$/;
const EXPIRY_CODE = /^ilink_(?:getupdates|send)_(?:ret|err)_-14$/;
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
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { closeSync(fd); }
}

async function syncPrivateDirectoryAsync(dir) {
  if (process.platform === "win32") return;
  const fd = await fs.promises.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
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

function readAccount(home, key, dir = join(home, "accounts", key)) {
  try {
    if (!lstatSync(join(home, "accounts")).isDirectory()) throw new AccountStorageError("invalid_accounts_directory");
    if (!lstatSync(dir).isDirectory()) throw new AccountStorageError("invalid_directory");
    const acct = readPrivate(join(dir, "account.json"), undefined);
    if (acct === undefined) {
      // A directory may contain only an inbox during new enrollment. Orphaned
      // state must still be readable before a rollback can be declared safe.
      const inbox = readAccountInbox(join(dir, "state.json"));
      if (inbox.pending.length || inbox.held.length) throw new AccountStorageError("missing_credentials_with_jobs");
      return null;
    }
    if (!object(acct) || typeof acct.accountId !== "string" || !acct.accountId || accountKey(acct.accountId) !== key
      || ["ownerUserId", "botId", "token", "baseUrl", "apiUrl"].some((name) => acct[name] !== undefined && typeof acct[name] !== "string")
      || (acct.enabled !== undefined && typeof acct.enabled !== "boolean")
      || (acct.replacedBy !== undefined && (typeof acct.replacedBy !== "string"
        || !ACCOUNT_KEY.test(acct.replacedBy) || acct.replacedBy === key || acct.enabled !== false))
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

export function deleteAccount(home, key) {
  // Callers pass an already resolved key. Do not hash a missing key as an ID.
  if (typeof key !== "string" || !ACCOUNT_KEY.test(key) || !readAccount(home, key)) return false;
  const mediaRoot = join(home, "media");
  const mediaStat = lstatSync(mediaRoot, { throwIfNoEntry: false });
  if (mediaStat && !mediaStat.isDirectory()) throw new Error("unsafe_private_directory");
  rmSync(accountMediaDir(home, key), { recursive: true, force: true });
  rmSync(join(home, "accounts", key), { recursive: true, force: true });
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

function assertFreshAccountAvailable(home, key) {
  if (lstatSync(dirname(accountStatePath(home, key)), { throwIfNoEntry: false })
    || lstatSync(accountMediaDir(home, key), { throwIfNoEntry: false })) {
    throw new AccountStorageError("rebind_target_exists");
  }
}

function replacementPaths(home, id) {
  const match = REPLACEMENT_ID.exec(id);
  if (!match || match[1] === match[2]) throw new AccountStorageError("rebind_recovery_conflict");
  const [, sourceKey, targetKey] = match;
  const root = join(home, "accounts"), mediaRoot = join(home, "media");
  return {
    id, sourceKey, targetKey, root, mediaRoot,
    source: join(root, sourceKey), target: join(root, targetKey), stage: join(root, `${id}.stage`),
    journal: join(root, `${id}.json`), retiredAccount: join(root, `${id}.old`),
    sourceMedia: accountMediaDir(home, sourceKey), retiredMedia: join(mediaRoot, `${id}.old`),
  };
}

const statIfPresent = path => lstatSync(path, { throwIfNoEntry: false });
const replacementConflict = () => new AccountStorageError("rebind_recovery_conflict");

function replacementRevision(acct) {
  // In addition to the editor revision, bind recovery to the exact
  // credentials and endpoints that were present when the scan committed.
  return createHash("sha256").update(JSON.stringify([
    configRevision(acct), acct.token ?? null, acct.baseUrl ?? null, acct.apiUrl ?? null,
  ])).digest("hex");
}

export function isSessionExpiredError(err) {
  return EXPIRY_CODE.test(String(err?.message || err));
}

export function assertReplaceableAccount(home, source, dir = join(home, "accounts", source.key)) {
  const inbox = readAccountInbox(join(dir, "state.json"));
  if (source.replacedBy || source.enabled !== false || source.pausedByExpiry !== true
    || typeof inbox.lastError !== "string" || !isSessionExpiredError(inbox.lastError)) {
    throw new AccountStorageError("renew_account_mismatch");
  }
  if (inbox.pending.length || inbox.held.length) throw new AccountStorageError("rebind_pending_jobs");
}

export function stageBindingReplacement(home, source, acct) {
  const targetKey = accountKey(acct.accountId);
  const p = replacementPaths(home, `.rebind-${source.key}-${targetKey}-${randomBytes(16).toString("hex")}`);
  const staged = { ...acct, configNonce: randomBytes(16).toString("hex") };
  const journal = {
    version: 1, phase: "prepared",
    sourceRevision: replacementRevision(source), targetRevision: replacementRevision(staged),
  };
  let ownsStage = false;
  try {
    secureDir(p.root);
    assertFreshAccountAvailable(home, targetKey);
    mkdirSync(p.stage, { mode: 0o700 });
    ownsStage = true;
    writePrivate(join(p.stage, "state.json"), { ...emptyInbox(), inboxVersion: INBOX_VERSION }, true);
    writePrivate(join(p.stage, "account.json"), staged, true);
    // Persist the staging name before installing an intent that refers to it.
    // Even a partially persisted journal write cannot outlive its staging data.
    syncPrivateDirectory(p.root);
    writePrivate(p.journal, journal, true);
  } catch (err) {
    if (!ownsStage) {
      if (err instanceof AccountStorageError) throw err;
      throw new AccountStorageError("rebind_prepare_failed", { cause: err });
    }
    let journalAbsent = false;
    try { journalAbsent = !statIfPresent(p.journal); } catch {}
    if (journalAbsent) {
      // This directory was exclusively created above; no account or media
      // from before the scan can be in it. A failed purge never blocks retry.
      void fs.promises.rm(p.stage, { recursive: true, force: true }).catch(() => {});
      throw new AccountStorageError("rebind_prepare_failed", { cause: err });
    }
    // A post-rename fsync error can leave a readable journal. If its presence
    // is uncertain, also register it so neither binding is overwritten.
    // Recovery checks and resyncs the intent before doing anything destructive.
  }
  return { id: p.id, sourceKey: p.sourceKey, targetKey: p.targetKey };
}

export function listBindingReplacements(home, { discardUncommitted = false } = {}) {
  const root = join(home, "accounts");
  const stat = statIfPresent(root);
  if (!stat) return [];
  if (!stat.isDirectory()) throw new AccountStorageError("invalid_accounts_directory");
  const entries = readdirSync(root);
  const names = new Set(entries);
  const transactions = [];
  for (const name of entries) {
    // An interrupted writePrivate may leave only the temporary intent file.
    // Never replay it: it was not installed at the journal name.
    const temporary = /^(.*)\.json\.[a-f0-9]{16}\.tmp$/.exec(name);
    if (discardUncommitted && temporary && REPLACEMENT_ID.test(temporary[1])) {
      void fs.promises.unlink(join(root, name)).catch(() => {});
      continue;
    }
    if (!name.endsWith(".json") && !name.endsWith(".stage")) continue;
    const id = name.slice(0, name.lastIndexOf("."));
    const match = REPLACEMENT_ID.exec(id);
    if (!match || match[1] === match[2]) continue;
    if (name.endsWith(".json")) transactions.push({ id, sourceKey: match[1], targetKey: match[2] });
    else if (discardUncommitted && !names.has(`${id}.json`) && !names.has(`${id}.old`)) {
      // Only our never-published staging namespace is eligible here. An
      // unrecognized/orphaned live account directory is not safe to reclaim.
      void fs.promises.rm(join(root, name), { recursive: true, force: true }).catch(() => {});
    }
  }
  return transactions;
}

function readReplacementJournal(p) {
  if (!statIfPresent(p.root)?.isDirectory()) throw replacementConflict();
  let journal;
  try { journal = readPrivate(p.journal, null); }
  catch (err) {
    if (err instanceof SyntaxError || err?.message === "unsafe_private_file") throw replacementConflict();
    throw err;
  }
  if (!journal || journal.version !== 1 || !["prepared", "cleanup"].includes(journal.phase)
    || [journal.sourceRevision, journal.targetRevision].some(v => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))) {
    throw replacementConflict();
  }
  return journal;
}

function existingMediaRoot(p) {
  const stat = statIfPresent(p.mediaRoot);
  if (stat && !stat.isDirectory()) throw new AccountStorageError("rebind_remove_unconfirmed");
  return Boolean(stat);
}

export function detachReplacedBinding(home, id, { published, fence }) {
  const p = replacementPaths(home, id);
  const journal = readReplacementJournal(p);
  // Repair ambiguous directory writes first, including an interrupted publish
  // or cleanup marker. In particular don't delete from a merely visible intent.
  syncPrivateDirectory(p.root);
  if (journal.phase === "cleanup") return;

  const stage = Boolean(statIfPresent(p.stage)), liveTarget = Boolean(statIfPresent(p.target));
  const source = Boolean(statIfPresent(p.source)), retired = Boolean(statIfPresent(p.retiredAccount));
  if (stage === liveTarget || source === retired || (stage && retired)) throw replacementConflict();
  const target = readAccount(home, p.targetKey, stage ? p.stage : p.target);
  const oldDir = source ? p.source : p.retiredAccount;
  const old = readAccount(home, p.sourceKey, oldDir);
  if (!target || !old || replacementRevision(target) !== journal.targetRevision || replacementRevision(old) !== journal.sourceRevision
    || !target.enabled || !target.token?.trim() || target.replacedBy || !old.ownerUserId?.trim() || !old.botId?.trim()
    || target.ownerUserId !== old.ownerUserId || target.botId !== old.botId) throw replacementConflict();
  assertReplaceableAccount(home, old, oldDir);
  if (listAccounts(home).some(a => a.key !== p.targetKey && a.enabled && a.ownerUserId === old.ownerUserId)) throw replacementConflict();
  const inbox = readAccountInbox(join(stage ? p.stage : p.target, "state.json"));
  if (inbox.inboxVersion !== INBOX_VERSION) throw replacementConflict();
  if (stage) {
    assertFreshAccountAvailable(home, p.targetKey);
    renameSync(p.stage, p.target);
    // Both names share a parent. Commit the complete new binding before
    // moving the only copy of any old data.
    syncPrivateDirectory(p.root);
  }
  published();
  const hasMedia = existingMediaRoot(p);
  const liveMedia = hasMedia && statIfPresent(p.sourceMedia);
  if (liveMedia && statIfPresent(p.retiredMedia)) throw replacementConflict();
  fence(p.sourceKey);
  if (source) renameSync(p.source, p.retiredAccount);
  if (liveMedia) renameSync(p.sourceMedia, p.retiredMedia);
  // Once detachment is durable no retry may touch the live source name
  // again, even if a new login later reuses that ID.
  syncPrivateDirectory(p.root);
  if (hasMedia) syncPrivateDirectory(p.mediaRoot);
  writePrivate(p.journal, { ...journal, phase: "cleanup" }, true);
  return target;
}

export async function purgeReplacedBinding(home, id) {
  const p = replacementPaths(home, id);
  if (readReplacementJournal(p).phase !== "cleanup") throw replacementConflict();
  const hasMedia = existingMediaRoot(p);
  // These are transaction-specific names, never the live account paths.
  // The recursive work runs off the service's event loop.
  if (hasMedia) {
    await fs.promises.rm(p.retiredMedia, { recursive: true, force: true });
    await syncPrivateDirectoryAsync(p.mediaRoot);
  }
  await fs.promises.rm(p.retiredAccount, { recursive: true, force: true });
  await syncPrivateDirectoryAsync(p.root);
  await fs.promises.unlink(p.journal);
  // At this point deletion itself is durable. If the journal reappears
  // after a crash it just repeats the same idempotent cleanup.
}

export function loadAccountState(home, key) {
  return readAccountInbox(accountStatePath(home, key));
}

function readAccountInbox(path) {
  try {
    const st = readPrivate(path, emptyInbox());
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
    pausedByExpiry: acct.pausedByExpiry === true,
    configRevision: configRevision(acct),
    loggedInAt: acct.loggedInAt,
    ...(acct.replacedBy ? { replacedBy: acct.replacedBy } : {}),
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
