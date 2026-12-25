import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import cli from "../dist/cli/index.js";
import { getSettings, saveSettings } from "../dist/server/settings.js";
import {
  INBOX_VERSION, accountKey, accountMediaDir, initializeAccountInbox, loadAccountState,
  readPrivate, saveAccount, saveAccountState, stageBindingReplacement, writePrivate, writePrivateBytes,
} from "../dist/core/store.js";

const owner = "owner@im.wechat";
const friend = "friend@im.wechat";
const accountId = "test-bot";
const botId = "bot-test";
const cdnOrigin = "https://novac2c.cdn.weixin.qq.com";
const qrRelay = "https://relay.weixin.qq.com";
const testOptions = { timeout: 15000 };
const dist = fileURLToPath(new URL("../dist/", import.meta.url));

function message(id, text, sender = owner) {
  return {
    message_type: 1,
    message_state: 2,
    message_id: id,
    from_user_id: sender,
    to_user_id: accountId,
    context_token: `context:${sender}:${id}`,
    item_list: [{ type: 1, text_item: { text } }],
  };
}

function withFile(msg, query) {
  msg.item_list.push({ type: 4, file_item: { file_name: "item.txt", media: { encrypt_query_param: query } } });
  return msg;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(predicate, description) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function json(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function fixture(t, allowFrom = [friend], { legacy = false, accountExists = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "botmux-wechat-test-"));
  const privateHome = join(root, "private");
  const { HOME, BOTMUX_PLUGIN_HOME, PORT } = process.env;
  const nativeFetch = globalThis.fetch;
  const batches = new Map();
  const waiters = new Map();
  const admissions = new Map();
  let plugin;
  let pluginUrl;
  let child;
  let generation = 0;
  let backend;
  const f = {
    privateHome, allowFrom, polls: [], triggers: [], resultRequests: [], sends: [], downloads: [],
    settingsApi: { config: { path: join(root, "config.json") } },
    // Hook an individual request or response without making any external call.
    holdTrigger: () => false,
    rejectAdmission: () => null,
    admissionReply: () => null,
    resultStatus: 200,
    resultReply: () => null,
    result: (turn) => ({ state: "completed", output: { content: turn.payload.envelope.rawText } }),
    sendResult: () => 200,
    mediaResult: () => Buffer.from("mock attachment"),
    confirmation: {},
    qrCodes: 0,
    qrPolls: [],
    qrReply: () => null,
    pollSnapshot: null,
    sendSnapshot: null,
    failPoll: null,
  };
  t.after(async () => {
    await f.stopProcess();
    f.pollSnapshot?.release.resolve();
    f.sendSnapshot?.release.resolve();
    await close(plugin);
    await close(backend);
    globalThis.fetch = nativeFetch;
    for (const [key, value] of Object.entries({ HOME, BOTMUX_PLUGIN_HOME, PORT })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  process.env.BOTMUX_PLUGIN_HOME = root;
  process.env.PORT = "0";
  backend = createHttpServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const payload = raw && JSON.parse(raw);
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/ilink/bot/getupdates") {
        const cursor = payload.get_updates_buf;
        f.polls.push({ cursor, token: req.headers.authorization });
        const error = f.failPoll?.(cursor);
        if (error) return json(res, 200, error);
        if (batches.has(cursor)) return updateResponse(res, batches.get(cursor));
        const wait = (waiters.get(cursor) || new Set()).add(res);
        waiters.set(cursor, wait);
        res.on("close", () => {
          wait.delete(res);
          if (!wait.size) waiters.delete(cursor);
        });
        return;
      }
      if (url.pathname === "/ilink/bot/sendmessage") {
        const sent = { ...payload.msg, token: req.headers.authorization };
        f.sends.push(sent);
        const result = await f.sendResult(sent);
        if (typeof result?.raw === "string") {
          res.writeHead(200, { "Content-Type": result.contentType || "application/json" });
          return res.end(result.raw);
        }
        return typeof result === "number" ? json(res, result, { ret: 0 }) : json(res, 200, result);
      }
      if (url.pathname === "/ilink/bot/get_bot_qrcode") {
        return json(res, 200, { qrcode: `test-qr-${++f.qrCodes}`, qrcode_img_content: "https://example.invalid/test-qr" });
      }
      if (url.pathname === "/ilink/bot/get_qrcode_status") {
        const custom = await f.qrReply(url);
        if (custom) return json(res, 200, custom);
        return json(res, 200, {
          status: "confirmed", ilink_bot_id: accountId, ilink_user_id: owner,
          bot_token: "renewed-token", baseurl: f.backendUrl,
          ...f.confirmation,
        });
      }
      if (url.pathname === "/api/trigger") {
        const { sessionId } = payload.target;
        const key = sessionId
          ? `${sessionId}:${payload.options.turnIdempotencyKey}` : payload.options.idempotencyKey;
        f.triggers.push({ raw, payload, key });
        const rejection = f.rejectAdmission(payload);
        if (rejection) return json(res, rejection.status, rejection.body);
        let turn = admissions.get(key);
        if (turn && turn.raw !== raw) {
          return json(res, 409, { ok: false, errorCode: "idempotency_conflict" });
        }
        if (sessionId && !turn && ![...admissions.values()].some((v) => v.sid === sessionId)) {
          return json(res, 404, { ok: false, errorCode: "session_not_found", error: "active session not found" });
        }
        if (!turn) {
          const i = admissions.size + 1;
          turn = { raw, payload, sid: sessionId || `session-${i}`, tid: `turn-${i}` };
          admissions.set(key, turn);
        }
        if (f.holdTrigger(turn)) return;
        const custom = f.admissionReply(turn);
        return custom ? json(res, custom.status, custom.body)
          : json(res, 200, { ok: true, target: { sessionId: turn.sid }, triggerId: turn.tid });
      }
      if (url.pathname.startsWith("/api/sessions/")) {
        const tid = url.searchParams.get("triggerId");
        f.resultRequests.push(tid);
        const turn = [...admissions.values()].find((v) => v.tid === tid);
        const custom = await f.resultReply(turn, tid);
        if (custom) return json(res, custom.status, custom.body);
        return json(res, f.resultStatus, f.resultStatus === 200 ? f.result(turn) : { errorCode: "daemon_offline" });
      }
      if (url.pathname === "/c2c/download") {
        f.downloads.push(url.searchParams.get("encrypted_query_param"));
        const body = f.mediaResult(f.downloads.at(-1));
        if (!body) return json(res, 500, {});
        return res.end(body);
      }
      json(res, 404, { error: "unhandled_mock_endpoint" });
    } catch (e) {
      json(res, 500, { error: String(e) });
    }
  });
  f.backendUrl = await listen(backend);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const local = [cdnOrigin, qrRelay].includes(url.origin) ? new URL(url.pathname + url.search, f.backendUrl) : url;
    assert.ok(local.origin === f.backendUrl || local.origin === pluginUrl, "integration tests only allow this fixture's endpoints");
    if (url.pathname.endsWith("/get_qrcode_status")) {
      f.qrPolls.push({ origin: url.origin, qrcode: url.searchParams.get("qrcode"), code: url.searchParams.get("verify_code") });
    }
    let snapshot;
    if (local.pathname.endsWith("/getupdates")) {
      snapshot = f.pollSnapshot;
      f.pollSnapshot = null;
    } else if (local.pathname.endsWith("/sendmessage")) {
      snapshot = f.sendSnapshot;
      f.sendSnapshot = null;
    }
    const response = await nativeFetch(local, init);
    if (!snapshot) return response;
    // Deliver a response already buffered by the transport even after cancellation.
    const body = await response.text();
    snapshot.captured.resolve();
    await snapshot.release.promise;
    return new Response(body, { status: response.status });
  };

  f.saved = { key: accountKey(accountId) };
  if (accountExists) {
    saveAccount(privateHome, {
      accountId, ownerUserId: owner, botId, allowFrom, token: "initial-token",
      baseUrl: f.backendUrl, apiUrl: f.backendUrl, enabled: true,
    });
    if (!legacy) initializeAccountInbox(privateHome, f.saved.key);
  }
  f.state = () => loadAccountState(privateHome, f.saved.key);
  f.start = async () => {
    // Bun ignores file-URL query strings when caching modules. Import a fresh
    // copy so service globals and the control credential are reset on restart.
    const instance = join(root, `instance-${++generation}`);
    await cp(dist, instance, { recursive: true });
    plugin = (await import(pathToFileURL(join(instance, "service", "server.js")).href)).createServer();
    pluginUrl = await listen(plugin);
    assert.equal(readPrivate(join(privateHome, "control.json")).port, plugin.address().port);
  };
  f.stop = async () => { await close(plugin); };
  f.startProcess = async (preload) => {
    const entry = fileURLToPath(new URL("../dist/service/server.js", import.meta.url));
    child = spawn(process.execPath, [...(preload ? ["--import", preload] : []), entry], {
      env: { ...process.env }, stdio: ["ignore", "ignore", "inherit"],
    });
    await once(child, "spawn");
    return child;
  };
  f.stopProcess = async (signal = "SIGTERM") => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill(signal);
    return await exited;
  };
  function updateResponse(res, batch) {
    if (typeof batch !== "string") return json(res, 200, batch);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(batch);
  }
  f.publish = (cursor, batch) => {
    batches.set(cursor, batch);
    for (const res of waiters.get(cursor) || []) updateResponse(res, batch);
    waiters.delete(cursor);
  };
  f.batch = (cursor, next, ...msgs) => f.publish(cursor, { ret: 0, get_updates_buf: next, msgs });
  f.requestControl = (action, method, raw, init = {}) => {
    const token = readPrivate(join(privateHome, "control.json")).token;
    return fetch(`${pluginUrl}/control/${action}`, {
      ...init, method, headers: { Authorization: `Bearer ${token}` }, body: raw,
    });
  };
  f.control = async (action, body, expectedStatus = 200) => {
    const res = await f.requestControl(action, body ? "POST" : "GET", body && JSON.stringify(body));
    const data = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(data));
    return data;
  };
  f.configure = async (patch, expectedStatus = 200) => {
    const { accounts } = await f.control("status");
    const { configRevision } = accounts.find((a) => a.key === f.saved.key);
    return f.control("configure", { account: f.saved.key, expectedRevision: configRevision, ...patch }, expectedStatus);
  };
  f.enable = (enabled) => f.configure({ enabled });
  return f;
}

test("separate contacts keep separate admissions and routes for matching message IDs", testOptions, async (t) => {
  const f = await fixture(t, [friend, "other", "another"]);
  f.mediaResult = (query) => Buffer.from(query);
  f.batch("", "c1",
    message(1, "same text"), message(1, "same text", friend), message(1, "same text"),
    withFile(message(2, "first text", "other"), "first attachment"),
    withFile(message(2, "second text", "another"), "second attachment"),
    message(3, "denied text", "not-allowed"),
  );
  f.batch("c1", "c2", message(1, "same text", friend));
  await f.start();
  await until(() => f.state().cursor === "c2" && f.state().dedupeIds.length === 4, "each authorized message to complete once");
  const st = f.state();
  assert.equal(f.triggers.length, 4);
  assert.equal(new Set(f.triggers.map((v) => v.payload.source.requestId)).size, 4);
  assert.equal(new Set(f.triggers.map((v) => v.key)).size, 4);
  assert.equal(new Set(Object.values(st.routes)).size, 4);
  assert.deepEqual(Object.fromEntries(f.sends.map((m) => [m.to_user_id, m.item_list[0].text_item.text])), {
    [owner]: "same text", [friend]: "same text", other: "first text", another: "second text",
  });
  const files = f.triggers.filter((v) => v.payload.envelope.rawText !== "same text")
    .map((v) => v.payload.instruction.match(/<file n="1" path="([^"]+)"/)[1]);
  assert.notEqual(files[0], files[1]);
  assert.deepEqual((await Promise.all(files.map((file) => readFile(file, "utf8")))).sort(), ["first attachment", "second attachment"]);
});

test("a voice message with a transcript delivers both text and decrypted audio to Core", testOptions, async (t) => {
  const f = await fixture(t);
  const transcript = "mock voice transcript";
  const key = Buffer.alloc(16, 7);
  const audio = Buffer.from("\x02#!SILK_V3\x02\x00ab");
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  f.mediaResult = (query) => query === "voice-cdn" ? encrypted : null;
  const msg = message(1, "");
  msg.item_list = [{
    type: 3, voice_item: {
      text: transcript, encode_type: 4,
      media: { encrypt_query_param: "voice-cdn", aes_key: key.toString("base64") },
    },
  }];
  f.batch("", "c1", msg);
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the voice reply to settle");

  assert.deepEqual(f.downloads, ["voice-cdn"]);
  assert.equal(f.triggers.length, 1);
  const { envelope, instruction } = f.triggers[0].payload;
  assert.equal(envelope.rawText, transcript);
  const attachment = instruction.match(/<voice n="1" path="([^"]+)" mime_type="audio\/silk" \/>/);
  assert.ok(attachment, "Core receives the voice attachment alongside the transcript");
  assert.ok(attachment[1].startsWith(accountMediaDir(f.privateHome, f.saved.key) + "/"));
  assert.ok(attachment[1].endsWith("/voice-1.silk"));
  assert.deepEqual(await readFile(attachment[1]), audio);
  assert.deepEqual(f.sends.map(m => m.item_list[0].text_item.text), [transcript]);
  assert.deepEqual(f.state().pending, []);
  assert.deepEqual(f.state().held, []);
  assert.deepEqual(f.state().failed, []);
});

