import { join } from "node:path";
import { homedir } from "node:os";
import { readPrivate } from "../core/store.js";

function privateHome(configPath) {
  if (configPath) return join(configPath, "..", "private");
  return join(homedir(), ".botmux", "plugins", "wechat", "private");
}

async function control(home, action, value) {
  const info = readPrivate(join(home, "control.json"), null);
  if (!info || !info.port || !info.token) throw new Error("service_not_running");
  const res = await fetch(`http://127.0.0.1:${info.port}/control/${action}`, {
    method: value === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `control_http_${res.status}`);
  return data;
}

export async function getSettings({ config }) {
  const home = privateHome(config?.path);
  try {
    const status = await control(home, "status");
    return { serviceRunning: true, ...status };
  } catch (e) {
    return { serviceRunning: false, accounts: [], login: null, error: String(e?.message || e) };
  }
}

export async function saveSettings(api, value) {
  try {
    const home = privateHome(api?.config?.path);
    if (!value || typeof value !== "object") throw new Error("invalid_settings");
    const { action, payload = {} } = value;
    if (!["login", "verify", "configure", "logout"].includes(action)) throw new Error("unknown_action");
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid_settings_payload");
    // Forward the editor's revision and explicit logout consent as-is. Do not
    // substitute a fresh revision for an older draft or retry logout forcibly.
    const result = await control(home, action, payload);
    if (action === "configure" || action === "logout") return { serviceRunning: true, ...result };
    return { ok: true, ...(await getSettings(api)) };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
