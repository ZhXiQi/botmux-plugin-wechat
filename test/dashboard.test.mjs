import assert from "node:assert/strict";
import { test } from "node:test";
import dashboard from "../dist/dashboard/index.js";

// Minimal host hook double: exercise the rendered controls and their requests
// without depending on a separate Botmux checkout or a browser renderer.
async function mount(t, { getSettings, saveSettings }) {
  let current;
  let cursor = 0;
  const hooks = [];
  const effects = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = initial;
      return [hooks[index], (update) => { hooks[index] = typeof update === "function" ? update(hooks[index]) : update; }];
    },
    useRef(initial) {
      const index = cursor++;
      return hooks[index] ??= { current: initial };
    },
    useEffect(callback, deps) {
      const index = cursor++;
      const previous = hooks[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        hooks[index] = { deps, cleanup: callback() };
      });
    },
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
  };
  const render = () => {
    cursor = 0;
    current = dashboard({ api: { react, getSettings, saveSettings } });
    for (const effect of effects.splice(0)) effect();
  };
  function walk(node, predicate) {
    if (Array.isArray(node)) return node.flatMap((child) => walk(child, predicate));
    if (!node || typeof node !== "object") return [];
    return [...(predicate(node) ? [node] : []), ...walk(node.children, predicate)];
  }
  t.after(() => { for (const hook of hooks) hook?.cleanup?.(); });
  const query = (predicate) => walk(current, predicate);
  const button = (label) => query((node) => node.type === "button" && node.children[0] === label)[0];
  const input = (placeholder) => query((node) => node.type === "input" && node.props.placeholder?.startsWith(placeholder))[0];
  render();
  await Promise.resolve(); // Initial settings read.
  render();
  return {
    button, input,
    query,
    text: () => JSON.stringify(current),
    async click(label) {
      const control = button(label);
      assert.ok(control && !control.props.disabled, `button not available: ${label}`);
      await control.props.onClick();
      render();
    },
    edit(label, value) {
      const control = input(label);
      assert.ok(control && !control.props.disabled, `input not available: ${label}`);
      control.props.onChange({ target: { value } });
      render();
    },
  };
}

const original = {
  accountId: "test-account", key: "account-key", ownerUserId: "owner", botId: "initial-bot",
  allowFrom: ["previous-contact"], enabled: true, configRevision: "initial-revision",
};
const settingsFor = (account) => ({ serviceRunning: true, accounts: [account] });

test("Dashboard renders untouched fields from current settings and submits only dirty fields", async (t) => {
  let settings = settingsFor(original);
  const requests = [];
  const view = await mount(t, {
    getSettings: async () => settings,
    saveSettings: async (req) => {
      requests.push(req);
      return settings = settingsFor({ ...settings.accounts[0], ...req.payload, configRevision: "after-save" });
    },
  });
  assert.equal(view.button("保存配置").props.disabled, true);
  settings = settingsFor({ ...original, allowFrom: [], configRevision: "revoked-revision" });
  await view.click("刷新状态");
  assert.equal(view.input("留空=").props.value, "");
  view.edit("Bot ID (cli_xxx)", "different-bot");
  await view.click("保存配置");
  assert.deepEqual(requests, [{ action: "configure", payload: { account: original.key, botId: "different-bot", expectedRevision: "revoked-revision" } }]);
  await view.click("暂停");
  assert.deepEqual(requests[1].payload, { account: original.key, enabled: false, expectedRevision: "after-save" });
});

test("Dashboard keeps the revision from the start of editing and never silently rebases a conflict", async (t) => {
  let settings = settingsFor(original);
  const requests = [];
  const view = await mount(t, {
    getSettings: async () => settings,
    saveSettings: async (req) => {
      requests.push(req);
      return { ok: false, error: "account_config_changed" };
    },
  });
  view.edit("留空=", "previous-contact, new-contact");
  settings = settingsFor({ ...original, allowFrom: [], configRevision: "revoked-revision" });
  await view.click("保存配置");
  assert.equal(requests[0].payload.expectedRevision, original.configRevision);
  assert.match(view.text(), /账号配置已被更新/);
  assert.equal(view.input("留空=").props.value, "previous-contact, new-contact");
  assert.equal(view.button("保存配置").props.disabled, true);
  await view.click("放弃草稿");
  assert.equal(view.input("留空=").props.value, "");
  assert.equal(view.button("保存配置").props.disabled, true);
});