test("pausing preserves unstarted jobs and resumes the same contact in order", testOptions, async (t) => {
  const f = await fixture(t);
  f.batch("", "c1", message(1, "first"), message(2, "second"));
  await f.start();
  await until(() => f.state().pending[0]?.status === "running", "the first admission");
  await f.enable(false);
  const paused = f.state();
  assert.equal(paused.cursor, "c1");
  assert.deepEqual(paused.pending.map((job) => job.status), ["running", "received"]);
  assert.equal(f.triggers.length, 1);
  assert.equal(f.sends.length, 0);
  await f.enable(true);
  await until(() => f.state().dedupeIds.length === 2, "both messages after resume");
  assert.equal(f.triggers.length, 2);
  assert.ok(f.triggers[1].payload.options.turnIdempotencyKey);
  assert.equal(f.triggers[1].payload.target.sessionId, f.state().routes[`${botId}:${owner}`]);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["first", "second"]);
});

test("a response buffered by a stopped poller cannot update state after resume", testOptions, async (t) => {
  const f = await fixture(t);
  const snapshot = { captured: deferred(), release: deferred() };
  f.pollSnapshot = snapshot;
  f.batch("", "old-cursor", message(1, "old response"));
  await f.start();
  await snapshot.captured.promise;
  try {
    await f.enable(false);
    f.batch("", "new-cursor", message(2, "new response"));
    await f.enable(true);
    await until(() => f.state().cursor === "new-cursor", "the new poller's cursor");
  } finally {
    snapshot.release.resolve();
  }
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "only the current message to complete");
  assert.equal(f.state().cursor, "new-cursor");
  assert.equal(f.triggers.length, 1);
  assert.equal(f.sends[0].item_list[0].text_item.text, "new response");
});

test("a rejected reply is recorded without blocking later messages", testOptions, async (t) => {
  const f = await fixture(t);
  f.sendResult = (m) => m.item_list[0].text_item.text === "invalid reply" ? 400 : 200;
  f.batch("", "c1", message(1, "invalid reply"));
  await f.start();
  await until(() => f.state().failed.length === 1, "the rejected reply to be recorded");
  f.batch("c1", "c2", message(2, "new contact", friend), message(3, "same contact"));
  await until(() => f.state().cursor === "c2" && f.state().dedupeIds.length === 3, "the later messages to complete");
  assert.deepEqual(f.state().pending, []);
  const failure = f.state().failed[0];
  assert.equal(failure.phase, "sending");
  assert.equal(failure.error, "ilink_http_400");
  assert.equal(f.sends.filter((m) => m.context_token.endsWith(":1")).length, 1);
  const status = (await f.control("status")).accounts[0];
  assert.equal(status.failedCount, 1);
  assert.equal(status.deliveryError, "ilink_http_400");
  assert.equal(status.lastError, null);
  assert.ok(!("pending" in status));
});

test("a stalled send does not stop the receive loop or another contact's replies", testOptions, async (t) => {
  const f = await fixture(t);
  const blocked = deferred();
  const release = deferred();
  f.sendResult = async (m) => {
    if (m.client_id !== "failed-send") return 200;
    blocked.resolve();
    await release.promise;
    return 500;
  };
  const st = f.state();
  st.pending.push({
    id: `${owner}:1`, senderId: owner, status: "sending", attempts: 7,
    chunks: [{ text: "stalled", clientId: "failed-send", sent: false }],
  });
  saveAccountState(f.privateHome, f.saved.key, st);
  await f.start();
  try {
    await blocked.promise;
    f.batch("", "c1", message(2, "other reply", friend));
    await until(() => f.state().dedupeIds.includes(`${friend}:2`), "the other contact to finish during a stalled send");
    assert.equal(f.state().cursor, "c1");
    assert.equal(f.state().failed.length, 0);
  } finally {
    release.resolve();
  }
  await until(() => f.state().held[0]?.lastError === "ilink_http_500", "the ambiguous delivery to be held");
  assert.deepEqual(f.state().failed, []);
  assert.ok(!f.state().dedupeIds.includes(`${owner}:1`));
});

test("a transient failure preserves chunk progress and backoff across a restart", testOptions, async (t) => {
  const f = await fixture(t);
  const answer = "A".repeat(3000) + "B".repeat(3000) + "C".repeat(50);
  let failOnce = true;
  f.result = () => ({ state: "completed", output: { content: answer } });
  f.sendResult = (m) => {
    if (m.item_list[0].text_item.text.startsWith("B") && failOnce) {
      failOnce = false;
      return 500;
    }
    return 200;
  };
  f.batch("", "c1", message(1, "long answer"));
  await f.start();
  const backoff = await until(() => f.state().pending.find((j) => j.attempts === 1), "persisted retry metadata");
  assert.deepEqual(backoff.chunks.map((chunk) => chunk.sent), [true, false, false]);
  assert.ok(backoff.nextAttemptAt > Date.now());
  await f.stop();
  await f.start();
  await until(() => f.state().dedupeIds.length === 1, "the remaining chunks after service restart");
  assert.equal(f.triggers.length, 1);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text[0]), ["A", "B", "B", "C"]);
  assert.equal(f.sends[1].client_id, f.sends[2].client_id);
  assert.notEqual(f.sends[0].client_id, f.sends[2].client_id);
});

test("a running turn can reply after a real plugin process is killed and restarted", testOptions, async (t) => {
  const f = await fixture(t);
  let polled = false;
  f.result = () => {
    polled = true;
    return { state: "running" };
  };
  f.batch("", "c1", message(1, "pending result"));
  await f.startProcess();
  await until(() => polled && f.state().pending[0]?.status === "running", "the persisted running turn to be polled");
  assert.deepEqual(await f.stopProcess("SIGKILL"), [null, "SIGKILL"]);
  f.result = () => ({ state: "completed", output: { content: "late answer" } });
  await f.startProcess();
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the late reply after restart");
  assert.equal(f.triggers.length, 1);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["late answer"]);
  assert.equal(f.state().cursor, "c1");
});

test("a lost admission response replays the exact stored request without another media fetch", testOptions, async (t) => {
  const f = await fixture(t);
  const attachment = withFile(message(1, "with attachment"), "test-param");
  f.holdTrigger = () => true;
  f.batch("", "c1", attachment);
  await f.start();
  const first = await until(() => f.triggers[0], "the first Core admission");
  const [job] = f.state().pending;
  assert.equal(job.status, "admitting");
  assert.equal(job.request, first.raw);
  assert.equal(job.message, undefined, "do not keep the CDN token in the prepared job");
  const [, path] = first.payload.instruction.match(/<file n="1" path="([^"]+)"/);
  assert.equal(await readFile(path, "utf8"), "mock attachment");

  await f.stop();
  f.holdTrigger = () => false;
  f.mediaResult = () => null;
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the reply from the recovered admission");
  assert.equal(f.triggers.length, 2);
  assert.equal(f.triggers[1].raw, first.raw);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.downloads, ["test-param"]);
});

test("a stale route falls back to a persisted fresh admission", testOptions, async (t) => {
  const f = await fixture(t);
  const st = f.state();
  st.routes[`${botId}:${owner}`] = "stale-session";
  saveAccountState(f.privateHome, f.saved.key, st);
  f.holdTrigger = () => true;
  f.batch("", "c1", message(1, "recover stale route"));
  await f.start();
  const fallback = await until(() => f.triggers[1], "the fresh fallback");
  const first = f.triggers[0].payload;
  assert.equal(first.target.sessionId, "stale-session");
  assert.equal(fallback.payload.target.sessionId, undefined);
  assert.equal(fallback.payload.options.idempotencyKey, first.options.turnIdempotencyKey);
  assert.equal(fallback.raw, f.state().pending[0].request);

  await f.stop();
  f.holdTrigger = () => false;
  await f.start();
  await until(() => f.state().dedupeIds.length === 1, "the persisted fallback to finish");
  assert.equal(f.triggers.length, 3);
  assert.equal(f.triggers[2].raw, fallback.raw);
  assert.equal(f.sends.length, 1);
});

test("renewal after -14 preserves the Bot and allowlist and resumes both contacts", testOptions, async (t) => {
  const f = await fixture(t);
  f.sendResult = (m) => m.token === "Bearer initial-token" ? { ret: -14 } : 200;
  f.batch("", "c1", message(1, "first"), message(2, "second", friend));
  await f.start();
  await until(() => f.state().lastError === "ilink_send_ret_-14", "credential-expired pause");
  const status = (await f.control("status")).accounts[0];
  assert.equal(status.enabled, false);
  assert.equal(status.running, false);
  assert.equal(f.state().pending.length, 2);
  assert.equal(f.state().pending.find((j) => j.status === "sending").attempts, 0);
  assert.equal(f.state().failed.length, 0);
  await f.control("login", { account: f.saved.key });
  await until(() => f.state().dedupeIds.length === 2, "both replies after renewal");
  const renewed = f.sends.filter((m) => m.token === "Bearer renewed-token");
  assert.deepEqual(renewed.map((m) => m.to_user_id).sort(), [owner, friend].sort());
  assert.equal(f.sends[0].client_id, renewed.find((m) => m.to_user_id === f.sends[0].to_user_id).client_id);
  const renewedStatus = (await f.control("status")).accounts[0];
  assert.deepEqual(renewedStatus.allowFrom, [friend]);
  assert.equal(renewedStatus.botId, botId);
  assert.equal(renewedStatus.failedCount, 0);
  assert.ok(f.polls.some((poll) => poll.token === "Bearer renewed-token"));
});

test("a -14 poll failure preserves the cursor and pause reason", testOptions, async (t) => {
  const f = await fixture(t);
  const st = f.state();
  st.cursor = "saved-cursor";
  saveAccountState(f.privateHome, f.saved.key, st);
  f.failPoll = () => ({ errcode: -14, get_updates_buf: "do-not-commit", msgs: [message(1, "do not stage")] });
  await f.start();
  await until(() => f.state().lastError === "ilink_getupdates_err_-14", "the poller to pause");
  const status = (await f.control("status")).accounts[0];
  assert.equal(status.enabled, false);
  assert.equal(status.running, false);
  assert.equal(f.state().cursor, "saved-cursor");
  assert.deepEqual(f.state().pending, []);
});

test("a rebind cannot resume a pending admission in the previous Bot", testOptions, async (t) => {
  const f = await fixture(t);
  f.holdTrigger = (turn) => turn.payload.target.botId === botId;
  f.batch("", "c1", message(1, "old bot"), message(2, "new bot"));
  await f.start();
  await until(() => f.triggers[0], "the admission to the old Bot");
  await f.configure({ botId: "replacement" });
  await until(() => f.state().dedupeIds.length === 2, "both prepared and unprepared jobs to settle");
  assert.equal(f.state().failed[0].error, "bot_binding_changed");
  assert.deepEqual(f.triggers.map((v) => v.payload.target.botId), [botId, "replacement"]);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["new bot"]);
});

test("upgrade detaches known shared routes but preserves existing valid pending chunks", testOptions, async (t) => {
  const f = await fixture(t, [friend, "other"], { legacy: true });
  saveAccountState(f.privateHome, f.saved.key, {
    cursor: "c1",
    routes: { [`${botId}:${owner}`]: "shared", [`${botId}:${friend}`]: "shared", [`${botId}:other`]: "isolated" },
    dedupeIds: [],
    pending: [
      { id: `${owner}:1`, senderId: owner, sessionId: "shared", status: "sending", chunks: [{ text: "shared", clientId: "discard" }] },
      { id: "other:2", senderId: "other", sessionId: "isolated", status: "sending", chunks: [
        { text: "already sent", clientId: "legacy-first", sent: true },
        { text: "not yet sent", clientId: "legacy-second", sent: false },
      ] },
    ],
  });
  await f.start();
  await until(() => f.state().dedupeIds.length === 2, "the valid legacy job to complete");
  assert.equal(f.state().failed[0].error, "shared_session_route");
  assert.deepEqual(f.state().routes, { [`${botId}:other`]: "isolated" });
  assert.deepEqual(f.sends.map((m) => m.client_id), ["legacy-second"]);
  assert.equal(f.polls.length, 0, "legacy delivery must not start inbound polling");
});

test("an explicit empty allowlist clears it on renewal without resuming a manual pause", testOptions, async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.enable(false);
  await f.control("login", { account: f.saved.key, allowFrom: [] });
  const status = await until(async () => {
    const res = await f.control("status");
    return res.login?.status === "confirmed" && res.accounts[0];
  }, "manual renewal");
  assert.deepEqual(status.allowFrom, []);
  assert.equal(status.botId, botId);
  assert.equal(status.enabled, false);
  assert.equal(status.receiving, false);
});

