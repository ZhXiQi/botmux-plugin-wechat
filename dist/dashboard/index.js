const ACTIVE_LOGIN = new Set(["wait", "scaned", "need_verifycode"]);
const LOGIN_LABEL = {
  wait: "等待扫码",
  scaned: "已扫码，等待手机确认",
  need_verifycode: "等待手机配对码",
  replacing: "已完成扫码，正在替换旧绑定",
  confirmed: "已登录",
  expired: "二维码已过期，请重新生成",
  cancelled: "登录已取消",
  failed: "登录未完成",
};
const ERROR_LABEL = {
  account_config_changed: "账号配置已被更新。请核对最新配置，放弃旧草稿后重新编辑。",
  logout_pending_jobs: "此账号还有待处理或已挂起的任务。请核对任务后再决定是否强制移除。",
  qr_incorrect_code: "配对码未通过，请核对后重新输入。",
  qr_status_unavailable: "暂时无法取得扫码进度，正在重试。",
  qr_challenge_changed: "二维码已更换。请核对当前登录请求，再输入手机上的新配对码。",
  qr_replaced_after_block: "配对码错误次数过多，已更换二维码。",
  qr_already_bound: "微信返回已绑定，没有发放新凭证。",
  renew_account_required: "这是已绑定的账号，请使用该账号的「重新扫码」。",
  renew_account_mismatch: "无法续登：微信返回的绑定与所选账号不一致，未修改旧绑定。",
  account_owner_changed: "扫码用户与原绑定的微信用户不一致，未修改旧绑定。",
  rebind_target_exists: "新绑定的本地账号或附件目录已存在。请核对账号列表和本地状态，不会覆盖已有数据。",
  rebind_owner_already_active: "该微信用户已有其他启用的绑定，不会再自动启用一个新绑定。",
  rebind_pending_jobs: "旧绑定还有待处理或挂起的任务，不能自动移除。请先核对旧任务；原绑定续登不受影响。",
  rebind_prepare_failed: "新绑定未能写入，旧绑定未改动。请检查存储后重新扫码。",
  rebind_save_unconfirmed: "未能确认新绑定已安全写入。请刷新账号列表并检查存储，不要直接重复扫码。",
  rebind_remove_unconfirmed: "新绑定已保存，但未能确认旧绑定已移除。插件会继续清理，请检查存储，不必重新扫码。",
  rebind_in_progress: "绑定替换尚未完成，请等待恢复或清理，不必重新扫码。",
  rebind_recovery_conflict: "替换恢复时发现账号配置或队列不匹配，已停止清理。请备份并检查相关本地数据。",
  binding_replaced: "这条绑定已经被替换，请使用当前绑定。",
};

function parseAllowFrom(text) {
  return [...new Set(text.split(/[\s,，]+/).filter(Boolean))];
}

