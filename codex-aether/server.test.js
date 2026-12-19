"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// 必须在加载 server.js 之前隔离目录，测试绝不能碰真实登录与账号
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aether-test-"));
process.env.CODEX_HOME = path.join(root, "codex");
process.env.CODEX_AETHER_DATA_DIR = path.join(root, "data");
const { state, loadStore, syncActiveFromCodexAuth, switchToAccount, parseUsagePayload, fetchAccountQuota, evaluateAutoSwitch, getClientState } = require("./server");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const jwt = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`;
const win = (used, seconds) => ({ used_percent: used, limit_window_seconds: seconds, reset_at: Math.floor(Date.now() / 1000) + 3600 });
const usage = { plan_type: "pro", rate_limit: { primary_window: win(40, 18000), secondary_window: win(10, 604800) } };
const account = (id, exp) => ({ id, email: `${id}@example.test`, planType: "plus", quota: null,
  auth: { tokens: { access_token: jwt({ exp }), refresh_token: `refresh-${id}` } } });
const later = () => Math.floor(Date.now() / 1000) + 86400;

test("窗口按时长归位，只有 7 天窗口时不会显示成 5 小时", () => {
  const only7d = parseUsagePayload({ rate_limit: { primary_window: win(25, 604800), secondary_window: null } });
  assert.equal(only7d.primary, null);
  assert.equal(only7d.secondary.remainingPercent, 75);
  const both = parseUsagePayload(usage);
  assert.equal(both.primary.remainingPercent, 60);
  assert.equal(both.secondary.remainingPercent, 90);
});

test("同一账号并发刷新只使用一次 refresh_token，套餐取实时值", async (t) => {
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(options.signal);
    if (String(url).includes("oauth/token")) {
      refreshes++;
      return Response.json({ access_token: jwt({ exp: later() }), refresh_token: "next" });
    }
    return Response.json(usage);
  });
  const acc = account("a", 1);
  state.accounts = [acc];
  await Promise.all([fetchAccountQuota(acc), fetchAccountQuota(acc)]);
  assert.equal(refreshes, 1);
  assert.equal(acc.lastQuotaError, null);
  assert.equal(getClientState().accounts[0].planType, "pro");
});

test("登录失效给出可读原因并保留旧读数，过期读数会被标记", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 400 }));
  const acc = account("a", 1);
  acc.quota = { ...parseUsagePayload(usage), fetchedAt: 1 };
  state.accounts = [acc];
  await fetchAccountQuota(acc);
  assert.equal(acc.lastQuotaError, "登录已失效，请重新添加此账号");
  const view = getClientState().accounts[0];
  assert.equal(view.quota.primary.remainingPercent, 60);
  assert.equal(view.stale, true);
});

test("自动切号不使用失败或过期的读数，也不选 7 天已用完的账号", async () => {
  const quota = (p, s, fetchedAt = Date.now()) => ({ fetchedAt, primary: { remainingPercent: p }, secondary: { remainingPercent: s } });
  const active = account("a", later());
  const other = account("b", later());
  state.accounts = [active, other];
  state.activeAccountId = "a";
  state.config.autoSwitch = { enabled: true, thresholdPercent: 5, metric: "primary", cooldownMinutes: 15, candidateIds: [], lastSwitchAt: 0 };
  for (const [current, target, error] of [
    [quota(1, 50, 1), quota(100, 100), null],
    [quota(1, 50), quota(100, 100), "失败"],
    [quota(1, 50), quota(100, 0), null],
    [quota(1, 50), quota(100, 100, 1), null],
  ]) {
    active.quota = current; active.lastQuotaError = error; other.quota = target;
    await evaluateAutoSwitch();
    assert.equal(state.config.autoSwitch.lastSwitchAt, 0);
  }
  assert.equal(state.activeAccountId, "a");
});

const authPath = path.join(process.env.CODEX_HOME, "auth.json");
const writeAuth = (data) => {
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(authPath, JSON.stringify(data));
};
const login = (email, exp = later()) => ({ tokens: {
  access_token: jwt({ exp }), id_token: jwt({ email }), refresh_token: `refresh-${email}`, account_id: email,
} });

test("退出登录后不再有当前账号，写入途中的残缺文件不影响", () => {
  state.accounts = [];
  writeAuth(login("a@example.test"));
  const id = syncActiveFromCodexAuth().id;
  fs.writeFileSync(authPath, "{");
  syncActiveFromCodexAuth();
  assert.equal(state.activeAccountId, id);
  writeAuth({ OPENAI_API_KEY: "fixture" });
  syncActiveFromCodexAuth();
  assert.equal(state.activeAccountId, null);
});

test("目标登录失效时不切换；令牌轮换中切换会写入新令牌", async (t) => {
  state.accounts = [];
  writeAuth(login("a@example.test"));
  syncActiveFromCodexAuth();
  const target = { id: "b", email: "b@example.test", auth: login("b@example.test", 1), quota: null };
  state.accounts.push(target);
  let reply = () => new Response("{}", { status: 400 });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("oauth/token")) return reply();
    return target.auth.tokens.refresh_token === "rotated" ? Response.json(usage) : new Response("", { status: 401 });
  });
  await assert.rejects(switchToAccount("b", { restart: false }), /账号未切换/);
  assert.equal(JSON.parse(fs.readFileSync(authPath)).tokens.refresh_token, "refresh-a@example.test");

  target.auth = login("b@example.test");
  let started;
  const refreshing = new Promise((resolve) => { started = resolve; });
  reply = async () => {
    started();
    await new Promise((resolve) => setImmediate(resolve));
    return Response.json({ access_token: jwt({ exp: later(), email: "b@example.test" }), refresh_token: "rotated" });
  };
  const fetching = fetchAccountQuota(target);
  await refreshing;
  await switchToAccount("b", { restart: false });
  await fetching;
  assert.ok(Date.now() - state.config.autoSwitch.lastSwitchAt < 5000);
  assert.equal(JSON.parse(fs.readFileSync(authPath)).tokens.refresh_token, "rotated");
});

test("账号文件损坏时保留原文件", () => {
  const dir = process.env.CODEX_AETHER_DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "accounts.json"), "{broken");
  loadStore();
  const kept = fs.readdirSync(dir).find((name) => name.startsWith("accounts.json.unreadable-"));
  assert.equal(fs.readFileSync(path.join(dir, kept), "utf8"), "{broken");
});

test("未过期但已被拒绝的登录不能切换，读不清当前登录时不轮换令牌", async (t) => {
  state.accounts = [];
  writeAuth(login("a@example.test"));
  syncActiveFromCodexAuth();
  const target = { id: "b", email: "b@example.test", auth: login("b@example.test"), quota: null };
  state.accounts.push(target);
  let refreshes = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("oauth/token")) refreshes++;
    return new Response("{}", { status: 401 });
  });
  await fetchAccountQuota(target);
  assert.equal(target.authInvalid, true);
  await assert.rejects(switchToAccount("b", { restart: false }), /账号未切换/);
  assert.equal(refreshes, 2);
  fs.writeFileSync(authPath, "{");
  await fetchAccountQuota(target);
  assert.equal(refreshes, 2);
});

test("刷新途中重新登录时，旧令牌的结果不覆盖新登录", async (t) => {
  writeAuth(login("a@example.test"));
  const target = { id: "b", email: "b@example.test", auth: login("b@example.test", 1), quota: null };
  state.accounts = [target];
  const fresh = login("b@example.test");
  t.mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).includes("oauth/token")) return Response.json(usage);
    target.auth = fresh;
    return Response.json({ access_token: "old", refresh_token: "old" });
  });
  await fetchAccountQuota(target);
  assert.equal(target.auth, fresh);
  assert.equal(fresh.tokens.refresh_token, "refresh-b@example.test");
  assert.equal(target.lastQuotaError, null);
});

test("请求途中换发了新令牌时，旧令牌的 401 不会误判登录失效", async (t) => {
  writeAuth(login("a@example.test"));
  state.accounts = [];
  const acc = syncActiveFromCodexAuth();
  const old = acc.auth.tokens.access_token;
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    if (headers.Authorization !== `Bearer ${old}`) return Response.json(usage);
    writeAuth(login("a@example.test", later() + 60));
    syncActiveFromCodexAuth();
    return new Response("", { status: 401 });
  });
  await fetchAccountQuota(acc);
  assert.equal(acc.lastQuotaError, null);
  assert.equal(acc.authInvalid, false);
});

test("目标账号被拒绝访问（403）时不切换", async (t) => {
  state.accounts = [];
  writeAuth(login("a@example.test"));
  syncActiveFromCodexAuth();
  state.accounts.push({ id: "b", email: "b@example.test", auth: login("b@example.test"), quota: null });
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 403 }));
  await assert.rejects(switchToAccount("b", { restart: false }), /403/);
  const saved = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_AETHER_DATA_DIR, "accounts.json")));
  assert.match(saved.accounts.find((a) => a.id === "b").lastQuotaError, /403/);
  assert.equal(JSON.parse(fs.readFileSync(authPath)).tokens.account_id, "a@example.test");
});