test("targeted renewal rejects a QR scan for a different account", testOptions, async (t) => {
  const f = await fixture(t);
  f.confirmation.ilink_bot_id = "different-wechat-account";
  await f.start();
  await f.control("login", { account: f.saved.key });
  const res = await until(async () => {
    const status = await f.control("status");
    return status.login?.status === "failed" && status;
  }, "a mismatched QR enrollment to be rejected");
  assert.equal(res.login.error, "renew_account_mismatch");
  assert.deepEqual(res.accounts.map((a) => a.accountId), [accountId]);
});

const newBindingId = "new-test-binding";
const newBindingKey = accountKey(newBindingId);
const bindingDir = (f, key) => join(f.privateHome, "accounts", key);
const accountRoot = f => join(f.privateHome, "accounts");
const replacementFiles = f => fs.readdirSync(accountRoot(f)).filter(name => name.startsWith(".rebind-"));

async function expiredBinding(t, { otherOwner } = {}) {
  const f = await fixture(t);
  const old = f.state();
  old.cursor = "expired-binding-cursor";
  old.routes = { [`${botId}:${owner}`]: "old-session" };
  old.dedupeIds = [`${owner}:1`];
  saveAccountState(f.privateHome, f.saved.key, old);
  f.failPoll = (cursor) => cursor === old.cursor ? { errcode: -14 } : null;
  f.confirmation.ilink_bot_id = newBindingId;
  if (otherOwner) {
    const other = saveAccount(f.privateHome, {
      accountId: "other-binding", ownerUserId: otherOwner, token: "other-token",
      enabled: true, botId, baseUrl: f.backendUrl, apiUrl: f.backendUrl,
    });
    initializeAccountInbox(f.privateHome, other.key);
    saveAccountState(f.privateHome, other.key, { ...loadAccountState(f.privateHome, other.key), cursor: "other-cursor" });
  }
  await f.start();
  await until(() => f.state().lastError === "ilink_getupdates_err_-14", "the old binding to pause on -14");
  return f;
}

function finishedScan(f) {
  return until(async () => {
    const { login } = await f.control("status");
    return ["confirmed", "failed", "expired", "cancelled"].includes(login.status) && login;
  }, "the QR confirmation decision");
}

async function scanForRebind(f, payload = { account: f.saved.key }) {
  await f.control("login", payload);
  return finishedScan(f);
}

function stageFixtureReplacement(f) {
  return stageBindingReplacement(f.privateHome, {
    ...readPrivate(join(bindingDir(f, f.saved.key), "account.json")), key: f.saved.key,
  }, {
    accountId: newBindingId, ownerUserId: owner, token: "renewed-token",
    botId, apiUrl: f.backendUrl, baseUrl: f.backendUrl, allowFrom: [],
    enabled: true, pausedByExpiry: false, loggedInAt: Date.now(),
  });
}

function delayNextQrConfirmation(f) {
  const entered = deferred(), release = deferred();
  f.qrReply = async () => {
    f.qrReply = () => null;
    entered.resolve();
    await release.promise;
    return null;
  };
  return { entered: entered.promise, release: release.resolve };
}

test("rescanning an expired binding automatically removes the old account after saving the new one", testOptions, async (t) => {
  const f = await expiredBinding(t, { otherOwner: "other-owner@im.wechat" });
  const oldDir = bindingDir(f, f.saved.key), newDir = bindingDir(f, newBindingKey);
  const oldAccount = await readFile(join(oldDir, "account.json"));
  const oldInbox = await readFile(join(oldDir, "state.json"));
  const media = accountMediaDir(f.privateHome, f.saved.key);
  await mkdir(media, { recursive: true });
  await writeFile(join(media, "old-attachment"), "remove only after the replacement is saved");
  const otherKey = accountKey("other-binding");
  const otherDir = bindingDir(f, otherKey);
  const otherAccount = await readFile(join(otherDir, "account.json"));
  const otherInbox = await readFile(join(otherDir, "state.json"));
  const otherFile = join(accountMediaDir(f.privateHome, otherKey), "keep.txt");
  writePrivateBytes(otherFile, "unrelated attachment");

  const scan = delayNextQrConfirmation(f);
  try {
    const started = await saveSettings(f.settingsApi, { action: "login", payload: { account: f.saved.key } });
    assert.equal(started.ok, true);
    await scan.entered;
    assert.equal((await f.control("status")).login.status, "wait");
    assert.equal(fs.existsSync(newDir), false);
    assert.deepEqual(await readFile(join(oldDir, "account.json")), oldAccount);
    assert.deepEqual(await readFile(join(oldDir, "state.json")), oldInbox);
    assert.equal(fs.existsSync(join(media, "old-attachment")), true);
  } finally {
    scan.release();
  }

  const login = await finishedScan(f);
  assert.equal(login.status, "confirmed");
  assert.equal(login.replaced, true);
  assert.equal(login.error, null);
  for (const field of ["qrUrl", "qrDataUrl", "challengeId"]) assert.equal(login[field], null);
  const confirmed = await getSettings(f.settingsApi);
  assert.doesNotMatch(JSON.stringify(confirmed), /initial-token|renewed-token/);
  const replacement = confirmed.accounts.find(a => a.key === newBindingKey);
  assert.ok(replacement.receiving && replacement.enabled);
  assert.equal(replacement.botId, botId);
  assert.deepEqual(replacement.allowFrom, []);
  assert.equal(confirmed.accounts.some(a => a.key === f.saved.key), false);
  assert.equal(confirmed.archivedAccounts, undefined);
  assert.equal(confirmed.accounts.find(a => a.key === otherKey).receiving, true);
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(fs.existsSync(media), false);
  assert.deepEqual(replacementFiles(f), []);
  assert.equal(readPrivate(join(newDir, "account.json")).replacedBy, undefined);
  assert.deepEqual(loadAccountState(f.privateHome, newBindingKey), {
    inboxVersion: INBOX_VERSION, cursor: "", routes: {}, dedupeIds: [], pending: [], held: [],
    rejected: [], failed: [], lastPollAt: null, lastError: null,
  });
  assert.equal(fs.existsSync(accountMediaDir(f.privateHome, newBindingKey)), false);

  const firstPoll = await until(() => f.polls.find(p => p.token === "Bearer renewed-token"), "the first poll for the new binding");
  assert.equal(firstPoll.cursor, "");
  const incoming = { ...message(1, "new binding reply"), to_user_id: newBindingId };
  const denied = { ...message(2, "old allowlist not inherited", friend), to_user_id: newBindingId };
  f.batch("", "new-binding-cursor", incoming, denied);
  await until(() => loadAccountState(f.privateHome, newBindingKey).dedupeIds.length === 1, "the new binding's reply to settle");
  assert.deepEqual(f.sends.map(m => [m.token, m.context_token, m.item_list[0].text_item.text]), [
    ["Bearer renewed-token", incoming.context_token, "new binding reply"],
  ]);
  assert.equal(f.triggers.length, 1);
  assert.equal(f.triggers[0].payload.target.sessionId, undefined);

  const oldRef = { account: f.saved.key };
  for (const [action, payload] of [
    ["login", oldRef],
    ["queue", { ...oldRef, action: "list" }],
  ]) assert.equal((await f.control(action, payload, 404)).error, "account_not_found");
  assert.deepEqual(await readFile(join(otherDir, "account.json")), otherAccount);
  assert.deepEqual(await readFile(join(otherDir, "state.json")), otherInbox);
  assert.equal(await readFile(otherFile, "utf8"), "unrelated attachment");

  await f.stop();
  const offline = JSON.parse(await cli["wechat:status"].run());
  assert.equal(offline.serviceRunning, false);
  assert.equal(offline.accounts.some(a => a.key === f.saved.key), false);
  assert.equal(offline.archivedAccounts, undefined);
  const pollOffset = f.polls.length;
  await f.start();
  await until(() => f.polls.slice(pollOffset).some(p => p.token === "Bearer renewed-token"), "replacement polling after restart");
  const restarted = await f.control("status");
  assert.equal(restarted.accounts.some(a => a.key === f.saved.key), false);
  assert.equal(restarted.archivedAccounts, undefined);
  assert.ok(f.polls.slice(pollOffset).every(p => p.token !== "Bearer initial-token"));
  assert.deepEqual((await readdir(join(f.privateHome, "accounts"))).sort(), [newBindingKey, otherKey].sort());
});

test("automatic replacement does not discard pending or held jobs", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const dir = bindingDir(f, f.saved.key);
  const old = f.state();
  const job = {
    id: `${owner}:2`, senderId: owner, status: "sending", contextToken: "old-binding-context",
    chunks: [{ text: "old reply", clientId: "old-2", sent: false }],
  };
  const oldAccount = await readFile(join(dir, "account.json"));
  const oldFile = join(accountMediaDir(f.privateHome, f.saved.key), "keep.txt");
  writePrivateBytes(oldFile, "keep old attachment");
  for (const queue of ["pending", "held"]) {
    saveAccountState(f.privateHome, f.saved.key, { ...old, [queue]: [job] });
    const oldInbox = await readFile(join(dir, "state.json"));
    const login = await scanForRebind(f);
    assert.equal(login.status, "failed");
    assert.equal(login.error, "rebind_pending_jobs");
    assert.deepEqual(await readFile(join(dir, "account.json")), oldAccount);
    assert.deepEqual(await readFile(join(dir, "state.json")), oldInbox);
    assert.equal(await readFile(oldFile, "utf8"), "keep old attachment");
    assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
  }
  assert.deepEqual(f.sends, []);
});

test("a separate enrollment never removes an expired binding", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const oldPath = join(bindingDir(f, f.saved.key), "account.json");
  const before = await readFile(oldPath);
  const login = await scanForRebind(f, { botId, baseUrl: f.backendUrl });
  assert.equal(login.status, "confirmed");
  assert.equal(login.replaced, undefined);
  const { accounts } = await f.control("status");
  assert.deepEqual(accounts.map(a => [a.key, a.enabled]), [[f.saved.key, false], [newBindingKey, true]]);
  assert.deepEqual(await readFile(oldPath), before);
});

test("legacy replaced bindings are not reactivated or silently deleted on restart", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const path = join(bindingDir(f, f.saved.key), "account.json");
  const source = saveAccount(f.privateHome, { ...readPrivate(path), replacedBy: newBindingKey });
  const old = f.state();
  old.held = [{
    id: `${owner}:2`, senderId: owner, status: "sending", chunks: [{ text: "old", clientId: "old-2" }],
  }];
  saveAccountState(f.privateHome, source.key, old);
  const files = await Promise.all([readFile(path), readFile(join(bindingDir(f, source.key), "state.json"))]);
  await f.stop();
  const offline = JSON.parse(await cli["wechat:status"].run());
  assert.equal(offline.accounts[0].replacedBy, newBindingKey);
  const pollOffset = f.polls.length;
  await f.start();
  const { accounts: [status] } = await f.control("status");
  assert.equal(status.replacedBy, newBindingKey);
  assert.deepEqual([status.enabled, status.running, status.receiving], [false, false, false]);
  assert.equal(f.polls.length, pollOffset);
  assert.equal((await f.control("login", { account: source.key }, 409)).error, "binding_replaced");
  assert.equal((await f.control("configure", { account: source.key, enabled: true, expectedRevision: status.configRevision }, 409)).error, "binding_replaced");
  assert.equal((await f.control("queue", { account: source.key, action: "list" })).held.length, 1);
  assert.equal((await f.control("queue", { account: source.key, action: "retry", job: old.held[0].id }, 409)).error, "binding_replaced");
  assert.equal((await f.control("rollback", { action: "prepare" }, 409)).error, "rollback_pending_jobs");
  assert.deepEqual(await Promise.all([readFile(path), readFile(join(bindingDir(f, source.key), "state.json"))]), files);
});

test("a different or missing scanner ID cannot recover an expired binding", testOptions, async (t) => {
  const f = await expiredBinding(t);
  for (const scanner of [friend, undefined, ""]) {
    f.confirmation.ilink_user_id = scanner;
    const login = await scanForRebind(f);
    assert.equal(login.status, "failed");
    assert.equal(login.error, "renew_account_mismatch");
    assert.equal(login.replaced, undefined);
  }
  assert.deepEqual((await f.control("status")).accounts.map(a => a.key), [f.saved.key]);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
});

test("a replacement is refused while another binding for the same owner is enabled", testOptions, async (t) => {
  const f = await expiredBinding(t, { otherOwner: owner });
  const login = await scanForRebind(f);
  assert.equal(login.status, "failed");
  assert.equal(login.error, "rebind_owner_already_active");
  assert.equal(login.replaced, undefined);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
});

test("new binding activation never overwrites a target that has acquired local state", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const collision = bindingDir(f, newBindingKey);
  const scan = delayNextQrConfirmation(f);
  let before;
  try {
    await f.control("login", { account: f.saved.key });
    await scan.entered;
    initializeAccountInbox(f.privateHome, newBindingKey);
    saveAccountState(f.privateHome, newBindingKey, { ...loadAccountState(f.privateHome, newBindingKey), cursor: "already-in-use" });
    before = await readFile(join(collision, "state.json"));
  } finally {
    scan.release();
  }
  assert.equal((await finishedScan(f)).error, "rebind_target_exists");
  assert.equal(fs.existsSync(join(collision, "account.json")), false);
  assert.deepEqual(await readFile(join(collision, "state.json")), before);
  assert.equal((await scanForRebind(f)).error, "rebind_target_exists");
});

