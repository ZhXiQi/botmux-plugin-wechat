import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveWechatMedia } from "../dist/core/media.js";
import { getUpdates, normalizeWechatMessage, readBoundedText, sendText } from "../dist/core/protocol.js";

test("voice normalization preserves media whether or not a transcript is present", () => {
  const normalize = (voice_item, ...before) => normalizeWechatMessage({
    message_type: 1, message_state: 2, message_id: "123",
    from_user_id: "mock-sender", context_token: "mock-context",
    item_list: [...before, { type: 3, voice_item }],
  });
  const cdn = { encrypt_query_param: "mock-voice" };
  const both = normalize({ text: "  transcribed voice  ", media: cdn, encode_type: 6 }, {
    type: 1, text_item: { text: "preceding text" },
  });
  assert.equal(both.text, "preceding text\ntranscribed voice");
  assert.deepEqual(both.media, [{ type: "voice", cdn, encodeType: 6 }]);
  assert.equal(both.unsupportedItemTypes, undefined);
  assert.equal(both.contextToken, "mock-context");

  for (const text of [undefined, "", " \t"]) {
    const audioOnly = normalize({ text, media: cdn, encode_type: 6 });
    assert.equal(audioOnly.text, "");
    assert.deepEqual(audioOnly.media, [{ type: "voice", cdn, encodeType: 6 }]);
    assert.equal(audioOnly.unsupportedItemTypes, undefined);
  }
  const transcriptOnly = normalize({ text: " transcribed voice " });
  assert.equal(transcriptOnly.text, "transcribed voice");
  assert.equal(transcriptOnly.media, undefined);
  assert.equal(transcriptOnly.unsupportedItemTypes, undefined);

  const empty = normalize({ text: " ", media: {} });
  assert.equal(empty.text, "");
  assert.equal(empty.media, undefined);
  assert.deepEqual(empty.unsupportedItemTypes, [3]);
});

test("iLink send honors explicit numeric status, including failures alongside a message ID", async (t) => {
  let body;
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(body));
  const send = () => sendText({
    baseUrl: "http://127.0.0.1:1", token: "mock", to: "owner", text: "reply", clientId: "original-id",
  });
  for (body of ["", "{}", "null", "[]", '{"ret":"0","message_id":99}', '{"ret":0,"errcode":null,"message_id":99}']) {
    await assert.rejects(send(), { message: "ilink_send_unconfirmed" });
  }
  body = '{"ret":-14,"message_id":99}';
  await assert.rejects(send(), { message: "ilink_send_ret_-14" });
  body = '{"ret":0,"errcode":-14,"message_id":99}';
  await assert.rejects(send(), { message: "ilink_send_err_-14" });
  body = '{"ret":3,"errcode":0,"message_id":99}';
  await assert.rejects(send(), { message: "ilink_send_ret_3", deliveryRejected: true });
  body = '{"ret":0,"errcode":3,"message_id":99}';
  await assert.rejects(send(), { message: "ilink_send_err_3", deliveryRejected: true });
  body = '{"ret":0}';
  await send();
  body = '{"errcode":0}';
  await send();
  assert.ok(mock.mock.calls.every(({ arguments: [, init] }) =>
    init.redirect === "error" && JSON.parse(init.body).msg.client_id === "original-id"));
});

test("iLink send accepts only a recognized server message ID receipt without status codes", async (t) => {
  let body, status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status }));
  const send = () => sendText({
    baseUrl: "http://127.0.0.1:1", token: "mock", to: "owner", text: "reply", clientId: "original-id",
  });
  for (body of [
    '{"message_id":1}', '{"message_id":18446744073709551615}',
    '{"message_id":"18446744073709551615","errmsg":""}',
  ]) await send();

  for (const value of [
    '0', '"0"', '-1', '"-1"', '"01"', '" 1"', '"1\\n"', '1.0', '1e1',
    '18446744073709551616', '"18446744073709551616"', 'true', 'null', '[]', '{}', '""',
  ]) {
    body = `{"message_id":${value}}`;
    await assert.rejects(send(), { message: "ilink_send_unconfirmed" }, body);
  }
  for (body of [
    "<html>not JSON</html>", '{"client_id":"original-id"}', '{"msg_id":99}',
    '{"data":{"message_id":99}}', '{"message_id":99,"errmsg":"refused"}',
    '{"message_id":99,"errmsg":null}', '{"message_id":99,"error":{"code":"refused"}}',
  ]) await assert.rejects(send(), { message: "ilink_send_unconfirmed" }, body);

  body = '{"message_id":99}';
  status = 503;
  await assert.rejects(send(), { message: "ilink_http_503", status });
});

test("an idle long-poll timeout is not recorded as a backend response and -14 takes precedence", async (t) => {
  const input = { baseUrl: "http://127.0.0.1:1", token: "mock", getUpdatesBuf: "saved", timeoutMs: 5 };
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    signal.throwIfAborted();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  assert.equal(await getUpdates(input), null);
  fetch.mock.mockImplementation(async () => new Response('{"ret":5,"errcode":-14}'));
  await assert.rejects(getUpdates(input), { message: "ilink_getupdates_err_-14" });
});