test("Dashboard displays pairing progress and requires confirmation to discard account work", async (t) => {
  let settings = {
    ...settingsFor({ ...original, pendingCount: 1, heldCount: 2, rejectedCount: 3 }),
    login: { status: "need_verifycode", challengeId: "first-challenge" },
  };
  const requests = [];
  const view = await mount(t, {
    getSettings: async () => settings,
    saveSettings: async (req) => {
      requests.push(req);
      if (req.action === "verify") settings = { ...settings, login: { ...settings.login, verifying: true } };
      return settings;
    },
  });
  assert.match(view.text(), /挂起: 2.*拒收条目: 3/);
  assert.equal(view.button("提交配对码").props.disabled, true);
  view.edit("输入手机配对码", "012345");
  settings = { ...settings, login: { ...settings.login, challengeId: "next-challenge" } };
  await view.click("刷新状态");
  assert.equal(view.input("输入手机配对码").props.value, "", "a new QR cannot inherit the old input");
  assert.equal(view.button("提交配对码").props.disabled, true);
  view.edit("输入手机配对码", "012345");
  await view.click("提交配对码");
  assert.deepEqual(requests[0], { action: "verify", payload: { code: "012345", challengeId: "next-challenge" } });
  assert.equal(view.button("验证中…").props.disabled, true);

  let accepted = false;
  const savedConfirm = globalThis.confirm;
  t.after(() => {
    if (savedConfirm === undefined) delete globalThis.confirm;
    else globalThis.confirm = savedConfirm;
  });
  globalThis.confirm = (message) => {
    assert.match(message, /解密附件/);
    assert.match(message, /待处理 1，挂起 2/);
    return accepted;
  };
  await view.click("退出移除");
  assert.equal(requests.length, 1);
  accepted = true;
  await view.click("退出移除");
  assert.deepEqual(requests[1], { action: "logout", payload: { account: original.key, discardPending: true } });
});

test("Dashboard rescan needs no second confirmation once the new binding is saved", async (t) => {
  const expired = { ...original, enabled: false, pausedByExpiry: true, lastError: "ilink_getupdates_err_-14" };
  const current = { ...original, accountId: "current-binding", key: "current-key", receiving: true, allowFrom: [] };
  let settings = settingsFor(expired);
  const requests = [];
  const view = await mount(t, {
    getSettings: async () => settings,
    saveSettings: async (req) => {
      requests.push(req);
      return settings = { ...settings, login: { status: "wait", qrDataUrl: "data:image/svg+xml,mock-qr" } };
    },
  });
  assert.match(view.text(), /旧队列为空，将自动移除旧绑定及本地附件/);
  await view.click("重新扫码");
  assert.match(view.text(), /微信登录二维码/);
  settings = { ...settingsFor(current), login: { status: "replacing", accountId: current.accountId },
    replacements: [{ sourceKey: expired.key, targetKey: current.key, status: "cleanup" }] };
  await view.click("刷新状态");
  assert.match(view.text(), /正在替换旧绑定/);
  assert.doesNotMatch(view.text(), /已登录，旧绑定已移除|历史绑定/);
  assert.equal(view.query(node => node.type === "img").length, 0);
  for (const label of ["重新扫码", "退出移除", "暂停"]) assert.equal(view.button(label).props.disabled, true);
  settings = { ...settingsFor(current), login: { status: "confirmed", replaced: true, accountId: current.accountId } };
  await view.click("刷新状态");
  assert.deepEqual(requests, [{ action: "login", payload: { account: expired.key } }]);
  assert.match(view.text(), /已登录，旧绑定已移除/);
  assert.match(view.text(), /已绑定微信账号 \(1\)/);
  assert.doesNotMatch(view.text(), /test-account|历史绑定/);
  assert.equal(view.query(node => node.type === "img").length, 0);
  assert.equal(view.button("替换旧绑定"), undefined);
  assert.equal(view.button("重新扫码").props.disabled, false);
});

test("Dashboard distinguishes incomplete removal from success and has no history section", async (t) => {
  const expired = { ...original, enabled: false, pausedByExpiry: true };
  const current = { ...original, accountId: "current-binding", key: "current-key", receiving: true };
  let settings = { serviceRunning: true, accounts: [expired, current],
    login: { status: "confirmed", accountId: current.accountId, error: "rebind_remove_unconfirmed" } };
  const view = await mount(t, {
    getSettings: async () => settings,
    saveSettings: async () => assert.fail("no change should be sent"),
  });
  assert.match(view.text(), /未能确认旧绑定已移除/);
  assert.doesNotMatch(view.text(), /已登录，旧绑定已移除/);
  assert.match(view.text(), /已绑定微信账号 \(2\)/);
  // A record from the older development build is hidden, not automatically deleted.
  settings = { ...settingsFor(current), accounts: [{ ...expired, replacedBy: current.key }, current] };
  await view.click("刷新状态");
  assert.match(view.text(), /已绑定微信账号 \(1\)/);
  assert.doesNotMatch(view.text(), /test-account|历史绑定|归档/);
});