test("a new binding cannot reuse an existing media directory", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const media = accountMediaDir(f.privateHome, newBindingKey);
  await mkdir(media, { recursive: true });
  await writeFile(join(media, "existing-attachment"), "keep original");
  assert.equal((await scanForRebind(f)).error, "rebind_target_exists");
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
  assert.equal(await readFile(join(media, "existing-attachment"), "utf8"), "keep original");
});

test("automatic replacement refuses a source configuration changed during the scan", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const scan = delayNextQrConfirmation(f);
  try {
    await f.control("login", { account: f.saved.key });
    await scan.entered;
    await f.configure({ allowFrom: [] });
  } finally {
    scan.release();
  }
  assert.equal((await finishedScan(f)).error, "account_config_changed");
  const status = await f.control("status");
  assert.equal(status.login.status, "failed");
  assert.deepEqual(status.accounts[0].allowFrom, []);
  assert.equal(status.accounts[0].enabled, false);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
});

test("a confirmation for a superseded rescan cannot remove an expired binding", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const scan = delayNextQrConfirmation(f);
  try {
    const first = await f.control("login", { account: f.saved.key });
    await scan.entered;
    f.qrReply = () => ({ status: "wait" });
    const second = await f.control("login", { account: f.saved.key });
    assert.notEqual(first.challengeId, second.challengeId);
    scan.release();
    const status = await f.control("status");
    assert.equal(status.login.status, "wait");
    assert.equal(status.login.challengeId, second.challengeId);
  } finally {
    scan.release();
  }
  assert.deepEqual(await readdir(join(f.privateHome, "accounts")), [f.saved.key]);
});

test("rollback preparation cancels an unconfirmed rescan", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const scan = delayNextQrConfirmation(f);
  try {
    await f.control("login", { account: f.saved.key });
    await scan.entered;
    const frozen = await f.control("rollback", { action: "prepare" });
    assert.equal(frozen.rollbackPrepared, true);
    assert.equal(frozen.login.status, "cancelled");
    assert.equal((await f.control("login", { account: f.saved.key }, 409)).error, "rollback_prepared");
  } finally {
    scan.release();
  }
  await f.control("rollback", { action: "cancel" });
  assert.equal((await f.control("status")).login.status, "cancelled");
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
});

test("a new QR enrollment starts receiving without a legacy cutover", testOptions, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  await f.start();
  await f.control("login", { botId, baseUrl: f.backendUrl });
  await until(() => f.polls.length > 0, "a new account's first poll");
  const { accounts: [acct] } = await f.control("status");
  assert.equal(acct.needsLegacyCutover, false);
  assert.equal(acct.receiving, true);
  assert.equal(f.state().inboxVersion, INBOX_VERSION);
});

test("an existing account cannot replay old messages until cutover is reviewed", testOptions, async (t) => {
  const f = await fixture(t, [friend], { legacy: true });
  f.batch("", "c1", message(1, "already admitted by v0.1.2"), message(1, "other contact with same ID", friend));
  await f.start();
  assert.equal((await f.control("status")).accounts[0].needsLegacyCutover, true);
  await f.control("cutover", { account: accountId }, 400);
  assert.deepEqual(f.polls, []);
  assert.deepEqual(f.triggers, []);
  assert.equal(f.state().cursor, "");
  await f.control("cutover", { account: accountId, reviewed: true, handled: [`${owner}:1`] });
  await until(() => f.state().dedupeIds.includes(`${friend}:1`), "only the unhandled contact to finish");
  assert.equal(f.state().cursor, "c1");
  assert.equal(f.triggers.length, 1);
  assert.equal(f.triggers[0].payload.envelope.rawText, "other contact with same ID");
  assert.deepEqual(f.sends.map((m) => m.to_user_id), [friend]);
  assert.ok(f.state().dedupeIds.includes(`${owner}:1`), "also leave a dedupe entry that v0.1.2 reads");
});

test("mixed legacy running and sending jobs drain before cutover without reopening a turn", testOptions, async (t) => {
  const f = await fixture(t, [friend], { legacy: true });
  const routes = { [`${botId}:${owner}`]: "legacy-running", [`${botId}:${friend}`]: "legacy-sending" };
  saveAccountState(f.privateHome, f.saved.key, {
    cursor: "legacy-cursor", routes,
    pending: [
      { id: `${owner}:1`, senderId: owner, status: "running", sessionId: "legacy-running", triggerId: "legacy-turn" },
      { id: `${friend}:1`, senderId: friend, status: "sending", sessionId: "legacy-sending", chunks: [
        { clientId: "legacy-first", text: "already sent", sent: true },
        { clientId: "legacy-last", text: "unfinished chunk", sent: false },
      ] },
    ],
  });
  const result = deferred();
  f.resultReply = async (_turn, tid) => {
    await result.promise;
    return { status: 200, body: { state: "completed", triggerId: tid, output: { content: "legacy result" } } };
  };
  await f.start();
  const cutover = { account: accountId, reviewed: true };
  try {
    assert.equal((await f.control("cutover", cutover, 409)).error, "cutover_pending_jobs");
    assert.equal((await f.control("status")).accounts[0].receiving, false);
  } finally {
    result.resolve();
  }
  await until(() => f.state().dedupeIds.length === 2, "both legacy jobs to drain");
  assert.deepEqual(f.polls, []);
  assert.deepEqual(f.triggers, []);
  assert.deepEqual(f.resultRequests, ["legacy-turn"]);
  assert.deepEqual(f.state().routes, routes);
  assert.equal(f.sends.length, 2);
  assert.ok(f.sends.some((msg) => msg.client_id === "legacy-last"));
  assert.ok(f.sends.some((msg) => msg.item_list[0].text_item.text === "legacy result"));
  await f.control("cutover", cutover);
  await until(() => f.polls.length === 1, "the first post-cutover poll");
  assert.equal(f.polls[0].cursor, "legacy-cursor");
  assert.deepEqual(f.state().routes, routes);
});

async function failDirectorySync(f, times, action, path = join(f.privateHome, "accounts", f.saved.key), skip = 0) {
  const directory = fs.statSync(path);
  const original = fs.fsyncSync;
  let failures = 0;
  fs.fsyncSync = (fd) => {
    const st = fs.fstatSync(fd);
    if (st.isDirectory() && st.dev === directory.dev && st.ino === directory.ino && failures < times) {
      if (skip > 0) skip--;
      else {
        failures++;
        throw Object.assign(new Error("injected directory fsync EIO"), { code: "EIO" });
      }
    }
    return original(fd);
  };
  try {
    await action();
    return failures;
  } finally {
    fs.fsyncSync = original;
  }
}

test("a failed pre-commit staging write leaves the old binding intact and the same target retryable", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await expiredBinding(t);
  const oldDir = bindingDir(f, f.saved.key);
  const oldAccount = await readFile(join(oldDir, "account.json"));
  const oldInbox = await readFile(join(oldDir, "state.json"));
  const oldMedia = join(accountMediaDir(f.privateHome, f.saved.key), "keep.txt");
  writePrivateBytes(oldMedia, "must survive an unsuccessful save");
  const sync = fs.fsyncSync;
  let failedStage = false;
  fs.fsyncSync = fd => {
    if (!failedStage && fs.fstatSync(fd).isDirectory() && replacementFiles(f).some(name => name.endsWith(".stage"))) {
      failedStage = true;
      throw Object.assign(new Error("injected staging directory fsync EIO"), { code: "EIO" });
    }
    return sync(fd);
  };
  try {
    const failed = await scanForRebind(f);
    assert.equal(failed.status, "failed");
    assert.equal(failed.error, "rebind_prepare_failed");
  } finally {
    fs.fsyncSync = sync;
  }
  assert.ok(failedStage);
  const status = await f.control("status");
  assert.equal(status.login.status, "failed");
  assert.equal(status.login.replaced, undefined);
  assert.deepEqual(status.accounts.map(a => a.key), [f.saved.key]);
  assert.equal(status.archivedAccounts, undefined);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
  assert.equal(status.replacements, undefined);
  assert.ok(f.polls.every(p => p.token !== "Bearer renewed-token"));
  assert.deepEqual(await readFile(join(oldDir, "account.json")), oldAccount);
  assert.deepEqual(await readFile(join(oldDir, "state.json")), oldInbox);
  assert.equal(await readFile(oldMedia, "utf8"), "must survive an unsuccessful save");
  assert.equal((await scanForRebind(f)).replaced, true);
  assert.equal(f.qrCodes, 2);
  await until(() => !replacementFiles(f).length, "temporary staging data to be removed");
});

test("a visible intent after fsync failure is retried without rescanning or activating the target early", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await expiredBinding(t);
  const oldDir = bindingDir(f, f.saved.key);
  const oldBytes = await readFile(join(oldDir, "account.json"));
  assert.equal(await failDirectorySync(f, 2, async () => {
    await f.control("login", { account: f.saved.key });
    const waiting = await until(async () => {
      const status = await f.control("status");
      return status.login?.error === "rebind_save_unconfirmed" && status;
    }, "unconfirmed intent");
    assert.equal(waiting.login.status, "replacing");
    assert.equal(waiting.login.replaced, undefined);
    assert.equal(waiting.replacements[0].status, "recovering");
    assert.deepEqual(waiting.accounts.map(a => a.key), [f.saved.key]);
    assert.deepEqual(await readFile(join(oldDir, "account.json")), oldBytes);
    assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
    assert.ok(f.polls.every(p => p.token !== "Bearer renewed-token"));
    assert.equal((await f.control("login", { account: f.saved.key }, 409)).error, "rebind_in_progress");
  }, accountRoot(f), 1), 2); // The staging directory name is already durable.
  assert.equal((await finishedScan(f)).replaced, true);
  assert.equal(f.qrCodes, 1);
  assert.deepEqual(replacementFiles(f), []);
});

test("startup resumes a replacement after publish was visible but directory sync failed", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await expiredBinding(t);
  const oldMedia = join(accountMediaDir(f.privateHome, f.saved.key), "old.txt");
  writePrivateBytes(oldMedia, "fixture original attachment");
  assert.equal(await failDirectorySync(f, 1, async () => {
    await f.control("login", { account: f.saved.key });
    const waiting = await until(async () => {
      const status = await f.control("status");
      return status.login?.error === "rebind_save_unconfirmed" && status;
    }, "a visible but unconfirmed publish");
    assert.equal(waiting.login.status, "replacing");
    assert.equal(waiting.accounts.find(a => a.key === newBindingKey).running, false);
    assert.equal(await readFile(oldMedia, "utf8"), "fixture original attachment");
    assert.ok(f.polls.every(p => p.token !== "Bearer renewed-token"));
    await f.stop();
  }, accountRoot(f), 3), 1); // Skip staging, intent commit and the pre-publish resync.
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), true);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), true);
  await f.start();
  const done = await until(async () => {
    const status = await f.control("status");
    return !status.replacements && status;
  }, "replacement recovery on startup");
  assert.deepEqual(done.accounts.map(a => a.key), [newBindingKey]);
  assert.equal(done.accounts[0].receiving, true);
  assert.equal(fs.existsSync(oldMedia), false);
  assert.deepEqual(replacementFiles(f), []);
  assert.equal(f.qrCodes, 1);
});

test("a staging parent sync failure cannot leave a committed intent or block another scan", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await expiredBinding(t);
  assert.equal(await failDirectorySync(f, 1, async () => {
    const login = await scanForRebind(f);
    assert.equal(login.status, "failed");
    assert.equal(login.error, "rebind_prepare_failed");
    assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), true);
    assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
    assert.ok(replacementFiles(f).every(name => name.endsWith(".stage")));
  }, accountRoot(f)), 1);
  assert.equal((await scanForRebind(f)).replaced, true);
  await until(() => !replacementFiles(f).length, "staging directories to be cleared");
});

test("a staged replacement with a committed intent survives restart before publish", testOptions, async (t) => {
  const f = await expiredBinding(t);
  await f.stop();
  const tx = stageFixtureReplacement(f);
  const off = JSON.parse(await cli["wechat:status"].run());
  assert.equal(off.serviceRunning, false);
  assert.deepEqual(off.replacements, [{ sourceKey: tx.sourceKey, targetKey: tx.targetKey, status: "pending_restart" }]);
  assert.ok(replacementFiles(f).includes(`${tx.id}.stage`));
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), true);
  assert.equal(fs.existsSync(bindingDir(f, newBindingKey)), false);
  await f.start();
  await until(() => f.polls.some(p => p.token === "Bearer renewed-token"), "a resumed target's first poll");
  await until(() => !replacementFiles(f).length, "recovered deletion");
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), false);
  assert.equal(f.qrCodes, 0);
});

