'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createAccountsManager } = require('../meter-accounts');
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
  assert.doesNotMatch(raw, /fake-sensitive|shared_3p_pool|shared_gemini_argon/);
  const state = JSON.parse(raw);
  assert.deepEqual(state.active.quota.primary, { remainingPercent: 0, usedPercent: 100, resetAtMs: 12345, limitWindowSeconds: 18000 });
  assert.equal(state.active.quota.secondary.remainingPercent, 81.25);
  assert.equal(state.active.quota.extraPools[0].key, 'shared_gemini_carbon');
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

function credential(accessToken, refreshToken, expiresAt = new Date(Date.now() + 3600_000).toISOString()) {
  return { accessToken, refreshToken, expiresAt };
}

test('两个 Google 账号分别校验令牌归属，各自写入单窗口和重置时间', async t => {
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
      if (method === 'fetchAvailableModels') {
        quotaRequests.push(token);
        return Response.json(cloudModels(isA ? 0 : 0.37));
      }
      assert.equal(method, 'retrieveUserQuotaSummary');
      return Response.json({ groups: [] });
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
    assert.deepEqual(account.quota, {
      primary: null, secondary: null, extraPools: [],
      single: { usedPercent: 100 - remaining, remainingPercent: remaining, resetAtMs: RESET_AT.getTime(), limitWindowSeconds: null }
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
  assert.equal(initial.active.quota.single.remainingPercent, 17);
  const refresh = await request('/api/refresh', { accountId: initial.active.id });
  assert.equal(refresh.status, 200);
  const { state } = JSON.parse(refresh.text);
  assert.equal(state.active.quota.primary.remainingPercent, 62);
  assert.equal(state.active.quota.secondary.remainingPercent, 78);
  const saved = manager.loadStore();
  const otherId = state.accounts.find(account => !account.isActive).id;

  hostSnapshot = single;
  // 非当前账号只拿到单一 quota 桶：保留旧快照且不报失败
  const kept = await request('/api/refresh', { accountId: otherId });
  assert.equal(kept.status, 200);
  const keptView = JSON.parse(kept.text).state.accounts.find(account => account.id === otherId);
  assert.equal(keptView.quota.primary.remainingPercent, 62);
  assert.equal(keptView.quotaStatus, null);
  cloudFailure = true;
  for (const id of [state.active.id, otherId]) {
    const response = await request('/api/refresh', { accountId: id });
    assert.equal(response.status, 409);
    const result = JSON.parse(response.text).state.accounts.find(account => account.id === id);
    assert.equal(result.quota.primary.remainingPercent, 62);
    assert.equal(result.quota.secondary.remainingPercent, 78);
    assert.equal(result.quotaStatus, '额度同步失败');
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
  const snapshot = geminiSnapshot([{ windowKey: 'quota', remainingFraction: 0.5 }]);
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
    assert.equal(other.quota.single, null);
    assert.equal(other.canSwitch, false);
    const persisted = manager.loadStore().accounts[AFTER];
    assert.deepEqual(persisted.credential, current.accounts[AFTER].credential);
    assert.deepEqual(persisted.quotaSnapshot, snapshot);
    assert.equal(persisted.lastQuotaUpdatedAtMs, 123);
    assert.equal(persisted.lastQuotaErrorMeta.errorCode, 'quota_account_mismatch');
  }
  assert.deepEqual(requested, [USERINFO, 'https://oauth2.googleapis.com/token', USERINFO]);
});
