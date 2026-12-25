import { randomBytes } from "node:crypto";

export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
const MESSAGE_TYPE_USER = 1;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;
const ITEM_TEXT = 1;
const ITEM_IMAGE = 2;
const ITEM_VOICE = 3;
const ITEM_FILE = 4;
const ITEM_VIDEO = 5;
const MAX_ILINK_RESPONSE_BYTES = 64 * 1024;
const MAX_UPDATES_BYTES = 8 * 1024 * 1024;
const MAX_SERVER_MESSAGE_ID = 18446744073709551615n;

export class InvalidWechatMessage extends Error {}

function parseLosslessJson(rawText) {
  return JSON.parse(rawText, (key, value, context) => {
    if (typeof value === "number" && ["message_id", "msg_id", "svr_id"].includes(key)
      && /^-?\d+$/.test(context?.source ?? "")) return context.source;
    return value;
  });
}

function randomWechatUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf8").toString("base64");
}

function ilinkHeaders(token) {
  return {
    "content-type": "application/json",
    ...(token ? { AuthorizationType: "ilink_bot_token", Authorization: `Bearer ${token}` } : {}),
    "X-WECHAT-UIN": randomWechatUin(),
  };
}

function hasCdnSource(m) {
  return Boolean(m && (m.encrypt_query_param || m.full_url));
}

function mediaFromItem(item) {
  if (!item || typeof item !== "object") return undefined;
  if (item.type === ITEM_IMAGE && item.image_item) {
    const { media, thumb_media, aeskey } = item.image_item;
    if (hasCdnSource(media)) return { type: "image", cdn: media, ...(aeskey ? { aeskeyHex: aeskey } : {}) };
    if (hasCdnSource(thumb_media)) return { type: "image", cdn: thumb_media, thumbnail: true };
    return undefined;
  }
  if (item.type === ITEM_VOICE && item.voice_item) {
    const { media, encode_type } = item.voice_item;
    return hasCdnSource(media) ? { type: "voice", cdn: media, ...(encode_type !== undefined ? { encodeType: encode_type } : {}) } : undefined;
  }
  if (item.type === ITEM_FILE && item.file_item) {
    const { media, file_name } = item.file_item;
    return hasCdnSource(media) ? { type: "file", cdn: media, ...(file_name ? { fileName: file_name } : {}) } : undefined;
  }
  if (item.type === ITEM_VIDEO && item.video_item) {
    const { media, thumb_media } = item.video_item;
    if (hasCdnSource(media)) return { type: "video", cdn: media };
    if (hasCdnSource(thumb_media)) return { type: "video", cdn: thumb_media, thumbnail: true };
    return undefined;
  }
  return undefined;
}

export function normalizeWechatMessage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InvalidWechatMessage("invalid_message_shape");
  if (raw.message_type !== MESSAGE_TYPE_USER) return undefined;
  if (raw.group_id) return undefined;
  if (raw.message_state !== undefined && raw.message_state !== MESSAGE_STATE_FINISH) return undefined;
  const senderId = typeof raw.from_user_id === "string" ? raw.from_user_id : "";
  if (!senderId) throw new InvalidWechatMessage("invalid_sender_id");
  const messageId = typeof raw.message_id === "string" || Number.isSafeInteger(raw.message_id)
    ? String(raw.message_id) : "";
  if (!messageId) throw new InvalidWechatMessage("invalid_message_id");
  if (raw.item_list != null && !Array.isArray(raw.item_list)) {
    throw new InvalidWechatMessage("invalid_item_list");
  }

  const texts = [];
  const media = [];
  const unsupportedItemTypes = [];
  for (const item of raw.item_list ?? []) {
    if (item?.type === ITEM_TEXT && typeof item.text_item?.text === "string") {
      const t = item.text_item.text.trim();
      if (t) texts.push(t);
    } else if ([ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO].includes(item?.type)) {
      // A voice item can carry both a transcript and an audio CDN reference.
      const transcript = item.type === ITEM_VOICE && typeof item.voice_item?.text === "string"
        ? item.voice_item.text.trim() : "";
      if (transcript) texts.push(transcript);
      const m = mediaFromItem(item);
      if (m) media.push(m);
      else if (!transcript) unsupportedItemTypes.push(item.type);
    } else if (typeof item?.type === "number") {
      unsupportedItemTypes.push(item.type);
    }
  }
  if (!texts.length && !media.length && !unsupportedItemTypes.length) return undefined;
  return {
    messageId,
    senderId,
    toUserId: typeof raw.to_user_id === "string" ? raw.to_user_id : "",
    text: texts.join("\n"),
    ...(media.length ? { media } : {}),
    ...(unsupportedItemTypes.length ? { unsupportedItemTypes } : {}),
    ...(typeof raw.context_token === "string" && raw.context_token ? { contextToken: raw.context_token } : {}),
  };
}