test("replacement recovers when the service process exits immediately after publishing the target", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await expiredBinding(t);
  await f.stop();
  stageFixtureReplacement(f);
  const oldFile = join(accountMediaDir(f.privateHome, f.saved.key), "old.txt");
  writePrivateBytes(oldFile, "old data before detachment");
  const preload = join(f.privateHome, "fixture-exit-after-publish.mjs");
  await writeFile(preload, `
    import fs from "node:fs";
    const root = fs.statSync(${JSON.stringify(accountRoot(f))});
    const sync = fs.fsyncSync;
    fs.fsyncSync = fd => {
      sync(fd);
      const st = fs.fstatSync(fd);
      if (st.dev === root.dev && st.ino === root.ino
        && fs.existsSync(${JSON.stringify(bindingDir(f, newBindingKey))})
        && fs.existsSync(${JSON.stringify(bindingDir(f, f.saved.key))})) process.exit(73);
    };
  `);
  const child = await f.startProcess(preload);
  const exit = child.exitCode === null && child.signalCode === null
    ? await once(child, "exit") : [child.exitCode, child.signalCode];
  assert.deepEqual(exit, [73, null]);
  assert.equal(await readFile(oldFile, "utf8"), "old data before detachment");
  assert.ok(f.polls.every(p => p.token !== "Bearer renewed-token"));
  await f.start();
  await until(() => f.polls.some(p => p.token === "Bearer renewed-token"), "the published replacement after process exit");
  await until(() => !replacementFiles(f).length, "old data cleanup after process exit");
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), false);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(f.qrCodes, 0);
});

test("startup finishes partial detachment without losing the old media before recovery", testOptions, async (t) => {
  const f = await expiredBinding(t);
  await f.stop();
  const tx = stageFixtureReplacement(f);
  const oldMedia = join(accountMediaDir(f.privateHome, f.saved.key), "old.txt");
  writePrivateBytes(oldMedia, "media still at its live path");
  fs.renameSync(join(accountRoot(f), `${tx.id}.stage`), bindingDir(f, newBindingKey));
  fs.renameSync(bindingDir(f, f.saved.key), join(accountRoot(f), `${tx.id}.old`));
  assert.equal(await readFile(oldMedia, "utf8"), "media still at its live path");
  await f.start();
  await until(() => !replacementFiles(f).length, "partial detachment recovery");
  assert.equal(fs.existsSync(oldMedia), false);
  assert.equal((await f.control("status")).accounts[0].key, newBindingKey);
  assert.equal(f.qrCodes, 0);
});

test("startup discards only uncommitted staging names, not existing target state", testOptions, async (t) => {
  const f = await expiredBinding(t);
  await f.stop();
  const tx = stageFixtureReplacement(f);
  fs.renameSync(join(accountRoot(f), `${tx.id}.json`), join(accountRoot(f), `${tx.id}.json.${"a".repeat(16)}.tmp`));
  initializeAccountInbox(f.privateHome, newBindingKey);
  const liveFile = join(bindingDir(f, newBindingKey), "state.json");
  const existing = await readFile(liveFile);
  const off = JSON.parse(await cli["wechat:status"].run());
  assert.equal(off.replacements, undefined);
  assert.ok(replacementFiles(f).includes(`${tx.id}.stage`), "offline status must be read-only");
  await f.start();
  await until(() => !replacementFiles(f).length, "abandoned staging cleanup");
  assert.deepEqual(await readFile(liveFile), existing);
  assert.equal((await scanForRebind(f)).error, "rebind_target_exists");
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), true);
});

for (const conflict of ["changed configuration", "new held work"]) {
  test(`startup preserves the old binding and fences the target after ${conflict}`, testOptions, async (t) => {
    const f = await expiredBinding(t);
    await f.stop();
    const tx = stageFixtureReplacement(f);
    fs.renameSync(join(accountRoot(f), `${tx.id}.stage`), bindingDir(f, newBindingKey));
    const oldDir = bindingDir(f, f.saved.key);
    if (conflict === "changed configuration") {
      // A different credential under the same editor revision must also
      // block recovery.
      const acct = readPrivate(join(oldDir, "account.json"));
      writePrivate(join(oldDir, "account.json"), { ...acct, token: "changed-local-token" }, true);
    } else {
      saveAccountState(f.privateHome, f.saved.key, {
        ...f.state(),
        held: [{ id: "fixture-job", senderId: owner, status: "sending", chunks: [{ text: "old", clientId: "old" }] }],
      });
    }
    const oldMedia = join(accountMediaDir(f.privateHome, f.saved.key), "keep.txt");
    writePrivateBytes(oldMedia, "preserve on conflict");
    const before = await Promise.all([readFile(join(oldDir, "account.json")), readFile(join(oldDir, "state.json"))]);
    await f.start();
    const status = await f.control("status");
    assert.equal(status.replacements[0].error, "rebind_recovery_conflict");
    assert.equal(status.accounts.find(a => a.key === newBindingKey).running, false);
    assert.ok(f.polls.every(p => p.token !== "Bearer renewed-token"));
    assert.deepEqual(await Promise.all([readFile(join(oldDir, "account.json")), readFile(join(oldDir, "state.json"))]), before);
    assert.equal(await readFile(oldMedia, "utf8"), "preserve on conflict");
    assert.equal((await f.control("logout", { account: f.saved.key }, 409)).error, "rebind_in_progress");
    assert.equal((await f.control("rollback", { action: "prepare" }, 409)).error, "rebind_in_progress");
  });
}

test("old-media purge does not block iLink polling, replies or control requests", testOptions, async (t) => {
  const f = await expiredBinding(t, { otherOwner: "other-owner@im.wechat" });
  writePrivateBytes(join(accountMediaDir(f.privateHome, f.saved.key), "old.txt"), "fixture old media");
  const originalRm = fs.promises.rm;
  const release = deferred();
  let purged;
  fs.promises.rm = async (path, options) => {
    if (String(path).startsWith(join(f.privateHome, "media", ".rebind-"))) {
      purged = path;
      await release.promise;
    }
    return originalRm(path, options);
  };
  try {
    await f.control("login", { account: f.saved.key });
    await until(() => purged, "asynchronous media cleanup to start");
    const waiting = await f.control("status");
    assert.equal(waiting.login.status, "replacing");
    assert.equal(waiting.login.replaced, undefined);
    assert.equal(waiting.replacements[0].status, "cleanup");
    assert.equal(waiting.accounts.find(a => a.key === newBindingKey).receiving, true);
    assert.equal(waiting.accounts.some(a => a.key === f.saved.key), false);
    assert.equal(fs.existsSync(purged), true);
    const incoming = { ...message(77, "other account reply", "other-owner@im.wechat"), to_user_id: "other-binding" };
    f.batch("other-cursor", "other-advanced", incoming);
    await until(() => loadAccountState(f.privateHome, accountKey("other-binding")).dedupeIds.includes(`${incoming.from_user_id}:77`),
      "unrelated account to settle its reply during cleanup");
    assert.deepEqual(f.sends.map(m => [m.token, m.item_list[0].text_item.text]), [["Bearer other-token", "other account reply"]]);
    assert.equal((await f.control("status")).login.status, "replacing");
  } finally {
    fs.promises.rm = originalRm;
    release.resolve();
  }
  assert.equal((await finishedScan(f)).replaced, true);
  assert.equal(fs.existsSync(purged), false);
  assert.deepEqual(replacementFiles(f), []);
});

test("a cleanup write error cannot report success and is retried at startup", testOptions, async (t) => {
  const f = await expiredBinding(t);
  const oldMedia = join(accountMediaDir(f.privateHome, f.saved.key), "old.txt");
  writePrivateBytes(oldMedia, "retry media removal");
  const originalRm = fs.promises.rm;
  let failedPath;
  fs.promises.rm = async (path, options) => {
    if (String(path).startsWith(join(f.privateHome, "media", ".rebind-"))) {
      failedPath = path;
      throw Object.assign(new Error("fixture cleanup EIO"), { code: "EIO" });
    }
    return originalRm(path, options);
  };
  try {
    await f.control("login", { account: f.saved.key });
    const status = await until(async () => {
      const current = await f.control("status");
      return current.replacements?.[0]?.error === "rebind_remove_unconfirmed" && current;
    }, "cleanup error to surface");
    assert.equal(status.login.status, "replacing");
    assert.equal(status.login.replaced, undefined);
    assert.equal(status.replacements[0].status, "cleanup");
    assert.equal(status.accounts.find(a => a.key === newBindingKey).receiving, true);
    assert.equal(await readFile(join(failedPath, "old.txt"), "utf8"), "retry media removal");
    await f.stop();
  } finally {
    fs.promises.rm = originalRm;
  }
  await f.start();
  await until(() => !replacementFiles(f).length, "cleanup retry on startup");
  assert.equal(fs.existsSync(failedPath), false);
  assert.equal(fs.existsSync(bindingDir(f, f.saved.key)), false);
  assert.equal((await f.control("status")).accounts[0].key, newBindingKey);
  assert.equal(f.qrCodes, 1);
});

async function failDisableAfterRename(f) {
  assert.equal(await failDirectorySync(f, 1, async () => {
    const response = await f.configure({ enabled: false }, 500);
    assert.equal(response.error, "injected directory fsync EIO");
  }), 1);
  assert.equal(readPrivate(join(f.privateHome, "accounts", f.saved.key, "account.json")).enabled, false);
}

test("reenabling after a post-rename disable error resumes polling and drains the saved queue", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t);
  const poll = { captured: deferred(), release: deferred() };
  const send = { captured: deferred(), release: deferred() };
  f.pollSnapshot = poll;
  f.sendSnapshot = send;
  const st = f.state();
  st.cursor = "saved-cursor";
  st.pending = ["in-flight", "queued"].map((name, i) => ({
    id: `${owner}:${i + 1}`, senderId: owner, status: "sending",
    chunks: [{ clientId: name, text: name, sent: false }],
  }));
  saveAccountState(f.privateHome, f.saved.key, st);
  f.batch("saved-cursor", "saved-cursor"); // No inbound work to wake delivery after enable.

  await f.start();
  try {
    await Promise.all([poll.captured.promise, send.captured.promise]);
    await failDisableAfterRename(f);
  } finally {
    // Let the old poll and the in-flight send settle while still disabled.
    // Settling the send also wakes the old scheduler so it observes the pause.
    poll.release.resolve();
    send.release.resolve();
  }
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the in-flight acknowledgment during pause");
  assert.deepEqual(f.state().pending.map((job) => job.id), [`${owner}:2`]);
  assert.deepEqual(f.sends.map((m) => m.client_id), ["in-flight"]);
  assert.equal(f.polls.length, 1);

  const { accounts: [resumed] } = await f.enable(true);
  assert.equal(resumed.receiving, true);
  await until(() => f.polls.length > 1, "polling to resume");
  assert.equal(f.polls[1].cursor, "saved-cursor");
  await until(() => f.state().pending.length === 0, "the saved reply to drain without new inbound work");
  assert.deepEqual(f.sends.map((m) => m.client_id), ["in-flight", "queued"]);
  assert.deepEqual(f.triggers, []);
});

test("a post-rename disable error fences the old poll before an immediate reenable", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t);
  const snapshot = { captured: deferred(), release: deferred() };
  f.pollSnapshot = snapshot;
  f.batch("", "old-cursor", message(1, "old response"));
  await f.start();
  try {
    await snapshot.captured.promise;
    await failDisableAfterRename(f);
    f.batch("", "new-cursor", message(2, "current response"));
    await f.enable(true);
    await until(() => f.state().cursor === "new-cursor", "the new poll before the old response settles");
  } finally {
    snapshot.release.resolve();
  }
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "only the current message to complete");
  assert.equal(f.state().cursor, "new-cursor");
  assert.deepEqual(f.triggers.map(({ payload }) => payload.envelope.rawText), ["current response"]);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["current response"]);
});

test("cutover recovers from a single post-rename sync error without restarting an active poller", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t, [friend], { legacy: true });
  const handled = `${owner}:1`;
  const body = { account: accountId, reviewed: true, handled: [handled] };
  await f.start();
  assert.deepEqual(f.polls, []);
  assert.equal(await failDirectorySync(f, 1, async () => {
    const { accounts: [account] } = await f.control("cutover", body);
    assert.equal(account.receiving, true);
  }), 1);
  await until(() => f.polls.length === 1, "the first poll after the recovered cutover");
  assert.deepEqual(f.state().legacyHandledIds, [handled]);
  assert.equal(f.state().cursor, "");

  await f.control("cutover", body);
  f.batch("", "c1", message(1, "already handled"), message(1, "new contact", friend));
  await until(() => f.state().dedupeIds.includes(`${friend}:1`), "the unhandled message");
  assert.equal(f.polls.filter((p) => p.cursor === "").length, 1);
  assert.equal(f.triggers.length, 1);
  assert.equal(f.state().cursor, "c1");
});

