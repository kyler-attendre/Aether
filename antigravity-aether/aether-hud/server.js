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
const PLAN_NAMES = { 'g1-pro-tier': 'Google AI Pro', 'g1-ultra-tier': 'Google AI Ultra', 'free-tier': '免费版' };
const WINDOW_SECONDS = { '5h': 5 * 3600, '7d': 7 * 86400 };
const TICK_MS = 15_000;
const ACTIVE_REFRESH_MS = 60_000;
const ACCOUNT_REFRESH_MS = 300_000;
const AUTH_RETRY_MS = 1_800_000;
const RESET_RETRY_MS = 30_000;
const STALE_MS = 900_000;
const RECENT_FAILURE_MS = 600_000;
const FLOAT_EPS = 1e-6; // 0.14 * 100 = 14.000000000000002
const MAX_ACTIVE_AGE_MS = 120_000;

function poolWindows(snapshot, poolKey) {
  const pool = Array.isArray(snapshot?.pools) && snapshot.pools.find(item => item?.poolKey === poolKey);
  if (!pool || pool.noPermission || pool.status === 'no_permission') return null;

  const buckets = Array.isArray(pool.buckets) && pool.buckets.length ? pool.buckets
    : [pool.primaryBucket || pool];
  const windows = {};
  for (const windowKey of Object.keys(WINDOW_SECONDS)) {
    const bucket = buckets.find(item => item?.windowShort === windowKey || item?.windowKey === windowKey ||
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
  return Object.keys(windows).length ? windows : null;
}

// 只要求面板监控的 Gemini 主池带有计时窗口。Google 会临时增减其他池，也会在窗口未使用时
// 省略重置时间，这些都不是异常：据此拒绝新数据会让面板永久停在旧读数。
function validateGeminiQuota(snapshot) {
  if (!poolWindows(snapshot, MAIN_POOL)) throw new Error('Google 未返回 Gemini 的 5h / 7d 额度');
}

// 自动切号只考虑两个窗口都已确认且都有余量的账号，否则切过去也可能不能用。
function isUsable(snapshot) {
  const windows = poolWindows(snapshot, MAIN_POOL);
  return Object.keys(WINDOW_SECONDS).every(key => {
    const item = windows?.[key];
    return item && item.remainingPercent > 0 && !(item.resetAtMs && item.resetAtMs <= Date.now());
  });
}

function planLabel(account) {
  const tiers = [account.quotaSnapshot?.planTierName, account.tierName, account.tierId].filter(Boolean);
  return tiers.map(tier => PLAN_NAMES[tier] || tier).find(name => !/-tier$/.test(name)) || tiers[0] || null;
}

function accountView(account) {
  const windows = poolWindows(account.quotaSnapshotUnverified ? null : account.quotaSnapshot, MAIN_POOL);
  return {
    id: account.accountScopeKey,
    email: account.email,
    planType: planLabel(account),
    isActive: account.isActive,
    canRefresh: account.isActive || account.hasRefreshToken,
    canSwitch: account.hasRefreshToken && !account.authInvalid,
    canCandidate: account.hasRefreshToken,
    quotaStatus: account.authInvalid ? '需要重新授权' : (account.lastQuotaError ? '额度同步失败' : null),
    quotaError: account.authError || account.lastQuotaError || null,
    stale: Boolean(windows) && (Boolean(account.lastQuotaError) ||
      Date.now() - (account.lastQuotaUpdatedAtMs || 0) > STALE_MS),
    quota: {
      primary: windows?.['5h'] ?? null,
      secondary: windows?.['7d'] ?? null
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
    quotaUserAgent: client.quotaUserAgent,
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
  let pendingTick = null;
  let unconfirmedTicks = 2; // 客户端连续多少轮没有报告登录身份；启动时视为尚未确认
  const isClientConfirmed = () => unconfirmedTicks < 2;
  let oauth = { inProgress: false, message: null };
  let timer;
  let startTimer;

  function getState() {
    const overview = mgr.getOverviewState();
    const status = overview.autoSwitchStatus;
    const restartPending = Boolean(status.lastResult?.restartPending);
    const accounts = overview.accounts.map(accountView);
    // 客户端关闭或正在重启时，无法确认它现在用的还是这个账号，读数不能当成当前额度
    const clientConfirmed = isClientConfirmed();
    for (const account of accounts) if (account.isActive && (restartPending || !clientConfirmed)) account.stale = true;
    const activeEmail = overview.activeAccountEmail;
    const rule = overview.autoSwitch;
    const needsGeminiRule = rule.poolKey !== MAIN_POOL || status.needsRuleMigration;
    return {
      service: 'antigravity-aether-hud',
      active: accounts.find(account => account.isActive) || (activeEmail ? {
        id: null, email: activeEmail, isActive: true, quota: null
      } : null),
      accounts,
      clientConfirmed,
      lastSyncAtMs: accounts.find(account => account.isActive)?.lastQuotaUpdatedAtMs || null,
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
        lastError: status.state === 'error' || (status.lastResult?.ok === false &&
          Date.now() - status.lastResult.atMs < RECENT_FAILURE_MS) ? status.lastError || null : null,
        lastSwitchAtMs: status.lastSwitchAtMs,
        restartPending,
        needsGeminiRule
      },
      oauth
    };
  }

  function inExclusiveOperation(run) {
    if (pendingOperation) throw fail(409, '已有账号操作正在进行，请稍后重试');
    // 后台同步不应让用户的点击报错：等它结束再执行。
    const background = pendingTick;
    pendingOperation = Promise.resolve(background).then(run).finally(() => { pendingOperation = null; });
    return pendingOperation;
  }

  function runTick() {
    // 等待浏览器授权可长达两分钟，期间仍要确认客户端当前登录的是谁
    if (pendingTick || (pendingOperation && !oauth.inProgress)) return;
    pendingTick = (oauth.inProgress ? observeClient() : tick()).catch(error => {
      console.error(`[hud] 后台账号或额度同步失败：${error.message}`);
    }).finally(() => { pendingTick = null; });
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

  async function observeClient() {
    const current = await mgr.detectCurrentActiveAccount();
    if (!current.switchInProgress) unconfirmedTicks = current.sources?.hostEmail ? 0 : unconfirmedTicks + 1;
    return current;
  }

  async function tick() {
    const current = await observeClient();
    if (current.switchInProgress) return;
    const overview = mgr.getOverviewState();
    const enabled = overview.autoSwitch.enabled;
    const activeEmail = normalizeEmail(current.sources?.hostEmail);
    const now = Date.now();
    const due = overview.accounts.filter(account => {
      if (account.email !== activeEmail && !account.hasRefreshToken) return false;
      const lastVerifiedAt = account.quotaSnapshot?.accountScopeKey === account.accountScopeKey
        ? account.lastQuotaUpdatedAtMs : 0;
      const windowReset = Object.values(poolWindows(account.quotaSnapshot, MAIN_POOL) || {})
        .some(item => item.resetAtMs && item.resetAtMs <= now);
      const isActive = account.email === activeEmail;
      // 当前账号读本地服务，与已存登录是否失效无关
      const interval = account.authInvalid && !isActive ? AUTH_RETRY_MS
        : windowReset ? RESET_RETRY_MS
        : isActive ? ACTIVE_REFRESH_MS : ACCOUNT_REFRESH_MS;
      return now - Math.max(lastRefreshAttempt.get(account.email) || 0, lastVerifiedAt || 0) >= interval;
    });
    await refreshAccounts(due);
    if (!enabled) return;

    const rule = mgr.getOverviewState().autoSwitch;
    if (rule.poolKey !== MAIN_POOL) return;
    const readTrigger = () => {
      const active = mgr.getOverviewState().accounts.find(account => account.email === activeEmail);
      const snapshot = active?.quotaSnapshot;
      const window = poolWindows(snapshot, rule.poolKey)?.[rule.windowKey];
      const age = Date.now() - active?.lastQuotaUpdatedAtMs;
      const fresh = Boolean(active && !active.lastQuotaError &&
        snapshot?.accountScopeKey === active.accountScopeKey &&
        age >= 0 && age <= MAX_ACTIVE_AGE_MS && window && (!window.resetAtMs || window.resetAtMs > Date.now()));
      const thresholdMet = fresh && (rule.metricMode === 'used_pct'
        ? window.usedPercent + FLOAT_EPS >= rule.thresholdPct
        : window.remainingPercent - FLOAT_EPS <= rule.thresholdPct);
      return { snapshot, fresh, thresholdMet };
    };
    const { snapshot, fresh, thresholdMet } = readTrigger();
    await mgr.evaluateAutoSwitch({
      activeEmail,
      activeSnapshot: snapshot,
      syncState: fresh ? 'fresh' : 'untrusted',
      allowLiveCandidateRefresh: true,
      isCandidateUsable: isUsable,
      // 查询失败的候选账号按正常间隔重试，不在每轮评估里反复请求
      claimCandidateRefresh: email => {
        if (Date.now() - (lastRefreshAttempt.get(email) || 0) < ACTIVE_REFRESH_MS) return false;
        lastRefreshAttempt.set(email, Date.now());
        return true;
      },
      isGenerating: Boolean(rule.waitUntilIdle && thresholdMet && (await client.checkHostBusy()).isGenerating),
      ...restartOptions,
      preCommitCheck: async ({ preActiveEmail, targetEmail }) => {
        // 用户刚点了保存规则、切换等操作：以用户的为准，本轮自动切换作废
        if (pendingOperation) return { ok: false, deferred: true, reason: 'user_action_pending' };
        const observed = await client.getHostUserStatus();
        if (normalizeEmail(observed?.email) !== preActiveEmail) {
          return { ok: false, deferred: true, reason: 'active_account_changed' };
        }
        if (rule.waitUntilIdle && (await client.checkHostBusy()).isGenerating) {
          return { ok: false, deferred: true, reason: 'generation_in_progress' };
        }
        const latest = mgr.getOverviewState().accounts.find(account => account.email === targetEmail);
        // 核对候选账号期间，当前窗口可能已经重置，不再需要切换
        if (!readTrigger().thresholdMet) return { ok: false, deferred: true, reason: 'trigger_cleared' };
        if (!latest || latest.lastQuotaError || latest.quotaSnapshot?.accountScopeKey !== latest.accountScopeKey ||
            !isUsable(latest.quotaSnapshot) || Date.now() - latest.lastQuotaUpdatedAtMs > ACCOUNT_REFRESH_MS) {
          return { ok: false, deferred: true, reason: 'candidate_quota_reset' };
        }
        // 上面的核对期间用户也可能刚改了规则
        if (pendingOperation) return { ok: false, deferred: true, reason: 'user_action_pending' };
        return { ok: true };
      }
    });
  }

  async function runAction(action, body, account) {
    if (action === 'refresh_quota') await observeClient();
    const overview = mgr.getOverviewState();
    if (action === 'import_current' && overview.autoSwitchStatus.lastResult?.restartPending) {
      throw fail(409, '正在验证上一轮账号切换');
    }
    if (action === 'refresh_quota') {
      if (account && !account.isActive && !account.hasRefreshToken) throw fail(409, '需要重新授权此账号');
      const targets = account ? [account] : overview.accounts.filter(item => item.isActive || item.hasRefreshToken);
      const { passed, failed } = await refreshAccounts(targets);
      return { ok: failed === 0 || passed > 0, message: !targets.length ? '暂无可刷新账号'
        : failed ? `${passed} 个账号已更新，${failed} 个失败` : `${passed} 个账号已更新` };
    }
    if (action === 'switch' || action === 'remove') {
      const detected = await observeClient();
      const currentOverview = mgr.getOverviewState();
      if (detected.switchInProgress || currentOverview.autoSwitchStatus.lastResult?.restartPending) {
        throw fail(409, '正在验证上一轮账号切换');
      }
      // 客户端没有运行时只知道上次用的是谁，允许重新切回它
      if ((currentOverview.activeAccountEmail === account.email && (action === 'remove' || isClientConfirmed())) ||
          (action === 'remove' && overview.activeAccountEmail === account.email)) {
        throw fail(409, action === 'remove' ? '当前账号不能移除' : '已经在使用此账号');
      }
    }

    const result = await dispatchAccountsAction(mgr, {
      action,
      email: account?.email,
      config: action === 'update_auto_switch' ? rulePatch(body, overview) : undefined
    }, {
      ...restartOptions,
      // 校验目标账号期间用户可能开始了新的生成，写入和重启前各再确认一次
      preCommitCheck: async () => (await client.checkHostBusy()).isGenerating
        ? { ok: false, deferred: true, reason: 'generation_in_progress' } : { ok: true }
    });
    if (action === 'switch' && !result.ok) {
      const message = result.deferred ? 'Antigravity 正在生成，请稍后切换'
        : result.rolledBack ? '切换失败，已恢复原账号凭据'
        : result.authInvalid ? '目标账号需要重新授权'
        : result.error || '无法切换账号，请检查 Antigravity 和目标账号的状态';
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
      startTimer = setTimeout(runTick, 1000);
      timer = setInterval(runTick, TICK_MS);
    });
    // 退出前等切号写完凭据，避免停在只写了一半的状态
    server.drain = async () => {
      clearTimeout(startTimer);
      clearInterval(timer);
      while (!oauth.inProgress && (pendingOperation || pendingTick)) await (pendingOperation || pendingTick).catch(() => {});
    };
    server.once('close', () => { clearTimeout(startTimer); clearInterval(timer); });
  }
  return server;
}

if (require.main === module) {
  const server = createHudService({ readOnly: process.argv.includes('--read-only') });
  server.once('error', error => {
    console.error(`[hud] 无法监听 ${HOST}:${PORT} (${error.code || 'error'})`);
    process.exitCode = 1;
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      server.close();
      await server.drain?.();
      process.exit(0);
    });
  }
  server.listen(PORT, HOST, () => console.log(`[hud] http://${HOST}:${PORT}`));
}

module.exports = { createHudAccountsManager, createHudService };
