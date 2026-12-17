'use strict';

const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createAccountsManager, dispatchAccountsAction, normalizeEmail } = require('../meter-accounts');
const host = require('./host');

const HOST = '127.0.0.1';
const PORT = 58326;
const UI_DIR = path.join(__dirname, 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8'
};
const ACTIONS = new Map([
  ['/api/refresh', 'refresh_quota'],
  ['/api/accounts/switch', 'switch'],
  ['/api/accounts/import-current', 'import_current'],
  ['/api/accounts/add-oauth', 'oauth_login'],
  ['/api/accounts/remove', 'remove'],
  ['/api/rules', 'update_auto_switch']
]);
const MAIN_POOL = 'shared_gemini_main';
const EXTRA_POOLS = ['shared_gemini_argon', 'shared_gemini_carbon'];
const WINDOW_SECONDS = { '5h': 5 * 3600, '7d': 7 * 86400, quota: null };
const TICK_MS = 15_000;
const ACTIVE_REFRESH_MS = 60_000;
const ACCOUNT_REFRESH_MS = 300_000;
const MAX_ACTIVE_AGE_MS = 120_000;

function poolWindows(snapshot, poolKey) {
  const pool = Array.isArray(snapshot?.pools) && snapshot.pools.find(item => item?.poolKey === poolKey);
  if (!pool || pool.noPermission || pool.status === 'no_permission') return null;

  const buckets = Array.isArray(pool.buckets) && pool.buckets.length ? pool.buckets
    : [pool.primaryBucket || pool];
  const windows = {};
  for (const windowKey of Object.keys(WINDOW_SECONDS)) {
    const bucket = buckets.find(item => windowKey === 'quota' ? item?.windowKey === 'quota' :
      item?.windowShort === windowKey || item?.windowKey === windowKey ||
      (windowKey === '7d' && item?.windowKey === 'weekly'));
    const fraction = bucket?.remainingFraction;
    if ((typeof fraction !== 'number' && (typeof fraction !== 'string' || !fraction.trim())) ||
        !Number.isFinite(Number(fraction))) continue;
    const remainingPercent = Math.max(0, Math.min(1, Number(fraction))) * 100;
    const resetAtMs = Number(bucket.resetAtMs);
    const parsedReset = Date.parse(bucket.resetTimeIso);
    windows[windowKey] = {
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetAtMs: Number.isFinite(resetAtMs) && resetAtMs > 0 ? resetAtMs : (Number.isFinite(parsedReset) ? parsedReset : null),
      limitWindowSeconds: WINDOW_SECONDS[windowKey]
    };
  }
  if (windows['5h'] || windows['7d']) delete windows.quota;
  return Object.keys(windows).length ? windows : null;
}

function validateGeminiQuota(snapshot, previous, { isActive }) {
  const main = poolWindows(snapshot, MAIN_POOL);
  if (!main || (isActive && !(main['5h'] && main['7d']))) {
    throw new Error(isActive ? '当前账号的 Gemini 5h / 7d 额度不完整' : 'Google 未返回可用的 Gemini 主池额度');
  }
  for (const poolKey of [MAIN_POOL, ...EXTRA_POOLS]) {
    const before = poolWindows(previous, poolKey);
    if (!before) continue;
    const after = poolWindows(snapshot, poolKey);
    if (!after || Object.entries(before).some(([key, window]) => {
      const replacement = after[key];
      if (!replacement) return key !== 'quota';
      return window.resetAtMs && !replacement.resetAtMs;
    })) {
      // 非当前账号走 CloudCode，只拿得到单一 quota 桶；保留上次更完整的快照，不算失败。
      if (!isActive) return 'keep_previous';
      throw new Error('本次刷新缺少已有的 Gemini 额度窗口或重置时间');
    }
  }
}

function accountView(account) {
  const snapshot = account.quotaSnapshotUnverified ? null : account.quotaSnapshot;
  const windows = poolWindows(snapshot, MAIN_POOL);
  const extraPools = EXTRA_POOLS.flatMap(key => {
    const extraWindows = poolWindows(snapshot, key);
    return extraWindows ? [{ key, windows: extraWindows }] : [];
  });
  return {
    id: account.accountScopeKey,
    email: account.email,
    planType: account.tierName || account.quotaSnapshot?.planTierName || account.tierId || null,
    isActive: account.isActive,
    canRefresh: account.isActive || account.hasRefreshToken,
    canSwitch: account.hasRefreshToken && !account.authInvalid,
    quotaStatus: account.authInvalid ? '需要重新授权' : (account.lastQuotaError ? '额度同步失败' : null),
    quota: {
      primary: windows?.['5h'] ?? null,
      secondary: windows?.['7d'] ?? null,
      single: windows?.quota ?? null,
      extraPools
    },
    lastQuotaUpdatedAtMs: account.lastQuotaUpdatedAtMs
  };
}

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 64 * 1024) throw fail(413, '请求内容过大');
    chunks.push(chunk);
  }
  if (length === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw fail(400, '请求必须为 JSON 对象');
  }
}