test("cutover retry resumes a visible v2 inbox after persistent sync errors without reporting false online status", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t, [friend], { legacy: true });
  const original = f.state();
  original.cursor = "saved-cursor";
  saveAccountState(f.privateHome, f.saved.key, original);
  const handled = `${owner}:1`;
  const body = { account: accountId, reviewed: true, handled: [handled] };
  await f.start();
  const failures = await failDirectorySync(f, Infinity, async () => {
    await f.control("cutover", body, 500);
    assert.equal(f.state().inboxVersion, INBOX_VERSION, "the rename already published the reviewed marker");
    const { accounts: [account] } = await f.control("status");
    assert.equal(account.running, true, "the delivery worker is still running");
    assert.equal(account.receiving, false, "no receive loop started");
    assert.deepEqual(f.polls, []);
  });
  assert.ok(failures >= 1);
  await f.control("cutover", { ...body, handled: [`${owner}:2`] }, 409);
  assert.deepEqual(f.state().legacyHandledIds, [handled]);
  assert.deepEqual(f.polls, []);
  assert.deepEqual(f.triggers, []);
  assert.equal((await f.control("cutover", body)).accounts[0].receiving, true);
  await until(() => f.polls.length === 1, "polling resumed from the saved cursor");
  assert.equal(f.polls[0].cursor, "saved-cursor");
});

test("rollback refuses pending jobs and freezes an empty inbox across restart", testOptions, async (t) => {
  const f = await fixture(t);
  f.holdTrigger = () => true;
  f.batch("", "c1", message(1, "pending admission"));
  await f.start();
  await until(() => f.triggers.length === 1, "the pending admission");
  const blocked = await f.control("rollback", { action: "prepare" }, 409);
  assert.equal(blocked.error, "rollback_pending_jobs");
  assert.deepEqual(blocked.accounts, [f.saved.key]);
  assert.equal((await f.control("status")).rollbackPrepared, false);

  await f.stop();
  f.holdTrigger = () => false;
  await f.start();
  await until(() => f.state().pending.length === 0, "the recovered admission to drain");
  assert.equal((await f.control("rollback", { action: "prepare" })).rollbackPrepared, true);
  const polls = f.polls.length;

  await f.stop();
  f.batch("c1", "c2", message(2, "new input after rollback preparation"));
  await f.start();
  const frozen = await f.control("status");
  assert.equal(frozen.rollbackPrepared, true);
  assert.equal(frozen.accounts[0].receiving, false);
  assert.equal(f.state().cursor, "c1");
  assert.equal(f.polls.length, polls);
  const cancelled = await f.control("rollback", { action: "cancel" });
  assert.equal(cancelled.rollbackPrepared, false);
  assert.equal(cancelled.accounts[0].needsLegacyCutover, true, "the old service could have run in between");
  await f.control("cutover", { account: accountId, reviewed: true });
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "new input after cutover");
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["pending admission", "new input after rollback preparation"]);
});

test("a failed rollback freeze keeps receiving stopped until a durable retry", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t);
  await f.start();
  await until(() => f.polls.length === 1, "the initial poll");
  const prepare = { action: "prepare" };
  const failures = await failDirectorySync(f, Infinity, async () => {
    await f.control("rollback", prepare, 500);
    assert.equal(readPrivate(join(f.privateHome, "rollback.json")), true, "the marker was renamed");
    const status = await f.control("status");
    assert.equal(status.rollbackPrepared, true);
    assert.equal(status.rollbackDurable, false);
    assert.equal(status.accounts[0].receiving, false);
    f.batch("", "should-not-be-committed", message(1, "still frozen"));
    await f.control("rollback", prepare, 500);
    assert.equal(f.state().cursor, "");
    assert.deepEqual(f.state().pending, []);
    assert.deepEqual(f.triggers, []);
  }, f.privateHome);
  assert.ok(failures >= 2);
  assert.equal((await f.control("rollback", prepare)).rollbackDurable, true);
  await f.stop();
  await f.start();
  assert.equal((await f.control("status")).rollbackPrepared, true);
  assert.equal(f.polls.length, 1);
});

test("a long-running Core turn keeps its receipt and can deliver after operator retry", testOptions, async (t) => {
  const f = await fixture(t);
  const id = `${owner}:1`;
  f.result = (turn) => ({ state: "completed", output: { content: turn.payload.envelope.rawText } });
  f.resultReply = (turn, tid) => tid === "turn-1" ? { status: 200, body: { state: "running", triggerId: tid } } : null;
  f.batch("", "c1", message(1, "takes a while"), message(2, "next turn"));
  await f.start();
  await until(() => f.state().pending[0]?.status === "running", "the preserved Core receipt");
  await f.stop();
  const st = f.state();
  const first = st.pending[0];
  first.createdAt = Date.now() - 11 * 60 * 1000;
  first.nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, st);
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the next job not to wait forever");
  const [held] = f.state().held;
  assert.equal(held.id, id);
  assert.equal(held.sessionId, first.sessionId);
  assert.equal(held.triggerId, first.triggerId);
  assert.equal(held.lastError, "core_result_wait_timeout");
  assert.ok(!f.state().dedupeIds.includes(id));
  f.resultReply = () => null;
  await f.control("queue", { action: "retry", account: accountId, job: id });
  await until(() => f.state().dedupeIds.includes(id), "the original result to be delivered");
  assert.equal(f.triggers.length, 2, "retry polls the receipt; it does not submit another turn");
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["next turn", "takes a while"]);
});

test("eight transient admission failures hold the exact request, then it can recover after restart", testOptions, async (t) => {
  const f = await fixture(t);
  const text = "retry this same request";
  const id = `${owner}:1`;
  // This is HTTP 503 even though Core uses the same error code as a definite
  // 400 rejection. The first attempt must back off rather than hold or finish.
  f.admissionReply = (turn) => turn.payload.envelope.rawText === text
    ? { status: 503, body: { ok: false, errorCode: "bot_not_found" } } : null;
  f.batch("", "c1", message(1, text), message(2, "next contact message"));
  await f.start();
  await until(() => f.state().pending[0]?.attempts === 1, "persisted admission retry");
  assert.deepEqual(f.state().held, []);
  assert.equal(f.state().pending[0].lastError, "bot_not_found");
  assert.equal((await f.control("status")).accounts[0].waitingForCoreCount, 1);
  await f.stop();
  const st = f.state();
  const body = st.pending[0].request;
  // Seed a later point in the same backoff series instead of waiting two minutes.
  st.pending[0].attempts = 7;
  st.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, st);
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the next job after the eighth admission failure");
  const after = f.state();
  assert.equal(after.held[0].request, body);
  assert.equal(after.held[0].status, "admitting");
  assert.equal(after.held[0].attempts, 8);
  assert.deepEqual(after.failed, []);
  assert.deepEqual(after.dedupeIds, [`${owner}:2`]);
  await f.stop();
  f.admissionReply = () => null;
  await f.start();
  await f.control("queue", { account: accountId, action: "retry", job: id });
  await until(() => f.state().dedupeIds.includes(id), "the same Core turn to produce a reply");
  assert.equal(f.triggers.length, 4);
  assert.deepEqual(f.triggers.filter((turn) => turn.payload.envelope.rawText === text).map((turn) => turn.raw),
    [body, body, body]);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["next contact message", text]);
});

