'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createAccountsManager, createDefaultSystemCredentialStore, requestLanguageServerDirect } = require('../meter-accounts');
const { createHudAccountsManager, createHudService } = require('./server');

const BEFORE = 'current@example.test';
const AFTER = 'other@example.test';

function fixture(t, options = {}, createManager = createAccountsManager) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-hud-test-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  return createManager({ stateDir, credentialStore: { getPaths: () => ({}) }, ...options });
}

async function startFixtureServer(t, manager) {
  const server = createHudService({ manager });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const headers = { Host: '127.0.0.1:58326', 'X-Aether': '1', 'Content-Type': 'application/json' };
  return (route, body) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port: server.address().port, path: route, headers,
      method: body ? 'POST' : 'GET'
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('独立进程只在新客户端回报目标账号后确认重启', async t => {
  let clientProcessId = 100;
  const manager = fixture(t, { getHostUserStatus: async () => ({ email: AFTER, clientProcessId }) });
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.autoSwitchStatus.lastResult = {
    fromEmail: BEFORE, toEmail: AFTER, pid: process.pid, clientProcessId, atMs: Date.now(), restartPending: true
  };
  manager.saveStore(store);

  assert.equal((await manager.detectCurrentActiveAccount()).switchInProgress, true);
  assert.equal(manager.getOverviewState().activeAccountEmail, BEFORE);

  clientProcessId = 101;
  await manager.detectCurrentActiveAccount();
  const verified = manager.getOverviewState();
  assert.equal(verified.activeAccountEmail, AFTER);
  assert.equal(verified.autoSwitchStatus.lastResult.verifiedEffective, true);
});

test('状态只公开 Gemini 窗口，缺失账号的写请求不会接触宿主', async t => {
  const manager = fixture(t);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = {
    email: BEFORE,
    credential: { accessToken: 'fake-sensitive-access-token', refreshToken: 'fake-sensitive-refresh-token' },
    lastQuotaUpdatedAtMs: 123,
    quotaSnapshot: { pools: [
      { poolKey: 'shared_gemini_main', buckets: [
        { windowKey: '5h', remainingFraction: 0, resetAtMs: 12345 },
        { windowKey: 'weekly', remainingFraction: 0.8125, resetAtMs: 67890 }
      ] },
      { poolKey: 'shared_gemini_argon', noPermission: true, buckets: [{ windowKey: '5h', remainingFraction: 1 }] },
      { poolKey: 'shared_gemini_carbon', buckets: [{ windowKey: '5h', remainingFraction: 0.5 }] },
      { poolKey: 'shared_3p_pool', buckets: [{ windowKey: '5h', remainingFraction: 1 }] }
    ] }
  };
  manager.saveStore(store);

  const request = await startFixtureServer(t, manager);
  const response = await request('/api/state');
  assert.equal(response.status, 200);
  const raw = response.text;
  assert.doesNotMatch(raw, /fake-sensitive|shared_3p_pool|argon|carbon/i);
  const state = JSON.parse(raw);
  assert.deepEqual(state.active.quota.primary, { remainingPercent: 0, usedPercent: 100, resetAtMs: 12345, limitWindowSeconds: 18000 });
  assert.equal(state.active.quota.secondary.remainingPercent, 81.25);
  assert.equal(state.lastSyncAtMs, 123);

  for (const [route, status] of [['switch', 404], ['remove', 404], ['add-oauth', 400]]) {
    const result = await request('/api/accounts/' + route, { accountId: 'missing-id' });
    assert.equal(result.status, status, route);
  }
  assert.deepEqual(manager.loadStore(), store);
});

test('刷新通过账号管理器请求 Google 快照，规则保存至同一个账号文件', async t => {
  const reset5h = new Date(Date.now() + 2 * 3600_000);
  const reset7d = new Date(Date.now() + 2 * 86400_000);
  const responses = {
    loadCodeAssist: { currentTier: { id: 'g1-ultra-tier' } },
    fetchAvailableModels: { models: {} },
    retrieveUserQuotaSummary: { groups: [{ groupId: 'gemini-main', displayName: 'Gemini 4 Hydrogen / Neon', buckets: [
      { bucketId: '5h', window: '5h', remainingFraction: 0.64, resetTime: reset5h.toISOString() },
      { bucketId: '7d', window: 'weekly', remainingFraction: 0.83, resetTime: reset7d.toISOString() }
    ] }] }
  };
  const requested = new Set();
  const manager = fixture(t, {
    fetch: async (url, options) => {
      assert.equal(new URL(url).hostname, 'daily-cloudcode-pa.googleapis.com');
      assert.equal(options.headers.Authorization, 'Bearer fake-access');
      const method = url.split(':').at(-1);
      assert.ok(Object.hasOwn(responses, method));
      requested.add(method);
      return new Response(JSON.stringify(responses[method]));
    }
  });
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: {
    accessToken: 'fake-access', refreshToken: 'fake-refresh',
    expiresAt: new Date(Date.now() + 3600_000).toISOString()
  } };
  manager.saveStore(store);
  const request = await startFixtureServer(t, manager);

  const refresh = await request('/api/refresh', {});
  assert.equal(refresh.status, 200);
  assert.deepEqual(requested, new Set(Object.keys(responses)));
  const { state } = JSON.parse(refresh.text);
  assert.equal(state.active.quota.primary.remainingPercent, 64);
  assert.equal(state.active.quota.secondary.remainingPercent, 83);
  assert.equal(state.active.quota.secondary.resetAtMs, reset7d.getTime());
  assert.ok(state.lastSyncAtMs > 0);

  const rule = { enabled: true, windowKey: '7d', metricMode: 'used_pct', thresholdPct: 85, candidates: [BEFORE] };
  assert.equal((await request('/api/rules', { ...rule, candidates: [] })).status, 400);
  assert.equal((await request('/api/rules', rule)).status, 200);
  const saved = manager.loadStore().autoSwitch;
  assert.equal(saved.poolKey, 'shared_gemini_main');
  for (const key of Object.keys(rule)) assert.deepEqual(saved[key], rule[key]);
});

