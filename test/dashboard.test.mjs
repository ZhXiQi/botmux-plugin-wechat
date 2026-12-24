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
  const input = (placeholder) => query((node) => node.type === "input" && node.props.placeholder.startsWith(placeholder))[0];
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
