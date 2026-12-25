import { join } from "node:path";
import { homedir } from "node:os";
import { accountStatus, isRollbackPrepared, listBindingReplacements, readPrivate, scanAccounts } from "../core/store.js";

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
  if (!res.ok) {
    const detail = data?.error === "logout_pending_jobs"
      ? `：${data.pendingCount} 个待处理，${data.heldCount} 个已挂起。核对后如确认丢弃，显式传入 --discard-pending。`
      : Array.isArray(data?.accounts) ? `: ${data.accounts.join(", ")}` : "";
    throw new Error(`${data?.error || `control_http_${res.status}`}${detail}`);
  }
  return data;
}

function parseFlags(args) {
  const flags = Object.create(null);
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

function requiredAccount(flags) {
  const account = typeof flags.account === "string" ? flags.account.trim() : "";
  if (!account) throw new Error("请指定 --account <accountId|key>");
  return account;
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
        const { accounts, unavailable } = scanAccounts(home);
        const replacements = listBindingReplacements(home).map(({ sourceKey, targetKey }) => ({
          sourceKey, targetKey, status: "pending_restart",
        }));
        return JSON.stringify({
          ok: true, serviceRunning: false, rollbackPrepared: isRollbackPrepared(home),
          accounts: [...accounts.map((a) => accountStatus(home, a)), ...unavailable],
          ...(replacements.length ? { replacements } : {}),
        }, null, 2);
      }
    },
  },
  "wechat:login": {
    description: "扫码新增账号、续登，或自动替换已过期的绑定",
    async run(ctx) {
      const args = ctx?.args || [];
      const { flags, positional } = parseFlags(args);
      if (positional.length || flags.account === true || flags.bot === true || flags["allow-from"] === true) {
        throw new Error("--account、--bot 和 --allow-from 需要参数");
      }
      const payload = {};
      if (typeof flags.account === "string") payload.account = flags.account.trim();
      if (typeof flags.bot === "string") payload.botId = flags.bot.trim();
      if (typeof flags["allow-from"] === "string") {
        payload.allowFrom = flags["allow-from"].split(",").map((s) => s.trim()).filter(Boolean);
      }
      const res = await callControl("login", payload);
      return JSON.stringify({
        ok: res.status !== "failed" && res.status !== "expired" && res.status !== "cancelled",
        status: res.status,
        qrUrl: res.qrUrl,
        challengeId: res.challengeId,
        expiresAt: res.expiresAt,
        error: res.error,
        hint: res.qrUrl ? "请在 Botmux Dashboard -> 插件 -> WeChat (Multi-Account) 扫码，或使用 qrUrl 生成二维码扫码" : undefined,
      }, null, 2);
    },
  },
  "wechat:verify": {
    description: "输入配对码",
    async run(ctx) {
      const { flags, positional } = parseFlags(ctx?.args || []);
      const code = positional[0] || "";
      if (positional.length !== 1 || !/^\d{1,16}$/.test(code)) throw new Error("用法：botmux wechat:verify <code> --challenge <challengeId>");
      let challengeId = flags.challenge;
      if (challengeId === undefined) {
        const { login } = await callControl("status");
        if (login?.status !== "need_verifycode") throw new Error("qr_not_waiting_for_code");
        challengeId = login.challengeId;
      }
      if (typeof challengeId !== "string" || !/^[0-9a-f]{32}$/.test(challengeId)) throw new Error("请使用有效的 --challenge <challengeId>");
      const res = await callControl("verify", { code, challengeId });
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:configure": {
    description: "配置指定微信账号",
    async run(ctx) {
      const { flags } = parseFlags(ctx?.args || []);
      const account = requiredAccount(flags);
      const { accounts } = await callControl("status");
      const current = accounts.find((a) => a.key === account) ?? accounts.find((a) => a.accountId === account);
      if (!current) throw new Error("account_not_found");
      if (current.storageError) throw new Error(current.storageError);
      if (!current.configRevision) throw new Error("missing_account_config_revision");
      const payload = { account: current.key, expectedRevision: current.configRevision };
      if (flags.bot === true || flags["allow-from"] === true) throw new Error("--bot 和 --allow-from 需要参数");
      if (flags.enable !== undefined && flags.disable !== undefined) throw new Error("--enable 和 --disable 不能同时使用");
      if (typeof flags.bot === "string") payload.botId = flags.bot.trim();
      if (typeof flags["allow-from"] === "string") {
        payload.allowFrom = flags["allow-from"].split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (flags.enable === true) payload.enabled = true;
      if (flags.disable === true) payload.enabled = false;
      if (Object.keys(payload).length === 2) throw new Error("请指定要修改的配置");
      const res = await callControl("configure", payload);
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:cutover": {
    description: "确认旧版待办已核对并开启新版收件",
    async run(ctx) {
      const { flags } = parseFlags(ctx?.args || []);
      if (typeof flags.account !== "string" || flags.reviewed !== true) {
        throw new Error("请先按 README 核对旧版请求，再提供 --account <accountId|key> --reviewed");
      }
      if (flags.handled !== undefined && typeof flags.handled !== "string") {
        throw new Error("--handled 需要填写已处理的 <senderId:messageId>，多个用逗号分隔");
      }
      const handled = (flags.handled || "").split(",").map((id) => id.trim()).filter(Boolean);
      const res = await callControl("cutover", { account: flags.account.trim(), reviewed: true, handled });
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:rollback": {
    description: "检查待办为空并冻结收件，或取消回滚准备",
    async run(ctx) {
      const [action] = ctx?.args || [];
      if (!["prepare", "cancel"].includes(action)) throw new Error("用法：wechat:rollback <prepare|cancel>");
      const res = await callControl("rollback", { action });
      return JSON.stringify(res, null, 2);
    },
  },
  "wechat:queue": {
    description: "检查、挂起、重试或丢弃本地任务",
    async run(ctx) {
      const { flags, positional } = parseFlags(ctx?.args || []);
      const [action] = positional;
      if (positional.length !== 1 || !["list", "hold", "retry", "discard"].includes(action)) {
        throw new Error("用法：wechat:queue <list|hold|retry|discard> --account <accountId|key> [--job <id>] [--confirm]");
      }
      const payload = { action, account: requiredAccount(flags) };
      if (action !== "list") {
        if (typeof flags.job !== "string" || !flags.job) throw new Error("请使用 list 查看并指定 --job <id>");
        payload.job = flags.job;
      }
      if (action === "discard") {
        if (flags.confirm !== true) throw new Error("确认永久丢弃挂起任务后，请显式传入 --confirm");
        payload.confirm = true;
      }
      return JSON.stringify(await callControl("queue", payload), null, 2);
    },
  },
  "wechat:logout": {
    description: "退出并移除指定微信账号",
    async run(ctx) {
      const { flags } = parseFlags(ctx?.args || []);
      const account = requiredAccount(flags);
      if (flags["discard-pending"] !== undefined && flags["discard-pending"] !== true) {
        throw new Error("--discard-pending 不接受参数");
      }
      const res = await callControl("logout", { account, ...(flags["discard-pending"] ? { discardPending: true } : {}) });
      return JSON.stringify(res, null, 2);
    },
  },
};