const USERINFO = 'https://www.googleapis.com/oauth2/v2/userinfo';
const RESET_AT = new Date('2027-01-01T12:00:00Z');

function geminiSnapshot(buckets) {
  return { pools: [{ poolKey: 'shared_gemini_main', buckets }] };
}

function cloudModels(remainingFraction) {
  return { models: { hydrogen: { displayName: 'Gemini 4 Hydrogen', quotaInfo: {
    remainingFraction, resetTime: RESET_AT.toISOString()
  } } } };
}

function cloudSummary(remainingFraction) {
  return { groups: [{ displayName: 'Gemini Models', description: 'Models within this group: Gemini Neon',
    buckets: ['5h', 'weekly'].map(window => ({ bucketId: `gemini-${window}`, window, remainingFraction, resetTime: RESET_AT.toISOString() })) }] };
}

function credential(accessToken, refreshToken, expiresAt = new Date(Date.now() + 3600_000).toISOString()) {
  return { accessToken, refreshToken, expiresAt };
}

test('两个 Google 账号分别校验令牌归属，各自写入两个窗口和重置时间', async t => {
  const quotaRequests = [];
  const manager = fixture(t, {
    client: {},
    oauthClientId: 'fixture-client-id',
    oauthClientSecret: 'fixture-client-secret',
    fetch: async (url, options) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        assert.equal(new URLSearchParams(options.body).get('refresh_token'), 'refresh-b');
        return Response.json({ access_token: 'access-b', expires_in: 3600 });
      }
      const token = options.headers.Authorization;
      assert.ok(['Bearer access-a', 'Bearer access-b'].includes(token));
      const isA = token === 'Bearer access-a';
      if (url === USERINFO) return Response.json({ email: isA ? BEFORE : AFTER });
      const method = url.split(':').at(-1);
      const body = JSON.parse(options.body);
      const projectId = isA ? 'project-a' : 'project-b';
      if (method === 'loadCodeAssist') {
        assert.equal(body.cloudaicompanionProject, undefined);
        return Response.json({ cloudaicompanionProject: projectId });
      }
      assert.equal(body.project, projectId);
      if (method === 'fetchAvailableModels') return Response.json({});
      assert.equal(method, 'retrieveUserQuotaSummary');
      quotaRequests.push(token);
      return Response.json(cloudSummary(isA ? 0 : 0.37));
    }
  }, createHudAccountsManager);
  const store = manager.loadStore();
  store.accounts[BEFORE] = { email: BEFORE, credential: credential('access-a', 'refresh-a') };
  store.accounts[AFTER] = {
    email: AFTER, credential: credential('expired-b', 'refresh-b', '2000-01-01T00:00:00Z'), projectId: 'stale-project'
  };
  manager.saveStore(store);

  const request = await startFixtureServer(t, manager);
  assert.equal((await request('/api/refresh', {})).status, 200);
  const { accounts } = JSON.parse((await request('/api/state')).text);
  assert.deepEqual(quotaRequests, ['Bearer access-a', 'Bearer access-b']);
  for (const [email, remaining] of [[BEFORE, 0], [AFTER, 37]]) {
    const account = accounts.find(item => item.email === email);
    const persisted = manager.loadStore().accounts[email];
    const window = { usedPercent: 100 - remaining, remainingPercent: remaining, resetAtMs: RESET_AT.getTime() };
    assert.deepEqual(account.quota, {
      primary: { ...window, limitWindowSeconds: 18000 }, secondary: { ...window, limitWindowSeconds: 604800 }
    });
    assert.equal(persisted.quotaSnapshot.accountScopeKey, account.id);
  }
});

