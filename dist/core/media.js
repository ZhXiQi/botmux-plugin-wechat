import { createDecipheriv } from "node:crypto";
import { basename, extname, join } from "node:path";
import { secureDir, writePrivateBytes } from "./store.js";

const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_ITEMS = 10;
const DOWNLOAD_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 3;
const SILK_HEADER = Buffer.from("#!SILK_V3");

const AUDIO_FORMATS = {
  1: { extension: ".pcm", mimeType: "audio/pcm" },
  4: { extension: ".spx", mimeType: "audio/speex" },
  5: { extension: ".amr", mimeType: "audio/amr" },
  6: { extension: ".silk", mimeType: "audio/silk" },
  7: { extension: ".mp3", mimeType: "audio/mpeg" },
  8: { extension: ".ogg", mimeType: "audio/ogg" },
};

function voiceFormat(data, encodeType) {
  // Tencent's leading 0x02 marker is optional. The decrypted header is
  // more reliable than encode_type for SILK on some WeChat clients.
  const offset = data[0] === 0x02 ? 1 : 0;
  if (data.subarray(offset, offset + SILK_HEADER.length).equals(SILK_HEADER)) return AUDIO_FORMATS[6];
  return AUDIO_FORMATS[encodeType] ?? { extension: ".audio", mimeType: undefined };
}

function detectImageFormat(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { extension: ".png", mimeType: "image/png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { extension: ".jpg", mimeType: "image/jpeg" };
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return { extension: ".gif", mimeType: "image/gif" };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { extension: ".webp", mimeType: "image/webp" };
  }
  return null;
}

function safeFileName(name, fallback) {
  const base = basename(String(name || "")).replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return base || fallback;
}

function decodeAesKey(item) {
  if (typeof item.aeskeyHex === "string" && /^[0-9a-fA-F]{32}$/.test(item.aeskeyHex)) {
    return Buffer.from(item.aeskeyHex, "hex");
  }
  const b64 = item.cdn?.aes_key;
  if (typeof b64 === "string" && b64.length <= 44 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    const raw = Buffer.from(b64, "base64");
    if (raw.length === 16) return raw;
    const hex = raw.toString("utf8");
    if (raw.length === 32 && /^[0-9a-fA-F]{32}$/.test(hex)) return Buffer.from(hex, "hex");
  }
  if (item.aeskeyHex || b64 || (item.cdn?.encrypt_type && item.cdn.encrypt_type !== "0")) {
    throw new Error("invalid_media_key");
  }
  return null;
}

function allowedCdnUrl(raw, base) {
  try {
    const u = new URL(raw, base);
    if (u.protocol === "https:" && !u.port && !u.username && !u.password
      && (u.hostname.endsWith(".weixin.qq.com") || u.hostname.endsWith(".qpic.cn"))) return u;
  } catch {}
  return null;
}

function downloadUrl(cdn, cdnBase) {
  const full = cdn.full_url && allowedCdnUrl(cdn.full_url);
  if (full) return full;
  if (cdn.encrypt_query_param) {
    const base = cdnBase.endsWith("/") ? cdnBase.slice(0, -1) : cdnBase;
    return allowedCdnUrl(`${base}/download?encrypted_query_param=${encodeURIComponent(cdn.encrypt_query_param)}`);
  }
  return null;
}

async function fetchMediaBytes(url, signal) {
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const res = await fetch(url, { signal, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const location = res.headers.get("location");
      const target = location && allowedCdnUrl(location, url);
      if (!target || hops === MAX_REDIRECTS) throw new Error("invalid_media_redirect");
      url = target;
      continue;
    }
    if (!res.ok || Number(res.headers.get("content-length")) > MAX_MEDIA_BYTES) {
      await res.body?.cancel();
      throw new Error("media_download_rejected");
    }
    if (!res.body) throw new Error("empty_media");
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    let done = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) { done = true; break; }
        size += next.value.byteLength;
        if (size > MAX_MEDIA_BYTES) throw new Error("media_too_large");
        chunks.push(next.value);
      }
    } finally {
      if (!done) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }
}

export async function saveWechatMedia(mediaList, destDir, cdnBase = DEFAULT_CDN_BASE, signal) {
  if (!Array.isArray(mediaList) || !mediaList.length) return { attachments: [], failed: 0 };
  signal?.throwIfAborted();
  secureDir(destDir);
  const attachments = [];
  const usedNames = new Set();
  let failed = Math.max(0, mediaList.length - MAX_ITEMS);
  for (let i = 0; i < Math.min(mediaList.length, MAX_ITEMS); i++) {
    const item = mediaList[i];
    try {
      const key = decodeAesKey(item);
      const url = downloadUrl(item.cdn, cdnBase);
      if (!url) { failed++; continue; }
      const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      const encrypted = await fetchMediaBytes(url, signal ? AbortSignal.any([signal, timeout]) : timeout);
      signal?.throwIfAborted();
      if (!encrypted.length) { failed++; continue; }
      let data = encrypted;
      if (key) {
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        data = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      }
      let fileName = `${item.type}-${i + 1}`;
      let mimeType;
      if (item.type === "image") {
        const img = detectImageFormat(data);
        if (!img) { failed++; continue; }
        fileName += img.extension;
        mimeType = img.mimeType;
      } else if (item.type === "voice") {
        const audio = voiceFormat(data, item.encodeType);
        fileName += audio.extension;
        mimeType = audio.mimeType;
      } else if (item.type === "video") {
        fileName += item.thumbnail ? ".jpg" : ".mp4";
        mimeType = item.thumbnail ? "image/jpeg" : "video/mp4";
      } else {
        fileName = safeFileName(item.fileName, `file-${i + 1}`);
        if (!extname(fileName)) fileName += ".bin";
      }
      if (usedNames.has(fileName)) {
        const ext = extname(fileName);
        const stem = ext ? fileName.slice(0, -ext.length) : fileName;
        let suffix = 2;
        let candidate = `${stem}-${suffix}${ext}`;
        while (usedNames.has(candidate)) {
          suffix += 1;
          candidate = `${stem}-${suffix}${ext}`;
        }
        fileName = candidate;
      }
      usedNames.add(fileName);
      const outPath = join(destDir, fileName);
      writePrivateBytes(outPath, data);
      attachments.push({ type: item.type, path: outPath, ...(mimeType ? { mimeType } : {}), ...(item.thumbnail ? { thumbnail: true } : {}) });
    } catch {
      signal?.throwIfAborted();
      failed++;
    }
  }
  return { attachments, failed };
}
