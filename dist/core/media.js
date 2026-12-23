import { createDecipheriv } from "node:crypto";
import { basename, extname, join } from "node:path";
import { secureDir, writePrivateBytes } from "./store.js";

const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_ITEMS = 10;
const DOWNLOAD_TIMEOUT_MS = 30000;

const AUDIO_FORMATS = {
  1: { extension: ".pcm", mimeType: "audio/pcm" },
  4: { extension: ".spx", mimeType: "audio/speex" },
  5: { extension: ".amr", mimeType: "audio/amr" },
  6: { extension: ".silk", mimeType: "audio/silk" },
  7: { extension: ".mp3", mimeType: "audio/mpeg" },
  8: { extension: ".ogg", mimeType: "audio/ogg" },
};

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
  if (item.aeskeyHex && /^[0-9a-fA-F]{32}$/.test(item.aeskeyHex)) {
    return Buffer.from(item.aeskeyHex, "hex");
  }
  const b64 = item.cdn?.aes_key;
  if (!b64) return null;
  const raw = Buffer.from(b64, "base64");
  if (raw.length === 16) return raw;
  if (raw.length === 32 && /^[0-9a-fA-F]{32}$/.test(raw.toString("ascii"))) {
    return Buffer.from(raw.toString("ascii"), "hex");
  }
  return null;
}

function downloadUrl(cdn, cdnBase) {
  if (cdn.full_url) {
    const u = new URL(cdn.full_url);
    if (u.protocol === "https:" && (u.hostname === "novac2c.cdn.weixin.qq.com" || u.hostname.endsWith(".weixin.qq.com") || u.hostname.endsWith(".qpic.cn"))) {
      return u.toString();
    }
  }
  if (cdn.encrypt_query_param) {
    const base = cdnBase.endsWith("/") ? cdnBase.slice(0, -1) : cdnBase;
    return `${base}/download?encrypted_query_param=${encodeURIComponent(cdn.encrypt_query_param)}`;
  }
  return null;
}

export async function saveWechatMedia(mediaList, destDir, cdnBase = DEFAULT_CDN_BASE) {
  if (!Array.isArray(mediaList) || !mediaList.length) return { attachments: [], failed: 0 };
  secureDir(destDir);
  const attachments = [];
  const usedNames = new Set();
  let failed = 0;
  for (let i = 0; i < Math.min(mediaList.length, MAX_ITEMS); i++) {
    const item = mediaList[i];
    try {
      const url = downloadUrl(item.cdn, cdnBase);
      if (!url) { failed++; continue; }
      const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) { failed++; continue; }
      const encrypted = Buffer.from(await res.arrayBuffer());
      if (!encrypted.length || encrypted.length > MAX_MEDIA_BYTES) { failed++; continue; }
      const key = decodeAesKey(item);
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
        const audio = AUDIO_FORMATS[item.encodeType] ?? { extension: ".audio", mimeType: undefined };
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
      failed++;
    }
  }
  return { attachments, failed };
}