test('当前账号优先走本地额度，单桶或网络失败保留已有完整快照', async t => {
  const full = geminiSnapshot([
    { windowKey: '5h', remainingFraction: 0.62, resetAtMs: RESET_AT.getTime() },
    { windowKey: 'legacy-weekly', windowShort: '7d', remainingFraction: 0.78, resetAtMs: RESET_AT.getTime() }
  ]);
  const single = geminiSnapshot([{ windowKey: 'quota', remainingFraction: 0.17, resetAtMs: RESET_AT.getTime() }]);
  let hostSnapshot = full;
  let cloudFailure = false;
  const manager = fixture(t, {
    client: { getHostQuotaSnapshot: async (email, nowMs) => {
      assert.equal(email, BEFORE);
      return { email, snapshot: hostSnapshot, fetchedAtMs: nowMs };
    } },
    fetch: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer access-b');
      if (url === USERINFO) return Response.json({ email: AFTER });
      if (cloudFailure) throw new Error('fixture network failure');
      return Response.json(url.endsWith(':fetchAvailableModels') ? cloudModels(0.37) : {});
    }
  }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, quotaSnapshot: single };
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b'), quotaSnapshot: full, lastQuotaUpdatedAtMs: 123 };
  manager.saveStore(store);

  const request = await startFixtureServer(t, manager);
  const initial = JSON.parse((await request('/api/state')).text);
  assert.deepEqual(initial.active.quota, { primary: null, secondary: null });
  const refresh = await request('/api/refresh', { accountId: initial.active.id });
  assert.equal(refresh.status, 200);
  const { state } = JSON.parse(refresh.text);
  assert.equal(state.active.quota.primary.remainingPercent, 62);
  assert.equal(state.active.quota.secondary.remainingPercent, 78);
  const saved = manager.loadStore();
  const otherId = state.accounts.find(account => !account.isActive).id;

  hostSnapshot = single;
  for (const id of [state.active.id, otherId, otherId]) {
    const response = await request('/api/refresh', { accountId: id });
    assert.equal(response.status, 409);
    const result = JSON.parse(response.text).state.accounts.find(account => account.id === id);
    assert.equal(result.quota.primary.remainingPercent, 62);
    assert.equal(result.quota.secondary.remainingPercent, 78);
    assert.equal(result.quotaStatus, '额度同步失败');
    assert.equal(result.stale, true);
    if (id === otherId) cloudFailure = true;
  }
  for (const email of [BEFORE, AFTER]) {
    const record = manager.loadStore().accounts[email];
    assert.deepEqual(record.quotaSnapshot, saved.accounts[email].quotaSnapshot);
    assert.equal(record.lastQuotaUpdatedAtMs, saved.accounts[email].lastQuotaUpdatedAtMs);
    assert.ok(record.lastQuotaError);
  }
});

