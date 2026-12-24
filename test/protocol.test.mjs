import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveWechatMedia } from "../dist/core/media.js";
import { sendText } from "../dist/core/protocol.js";

test("iLink send requires an explicit numeric success and honors conflicting failure codes", async (t) => {
  let body;
  const mock = t.mock.method(globalThis, "fetch", async () => new Response(body));
  const send = () => sendText({
    baseUrl: "http://127.0.0.1:1", token: "mock", to: "owner", text: "reply", clientId: "original-id",
  });
  for (body of ["", "{}", "null", "[]", '{"ret":"0"}', '{"ret":0,"errcode":null}']) {
    await assert.rejects(send(), { message: "ilink_send_unconfirmed" });
  }
  body = '{"ret":0,"errcode":-14}';
  await assert.rejects(send(), { message: "ilink_send_err_-14" });
  body = '{"ret":3,"errcode":0}';
  await assert.rejects(send(), { message: "ilink_send_ret_3", deliveryRejected: true });
  body = '{"ret":0}';
  await send();
  body = '{"errcode":0}';
  await send();
  assert.ok(mock.mock.calls.every(({ arguments: [, init] }) =>
    init.redirect === "error" && JSON.parse(init.body).msg.client_id === "original-id"));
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
