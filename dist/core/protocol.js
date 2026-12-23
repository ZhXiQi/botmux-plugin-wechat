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

function parseLosslessJson(rawText) {
  return JSON.parse(rawText.replace(/"(message_id|msg_id|svr_id)"\s*:\s*(-?\d+)/g, "\"$1\":\"$2\""));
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
  if (!raw || raw.message_type !== MESSAGE_TYPE_USER) return undefined;
  if (raw.group_id) return undefined;
  if (raw.message_state !== undefined && raw.message_state !== MESSAGE_STATE_FINISH) return undefined;
  const senderId = typeof raw.from_user_id === "string" ? raw.from_user_id : "";
  if (!senderId) return undefined;
  const messageId = raw.message_id !== undefined ? String(raw.message_id) : "";
  if (!messageId) return undefined;

  const texts = [];
  const media = [];
  const unsupportedItemTypes = [];
  for (const item of raw.item_list ?? []) {
    if (item?.type === ITEM_TEXT && typeof item.text_item?.text === "string") {
      const t = item.text_item.text.trim();
      if (t) texts.push(t);
    } else if (item?.type === ITEM_VOICE && typeof item.voice_item?.text === "string" && item.voice_item.text.trim()) {
      texts.push(item.voice_item.text.trim());
    } else if ([ITEM_IMAGE, ITEM_VOICE, ITEM_FILE, ITEM_VIDEO].includes(item?.type)) {
      const m = mediaFromItem(item);
      if (m) media.push(m);
      else unsupportedItemTypes.push(item.type);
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

async function postJson({ baseUrl, endpoint, token, body, timeoutMs, signal }) {
  const url = new URL(endpoint, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: ilinkHeaders(token),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`ilink_http_${res.status}`);
    return text;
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
      body: { get_updates_buf: getUpdatesBuf || "", base_info: {} },
    });
    const parsed = parseLosslessJson(text);
    if (typeof parsed.ret === "number" && parsed.ret !== 0) {
      throw new Error(`ilink_getupdates_ret_${parsed.ret}`);
    }
    if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
      throw new Error(`ilink_getupdates_err_${parsed.errcode}`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf || "" };
    }
    throw err;
  }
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
  if (respText && respText.trim()) {
    let parsed;
    try { parsed = JSON.parse(respText); } catch {}
    if (parsed && typeof parsed.ret === "number" && parsed.ret !== 0) {
      throw new Error(`ilink_send_ret_${parsed.ret}`);
    }
    if (parsed && typeof parsed.errcode === "number" && parsed.errcode !== 0) {
      throw new Error(`ilink_send_err_${parsed.errcode}`);
    }
  }
}

export async function getBotQrcode(baseUrl = DEFAULT_ILINK_BASE_URL, botType = "3") {
  const text = await postJson({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    token: "",
    timeoutMs: 15000,
    body: { local_token_list: [] },
  });
  return JSON.parse(text);
}

export async function getQrcodeStatus(baseUrl = DEFAULT_ILINK_BASE_URL, qrcode, verifyCode) {
  const suffix = verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : "";
  const url = new URL(`ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}${suffix}`, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  const res = await fetch(url, { method: "GET", headers: ilinkHeaders(""), signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`ilink_qr_status_http_${res.status}`);
  return await res.json();
}