test('同一账号的令牌错配时不请求额度、不覆盖旧凭据和快照', async t => {
  const requested = [];
  const manager = fixture(t, {
    client: {},
    oauthClientId: 'fixture-client-id',
    oauthClientSecret: 'fixture-client-secret',
    fetch: async (url, options) => {
      requested.push(url);
      if (url === 'https://oauth2.googleapis.com/token') {
        assert.equal(new URLSearchParams(options.body).get('refresh_token'), 'same-refresh');
        return Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh' });
      }
      assert.equal(url, USERINFO);
      return Response.json({ email: BEFORE });
    }
  }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: credential('access-a', 'same-refresh') };
  const snapshot = geminiSnapshot([{ windowKey: '5h', remainingFraction: 0.5 }]);
  store.accounts[AFTER] = {
    email: AFTER,
    credential: credential('access-b', 'same-refresh'),
    quotaSnapshot: snapshot,
    lastQuotaUpdatedAtMs: 123
  };
  manager.saveStore(store);
  const request = await startFixtureServer(t, manager);
  const { accounts } = JSON.parse((await request('/api/state')).text);
  const id = accounts.find(account => !account.isActive).id;

  for (const expire of [false, true]) {
    const current = manager.loadStore();
    if (expire) {
      current.accounts[AFTER].credential.expiresAt = '2000-01-01T00:00:00Z';
      manager.saveStore(current);
    }
    const response = await request('/api/refresh', { accountId: id });
    assert.equal(response.status, 409);
    const other = JSON.parse(response.text).state.accounts.find(account => account.id === id);
    assert.equal(other.quotaStatus, '需要重新授权');
    assert.equal(other.quota.primary, null);
    assert.equal(other.canSwitch, false);
    const persisted = manager.loadStore().accounts[AFTER];
    assert.deepEqual(persisted.credential, current.accounts[AFTER].credential);
    assert.deepEqual(persisted.quotaSnapshot, snapshot);
    assert.equal(persisted.lastQuotaUpdatedAtMs, 123);
    assert.equal(persisted.lastQuotaErrorMeta.errorCode, 'quota_account_mismatch');
  }
  assert.deepEqual(requested, [USERINFO, 'https://oauth2.googleapis.com/token', USERINFO]);
});

test('临时额度池消失或重置时间缺失时，当前账号仍更新主池', async t => {
  const main = (fraction, resetAtMs) => ({ poolKey: 'shared_gemini_main', buckets: [
    { windowKey: '5h', remainingFraction: fraction, resetAtMs },
    { windowKey: 'weekly', remainingFraction: fraction, resetAtMs: RESET_AT.getTime() }
  ] });
  const manager = fixture(t, { client: { getHostUserStatus: async () => ({ email: BEFORE }), getHostQuotaSnapshot: async (email, nowMs) => ({
    email, snapshot: { pools: [main(0.3, null)] }, fetchedAtMs: nowMs
  }) } }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, tierId: 'g1-pro-tier', tierName: 'g1-pro-tier', lastQuotaUpdatedAtMs: 123, quotaSnapshot: { pools: [
    main(1, RESET_AT.getTime()),
    { poolKey: 'shared_gemini_argon', buckets: [{ windowKey: 'weekly', remainingFraction: 1, resetAtMs: RESET_AT.getTime() }] }
  ] } };
  manager.saveStore(store);
  const request = await startFixtureServer(t, manager);
  const before = JSON.parse((await request('/api/state')).text).active;
  assert.equal(before.stale, true);
  assert.equal(before.planType, 'Google AI Pro');
  const response = await request('/api/refresh', {});
  assert.equal(response.status, 200);
  const { active } = JSON.parse(response.text).state;
  assert.equal(active.quota.primary.remainingPercent, 30);
  assert.equal(active.quotaStatus, null);
  assert.equal(active.stale, false);
});

