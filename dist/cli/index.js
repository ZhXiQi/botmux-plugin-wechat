import { join } from "node:path";
import { homedir } from "node:os";
import { listAccounts, loadAccountState, readPrivate } from "../core/store.js";

function privateHome() {
  return join(process.env.BOTMUX_PLUGIN_HOME || join(homedir(), ".botmux", "plugins", "wechat"), "private");
}

async function callControl(action, body) {
  const home = privateHome();
  const info = readPrivate(join(home, "control.json"), null);
  if (!info || !info.port || !info.token) {
    throw new Error("wechat 插件服务未运行，请先执行：botmux plugin service start wechat");
  }
  const res = await fetch(`http://127.0.0.1:${info.port}/control/${action}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${info.token}`,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `control_http_${res.status}`);
  return data;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

export default {
  "wechat:status": {
    description: "查看所有已绑定微信账号状态",
    async run() {
      try {
        const res = await callControl("status");
        return JSON.stringify(res, null, 2);
      } catch {
        const home = privateHome();
        const accounts = listAccounts(home).map((a) => ({
          key: a.key,
          accountId: a.accountId,
          ownerUserId: a.ownerUserId,
          botId: a.botId,
          allowFrom: a.allowFrom || [],
          enabled: Boolean(a.enabled),
          running: false,
          ...loadAccountState(home, a.key),
        }));
        return JSON.stringify({ ok: true, serviceRunning: false, accounts }, null, 2);
      }
    },
  },
  "wechat:login": {
    description: "扫码新增绑定一个微信账号",
    async run(ctx) {
      const args = ctx?.args || [];
      const { flags } = parseFlags(args);
      const botId = typeof flags.bot === "string" ? flags.bot.trim() : "";
      const allowFrom = typeof flags["allow-from"] === "string"
        ? flags["allow-from"].split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const res = await callControl("login", { botId, allowFrom });
      return JSON.stringify({
        ok: true,
        status: res.status,
        qrUrl: res.qrUrl,
        hint: "请在 Botmux Dashboard -> 插件 -> WeChat (Multi-Account) 扫码，或使用 qrUrl 生成二维码扫码",
      }, null, 2);
    },
  },
  "wechat:verify": {
    description: "输入配对码",
    async run(ctx) {
      const args = ctx?.args || [];
      const { positional } = parseFlags(args);
      const code = positional[0] || "";
      if (!code) throw new Error("请提供配对码：botmux weixin:verify <6位数字>");
      const res = await callControl("verify", { code });
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:configure": {
    description: "配置指定微信账号",
    async run(ctx) {
      const args = ctx?.args || [];
      const { flags } = parseFlags(args);
      const account = typeof flags.account === "string" ? flags.account.trim() : "";
      if (!account) throw new Error("请指定 --account <accountId|key>");
      const payload = { account };
      if (typeof flags.bot === "string") payload.botId = flags.bot.trim();
      if (typeof flags["allow-from"] === "string") {
        payload.allowFrom = flags["allow-from"].split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (flags.enable) payload.enabled = true;
      if (flags.disable) payload.enabled = false;
      const res = await callControl("configure", payload);
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:logout": {
    description: "退出并移除指定微信账号",
    async run(ctx) {
      const args = ctx?.args || [];
      const { flags } = parseFlags(args);
      const account = typeof flags.account === "string" ? flags.account.trim() : "";
      if (!account) throw new Error("请指定 --account <accountId|key>");
      const res = await callControl("logout", { account });
      return JSON.stringify(res, null, 2);
    },
  },
};