export default function WechatDashboard({ api }) {
  const React = api.react;
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;

  const [settings, setSettings] = useState(null);
  const [bots, setBots] = useState([]);
  const [newBotId, setNewBotId] = useState("");
  const [pinDraft, setPinDraft] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const requestVersion = useRef(0);
  const actionPending = useRef(false);

  const botIdOf = (b) => b?.id || b?.appId || b?.larkAppId || "";

  const refresh = async (duringAction = false) => {
    if (actionPending.current && duringAction !== true) return;
    const version = ++requestVersion.current;
    try {
      const res = await api.getSettings();
      if (version === requestVersion.current) setSettings(res);
    } catch (e) {
      if (version === requestVersion.current) setError(String(e?.message || e));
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
  const replacing = Boolean(settings?.replacements?.length);
  useEffect(() => {
    if (!ACTIVE_LOGIN.has(loginStatus) && loginStatus !== "replacing" && !replacing) return;
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [loginStatus, replacing]);

  const clearDraft = (key) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setError((previous) => previous === "account_config_changed" ? "" : previous);
  };

  const run = async (action, payload = {}, { successNote, clearDraftKey } = {}) => {
    if (actionPending.current) return;
    actionPending.current = true;
    ++requestVersion.current; // Ignore status reads started before this action.
    setBusy(true);
    setError("");
    setNote("");
    try {
      const res = await api.saveSettings({ action, payload });
      if (res && res.ok === false) {
        setError(res.error || "操作失败");
        if (["account_not_found", "account_config_changed", "logout_pending_jobs", "qr_challenge_changed", "qr_not_waiting_for_code"].includes(res.error)) {
          if (action === "verify") setPinDraft(null);
          await refresh(true);
        }
      } else if (res) {
        setSettings(res);
        if (clearDraftKey) clearDraft(clearDraftKey);
        if (["verify", "login"].includes(action)) setPinDraft(null);
        if (successNote) setNote(successNote);
      } else {
        await refresh(true);
      }
    } catch (e) {
      setError(String(e?.message || e));
    } finally {
      actionPending.current = false;
      setBusy(false);
    }
  };

  const updateDraft = (a, field, value, unchanged) => {
    setDrafts((prev) => {
      const draft = prev[a.key];
      // Never silently apply an edit made against an older allowlist.
      if (draft && draft.expectedRevision !== a.configRevision) return prev;
      const next = { ...prev };
      const edited = { ...draft, expectedRevision: a.configRevision };
      if (unchanged) delete edited[field];
      else edited[field] = value;
      if (edited.botId === undefined && edited.allowFromText === undefined) delete next[a.key];
      else next[a.key] = edited;
      return next;
    });
  };

  const logout = (a) => {
    const pending = a.pendingCount || 0;
    const held = a.heldCount || 0;
    const discardPending = pending + held > 0;
    const detail = discardPending ? `\n将永久丢弃该账号的所有待处理和挂起任务（最近状态：待处理 ${pending}，挂起 ${held}）。` : "";
    if (!globalThis.confirm?.(`移除 ${a.accountId}？这会删除本地账号数据和解密附件，不会取消已提交给 Botmux 的任务。${detail}`)) return;
    return run("logout", { account: a.key, ...(discardPending ? { discardPending: true } : {}) }, { clearDraftKey: a.key });
  };

  const accounts = (settings?.accounts || []).filter(a => !a.replacedBy);
  const login = settings?.login;
  const replacements = settings?.replacements ?? [];
  const locked = new Set(replacements.flatMap(tx => [tx.sourceKey, tx.targetKey]));
  const verifyCode = login?.challengeId && pinDraft?.challengeId === login.challengeId ? pinDraft.code : "";
  const writable = settings?.serviceRunning && !settings?.rollbackPrepared && !busy;

  return h("div", { style: { padding: "16px", maxWidth: "820px", fontFamily: "system-ui, sans-serif" } },
    h("h2", null, "WeChat 多账号多模态网关"),
    h("p", { style: { color: "#666" } },
      settings?.serviceRunning ? "服务运行中（支持多账号同时在线、图片/语音/文件 AES 解密）" : "服务未运行，请先启动 wechat 插件服务"),
    settings?.rollbackPrepared ? h("p", { role: "status" },
      settings.rollbackDurable === false
        ? "已暂停收发，但回滚标记未确认写盘。请修复存储并重试 prepare，暂勿降级。"
        : "已冻结收件，等待回滚。如不回滚，请运行 botmux wechat:rollback cancel。") : null,
    settings?.error ? h("div", { role: "status" }, settings.error) : null,
    replacing ? h("div", { role: "status" }, "正在恢复绑定替换或清理旧附件，无需重新扫码。") : null,
    ...[...new Set(replacements.map(tx => tx.error).filter(e => e && e !== login?.error))]
      .map(e => h("div", { key: e, role: "alert" }, ERROR_LABEL[e] || e)),
    error ? h("div", { role: "alert", style: { color: "#c00", marginBottom: "10px", fontSize: "13px" } }, ERROR_LABEL[error] || error) : null,
    note ? h("div", { style: { color: "#090", marginBottom: "10px", fontSize: "13px" } }, note) : null,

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
        h("button", { disabled: !writable, onClick: () => run("login", { botId: newBotId || undefined }) }, "生成微信登录二维码"),
        h("button", { disabled: busy, onClick: refresh }, "刷新状态")
      ),
      login ? h("div", { style: { marginTop: "12px" } },
        h("div", { role: "status" }, `扫码状态: ${login.replaced ? "已登录，旧绑定已移除" : LOGIN_LABEL[login.status] || login.status}${login.accountId ? " (" + login.accountId + ")" : ""}`),
        login.error ? h("div", { role: "alert" }, ERROR_LABEL[login.error] || login.error) : null,
        login.qrDataUrl && ACTIVE_LOGIN.has(login.status)
          ? h("img", { src: login.qrDataUrl, alt: "微信登录二维码", style: { width: "180px", height: "180px", marginTop: "8px" } }) : null,
        login.status === "need_verifycode" ? h("div", { style: { marginTop: "8px", display: "flex", gap: "8px" } },
          h("input", { placeholder: "输入手机配对码", inputMode: "numeric", autoComplete: "off", value: verifyCode,
            disabled: !writable || !login.challengeId || login.verifying,
            onChange: (e) => setPinDraft({ code: e.target.value, challengeId: login.challengeId }) }),
          h("button", { disabled: !writable || !login.challengeId || login.verifying || !/^\d{1,16}$/.test(verifyCode.trim()),
            onClick: () => run("verify", { code: verifyCode.trim(), challengeId: login.challengeId }) }, login.verifying ? "验证中…" : "提交配对码")
        ) : null
      ) : null
    ),

    h("h3", null, `已绑定微信账号 (${accounts.length})`),
    accounts.length === 0 ? h("p", { style: { color: "#888" } }, "暂无已绑定账号，请点击上方生成二维码扫码添加。") : null,
    accounts.map((a) => {
      if (a.storageError) return h("div", { key: a.key, role: "alert" },
        `${a.accountId || a.key}：本地账号数据不可读（${a.storageError}）。已停止处理，请先备份并修复数据。`);
      const draft = drafts[a.key];
      const savedBotId = a.botId || "";
      const savedAllowFrom = a.allowFrom || [];
      const savedAllowFromText = savedAllowFrom.join(", ");
      const accountWritable = writable && !locked.has(a.key);
      const canConfigure = accountWritable && Boolean(a.configRevision);
      const stale = draft && draft.expectedRevision !== a.configRevision;
      const editedBotId = draft?.botId?.trim();
      const editedAllowFrom = draft?.allowFromText === undefined ? undefined : parseAllowFrom(draft.allowFromText);
      const botChanged = editedBotId !== undefined && editedBotId !== savedBotId;
      const allowFromChanged = editedAllowFrom !== undefined && JSON.stringify(editedAllowFrom) !== JSON.stringify(savedAllowFrom);
      const editBotId = (e) => updateDraft(a, "botId", e.target.value, e.target.value === savedBotId);
      return h("div", { key: a.key, style: { border: "1px solid #ddd", borderRadius: "8px", padding: "12px", marginBottom: "10px" } },
        h("div", { style: { fontWeight: 600 } },
          `${a.accountId}  (${a.receiving ? "在线轮询中" : a.running ? "仅处理已有任务" : "已暂停"})`),
        h("div", { style: { fontSize: "12px", color: "#555", margin: "4px 0 8px" } },
          `Owner: ${a.ownerUserId} | 当前白名单: ${(a.allowFrom || []).join(", ") || "仅本人"}`),
        a.lastError ? h("div", { style: { fontSize: "12px", color: "#c00", marginBottom: "8px" } }, `错误: ${a.lastError}`) : null,
        a.pausedByExpiry ? h("p", { style: { fontSize: "12px" } },
          "重新扫码：原绑定 ID 不变则正常续登；若同一微信用户拿到新 ID 且旧队列为空，将自动移除旧绑定及本地附件。新绑定沿用 Bot，默认仅允许本人。"
        ) : null,
        a.needsLegacyCutover ? h("div", { role: "status" },
          "旧版收件已暂停。核对旧版任务后，按 README 使用 wechat:cutover 开启收件。"
        ) : null,
        h("div", { style: { fontSize: "12px", marginBottom: "8px" } },
          `待处理: ${a.pendingCount || 0} | 等待 Botmux: ${a.waitingForCoreCount || 0} | 挂起: ${a.heldCount || 0} | 最近终止: ${a.failedCount || 0} | 拒收条目: ${a.rejectedCount || 0}`,
          a.deliveryError ? ` (${a.deliveryError})` : null
        ),
        a.heldCount ? h("div", null, `使用 botmux wechat:queue list --account ${a.key} 查看并核对挂起任务。`) : null,
        stale ? h("p", { role: "alert" }, ERROR_LABEL.account_config_changed) : null,
        h("div", { style: { display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" } },
          h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
            h("span", { style: { fontSize: "12px", width: "68px" } }, "绑定 Bot:"),
            bots.length ? h("select", {
              value: draft?.botId ?? savedBotId,
              disabled: !canConfigure || Boolean(stale),
              onChange: editBotId,
              style: { padding: "4px 6px" }
            },
              h("option", { value: "" }, "-- 选择 Bot --"),
              bots.map((b) => {
                const id = botIdOf(b);
                return h("option", { key: id, value: id }, b.name ? `${b.name} (${id})` : id);
              })
            ) : null,
            h("input", {
              placeholder: "Bot ID (cli_xxx)",
              value: draft?.botId ?? savedBotId,
              disabled: !canConfigure || Boolean(stale),
              onChange: editBotId,
              style: { padding: "4px 6px", width: "200px" }
            })
          ),
          h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
            h("span", { style: { fontSize: "12px", width: "68px" } }, "白名单:"),
            h("input", {
              placeholder: "留空=仅本人；多个 @im.wechat 用逗号或空格分隔",
              value: draft?.allowFromText ?? savedAllowFromText,
              disabled: !canConfigure || Boolean(stale),
              onChange: (e) => updateDraft(a, "allowFromText", e.target.value, e.target.value === savedAllowFromText),
              style: { padding: "4px 6px", flex: 1, minWidth: "260px" }
            })
          )
        ),
        h("div", { style: { display: "flex", gap: "8px" } },
          h("button", { disabled: !accountWritable, onClick: () => run("login", { account: a.key }) }, "重新扫码"),
          h("button", {
            disabled: !canConfigure || (!botChanged && !allowFromChanged) || Boolean(stale),
            onClick: () => run("configure", {
              account: a.key,
              expectedRevision: draft.expectedRevision,
              ...(botChanged ? { botId: editedBotId } : {}),
              ...(allowFromChanged ? { allowFrom: editedAllowFrom } : {}),
            }, { successNote: `已保存 ${a.accountId} 配置`, clearDraftKey: a.key })
          }, "保存配置"),
          draft ? h("button", { disabled: busy, onClick: () => clearDraft(a.key) }, "放弃草稿") : null,
          h("button", { disabled: !canConfigure, onClick: () => run("configure", {
            account: a.key, expectedRevision: a.configRevision, enabled: !a.enabled,
          }) }, a.enabled ? "暂停" : "启用"),
          h("button", { disabled: !accountWritable, onClick: () => logout(a) }, "退出移除")
        )
      );
    })
  );
}
