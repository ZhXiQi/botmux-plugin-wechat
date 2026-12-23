import { constants, closeSync, openSync, readFileSync, writeFileSync, fsyncSync, renameSync, mkdirSync, lstatSync, fstatSync, chmodSync, existsSync, unlinkSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes, createHash } from "node:crypto";

export function secureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_private_directory");
  chmodSync(dir, 0o700);
}

export function readPrivate(path, fallback) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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

export function writePrivateBytes(path, bytes) {
  secureDir(dirname(path));
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error("unsafe_private_file");
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  let fd;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    chmodSync(path, 0o600);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { if (existsSync(temp)) unlinkSync(temp); } catch {}
  }
}

export function writePrivate(path, value) {
  writePrivateBytes(path, JSON.stringify(value, null, 2) + "\n");
}

export function readSecret(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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

export function listAccounts(home) {
  const root = join(home, "accounts");
  if (!existsSync(root)) return [];
  const out = [];
  for (const dir of readdirSync(root)) {
    const p = join(root, dir, "account.json");
    const acct = readPrivate(p, null);
    if (acct && acct.accountId) out.push({ key: dir, ...acct });
  }
  out.sort((a, b) => (a.loggedInAt || 0) - (b.loggedInAt || 0));
  return out;
}

export function loadAccount(home, accountIdOrKey) {
  for (const a of listAccounts(home)) {
    if (a.accountId === accountIdOrKey || a.key === accountIdOrKey) return a;
  }
  return null;
}

export function saveAccount(home, acct) {
  const key = accountKey(acct.accountId);
  const dir = join(home, "accounts", key);
  secureDir(dir);
  const clean = { ...acct };
  delete clean.key;
  writePrivate(join(dir, "account.json"), clean);
  return { key, ...clean };
}

export function deleteAccount(home, accountIdOrKey) {
  const found = loadAccount(home, accountIdOrKey);
  if (!found) return false;
  rmSync(join(home, "accounts", found.key), { recursive: true, force: true });
  return true;
}

export function loadAccountState(home, key) {
  const st = readPrivate(join(home, "accounts", key, "state.json"), {
    cursor: "",
    routes: {},
    dedupeIds: [],
    pending: [],
    lastPollAt: null,
    lastError: null,
  });
  if (!Array.isArray(st.pending)) st.pending = [];
  if (!Array.isArray(st.dedupeIds)) st.dedupeIds = [];
  if (!st.routes || typeof st.routes !== "object") st.routes = {};
  return st;
}

export function saveAccountState(home, key, state) {
  const trimmed = {
    ...state,
    dedupeIds: Array.isArray(state.dedupeIds) ? state.dedupeIds.slice(-10000) : [],
  };
  writePrivate(join(home, "accounts", key, "state.json"), trimmed);
}