test('非当前账号用客户端标识读取 5h / 7d 额度', async t => {
  const manager = fixture(t, {
    client: { quotaUserAgent: () => 'antigravity/hub/fixture' },
    fetch: async (url, options) => {
      if (url === USERINFO) return Response.json({ email: AFTER });
      assert.equal(options.headers['User-Agent'], 'antigravity/hub/fixture');
      return Response.json(url.endsWith(':retrieveUserQuotaSummary') ? { groups: [{ displayName: 'Gemini Models',
        description: 'Models within this group: Gemini Neon', buckets: [
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.2, resetTime: RESET_AT.toISOString() },
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1 }
        ] }] } : {});
    }
  }, createHudAccountsManager);
  const store = manager.loadStore();
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
  manager.saveStore(store);
  const request = await startFixtureServer(t, manager);
  const { state } = JSON.parse((await request('/api/refresh', {})).text);
  assert.equal(state.accounts[0].quota.primary.remainingPercent, 100);
  assert.equal(state.accounts[0].quota.secondary.remainingPercent, 20);
});

test('账号库损坏时停止写入，不会抹掉已保存的账号', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-hud-test-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, 'accounts_v1.json');
  fs.writeFileSync(file, '{"accounts": {"a@example.test"');
  const manager = createHudAccountsManager({ stateDir, credentialStore: { getPaths: () => ({}) },
    client: { getHostUserStatus: async () => ({ email: BEFORE }) } });
  await assert.rejects(manager.detectCurrentActiveAccount(), /账号库读取失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"accounts": {"a@example.test"');
});

test('客户端退出登录后不再显示旧账号，新登录账号自动收录', async t => {
  let status = { email: '', loggedOut: true, clientProcessId: 1 };
  const manager = fixture(t, { client: { getHostUserStatus: async () => status } }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE };
  manager.saveStore(store);
  await manager.detectCurrentActiveAccount();
  assert.equal(manager.getOverviewState().activeAccountEmail, BEFORE);
  await manager.detectCurrentActiveAccount();
  assert.equal(manager.getOverviewState().activeAccountEmail, null);
  status = { email: AFTER, clientProcessId: 1 };
  await manager.detectCurrentActiveAccount();
  assert.equal(manager.getOverviewState().accounts.find(account => account.isActive).email, AFTER);
});

// 凭据存储的内存替身：只记录读写，绝不触碰真实钥匙串
function memoryCredentials(initial) {
  const box = { installed: initial, writes: 0 };
  return { box, store: {
    getPaths: () => ({}),
    readWindowsSystemCredential: () => null,
    readMacKeychainCredential: () => box.installed,
    captureSnapshot: () => ({ installed: box.installed, macCred: box.installed }),
    applyCredential: ({ accessToken, refreshToken, expiresAt }) => {
      box.writes++;
      box.installed = { token: { access_token: accessToken, refresh_token: refreshToken, expiry: expiresAt } };
      return { ok: true };
    },
    restoreSnapshot: snapshot => { box.installed = snapshot.installed; return { ok: true }; }
  } };
}
const keychain = (access, refresh) => ({ token: { access_token: access, refresh_token: refresh,
  expiry: new Date(Date.now() + 3600_000).toISOString() } });
const ownerFetch = async (url, options) => {
  assert.equal(url, USERINFO);
  return Response.json({ email: options.headers.Authorization === 'Bearer access-a' ? BEFORE : AFTER });
};

test('切换前保存原账号登录；写入后开始生成则恢复原凭据', async t => {
  const { box, store: credentialStore } = memoryCredentials(keychain('access-a', 'refresh-a'));
  const manager = fixture(t, { client: { getHostUserStatus: async () => ({ email: BEFORE }) }, credentialStore, fetch: ownerFetch }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: {} };
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
  manager.saveStore(store);
  const result = await manager.switchActiveAccount(AFTER, {
    requiresClientRestart: true,
    restartClient: async () => assert.fail('生成中不应重启'),
    preCommitCheck: async ({ phase }) => ({ ok: phase !== 'before_restart', deferred: true })
  });
  assert.equal(result.deferred, true);
  assert.equal(box.writes, 1);
  assert.equal(box.installed.token.refresh_token, 'refresh-a');
  assert.equal(manager.loadStore().accounts[BEFORE].credential.refreshToken, 'refresh-a');
});

test('导入以令牌真实归属为准，不会覆盖其他账号的登录', async t => {
  const { store: credentialStore } = memoryCredentials(keychain('access-b', 'refresh-b'));
  const manager = fixture(t, { client: { getHostUserStatus: async () => ({ email: BEFORE }) }, credentialStore, fetch: ownerFetch }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: credential('access-a', 'refresh-a') };
  manager.saveStore(store);
  assert.equal((await manager.importFromCurrentClient()).accountMismatch, true);
  const saved = manager.loadStore();
  assert.equal(saved.accounts[BEFORE].credential.refreshToken, 'refresh-a');
  assert.equal(saved.accounts[AFTER], undefined);
  assert.equal(saved.activeAccountEmail, BEFORE);
});