test("permanent Core admission rejections are held without occupying the contact lane", testOptions, async (t) => {
  const f = await fixture(t);
  f.rejectAdmission = (payload) => {
    if (payload.envelope.rawText === "misconfigured target") {
      return { status: 400, body: { ok: false, errorCode: "bot_not_found" } };
    }
    if (payload.envelope.rawText === "permission denied") {
      return { status: 403, body: { ok: false, errorCode: "bot_not_in_chat" } };
    }
    return null;
  };
  f.batch("", "c1", message(1, "misconfigured target"), message(2, "permission denied"), message(3, "later from the same contact"));
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:3`), "the next same-contact turn after permanent rejection");
  const firstRequest = f.triggers[0].raw;
  const [held, forbidden] = f.state().held;
  assert.equal(held.status, "admitting");
  assert.equal(held.id, `${owner}:1`);
  assert.equal(held.lastError, "bot_not_found");
  assert.equal(held.request, firstRequest);
  assert.equal(forbidden.status, "admitting");
  assert.equal(forbidden.id, `${owner}:2`);
  assert.equal(forbidden.lastError, "bot_not_in_chat");
  assert.equal(forbidden.request, f.triggers[1].raw);
  assert.equal(f.triggers.length, 3, "neither rejection gets an automatic retry");
  assert.equal(f.triggers.filter((turn) => turn.raw === firstRequest).length, 1);
  assert.deepEqual(f.state().failed, []);
  assert.ok(!f.state().dedupeIds.includes(`${owner}:1`));

  f.rejectAdmission = () => null;
  await f.control("queue", { account: accountId, action: "retry", job: held.id });
  await until(() => f.state().dedupeIds.includes(held.id), "the held admission to recover after fixing the Bot");
  assert.equal(f.triggers.at(-1).raw, firstRequest);
  assert.deepEqual(f.state().held.map((job) => job.id), [`${owner}:2`]);
});

test("recovering an old held admission after restart does not overwrite a newer contact route", testOptions, async (t) => {
  const f = await fixture(t);
  const route = `${botId}:${owner}`;
  const oldJob = `${owner}:1`;
  f.holdTrigger = (turn) => turn.payload.envelope.rawText === "older turn";
  f.batch("", "c1", message(1, "older turn"));
  await f.start();
  await until(() => f.triggers[0], "the older turn admitted without a response");
  const original = f.triggers[0].raw;
  assert.equal(f.triggers[0].payload.target.sessionId, undefined);
  await f.enable(false);
  await f.stop();
  await f.start();
  await f.control("queue", { account: accountId, action: "hold", job: oldJob });
  assert.equal(f.state().held[0].request, original);
  f.holdTrigger = () => false;
  f.batch("c1", "c2", message(2, "newer turn"));
  await f.enable(true);
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the newer turn to establish a route");
  const newerSession = f.state().routes[route];
  assert.equal(newerSession, "session-2");

  await f.stop();
  await f.start();
  await f.control("queue", { account: accountId, action: "retry", job: oldJob });
  await until(() => f.state().dedupeIds.includes(oldJob), "the older receipt to be recovered and replied to");
  assert.equal(f.triggers.at(-1).raw, original);
  assert.equal(f.state().routes[route], newerSession);
  f.batch("c2", "c3", message(3, "follow up"));
  await until(() => f.state().dedupeIds.includes(`${owner}:3`), "the follow-up to complete");
  assert.equal(f.triggers.at(-1).payload.target.sessionId, newerSession);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["newer turn", "older turn", "follow up"]);
});

test("a completed answer is recovered after the eighth failed result lookup", testOptions, async (t) => {
  const f = await fixture(t);
  f.batch("", "c1", message(1, "result appears after an outage"));
  await f.start();
  await until(() => f.state().pending[0]?.status === "running", "the initial admission");
  await f.stop();
  const st = f.state();
  st.pending[0].attempts = 7;
  st.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, st);
  f.resultStatus = 503;
  await f.start();
  await until(() => f.state().pending[0]?.attempts === 8, "the eighth result failure");
  await f.stop();
  const after = f.state();
  assert.deepEqual(after.dedupeIds, []);
  assert.deepEqual(after.failed, []);
  assert.equal(after.pending[0].triggerId, st.pending[0].triggerId);
  assert.equal(after.pending[0].sessionId, st.pending[0].sessionId);
  // A restarting Core may be reachable before it can look up the receipt.
  after.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, after);
  f.resultStatus = 200;
  f.result = () => ({ ok: true, state: "not_found" });
  await f.start();
  await until(() => f.state().pending[0]?.lastError === "botmux_result_not_found", "a temporarily missing result");
  await f.stop();
  const recovering = f.state();
  recovering.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, recovering);
  f.result = (turn) => ({ state: "completed", output: { content: turn.payload.envelope.rawText } });
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the completed answer to be delivered");
  assert.equal(f.triggers.length, 1);
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["result appears after an outage"]);
});

test("a durable failed admission sends a generic notice without reopening the turn", testOptions, async (t) => {
  const f = await fixture(t);
  f.holdTrigger = () => true;
  f.batch("", "c1", message(1, "one interrupted request"));
  await f.start();
  await until(() => f.triggers.length === 1, "the initial admission");
  await f.stop();
  f.holdTrigger = () => false;
  f.admissionReply = (turn) => ({
    status: 200,
    body: {
      ok: false, state: "failed", errorCode: "no_output", error: "internal diagnostics",
      idempotent: true, triggerId: turn.tid, target: { kind: "turn", sessionId: turn.sid },
    },
  });
  await f.start();
  await until(() => f.state().failed[0]?.error === "no_output", "the failure notice to complete");
  assert.equal(f.triggers.length, 2);
  assert.equal(f.triggers[0].raw, f.triggers[1].raw);
  assert.deepEqual(f.resultRequests, []);
  assert.deepEqual(f.state().routes, {});
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0].item_list[0].text_item.text, /本轮任务未能完成/);
  assert.doesNotMatch(f.sends[0].item_list[0].text_item.text, /internal diagnostics/);
});

test("a send acknowledgment received during pause is not replayed after resume", testOptions, async (t) => {
  const f = await fixture(t);
  const snapshot = { captured: deferred(), release: deferred() };
  f.sendSnapshot = snapshot;
  f.batch("", "c1", message(1, "one reply"));
  await f.start();
  try {
    await snapshot.captured.promise;
    await f.enable(false);
    await f.enable(true);
  } finally {
    snapshot.release.resolve();
  }
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the first send acknowledgment to be saved");
  assert.equal(f.sends.length, 1);
  assert.equal(f.state().cursor, "c1");
});

test("a buffered send acknowledgment is recorded across a credential renewal", testOptions, async (t) => {
  const f = await fixture(t);
  const snapshot = { captured: deferred(), release: deferred() };
  f.sendSnapshot = snapshot;
  f.batch("", "c1", message(1, "acknowledged before renewal"));
  await f.start();
  try {
    await snapshot.captured.promise;
    await f.control("login", { account: accountId });
    await until(async () => (await f.control("status")).login?.status === "confirmed", "new credentials");
  } finally {
    snapshot.release.resolve();
  }
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the successful send to be recorded");
  assert.equal(f.sends.length, 1);
});

test("a definitive rejection of an idempotent replay does not erase an uncertain admission", testOptions, async (t) => {
  const f = await fixture(t);
  f.holdTrigger = () => true;
  f.batch("", "c1", message(1, "may have already run"));
  await f.start();
  const first = await until(() => f.triggers[0], "the first admission");
  await f.stop();
  f.holdTrigger = () => false;
  f.rejectAdmission = () => ({ status: 400, body: { ok: false, errorCode: "bad_request" } });
  await f.start();
  const held = await until(() => f.state().held[0], "the uncertain request to be held");
  assert.equal(held.request, first.raw);
  assert.equal(held.lastError, "bad_request");
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.state().dedupeIds, []);
});

test("malformed control requests return a client error without changing account state", testOptions, async (t) => {
  const f = await fixture(t);
  await f.start();
  const original = f.state();
  for (const raw of ["{", "null", "[]"]) {
    const res = await f.requestControl("configure", "POST", raw);
    assert.equal(res.status, 400);
  }
  let res = await f.requestControl("configure", "POST", JSON.stringify({ account: accountId, botId: "a".repeat(2 * 1024 * 1024) }));
  assert.equal(res.status, 413);
  let chunks = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (++chunks > 10) controller.close();
      else controller.enqueue(new Uint8Array(128 * 1024));
    },
  });
  res = await f.requestControl("configure", "POST", stream, { duplex: "half" });
  assert.equal(res.status, 413, "also reject streamed requests without Content-Length");
  assert.equal((await res.json()).error, "control_body_too_large");
  assert.deepEqual(f.state(), original);
});

test("a failed second listener cannot overwrite the live service's control credentials", testOptions, async (t) => {
  const f = await fixture(t);
  await f.start();
  const controlPath = join(f.privateHome, "control.json");
  const before = readPrivate(controlPath);
  const competing = spawn(process.execPath, [fileURLToPath(new URL("../dist/service/server.js", import.meta.url))], {
    env: { ...process.env, PORT: String(before.port) },
    stdio: "ignore",
  });
  t.after(() => { if (competing.exitCode === null && competing.signalCode === null) competing.kill(); });
  const [code] = await once(competing, "exit");
  assert.notEqual(code, 0);
  assert.deepEqual(readPrivate(controlPath), before);
  assert.equal((await f.control("status")).ok, true);
});

test("a staged batch whose directory sync fails once still wakes delivery", {
  ...testOptions, skip: process.platform === "win32" ? "directory fsync is not used on Windows" : false,
}, async (t) => {
  const f = await fixture(t);
  await f.start();
  await until(() => f.polls.length === 1, "the initial poll");
  const failures = await failDirectorySync(f, 1, async () => {
    f.batch("", "committed", message(1, "survives a post-rename error"));
    await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the batch to dispatch without needing another update");
  });
  assert.equal(failures, 1);
  assert.equal(f.state().cursor, "committed");
  assert.equal(f.triggers.length, 1);
});

test("unchanged empty poll responses do not churn the journal or hot-loop", testOptions, async (t) => {
  const f = await fixture(t);
  const path = join(f.privateHome, "accounts", f.saved.key, "state.json");
  const before = fs.statSync(path);
  f.batch("", "");
  await f.start();
  await until(async () => (await f.control("status")).accounts[0].lastPollAt, "a real poll response");
  await delay(300);
  assert.ok(f.polls.length <= 2, `unexpected tight polling: ${f.polls.length} requests`);
  assert.equal(fs.statSync(path).ino, before.ino, "a no-op poll should not replace the journal");
});

test("a stale editor cannot restore revoked access, even after a service restart", testOptions, async (t) => {
  const f = await fixture(t);
  await f.start();
  const [old] = (await getSettings(f.settingsApi)).accounts;
  assert.deepEqual(old.allowFrom, [friend]);
  assert.equal((await f.control("configure", { account: accountId, allowFrom: [] }, 409)).error, "account_config_changed");

  await cli["wechat:configure"].run({ args: ["--account", accountId, "--allow-from", ""] });
  const [revoked] = (await f.control("status")).accounts;
  assert.notEqual(revoked.configRevision, old.configRevision);
  assert.deepEqual(revoked.allowFrom, []);
  await f.stop();
  await f.start();
  const result = await saveSettings(f.settingsApi, {
    action: "configure", payload: { account: old.key, expectedRevision: old.configRevision, allowFrom: old.allowFrom, botId: "other-bot" },
  });
  assert.deepEqual(result, { ok: false, error: "account_config_changed" });
  assert.equal((await f.control("configure", { account: old.key, expectedRevision: old.configRevision, enabled: false }, 409)).error,
    "account_config_changed");
  const [current] = (await f.control("status")).accounts;
  assert.equal(current.configRevision, revoked.configRevision);
  assert.equal(current.botId, botId);

  f.batch("", "c1", message(1, "not authorized", friend), message(2, "still authorized"));
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the owner reply");
  assert.equal(f.triggers.length, 1);
  assert.deepEqual(f.sends.map((m) => m.to_user_id), [owner]);
});

test("a server message ID receipt settles a saved reply without replaying acknowledged chunks or held work", testOptions, async (t) => {
  const f = await fixture(t);
  const jobId = `${owner}:1`;
  const st = f.state();
  st.pending.push({
    id: jobId, senderId: owner, status: "sending", attempts: 7,
    chunks: [
      { clientId: "already-confirmed", text: "first", sent: true },
      { clientId: "awaiting-receipt", text: "last", sent: false },
    ],
  });
  st.held.push({
    id: `${owner}:2`, senderId: owner, status: "sending", attempts: 8,
    lastError: "ilink_send_unconfirmed", deliveryUncertain: true,
    chunks: [{ clientId: "old-held", text: "unrelated held reply", sent: false }],
  });
  saveAccountState(f.privateHome, f.saved.key, st);
  const previousHeld = f.state().held;

  f.sendResult = () => ({ raw: '{"message_id":18446744073709551615}' });
  await f.start();
  await until(() => f.state().pending.length === 0, "the saved job to settle");
  const settled = f.state();
  assert.deepEqual(settled.dedupeIds, [jobId]);
  assert.deepEqual(settled.held, previousHeld);
  assert.deepEqual(settled.failed, []);
  assert.deepEqual(f.sends.map(m => m.client_id), ["awaiting-receipt"]);
  assert.deepEqual(f.triggers, []);
});

test("an unconfirmed send is held with chunk progress and retried using the same client ID", testOptions, async (t) => {
  const f = await fixture(t);
  const jobId = `${owner}:1`;
  const st = f.state();
  st.pending.push({
    id: jobId, senderId: owner, status: "sending", attempts: 7,
    chunks: [
      { clientId: "acknowledged-chunk", text: "first", sent: true },
      { clientId: "unconfirmed-chunk", text: "last", sent: false },
    ],
  });
  saveAccountState(f.privateHome, f.saved.key, st);
  f.sendResult = (m) => m.client_id === "unconfirmed-chunk"
    ? { raw: "<html>not iLink JSON</html>", contentType: "text/html" } : 200;
  await f.start();
  await until(() => f.state().held.length === 1, "the ambiguous reply to be held");
  assert.equal(f.state().held[0].lastError, "ilink_send_unconfirmed");
  assert.deepEqual(f.state().held[0].chunks.map((c) => c.sent), [true, false]);
  assert.deepEqual(f.state().dedupeIds, []);
  assert.deepEqual(f.state().failed, []);

  await f.stop();
  f.batch("", "c1", message(1, "redelivered"), message(2, "next from the same contact"));
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the next job to finish");
  assert.deepEqual(f.triggers.map((turn) => turn.payload.envelope.rawText), ["next from the same contact"]);
  assert.equal((await f.control("rollback", { action: "prepare" }, 409)).error, "rollback_pending_jobs");
  await assert.rejects(cli["wechat:logout"].run({ args: ["--account", accountId] }), /logout_pending_jobs/);
  const listed = JSON.parse(await cli["wechat:queue"].run({ args: ["list", "--account", accountId] }));
  assert.equal(listed.held[0].id, jobId);
  assert.equal(listed.held[0].sentChunks, 1);
  assert.ok(!JSON.stringify(listed).includes("unconfirmed-chunk"));
  f.sendResult = () => ({ errcode: 0 });
  await cli["wechat:queue"].run({ args: ["retry", "--account", accountId, "--job", jobId] });
  await until(() => f.state().dedupeIds.includes(jobId), "an explicit iLink acknowledgment");
  assert.deepEqual(f.state().held, []);
  assert.equal(f.sends.filter((m) => m.client_id === "unconfirmed-chunk").length, 2);
  assert.ok(!f.sends.some((m) => m.client_id === "acknowledged-chunk"));
  assert.equal(f.triggers.length, 1);
});

test("repeated exact Core receipt misses release the lane without replaying the turn", testOptions, async (t) => {
  const f = await fixture(t);
  const missing = `${owner}:1`;
  f.result = (turn) => turn.tid === "turn-1" ? { ok: true, state: "not_found" }
    : { state: "completed", output: { content: turn.payload.envelope.rawText } };
  f.batch("", "c1", message(1, "missing result"), message(2, "queued behind"));
  await f.start();
  await until(() => f.state().pending[0]?.missingAttempts === 1, "a definitive miss to be counted");
  assert.equal(f.triggers.length, 1);
  await f.stop();
  const seeded = f.state();
  const { sessionId, triggerId } = seeded.pending[0];
  seeded.pending[0].attempts = 7;
  seeded.pending[0].missingAttempts = 7;
  seeded.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, seeded);
  f.resultReply = (turn, tid) => tid === triggerId
    ? { status: 400, body: { ok: false, errorCode: "bad_request", triggerId } } : null;
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:2`), "the next same-contact reply");
  const [held] = f.state().held;
  assert.equal(held.id, missing);
  assert.equal(held.sessionId, sessionId);
  assert.equal(held.triggerId, triggerId);
  assert.equal(held.missingAttempts, 8);
  assert.deepEqual(f.state().failed, []);
  assert.ok(!f.state().dedupeIds.includes(missing));
  assert.deepEqual(f.sends.map((m) => m.item_list[0].text_item.text), ["queued behind"]);

  f.resultReply = (turn, tid) => tid === triggerId
    ? { status: 200, body: { state: "completed", triggerId, output: { content: "recovered result" } } } : null;
  await f.control("queue", { action: "retry", account: accountId, job: missing });
  await until(() => f.state().dedupeIds.includes(missing), "the recovered result");
  assert.equal(f.triggers.length, 2, "recovery must not make a third admission");
  assert.equal(f.sends.at(-1).item_list[0].text_item.text, "recovered result");
});

test("an uncertain admission cannot switch to a new session on a later not-found reply", testOptions, async (t) => {
  const f = await fixture(t);
  f.batch("", "c1", message(1, "establish a route"));
  await f.start();
  await until(() => f.state().dedupeIds.length === 1, "the original route");
  f.admissionReply = () => ({ status: 503, body: { ok: false, errorCode: "daemon_offline" } });
  f.batch("c1", "c2", message(2, "unknown admission outcome"));
  await until(() => f.state().pending[0]?.lastError === "daemon_offline", "the unavailable admission");
  await f.stop();
  const st = f.state();
  const { request } = st.pending[0];
  assert.equal(JSON.parse(request).target.sessionId, "session-1");
  st.pending[0].nextAttemptAt = 0;
  saveAccountState(f.privateHome, f.saved.key, st);
  f.admissionReply = () => ({ status: 404, body: { ok: false, errorCode: "session_not_found" } });
  await f.start();
  const held = await until(() => f.state().held.find((job) => job.lastError === "session_not_found"), "the missing original session");
  assert.equal(held.request, request);
  assert.deepEqual(f.triggers.slice(1).map((turn) => turn.raw), [request, request]);
  assert.deepEqual(f.state().dedupeIds, [`${owner}:1`]);
});