export async function readBoundedText(response, maxBytes, errorCode) {
  if (!response.body) return "";
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body.cancel().catch(() => {});
    throw new Error(errorCode);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let size = 0;
  let done = false;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) { done = true; break; }
      size += next.value.byteLength;
      if (size > maxBytes) throw new Error(errorCode);
      chunks.push(decoder.decode(next.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function postJson({ baseUrl, endpoint, token, body, timeoutMs, signal, maxBytes = MAX_ILINK_RESPONSE_BYTES }) {
  baseUrl = ilinkBaseUrl(baseUrl, { allowLoopback: true });
  const url = new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: ilinkHeaders(token),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`ilink_http_${res.status}`), { status: res.status });
    }
    return await readBoundedText(res, maxBytes, "ilink_response_too_large");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export async function getUpdates({ baseUrl, token, getUpdatesBuf, timeoutMs = 35000, signal }) {
  try {
    const text = await postJson({
      baseUrl,
      endpoint: "ilink/bot/getupdates",
      token,
      timeoutMs,
      signal,
      maxBytes: MAX_UPDATES_BYTES,
      body: { get_updates_buf: getUpdatesBuf || "", base_info: {} },
    });
    let parsed;
    try { parsed = parseLosslessJson(text); } catch { throw new Error("ilink_invalid_updates"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("ilink_invalid_updates");
    if (parsed.ret === -14) throw new Error("ilink_getupdates_ret_-14");
    if (parsed.errcode === -14) throw new Error("ilink_getupdates_err_-14");
    if (typeof parsed.ret === "number" && parsed.ret !== 0) {
      throw new Error(`ilink_getupdates_ret_${parsed.ret}`);
    }
    if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
      throw new Error(`ilink_getupdates_err_${parsed.errcode}`);
    }
    if (["ret", "errcode"].some((key) => parsed[key] !== undefined && !Number.isSafeInteger(parsed[key]))
      || (parsed.msgs != null && !Array.isArray(parsed.msgs))
      || (parsed.get_updates_buf !== undefined && typeof parsed.get_updates_buf !== "string")) {
      throw new Error("ilink_invalid_updates");
    }
    return parsed;
  } catch (err) {
    if (!signal?.aborted && err?.name === "AbortError") return null;
    throw err;
  }
}

function hasServerMessageReceipt(reply) {
  const { message_id: id, errmsg } = reply;
  // Tencent's SendMessageResp uses a server-assigned uint64 message_id.
  // Without a numeric status, accept only that receipt shape, not arbitrary
  // 2xx JSON or an echoed client_id.
  return Object.keys(reply).every((key) => key === "message_id" || key === "errmsg")
    && (errmsg === undefined || errmsg === "")
    && typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id)
    && BigInt(id) <= MAX_SERVER_MESSAGE_ID;
}

export async function sendText({ baseUrl, token, to, text, contextToken, clientId: customClientId, timeoutMs = 15000, signal }) {
  const clientId = customClientId || `botmux-wechat-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const respText = await postJson({
    baseUrl,
    endpoint: "ilink/bot/sendmessage",
    token,
    timeoutMs,
    signal,
    body: {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: clientId,
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        item_list: text ? [{ type: ITEM_TEXT, text_item: { text } }] : undefined,
        context_token: contextToken,
      },
      base_info: {},
    },
  });
  const unconfirmed = () => new Error("ilink_send_unconfirmed");
  let parsed;
  try { parsed = parseLosslessJson(respText); } catch { throw unconfirmed(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unconfirmed();
  // HTTP 2xx says the transport responded, not that iLink accepted the chunk.
  const { ret, errcode } = parsed;
  if (ret === -14) throw new Error("ilink_send_ret_-14");
  if (errcode === -14) throw new Error("ilink_send_err_-14");
  if ((ret !== undefined && !Number.isSafeInteger(ret))
    || (errcode !== undefined && !Number.isSafeInteger(errcode))) throw unconfirmed();
  if (ret) throw Object.assign(new Error(`ilink_send_ret_${ret}`), { deliveryRejected: true });
  if (errcode) throw Object.assign(new Error(`ilink_send_err_${errcode}`), { deliveryRejected: true });
  if (ret === undefined && errcode === undefined && !hasServerMessageReceipt(parsed)) throw unconfirmed();
}

export function ilinkBaseUrl(raw, { allowLoopback = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("ilink_invalid_base_url"); }
  const wechat = url.protocol === "https:" && !url.port && url.hostname.endsWith(".weixin.qq.com");
  const local = allowLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!wechat && !local) || url.username || url.password || url.search || url.hash) throw new Error("ilink_invalid_base_url");
  return url.href;
}

export function qrRedirectBase(host) {
  if (typeof host !== "string" || !/^[a-z0-9.-]+$/i.test(host)) {
    throw new Error("qr_invalid_redirect");
  }
  try { return ilinkBaseUrl(`https://${host}`); }
  catch { throw new Error("qr_invalid_redirect"); }
}

export async function getBotQrcode(baseUrl = DEFAULT_ILINK_BASE_URL, botType = "3", signal) {
  const text = await postJson({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    token: "",
    timeoutMs: 15000,
    signal,
    body: { local_token_list: [] },
  });
  return JSON.parse(text);
}

export async function getQrcodeStatus(baseUrl = DEFAULT_ILINK_BASE_URL, qrcode, verifyCode, signal) {
  const suffix = verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : "";
  const url = new URL(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}${suffix}`, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const timeout = AbortSignal.timeout(35000);
  const res = await fetch(url, {
    method: "GET",
    headers: ilinkHeaders(""),
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`ilink_qr_status_http_${res.status}`);
  }
  return JSON.parse(await readBoundedText(res, MAX_ILINK_RESPONSE_BYTES, "ilink_response_too_large"));
}