async function serveStatic(res, pathname, headOnly) {
  const full = path.resolve(UI_DIR, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!full.startsWith(UI_DIR + path.sep)) throw fail(404, '未找到页面');
  const file = await fs.realpath(full).catch(() => null);
  if (!file?.startsWith(UI_DIR + path.sep) || !(await fs.stat(file)).isFile()) throw fail(404, '未找到页面');

  const content = await fs.readFile(file);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(headOnly ? undefined : content);
}

function createHudAccountsManager({ client = host, ...options } = {}) {
  return createAccountsManager({
    ...options,
    getHostUserStatus: client.getHostUserStatus,
    getHostQuotaSnapshot: client.getHostQuotaSnapshot,
    verifyQuotaIdentity: true,
    validateQuotaSnapshot: validateGeminiQuota,
    getClientProcessId: client.getClientProcessId,
    checkHostBusy: client.checkHostBusy,
    openExternal: client.openOAuthBrowser,
    repairStoreOnRead: false
  });
}

function createHudService({ readOnly = false, manager, client = host, port = PORT } = {}) {
  const mgr = manager || createHudAccountsManager({ client });
  const allowedHosts = new Set([`${HOST}:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([...allowedHosts].map(value => `http://${value}`));
  const restartOptions = { requiresClientRestart: true, restartClient: client.restartClient };
  const lastRefreshAttempt = new Map();
  let pendingOperation = null;
  let oauth = { inProgress: false, message: null };
  let timer;

  function getState() {
    const overview = mgr.getOverviewState();
    const accounts = overview.accounts.map(accountView);
    const activeEmail = overview.activeAccountEmail;
    const status = overview.autoSwitchStatus;
    const rule = overview.autoSwitch;
    const needsGeminiRule = rule.poolKey !== MAIN_POOL || status.needsRuleMigration;
    return {
      service: 'antigravity-aether-hud',
      active: accounts.find(account => account.isActive) || (activeEmail ? {
        id: null, email: activeEmail, isActive: true, quota: null
      } : null),
      accounts,
      lastSyncAtMs: Math.max(0, ...accounts.map(account => account.lastQuotaUpdatedAtMs || 0)) || null,
      autoSwitch: {
        enabled: rule.enabled,
        metricMode: rule.metricMode,
        poolKey: needsGeminiRule ? null : MAIN_POOL,
        windowKey: rule.windowKey,
        thresholdPct: rule.thresholdPct,
        cooldownSec: rule.cooldownSec,
        debounceSec: rule.debounceSec,
        waitUntilIdle: rule.waitUntilIdle,
        strategy: rule.strategy,
        candidates: rule.candidates
      },
      autoSwitchStatus: {
        state: status.state,
        blockedReason: status.blockedReason,
        lastSwitchAtMs: status.lastSwitchAtMs,
        restartPending: Boolean(status.lastResult?.restartPending),
        needsGeminiRule
      },
      oauth
    };
  }

  function inExclusiveOperation(run) {
    if (pendingOperation) throw fail(409, '已有账号操作正在进行，请稍后重试');
    pendingOperation = Promise.resolve().then(run).finally(() => { pendingOperation = null; });
    return pendingOperation;
  }

  async function refreshAccounts(accounts) {
    let passed = 0;
    for (const account of accounts) {
      lastRefreshAttempt.set(account.email, Date.now());
      if ((await mgr.refreshAccountQuota(account.email)).ok) passed++;
    }
    return { passed, failed: accounts.length - passed };
  }

  function lookupAccount(overview, id) {
    const account = overview.accounts.find(item => item.accountScopeKey === id);
    if (!account) throw fail(404, '账号不存在');
    return account;
  }

  function rulePatch(body, overview) {
    const patch = {};
    for (const key of ['enabled', 'metricMode', 'windowKey', 'thresholdPct', 'cooldownSec']) {
      if (Object.hasOwn(body, key)) patch[key] = body[key];
    }
    if (Object.hasOwn(patch, 'enabled') && typeof patch.enabled !== 'boolean' ||
        Object.hasOwn(patch, 'metricMode') && !['used_pct', 'remaining_pct'].includes(patch.metricMode) ||
        Object.hasOwn(patch, 'windowKey') && !['5h', '7d'].includes(patch.windowKey) ||
        Object.hasOwn(patch, 'thresholdPct') && !Number.isFinite(patch.thresholdPct) ||
        Object.hasOwn(patch, 'cooldownSec') && !Number.isFinite(patch.cooldownSec)) {
      throw fail(400, '无效的自动切号规则');
    }
    // 用户保存窗口或启用规则时，将旧配置迁移到面板支持的额度池。
    if (Object.hasOwn(patch, 'windowKey')) patch.poolKey = MAIN_POOL;
    if (Object.hasOwn(body, 'candidates')) {
      const available = new Set(overview.accounts.filter(account => account.hasRefreshToken).map(account => account.email));
      if (!Array.isArray(body.candidates) || body.candidates.some(email => !available.has(email))) {
        throw fail(400, '候选账号已变化，请重新选择');
      }
      patch.candidates = [...new Set(body.candidates)];
      if (!patch.candidates.length && (patch.enabled ?? overview.autoSwitch.enabled)) {
        throw fail(400, '至少保留一个候选账号');
      }
    }
    if (patch.enabled ?? overview.autoSwitch.enabled) {
      if (!(patch.candidates ?? overview.autoSwitch.candidates).length) throw fail(400, '至少保留一个候选账号');
      if ((patch.poolKey ?? overview.autoSwitch.poolKey) !== MAIN_POOL) throw fail(400, '请选择 Gemini 额度窗口');
    }
    return patch;
  }

  async function tick() {
    const current = await mgr.detectCurrentActiveAccount();
    if (current.switchInProgress) return;
    const overview = mgr.getOverviewState();
    const enabled = overview.autoSwitch.enabled;
    const activeEmail = normalizeEmail(current.sources?.hostEmail);
    const now = Date.now();
    const due = overview.accounts.filter(account => {
      const interval = enabled && account.email === activeEmail ? ACTIVE_REFRESH_MS : ACCOUNT_REFRESH_MS;
      const canRefresh = account.email === activeEmail || account.hasRefreshToken && !account.authInvalid;
      const lastVerifiedAt = account.quotaSnapshot?.accountScopeKey === account.accountScopeKey
        ? account.lastQuotaUpdatedAtMs : 0;
      return canRefresh && now - Math.max(lastRefreshAttempt.get(account.email) || 0, lastVerifiedAt || 0) >= interval;
    });
    await refreshAccounts(due);
    if (!enabled) return;

    const { autoSwitch: rule, accounts } = mgr.getOverviewState();
    if (rule.poolKey !== MAIN_POOL) return;
    const active = accounts.find(account => account.email === activeEmail);
    const snapshot = active?.quotaSnapshot;
    const window = poolWindows(snapshot, rule.poolKey)?.[rule.windowKey];
    const age = Date.now() - active?.lastQuotaUpdatedAtMs;
    const fresh = Boolean(active && !active.lastQuotaError && snapshot?.syncState === 'fresh' &&
      snapshot.accountScopeKey === active.accountScopeKey &&
      age >= 0 && age <= MAX_ACTIVE_AGE_MS && window && (!window.resetAtMs || window.resetAtMs > Date.now()));
    const thresholdMet = fresh && (rule.metricMode === 'used_pct'
      ? window.usedPercent >= rule.thresholdPct
      : window.remainingPercent <= rule.thresholdPct);
    await mgr.evaluateAutoSwitch({
      activeEmail,
      activeSnapshot: snapshot,
      syncState: fresh ? 'fresh' : 'untrusted',
      allowLiveCandidateRefresh: true,
      isGenerating: Boolean(rule.waitUntilIdle && thresholdMet && (await client.checkHostBusy()).isGenerating),
      ...restartOptions,
      preCommitCheck: async ({ preActiveEmail, targetEmail }) => {
        const observed = await client.getHostUserStatus();
        if (normalizeEmail(observed?.email) !== preActiveEmail) {
          return { ok: false, deferred: true, reason: 'active_account_changed' };
        }
        if (rule.waitUntilIdle && (await client.checkHostBusy()).isGenerating) {
          return { ok: false, deferred: true, reason: 'generation_in_progress' };
        }
        const latest = mgr.getOverviewState().accounts.find(account => account.email === targetEmail);
        const targetWindow = poolWindows(latest?.quotaSnapshot, MAIN_POOL)?.[rule.windowKey];
        if (!latest || latest.lastQuotaError || latest.quotaSnapshot?.accountScopeKey !== latest.accountScopeKey ||
            !targetWindow || (targetWindow.resetAtMs && targetWindow.resetAtMs <= Date.now())) {
          return { ok: false, deferred: true, reason: 'candidate_quota_reset' };
        }
        return { ok: true };
      }
    });
  }

  async function runAction(action, body, account) {
    const overview = mgr.getOverviewState();
    if (action === 'refresh_quota') {
      if (account && !account.isActive && !account.hasRefreshToken) throw fail(409, '需要重新授权此账号');
      const targets = account ? [account] : overview.accounts.filter(item => item.isActive || item.hasRefreshToken);
      const { passed, failed } = await refreshAccounts(targets);
      return { ok: failed === 0 || passed > 0, message: targets.length ? `已刷新 ${passed} 个账号，失败 ${failed} 个` : '暂无可刷新账号' };
    }
    if (action === 'switch' || action === 'remove') {
      const detected = await mgr.detectCurrentActiveAccount();
      const currentOverview = mgr.getOverviewState();
      if (detected.switchInProgress || currentOverview.autoSwitchStatus.lastResult?.restartPending) {
        throw fail(409, '正在验证上一轮账号切换');
      }
      if (currentOverview.activeAccountEmail === account.email ||
          (action === 'remove' && overview.activeAccountEmail === account.email)) {
        throw fail(409, action === 'remove' ? '当前账号不能移除' : '已经在使用此账号');
      }
    }

    const result = await dispatchAccountsAction(mgr, {
      action,
      email: account?.email,
      config: action === 'update_auto_switch' ? rulePatch(body, overview) : undefined
    }, restartOptions);
    if (action === 'switch' && !result.ok) {
      const message = result.deferred ? 'Antigravity 正在生成，请稍后切换'
        : result.rolledBack ? '切换失败，已恢复原账号凭据'
        : result.authInvalid ? '目标账号需要重新授权'
        : '无法切换账号，请检查 Antigravity 和目标账号的状态';
      return { ok: false, message };
    }
    return { ok: result.ok, message: result.message || result.error, restartPending: result.restartPending };
  }

  function startOAuth() {
    const operation = inExclusiveOperation(() => dispatchAccountsAction(mgr, { action: 'oauth_login' }));
    oauth = { inProgress: true, message: '请在浏览器完成 Google 登录' };
    operation.then(result => {
      oauth = {
        inProgress: false,
        message: result.ok ? (result.quotaOk ? '已添加账号' : '已添加账号，初始额度同步失败') : 'Google 授权失败，请重试'
      };
    }, () => { oauth = { inProgress: false, message: 'Google 授权失败，请重试' }; });
  }

  const server = http.createServer(async (req, res) => {
    const requestHost = req.headers.host?.toLowerCase();
    const origin = req.headers.origin;
    if (req.method === 'OPTIONS' || !allowedHosts.has(requestHost) ||
        (origin !== undefined && !allowedOrigins.has(origin)) ||
        (!['GET', 'HEAD'].includes(req.method) && req.headers['x-aether'] !== '1')) {
      return sendJson(res, 403, { ok: false, error: '禁止访问' });
    }

    try {
      const rawPath = req.url.split('?')[0];
      const pathname = decodeURIComponent(rawPath);
      if (!pathname.startsWith('/') || pathname.includes('\\') || pathname.includes('\0') ||
          pathname.split('/').some(segment => segment === '..')) throw fail(404, '未找到页面');

      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, getState());
      }
      const action = ACTIONS.get(pathname);
      if (req.method === 'POST' && action) {
        if (readOnly) throw fail(403, '服务以只读模式运行');
        const body = await readBody(req);
        const account = ['switch', 'remove'].includes(action) || action === 'refresh_quota' && Object.hasOwn(body, 'accountId')
          ? lookupAccount(mgr.getOverviewState(), body.accountId)
          : null;

        if (action === 'oauth_login') {
          if (Object.keys(body).length) throw fail(400, '添加账号请求不接受账号 ID 或其他参数');
          startOAuth();
          return sendJson(res, 202, { ok: true, state: getState() });
        }

        const result = await inExclusiveOperation(() => runAction(action, body, account));
        return sendJson(res, result.ok ? 200 : 409, { ...result, state: getState() });
      }
      if (['GET', 'HEAD'].includes(req.method) && !pathname.startsWith('/api/')) {
        return await serveStatic(res, pathname, req.method === 'HEAD');
      }
      throw fail(404, '未找到接口');
    } catch (error) {
      const status = error instanceof URIError ? 400 : (error.status || 500);
      sendJson(res, status, { ok: false, error: status === 500 ? '本地服务处理失败' : error.message });
    }
  });

  if (!readOnly) {
    server.once('listening', () => {
      timer = setInterval(() => {
        if (!pendingOperation) inExclusiveOperation(tick).catch(() => {
          console.error('[hud] 后台账号或额度同步失败');
        });
      }, TICK_MS);
    });
    server.once('close', () => clearInterval(timer));
  }
  return server;
}

if (require.main === module) {
  const server = createHudService({ readOnly: process.argv.includes('--read-only') });
  server.once('error', error => {
    console.error(`[hud] 无法监听 ${HOST}:${PORT} (${error.code || 'error'})`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => console.log(`[hud] http://${HOST}:${PORT}`));
}

module.exports = { createHudAccountsManager, createHudService };