test("bounded text reads account for split UTF-8 and stop oversized streams", async () => {
  const utf8 = new TextEncoder().encode("回");
  const ok = new Response(new ReadableStream({
    start(c) {
      c.enqueue(utf8.slice(0, 1));
      c.enqueue(utf8.slice(1));
      c.close();
    },
  }));
  assert.equal(await readBoundedText(ok, 3, "limit"), "回");
  let pulls = 0;
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    pull(c) { pulls++; c.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Length": "1" } });
  await assert.rejects(readBoundedText(oversized, 7, "limit"), { message: "limit" });
  assert.ok(pulls <= 3);
  assert.equal(cancelled, true);
});

const media = [{ type: "file", cdn: { encrypt_query_param: "mock" }, fileName: "mock.txt" }];
const cdn = "https://novac2c.cdn.weixin.qq.com";

async function mediaDirectory(t) {
  const root = await mkdtemp(join(tmpdir(), "botmux-wechat-media-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("media can follow a bounded trusted redirect and decrypt the attachment", async (t) => {
  const dest = await mediaDirectory(t);
  const key = Buffer.alloc(16, 1);
  const cipher = createCipheriv("aes-128-ecb", key, null);
  const bytes = Buffer.concat([cipher.update("expected text"), cipher.final()]);
  const urls = [];
  t.mock.method(globalThis, "fetch", async (raw, { redirect }) => {
    assert.equal(redirect, "manual");
    const url = new URL(raw);
    urls.push(url.origin + url.pathname);
    if (url.pathname === "/c2c/download") return new Response(null, { status: 302, headers: { Location: "./media" } });
    return new Response(bytes);
  });
  const result = await saveWechatMedia([{ ...media[0], cdn: { ...media[0].cdn, aes_key: key.toString("base64") } }], dest);
  assert.deepEqual(urls, [`${cdn}/c2c/download`, `${cdn}/c2c/media`]);
  assert.equal(result.failed, 0);
  assert.equal(await readFile(result.attachments[0].path, "utf8"), "expected text");
});

test("voice media uses SILK headers ahead of encoding hints and preserves the fallback", async (t) => {
  const dest = await mediaDirectory(t);
  const key = Buffer.alloc(16, 7);
  const variants = [
    { bytes: Buffer.from("\x02#!SILK_V3\x02\x00ab"), encodeType: 4, extension: ".silk", mimeType: "audio/silk" },
    { bytes: Buffer.from("#!SILK_V3\x02\x00cd"), extension: ".silk", mimeType: "audio/silk" },
    { bytes: Buffer.from("not a SILK header"), encodeType: 4, extension: ".spx", mimeType: "audio/speex" },
    { bytes: Buffer.from("unknown audio"), extension: ".audio", mimeType: undefined },
  ];
  const downloads = variants.map(({ bytes }) => {
    const cipher = createCipheriv("aes-128-ecb", key, null);
    return Buffer.concat([cipher.update(bytes), cipher.final()]);
  });
  let fetched = 0;
  t.mock.method(globalThis, "fetch", async () => new Response(downloads[fetched++]));
  const result = await saveWechatMedia(variants.map(({ encodeType }, i) => ({
    type: "voice", encodeType, cdn: { encrypt_query_param: `voice-${i}`, aes_key: key.toString("base64") },
  })), dest);
  assert.equal(result.failed, 0);
  assert.equal(fetched, variants.length);
  assert.equal(result.attachments.length, variants.length);
  for (const [i, expected] of variants.entries()) {
    assert.deepEqual(result.attachments[i], {
      type: "voice", path: join(dest, `voice-${i + 1}${expected.extension}`),
      ...(expected.mimeType ? { mimeType: expected.mimeType } : {}),
    });
    assert.deepEqual(await readFile(result.attachments[i].path), expected.bytes);
  }
});

test("media refuses destinations outside the allowlist and stops a redirect loop", async (t) => {
  const dest = await mediaDirectory(t);
  let target = "./next";
  let cancelled = 0;
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(
    new ReadableStream({ cancel() { cancelled++; } }),
    { status: 302, headers: { Location: target } },
  ));
  for (target of ["https://example.invalid/media", "http://novac2c.cdn.weixin.qq.com/media", "./next"]) {
    mock.mock.resetCalls();
    cancelled = 0;
    assert.deepEqual(await saveWechatMedia(media, dest), { attachments: [], failed: 1 });
    const expectedRequests = target === "./next" ? 4 : 1;
    assert.equal(mock.mock.callCount(), expectedRequests);
    assert.equal(cancelled, expectedRequests);
    assert.ok(mock.mock.calls.every(({ arguments: [url] }) => new URL(url).origin === cdn));
  }
  assert.deepEqual(await readdir(dest), []);
});

test("media caps the streamed bytes without trusting Content-Length and cancels oversize bodies", async (t) => {
  const dest = await mediaDirectory(t);
  const chunk = new Uint8Array(1024 * 1024);
  let headers;
  let pulls;
  let cancelled;
  t.mock.method(globalThis, "fetch", async () => new Response(
    new ReadableStream({
      pull(controller) {
        if (++pulls > 60) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }),
    { headers },
  ));
  for (const [length, limit] of [[undefined, 52], ["1", 52], [String(51 * chunk.length), 1]]) {
    headers = length === undefined ? {} : { "Content-Length": length };
    pulls = 0;
    cancelled = false;
    assert.deepEqual(await saveWechatMedia(media, dest), { attachments: [], failed: 1 });
    assert.equal(cancelled, true);
    assert.ok(pulls <= limit, `read too far into oversized response: ${pulls}`);
    assert.deepEqual(await readdir(dest), []);
  }
});

test("media with an invalid or missing encryption key is not passed on as a plaintext file", async (t) => {
  const dest = await mediaDirectory(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("plain fixture"));
  const result = await saveWechatMedia([
    { ...media[0], cdn: { ...media[0].cdn, aes_key: "not-a-key" } },
    { ...media[0], cdn: { ...media[0].cdn, encrypt_type: 1 } },
    media[0],
  ], dest);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.failed, 2);
  assert.equal(result.attachments.length, 1);
  assert.equal(await readFile(result.attachments[0].path, "utf8"), "plain fixture");
});