test("operators can hold an unstarted job, but discarding requires explicit confirmation", testOptions, async (t) => {
  const f = await fixture(t);
  const job = `${owner}:1`;
  await f.start();
  await f.enable(false);
  const st = f.state();
  st.pending.push({ id: job, status: "received", senderId: owner, message: { senderId: owner, messageId: "1", text: "queued" } });
  saveAccountState(f.privateHome, f.saved.key, st);
  const queue = (action, extra = {}, code) => f.control("queue", { account: accountId, action, job, ...extra }, code);
  await queue("hold");
  assert.equal((await queue("list")).held[0].id, job);
  assert.equal((await queue("discard", {}, 400)).error, "discard_confirmation_required");
  assert.deepEqual(f.state().dedupeIds, []);
  await cli["wechat:queue"].run({ args: ["discard", "--account", accountId, "--job", job, "--confirm"] });
  assert.deepEqual(f.state().held, []);
  assert.deepEqual(f.state().dedupeIds, [job]);
  assert.equal(f.state().failed[0].error, "discarded_by_operator");
  assert.equal(f.triggers.length, 0);
});

test("a full held queue blocks additional holds without dropping either job", testOptions, async (t) => {
  const f = await fixture(t);
  const pending = { id: `${owner}:next`, status: "received", senderId: owner, message: { senderId: owner, messageId: "next", text: "queued" } };
  await f.start();
  await f.enable(false);
  const st = f.state();
  st.pending.push(pending);
  st.held = Array.from({ length: 100 }, (_, i) => ({
    ...pending, id: `${owner}:${i}`, message: { ...pending.message, messageId: String(i) },
  }));
  saveAccountState(f.privateHome, f.saved.key, st);
  assert.equal((await f.control("queue", { account: accountId, action: "hold", job: pending.id }, 409)).error, "held_queue_full");
  assert.deepEqual(f.state(), st);
});

test("a malformed entry is isolated, and large numeric IDs are journaled losslessly", testOptions, async (t) => {
  const f = await fixture(t);
  const malformed = { ...message(2, "bad"), item_list: { raw: "do not retain this payload" } };
  const msgs = [
    ...Array(105).fill(null), message("first-large", "first"), malformed, message("second-large", "second"),
  ];
  f.publish("", JSON.stringify({ ret: 0, get_updates_buf: "after-bad-entry", msgs })
    .replace('"first-large"', "9007199254740992").replace('"second-large"', "9007199254740993"));
  await f.start();
  await until(() => f.state().dedupeIds.length === 2, "both valid messages to complete");
  assert.deepEqual(f.state().dedupeIds, [`${owner}:9007199254740992`, `${owner}:9007199254740993`]);
  assert.equal(new Set(f.triggers.map((turn) => turn.key)).size, 2);
  assert.equal(f.state().cursor, "after-bad-entry");
  assert.equal(f.polls.filter((p) => p.cursor === "").length, 1);
  assert.equal(f.state().rejected.length, 100);
  assert.equal(f.state().rejected.at(-1).reason, "invalid_item_list");
  assert.equal((await f.control("status")).accounts[0].rejectedCount, 100);
  assert.doesNotMatch(JSON.stringify(f.state().rejected), /do not retain/);
});

test("corrupt credentials and inboxes are isolated, redacted, and never reset", testOptions, async (t) => {
  const f = await fixture(t);
  const credentialKey = accountKey("bad-credentials");
  const credentialDir = join(f.privateHome, "accounts", credentialKey);
  await mkdir(credentialDir, { recursive: true, mode: 0o700 });
  const credentialPath = join(credentialDir, "account.json");
  const brokenCredentials = '{"token":"do-not-expose"';
  await writeFile(credentialPath, brokenCredentials, { mode: 0o600 });
  const stateAccount = saveAccount(f.privateHome, {
    accountId: "bad-inbox", ownerUserId: owner, botId, token: "broken-inbox-token", baseUrl: f.backendUrl, enabled: true,
  });
  const statePath = join(f.privateHome, "accounts", stateAccount.key, "state.json");
  const brokenState = { inboxVersion: INBOX_VERSION, cursor: "keep", pending: [{ status: "sending", chunks: [] }] };
  writePrivate(statePath, brokenState);

  f.batch("", "healthy-cursor", message(1, "healthy account still works"));
  await f.start();
  await until(() => f.state().dedupeIds.length === 1, "the healthy account to deliver");
  const status = await f.control("status");
  assert.equal(status.accounts.find((a) => a.key === credentialKey).storageError, "account:invalid_json");
  assert.equal(status.accounts.find((a) => a.key === stateAccount.key).storageError, "inbox:invalid_pending_jobs");
  assert.doesNotMatch(JSON.stringify(status), /do-not-expose|broken-inbox-token/);
  const rollback = await f.control("rollback", { action: "prepare" }, 409);
  assert.equal(rollback.error, "rollback_unreadable_accounts");
  assert.deepEqual(new Set(rollback.accounts), new Set([credentialKey, stateAccount.key]));
  await f.configure({ enabled: false });
  assert.ok(f.polls.every((p) => p.token === "Bearer initial-token"));
  await f.stop();
  const offline = JSON.parse(await cli["wechat:status"].run());
  assert.equal(offline.serviceRunning, false);
  assert.equal(offline.accounts.filter((a) => a.storageError).length, 2);
  assert.equal(await readFile(credentialPath, "utf8"), brokenCredentials);
  assert.deepEqual(readPrivate(statePath), brokenState);
});

test("a QR renewal cannot overwrite a newer config when it carries explicit changes", testOptions, async (t) => {
  const f = await fixture(t);
  f.qrReply = () => ({ status: "scaned" });
  await f.start();
  await f.control("login", { account: accountId, allowFrom: [friend] });
  await until(async () => (await f.control("status")).login.status === "scaned", "a renewal scan");
  await f.configure({ allowFrom: [] });
  f.qrReply = () => null;
  await until(async () => (await f.control("status")).login.error === "account_config_changed", "the conflict");
  const status = await f.control("status");
  assert.deepEqual(status.accounts[0].allowFrom, []);
  assert.equal(status.login.status, "failed");
  assert.equal(status.login.qrUrl, null);
});

test("QR pairing consumes each PIN once, follows the trusted relay, and then saves credentials", { timeout: 20000 }, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  let accepted = false;
  const needsCode = { status: "confirmed_but_need_verifycode" };
  f.qrReply = (url) => {
    if (url.searchParams.get("verify_code") === "222222") {
      accepted = true;
      return { status: "scaned" };
    }
    if (!accepted) return needsCode;
    if (f.qrPolls.at(-1).origin !== qrRelay) return { status: "scaned_but_redirect", redirect_host: new URL(qrRelay).hostname };
    return null;
  };
  const login = async () => (await f.control("status")).login;
  await f.start();
  await f.control("login", { botId, baseUrl: f.backendUrl });
  const challenge = await until(async () => {
    const current = await login();
    return current.status === "need_verifycode" && current;
  }, "the normalized pairing state");
  assert.deepEqual((await f.control("status")).accounts, []);
  await f.control("verify", { code: "111111", challengeId: challenge.challengeId });
  assert.equal((await f.control("verify", { code: "222222", challengeId: challenge.challengeId }, 409)).error, "qr_code_already_pending");
  await until(async () => (await login()).error === "qr_incorrect_code", "the rejected PIN feedback");
  await until(() => f.qrPolls.length >= 3 && f.qrPolls.at(-1).code === null, "another poll without the rejected PIN");
  await f.control("verify", { code: "222222", challengeId: challenge.challengeId });
  await until(async () => (await login()).status === "confirmed", "confirmation on the relay");
  assert.deepEqual(f.qrPolls.filter((p) => p.code).map((p) => p.code), ["111111", "222222"]);
  assert.equal(f.qrPolls.at(-1).origin, qrRelay);
  assert.equal((await login()).qrUrl, null);
  assert.equal((await f.control("status")).accounts[0].accountId, accountId);
});

test("a delayed pairing code cannot be applied to the new QR challenge", testOptions, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  f.qrReply = () => ({ status: "need_verifycode" });
  await f.start();
  const start = async () => {
    await f.control("login", { botId, baseUrl: f.backendUrl });
    return until(async () => {
      const { login } = await f.control("status");
      return login?.status === "need_verifycode" && login;
    }, "the QR challenge to request a PIN");
  };
  const first = await start();
  const second = await start();
  assert.notEqual(first.challengeId, second.challengeId);
  assert.equal((await f.control("verify", { code: "111111", challengeId: first.challengeId }, 409)).error, "qr_challenge_changed");
  assert.equal((await f.control("verify", { code: "111111" }, 409)).error, "qr_challenge_changed");
  await cli["wechat:verify"].run({ args: ["222222", "--challenge", second.challengeId] });
  await until(() => f.qrPolls.some((p) => p.code), "the PIN for the current challenge");
  assert.deepEqual(f.qrPolls.filter((p) => p.code).map((p) => [p.qrcode, p.code]), [["test-qr-2", "222222"]]);
});

test("QR lockout and expiry replace the code only up to the configured limit", testOptions, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  f.qrReply = (url) => ({
    status: url.searchParams.get("qrcode") === "test-qr-1" ? "verify_code_blocked" : "expired",
  });
  await f.start();
  await f.control("login", { botId, baseUrl: f.backendUrl });
  await until(async () => (await f.control("status")).login.error === "qr_replaced_after_block", "the QR replacement");
  const expired = await until(async () => {
    const { login } = await f.control("status");
    return login.status === "expired" && login;
  }, "the final expiry");
  assert.equal(f.qrCodes, 3);
  assert.deepEqual(f.qrPolls.map((p) => p.qrcode), ["test-qr-1", "test-qr-2", "test-qr-3"]);
  assert.equal(expired.qrDataUrl, null);
  assert.deepEqual((await f.control("status")).accounts, []);
});

test("a confirmation arriving past the QR deadline cannot enroll an account", testOptions, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  const entered = deferred();
  const release = deferred();
  f.qrReply = async () => {
    if (f.qrPolls.length === 1) return { status: "scaned" };
    entered.resolve();
    await release.promise;
    return null;
  };
  await f.start();
  const login = await f.control("login", { botId, baseUrl: f.backendUrl });
  try {
    await until(async () => (await f.control("status")).login.status === "scaned", "the scan");
    await entered.promise;
    const now = Date.now;
    const shift = login.expiresAt + 1 - now();
    t.mock.method(Date, "now", () => now() + shift);
  } finally {
    release.resolve();
  }
  const expired = await until(async () => {
    const status = await f.control("status");
    return status.login.status === "expired" && status;
  }, "local expiry after scan");
  assert.equal(expired.login.error, "qr_deadline_exceeded");
  assert.equal(expired.login.qrUrl, null);
  assert.deepEqual(expired.accounts, []);
});

test("QR rejects a non-WeChat relay and reports server-side already-bound state", testOptions, async (t) => {
  const f = await fixture(t, [], { accountExists: false });
  f.qrReply = () => ({ status: "scaned_but_redirect", redirect_host: "relay.example.invalid" });
  await f.start();
  const login = async () => (await f.control("status")).login;
  await f.control("login", { botId, baseUrl: f.backendUrl });
  await until(async () => (await login()).error === "qr_invalid_redirect", "a rejected QR relay");
  assert.deepEqual(f.qrPolls.map((p) => p.origin), [f.backendUrl]);
  f.qrReply = () => ({ status: "binded_redirect" });
  await f.control("login", { botId, baseUrl: f.backendUrl });
  await until(async () => (await login()).error === "qr_already_bound", "the already-bound response");
  assert.deepEqual((await f.control("status")).accounts, []);
});

test("logout preserves unfinished work without consent and removes only that account's state and media when confirmed", testOptions, async (t) => {
  const f = await fixture(t);
  f.batch("", "c1", withFile(message(1, "ordinary file"), "ordinary-attachment"));
  await f.start();
  await until(() => f.state().dedupeIds.includes(`${owner}:1`), "the file message to complete");
  const [path] = f.triggers[0].payload.instruction.match(/<file n="1" path="([^"]+)"/).slice(1);
  assert.equal(await readFile(path, "utf8"), "mock attachment");
  const other = saveAccount(f.privateHome, { accountId: "other-account", enabled: false });
  const otherPath = join(accountMediaDir(f.privateHome, other.key), "keep.txt");
  writePrivateBytes(otherPath, "keep this account's media");

  f.holdTrigger = () => true;
  f.batch("c1", "c2", message(2, "waiting for receipt"), message(3, "queued"));
  await until(() => f.triggers.length === 2, "the unfinished Core admission");
  const denial = await f.control("logout", { account: accountId }, 409);
  assert.deepEqual(denial, { error: "logout_pending_jobs", pendingCount: 2, heldCount: 0 });
  assert.equal(f.state().cursor, "c2");
  assert.equal(await readFile(path, "utf8"), "mock attachment");

  f.qrReply = () => ({ status: "scaned" });
  await f.control("login", { account: accountId });
  const removed = JSON.parse(await cli["wechat:logout"].run({ args: ["--account", accountId, "--discard-pending"] }));
  assert.deepEqual(removed.accounts.map((a) => a.key), [other.key]);
  assert.equal(removed.login.status, "cancelled");
  assert.equal(removed.login.qrUrl, null);
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await assert.rejects(readFile(join(f.privateHome, "accounts", f.saved.key, "state.json")), { code: "ENOENT" });
  assert.equal(await readFile(otherPath, "utf8"), "keep this account's media");
});