test('重启验证超时时，用户自行登录的新账号不会被旧凭据覆盖', async t => {
  const { box, store: credentialStore } = memoryCredentials(keychain('access-c', 'refresh-c'));
  const manager = fixture(t, { client: { getHostUserStatus: async () => null }, credentialStore }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: credential('access-a', 'refresh-a') };
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
  store.autoSwitchStatus.lastResult = { fromEmail: BEFORE, toEmail: AFTER, clientProcessId: 1, atMs: Date.now() - 130_000, restartPending: true };
  manager.saveStore(store);
  await manager.detectCurrentActiveAccount();
  assert.equal(box.writes, 0);
  assert.equal(box.installed.token.refresh_token, 'refresh-c');
});

test('语言服务响应中断时及时报错，不会一直等待', async t => {
  const server = http.createServer((req, res) => { res.write('{'); setTimeout(() => res.destroy(), 20); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  await assert.rejects(requestLanguageServerDirect(`http://127.0.0.1:${server.address().port}`, '', 'GetUserStatus'));
});

test('重启验证失败：退出登录不会被撤销，原本未登录则恢复为未登录', async t => {
  for (const signedOut of [true, false]) {
    const { box, store: credentialStore } = memoryCredentials(null);
    let status = null;
    const manager = fixture(t, { client: { getHostUserStatus: async () => status, getClientProcessId: async () => 1 },
      credentialStore, fetch: ownerFetch }, createHudAccountsManager);
    const store = manager.loadStore();
    store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
    manager.saveStore(store);
    const result = await manager.switchActiveAccount(AFTER, { requiresClientRestart: true, restartClient: async () => ({ ok: true, supported: true }) });
    assert.equal(result.restartPending, true);
    assert.equal(box.installed.token.refresh_token, 'refresh-b');
    if (signedOut) { status = { email: '', loggedOut: true, clientProcessId: 2 }; box.installed = null; }
    const pending = manager.loadStore();
    pending.autoSwitchStatus.lastResult.atMs -= 130_000;
    manager.saveStore(pending);
    await manager.detectCurrentActiveAccount();
    assert.equal(box.installed, null);
    assert.equal(box.writes, 1);
  }
});

test('原账号已存登录失效或过时，切换前重新收录当前登录', async t => {
  for (const authInvalid of [true, false]) {
  const { store: credentialStore } = memoryCredentials(keychain('access-a', 'refresh-new'));
  const manager = fixture(t, { client: { getHostUserStatus: async () => ({ email: BEFORE }) }, credentialStore, fetch: ownerFetch }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, authInvalid, credential: credential('old', 'refresh-old') };
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
  manager.saveStore(store);
  await manager.switchActiveAccount(AFTER, { requiresClientRestart: true, restartClient: async () => ({ ok: true, supported: true }) });
  const saved = manager.loadStore().accounts[BEFORE];
  assert.equal(saved.credential.refreshToken, 'refresh-new');
  assert.equal(saved.authInvalid, false);
  assert.equal(manager.getOverviewState().autoSwitchStatus.lastResult.restartPending, true);
  }
});

test('切号不改动 CLI 上单独的登录，即使它与目标邮箱相同', { skip: process.platform !== 'darwin' }, t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-hud-test-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const credentialStore = createDefaultSystemCredentialStore({ homeDir });
  credentialStore.writeMacKeychainCredential = () => ({ ok: true });
  const dir = path.join(homeDir, '.gemini');
  fs.mkdirSync(dir);
  const read = name => JSON.parse(fs.readFileSync(path.join(dir, name)));
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  const apply = (email, refresh, fromRefreshToken) => assert.equal(
    credentialStore.applyCredential({ email, fromRefreshToken, keepOtherCli: true, ...credential('access', refresh) }).ok, true);
  write('google_accounts.json', { active: AFTER, old: [] });
  write('oauth_creds.json', { refresh_token: 'cli' });
  write('jetski-standalone-oauth-token', { token: { refresh_token: 'cli' } });
  apply(AFTER, 'refresh-b', 'refresh-a');
  apply(BEFORE, 'refresh-a', 'refresh-b');
  assert.equal(read('oauth_creds.json').refresh_token, 'cli');
  assert.equal(read('google_accounts.json').active, AFTER);
  assert.equal(read('jetski-standalone-oauth-token').token.refresh_token, 'cli');
  write('oauth_creds.json', { refresh_token: 'refresh-a' });
  apply(AFTER, 'refresh-b', 'refresh-a');
  assert.equal(read('oauth_creds.json').refresh_token, 'refresh-b');
});

test('客户端关闭时切换也会先保存钥匙串里的原登录；无法核实则不写入', async t => {
  for (const reachable of [true, false]) {
    const { box, store: credentialStore } = memoryCredentials(keychain('access-a', 'refresh-a'));
    const manager = fixture(t, { client: { getHostUserStatus: async () => null }, credentialStore,
      fetch: async (url, options) => {
        if (!reachable && options.headers.Authorization === 'Bearer access-a') throw new Error('fixture offline');
        return ownerFetch(url, options);
      } }, createHudAccountsManager);
    const store = manager.loadStore();
    store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
    manager.saveStore(store);
    const result = await manager.switchActiveAccount(AFTER, { requiresClientRestart: true, restartClient: async () => ({ ok: true, supported: true }) });
    assert.equal(result.ok, reachable);
    assert.equal(box.installed.token.refresh_token, reachable ? 'refresh-b' : 'refresh-a');
    if (reachable) assert.equal(manager.loadStore().accounts[BEFORE].credential.refreshToken, 'refresh-a');
  }
});

test('客户端未运行时标记读数未确认，并允许切回上次使用的账号', async t => {
  const { store: credentialStore } = memoryCredentials(null);
  const manager = fixture(t, { client: { getHostUserStatus: async () => null }, credentialStore, fetch: ownerFetch }, createHudAccountsManager);
  const store = manager.loadStore();
  store.activeAccountEmail = BEFORE;
  store.accounts[BEFORE] = { email: BEFORE, credential: credential('access-a', 'refresh-a'), lastQuotaUpdatedAtMs: Date.now(),
    quotaSnapshot: geminiSnapshot([{ windowKey: '5h', remainingFraction: 0.5 }]) };
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b'), lastQuotaErrorMeta: { httpStatus: 403 } };
  manager.saveStore(store);
  const restarted = [];
  const server = createHudService({ manager, client: { checkHostBusy: async () => ({ isGenerating: false }),
    restartClient: async () => { restarted.push(1); return { ok: true, supported: true }; } } });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = (route, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: route, method: body ? 'POST' : 'GET',
      headers: { Host: '127.0.0.1:58326', 'X-Aether': '1' } }, async res => {
      let text = '';
      for await (const chunk of res) text += chunk;
      resolve({ status: res.statusCode, body: JSON.parse(text) });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  const { body: state } = await call('/api/state');
  assert.equal(state.active.stale, true);
  const id = email => state.accounts.find(account => account.email === email).id;
  const denied = await call('/api/accounts/switch', { accountId: id(AFTER) });
  assert.equal(denied.status, 409);
  assert.match(denied.body.message, /403/);
  assert.equal((await call('/api/accounts/switch', { accountId: id(BEFORE) })).status, 200);
  assert.equal(restarted.length, 1);
});

test('额度接口单独返回 403 时记录真实状态并拒绝切换', async t => {
  const manager = fixture(t, { client: {}, fetch: async url => {
    if (url === USERINFO) return Response.json({ email: AFTER });
    return url.endsWith(':retrieveUserQuotaSummary') ? new Response('{}', { status: 403 }) : Response.json({});
  } }, createHudAccountsManager);
  const store = manager.loadStore();
  store.accounts[AFTER] = { email: AFTER, credential: credential('access-b', 'refresh-b') };
  manager.saveStore(store);
  assert.equal((await manager.refreshAccountQuota(AFTER)).httpStatus, 403);
  assert.match((await manager.switchActiveAccount(AFTER)).error, /403/);
});
