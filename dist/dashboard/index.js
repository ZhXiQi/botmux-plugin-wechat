export default function WechatDashboard({ api }) {
  const React = api.react;
  const h = React.createElement;
  const { useState, useEffect } = React;

  const [settings, setSettings] = useState(null);
  const [bots, setBots] = useState([]);
  const [newBotId, setNewBotId] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const botIdOf = (b) => b?.id || b?.appId || b?.larkAppId || "";

  const refresh = async () => {
    try {
      const res = await api.getSettings();
      setSettings(res);
      setError(res?.error || "");
    } catch (e) {
      setError(String(e?.message || e));
    }
  };

  useEffect(() => {
    refresh();
    if (typeof api.listBots === "function") {
      api.listBots().then((list) => {
        const arr = Array.isArray(list) ? list : (list?.bots || []);
        setBots(arr);
        if (arr.length) {
          setNewBotId((prev) => prev || botIdOf(arr[0]));
        }
      }).catch(() => {});
    }
  }, []);

  const loginStatus = settings?.login?.status;
  useEffect(() => {
    if (!["wait", "scaned", "need_verifycode"].includes(loginStatus)) return;
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [loginStatus]);

  const run = async (action, payload = {}) => {
    setBusy(true);
    setError("");
    try {
      const res = await api.saveSettings({ action, payload });
      if (res && res.ok === false) {
        setError(res.error || "操作失败");
      } else if (res) {
        setSettings(res);
      } else {
        await refresh();
      }
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const accounts = settings?.accounts || [];
  const login = settings?.login;

  return h("div", { style: { padding: "16px", maxWidth: "820px", fontFamily: "system-ui, sans-serif" } },
    h("h2", null, "WeChat 多账号多模态网关"),
    h("p", { style: { color: "#666" } },
      settings?.serviceRunning ? "服务运行中（支持多账号同时在线、图片/语音/文件 AES 解密）" : "服务未运行，请先启动 wechat 插件服务"),
    error ? h("div", { style: { color: "#c00", marginBottom: "10px", fontSize: "13px" } }, `错误: ${error}`) : null,

    h("div", { style: { border: "1px solid #ddd", borderRadius: "8px", padding: "12px", marginBottom: "16px" } },
      h("h3", { style: { marginTop: 0 } }, "添加新微信账号"),
      h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
        bots.length ? h("select", {
          value: newBotId,
          onChange: (e) => setNewBotId(e.target.value),
          style: { padding: "6px 8px" }
        },
          h("option", { value: "" }, "-- 选择目标 Bot --"),
          bots.map((b) => {
            const id = botIdOf(b);
            return h("option", { key: id, value: id }, b.name ? `${b.name} (${id})` : id);
          })
        ) : null,
        h("input", {
          placeholder: "或手动输入 Bot ID (cli_xxx)",
          value: newBotId,
          onChange: (e) => setNewBotId(e.target.value),
          style: { padding: "6px 8px", width: "220px" }
        }),
        h("button", { disabled: busy, onClick: () => run("login", { botId: newBotId }) }, "生成微信登录二维码"),
        h("button", { disabled: busy, onClick: refresh }, "刷新状态")
      ),
      login && login.qrDataUrl ? h("div", { style: { marginTop: "12px" } },
        h("div", null, `扫码状态: ${login.status}${login.accountId ? " (" + login.accountId + ")" : ""}`),
        login.status !== "confirmed" ? h("img", { src: login.qrDataUrl, style: { width: "180px", height: "180px", marginTop: "8px" } }) : null,
        login.status === "need_verifycode" ? h("div", { style: { marginTop: "8px", display: "flex", gap: "8px" } },
          h("input", { placeholder: "输入手机配对码", value: verifyCode, onChange: (e) => setVerifyCode(e.target.value) }),
          h("button", { disabled: busy, onClick: () => run("verify", { code: verifyCode }) }, "提交配对码")
        ) : null
      ) : null
    ),

    h("h3", null, `已绑定微信账号 (${accounts.length})`),
    accounts.length === 0 ? h("p", { style: { color: "#888" } }, "暂无已绑定账号，请点击上方生成二维码扫码添加。") : null,
    accounts.map((a) => h("div", { key: a.key, style: { border: "1px solid #ddd", borderRadius: "8px", padding: "12px", marginBottom: "10px" } },
      h("div", { style: { fontWeight: 600 } }, `${a.accountId}  (${a.running ? "在线轮询中" : "已暂停"})`),
      h("div", { style: { fontSize: "12px", color: "#555", margin: "4px 0" } },
        `Owner: ${a.ownerUserId} | Bot: ${a.botId || "(未绑定)"} | 白名单: ${(a.allowFrom || []).join(", ") || "仅本人"}`),
      a.lastError ? h("div", { style: { fontSize: "12px", color: "#c00" } }, `错误: ${a.lastError}`) : null,
      h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
        h("button", { disabled: busy, onClick: () => run("configure", { account: a.key, enabled: !a.enabled }) }, a.enabled ? "暂停" : "启用"),
        h("button", { disabled: busy, onClick: () => run("logout", { account: a.key }) }, "退出移除")
      )
    ))
  );
}
