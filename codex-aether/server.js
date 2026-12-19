#!/usr/bin/env node
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const PORT = Number(process.env.CODEX_AETHER_PORT || 58325);
const HOST = "127.0.0.1";

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const CODEX_AUTH_PATH = path.join(CODEX_HOME, "auth.json");
const CODEX_CLI_PATH =
  process.env.CODEX_CLI_PATH ||
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const CODEX_APP_PATH = "/Applications/ChatGPT.app";

const DATA_DIR = process.env.CODEX_AETHER_DATA_DIR || path.join(os.homedir(), "Library", "Application Support", "CodexAether");
const ACCOUNTS_PATH = path.join(DATA_DIR, "accounts.json");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const UI_DIR = path.join(__dirname, "ui");

const OPENAI_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const REQUEST_TIMEOUT_MS = 15000;
const STALE_MS = 15 * 60 * 1000;
const MAX_DECISION_AGE_MS = 5 * 60 * 1000;

const DEFAULT_CONFIG = {
  autoSwitch: {
    enabled: false,
    thresholdPercent: 10,
    metric: "any", // "primary" (5h), "secondary" (7d), "any"
    cooldownMinutes: 15,
    candidateIds: [],
    lastSwitchAt: 0,
  },
  pollIntervalSec: 120,
};

let state = {
  accounts: [],
  config: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
  activeAccountId: null,
  lastPollAt: 0,
  isPolling: false,
  oauthLoginInProgress: false,
  oauthLoginStatus: "",
  lastError: null,
  autoSwitchError: null,
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function extractAuthIdentity(authObj) {
  if (!authObj || typeof authObj !== "object" || !authObj.tokens) return null;
  const tokens = authObj.tokens;
  const idPayload = decodeJwtPayload(tokens.id_token) || {};
  const accessPayload = decodeJwtPayload(tokens.access_token) || {};
  const authClaim =
    idPayload["https://api.openai.com/auth"] ||
    accessPayload["https://api.openai.com/auth"] ||
    {};
  const profileClaim =
    idPayload["https://api.openai.com/profile"] ||
    accessPayload["https://api.openai.com/profile"] ||
    {};

  const email =
    idPayload.email ||
    profileClaim.email ||
    accessPayload.email ||
    "";
  const accountId =
    tokens.account_id ||
    authClaim.chatgpt_account_id ||
    "";
  const userId =
    authClaim.chatgpt_user_id ||
    idPayload.sub ||
    accessPayload.sub ||
    "";
  const planType =
    authClaim.chatgpt_plan_type ||
    "unknown";

  const stableKey = email
    ? `${email.toLowerCase()}|${accountId || "default"}`
    : (accountId || userId || crypto.createHash("sha256").update(tokens.refresh_token || tokens.access_token || "").digest("hex").slice(0, 16));
  const id = crypto.createHash("sha256").update(stableKey).digest("hex").slice(0, 16);

  return {
    id,
    email: email || (accountId ? `Account ${accountId.slice(0, 8)}` : `Codex ${id.slice(0, 6)}`),
    accountId,
    userId,
    planType,
    accessExp: Number(accessPayload.exp || 0),
    idExp: Number(idPayload.exp || 0),
  };
}

// 已有文件读不出来时先改名保留，避免随后的保存把里面的登录信息抹掉
function readStoreFile(filePath, isValid) {
  if (!fs.existsSync(filePath)) return null;
  const data = readJsonSafe(filePath);
  if (data && typeof data === "object" && isValid(data)) return data;
  const kept = `${filePath}.unreadable-${Date.now()}`;
  fs.renameSync(filePath, kept);
  console.error(`[CodexAether] 无法读取 ${path.basename(filePath)}，原文件已保留为 ${path.basename(kept)}`);
  return null;
}

function loadStore() {
  ensureDir(DATA_DIR);
  const accData = readStoreFile(ACCOUNTS_PATH, (data) => Array.isArray(data.accounts));
  if (accData) {
    state.accounts = accData.accounts;
    // 旧版本把只有 7 天窗口的读数存成了 5 小时
    for (const { quota } of state.accounts) if (quota) Object.assign(quota, placeWindows([quota.primary, quota.secondary]));
  }
  const cfgData = readStoreFile(CONFIG_PATH, () => true);
  if (cfgData && typeof cfgData === "object") {
    state.config = {
      ...DEFAULT_CONFIG,
      ...cfgData,
      autoSwitch: {
        ...DEFAULT_CONFIG.autoSwitch,
        ...(cfgData.autoSwitch || {}),
      },
    };
  }
}

function saveAccounts() {
  writeJsonAtomic(ACCOUNTS_PATH, { version: 1, updatedAt: Date.now(), accounts: state.accounts }, 0o600);
}

function saveConfig() {
  writeJsonAtomic(CONFIG_PATH, state.config, 0o600);
}

function upsertAccountFromAuth(authObj, options = {}) {
  const meta = extractAuthIdentity(authObj);
  if (!meta) return null;
  const now = Date.now();
  const existingIdx = state.accounts.findIndex(
    (a) =>
      a.id === meta.id ||
      (meta.email && a.email && a.email.toLowerCase() === meta.email.toLowerCase() && (!meta.accountId || !a.accountId || a.accountId === meta.accountId))
  );

  if (existingIdx >= 0) {
    const existing = state.accounts[existingIdx];
    const before = JSON.stringify([existing.email, existing.accountId, existing.userId, existing.planType, existing.auth]);
    existing.email = meta.email || existing.email;
    existing.accountId = meta.accountId || existing.accountId;
    existing.userId = meta.userId || existing.userId;
    // 登录令牌里的套餐可能是旧的，额度接口返回过实时套餐后以它为准
    if (meta.planType && meta.planType !== "unknown" && !existing.quota?.planType) {
      existing.planType = meta.planType;
    }
    if (existing.auth?.tokens?.refresh_token !== authObj.tokens.refresh_token ||
        existing.auth?.tokens?.access_token !== authObj.tokens.access_token) existing.authInvalid = false;
    existing.auth = authObj;
    const changed = before !== JSON.stringify([existing.email, existing.accountId, existing.userId, existing.planType, existing.auth]);
    const activeChanged = Boolean(options.markActive) && state.activeAccountId !== existing.id;
    if (options.markActive) {
      state.activeAccountId = existing.id;
    }
    if (changed) {
      existing.updatedAt = now;
      saveAccounts();
    } else if (activeChanged) {
      saveAccounts();
    }
    return existing;
  }

  const record = {
    id: meta.id,
    email: meta.email,
    accountId: meta.accountId,
    userId: meta.userId,
    planType: meta.planType || "plus",
    auth: authObj,
    quota: null,
    lastQuotaError: null,
    createdAt: now,
    updatedAt: now,
  };
  state.accounts.push(record);
  if (options.markActive) {
    state.activeAccountId = record.id;
  }
  saveAccounts();
  return record;
}

function syncActiveFromCodexAuth() {
  const authObj = readJsonSafe(CODEX_AUTH_PATH);
  if (!authObj || !authObj.tokens || !authObj.tokens.access_token) {
    // 已退出登录或改用 API Key；文件存在但读不出来多半是正在写入，保持原状
    if (authObj || !fs.existsSync(CODEX_AUTH_PATH)) state.activeAccountId = null;
    return null;
  }
  return upsertAccountFromAuth(authObj, { markActive: true });
}

function isActiveOnDisk(account) {
  if (fs.existsSync(CODEX_AUTH_PATH) && !readJsonSafe(CODEX_AUTH_PATH)) {
    // 分不清谁是当前账号时绝不轮换令牌，否则可能把正在使用的登录作废
    throw new Error("Codex 正在更新登录信息，稍后重试");
  }
  return Boolean(account && syncActiveFromCodexAuth()?.id === account.id);
}

// refresh_token 只能用一次：同一账号的并发刷新必须合并，否则第二次会让登录失效
const tokenRefreshes = new Map();
function refreshAccountToken(account) {
  const running = tokenRefreshes.get(account.id);
  if (running) return running;
  const job = refreshAccountTokenInner(account).finally(() => tokenRefreshes.delete(account.id));
  tokenRefreshes.set(account.id, job);
  return job;
}

async function refreshAccountTokenInner(account) {
  if (isActiveOnDisk(account)) {
    // 当前正在 Codex 中使用的账号：只从 ~/.codex/auth.json 读取最新令牌，绝不自行刷新（避免令牌轮换冲突把 Codex 踢下线）
    const diskAuth = readJsonSafe(CODEX_AUTH_PATH);
    if (diskAuth?.tokens?.access_token) {
      account.auth = diskAuth;
      account.updatedAt = Date.now();
      saveAccounts();
      return diskAuth.tokens.access_token;
    }
    throw new Error("当前账号的令牌由 Codex 管理，等待 Codex 刷新登录");
  }
  const auth = account.auth;
  const refreshToken = auth?.tokens?.refresh_token;
  if (!refreshToken) {
    throw new Error("缺少 refresh_token，需重新登录");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: OPENAI_OAUTH_CLIENT_ID,
  });

  const res = await fetch(OPENAI_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // 等待期间用户重新登录过此账号：旧令牌的结果作废
  if (account.auth !== auth) return account.auth.tokens.access_token;
  if (!res.ok) {
    if ([400, 401, 403].includes(res.status)) {
      account.authInvalid = true;
      throw new Error("登录已失效，请重新添加此账号");
    }
    throw new Error(`令牌刷新失败（HTTP ${res.status}）`);
  }
  const data = await res.json();
  if (account.auth !== auth) return account.auth.tokens.access_token;
  if (!data.access_token) {
    throw new Error("Token 刷新返回异常");
  }
  account.auth.tokens.access_token = data.access_token;
  if (data.refresh_token) account.auth.tokens.refresh_token = data.refresh_token;
  if (data.id_token) account.auth.tokens.id_token = data.id_token;
  account.auth.last_refresh = new Date().toISOString();
  account.authInvalid = false;
  account.updatedAt = Date.now();
  saveAccounts();
  return account.auth.tokens.access_token;
}

function parseWindow(win) {
  if (!win || typeof win !== "object") return null;
  const used = Math.max(0, Math.min(100, Number(win.used_percent ?? 0)));
  const remaining = Math.max(0, Math.min(100, Math.round((100 - used) * 10) / 10));
  const limitSec = Number(win.limit_window_seconds || 0);
  const resetAfterSec = Number(win.reset_after_seconds || 0);
  const resetAtSec = Number(win.reset_at || 0);
  const resetAtMs = resetAtSec > 0 ? resetAtSec * 1000 : (resetAfterSec > 0 ? Date.now() + resetAfterSec * 1000 : 0);
  return {
    usedPercent: used,
    remainingPercent: remaining,
    limitWindowSeconds: limitSec,
    resetAfterSeconds: resetAfterSec,
    resetAtMs,
  };
}

// 按窗口时长归位：部分套餐只返回 7 天窗口，且放在 primary 里
function placeWindows(windows) {
  const isLong = (w, i) => (w.limitWindowSeconds ? w.limitWindowSeconds > 86400 : i === 1);
  return {
    primary: windows.find((w, i) => w && !isLong(w, i)) || null,
    secondary: windows.find((w, i) => w && isLong(w, i)) || null,
  };
}

function parseUsagePayload(data) {
  const rl = data.rate_limit || {};
  const { primary, secondary } = placeWindows([parseWindow(rl.primary_window), parseWindow(rl.secondary_window)]);
  const codeReview = data.code_review_rate_limit
    ? parseWindow(data.code_review_rate_limit.primary_window || data.code_review_rate_limit)
    : null;

  const extras = [];
  if (Array.isArray(data.additional_rate_limits)) {
    for (const item of data.additional_rate_limits) {
      if (!item) continue;
      const name = item.limit_name || item.metered_feature || "Extra";
      const p = parseWindow(item.rate_limit?.primary_window);
      const s = parseWindow(item.rate_limit?.secondary_window);
      if (p || s) extras.push({ name, primary: p, secondary: s });
    }
  }

  return {
    fetchedAt: Date.now(),
    planType: data.plan_type || null,
    allowed: rl.allowed !== false,
    limitReached: Boolean(rl.limit_reached),
    primary,
    secondary,
    codeReview,
    extras,
    credits: data.credits
      ? {
          hasCredits: Boolean(data.credits.has_credits),
          unlimited: Boolean(data.credits.unlimited),
          balance: String(data.credits.balance ?? "0"),
        }
      : null,
  };
}

const quotaFetches = new Map();
function fetchAccountQuota(account) {
  const running = quotaFetches.get(account.id);
  if (running) return running;
  const job = fetchAccountQuotaInner(account).finally(() => quotaFetches.delete(account.id));
  quotaFetches.set(account.id, job);
  return job;
}

async function fetchAccountQuotaInner(account) {
  if (!account?.auth?.tokens?.access_token) {
    account.lastQuotaError = "缺少访问令牌";
    return null;
  }

  const doRequest = async (accessToken) => {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "User-Agent": "codex-cli",
    };
    if (account.accountId || account.auth.tokens.account_id) {
      headers["ChatGPT-Account-Id"] = account.accountId || account.auth.tokens.account_id;
    }
    return fetch(WHAM_USAGE_URL, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  };

  try {
    // Proactively refresh if token expires within 2 minutes（当前 Codex 账号只会从磁盘重读，不会自行刷新）
    const payload = decodeJwtPayload(account.auth.tokens.access_token);
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload && payload.exp && payload.exp - nowSec < 120 && account.auth.tokens.refresh_token) {
      await refreshAccountToken(account);
    }

    let sent = account.auth.tokens.access_token;
    let res = await doRequest(sent);
    if (res.status === 401 && account.auth.tokens.access_token !== sent) {
      // 请求途中 Codex 已换发新令牌，旧令牌被拒不代表登录失效
      sent = account.auth.tokens.access_token;
      res = await doRequest(sent);
    }
    if (res.status === 401 && account.auth.tokens.refresh_token) {
      const freshToken = await refreshAccountToken(account);
      if (freshToken === sent) {
        account.authInvalid = true;
        throw new Error("令牌已过期，等待 Codex 刷新登录（打开一次 Codex 即可）");
      }
      res = await doRequest(freshToken);
    }

    if (!res.ok) {
      if (res.status === 401) account.authInvalid = true;
      account.forbidden = res.status === 403;
      throw new Error(res.status === 401 ? "登录已失效，请重新添加此账号" : `额度接口返回 HTTP ${res.status}`);
    }

    const data = await res.json();
    const parsed = parseUsagePayload(data);
    if (!parsed.primary && !parsed.secondary) throw new Error("额度接口未返回可用窗口");
    account.quota = parsed;
    if (data.email) account.email = data.email;
    if (data.plan_type) account.planType = data.plan_type;
    account.lastQuotaError = null;
    account.authInvalid = false;
    account.forbidden = false;
    account.updatedAt = Date.now();
    return parsed;
  } catch (err) {
    account.lastQuotaError = err.name === "TimeoutError" ? "额度接口响应超时"
      : err.message === "fetch failed" ? "网络连接失败" : err.message || String(err);
    return null;
  }
}

let pollPromise = null;
function pollAllQuotas() {
  if (pollPromise) return pollPromise;
  pollPromise = pollAllQuotasInner().finally(() => { pollPromise = null; });
  return pollPromise;
}

async function pollAllQuotasInner() {
  const result = { passed: 0, failed: 0 };
  state.isPolling = true;
  try {
    syncActiveFromCodexAuth();
    const polled = [...state.accounts];
    await Promise.all(polled.map((acc) => fetchAccountQuota(acc)));
    state.lastPollAt = Date.now();
    saveAccounts();
    await evaluateAutoSwitch();
    result.failed = polled.filter((acc) => acc.lastQuotaError).length;
    result.passed = polled.length - result.failed;
    state.lastError = null;
  } catch (err) {
    state.lastError = err.message || String(err);
  } finally {
    state.isPolling = false;
  }
  return result;
}

function getEffectiveMetricRemaining(account, metric) {
  const q = account?.quota;
  if (!q) return null;
  const p = q.primary ? q.primary.remainingPercent : null;
  const s = q.secondary ? q.secondary.remainingPercent : null;
  if (metric === "primary") return p;
  if (metric === "secondary") return s;
  if (p !== null && s !== null) return Math.min(p, s);
  return p !== null ? p : s;
}

const CODEX_BUNDLE_ID = "com.openai.codex";
const CODEX_MAIN_EXEC = path.join(CODEX_APP_PATH, "Contents", "MacOS", "ChatGPT");

function isCodexRunning() {
  return new Promise((resolve) => {
    // 按主程序完整路径匹配，避免误把残留的 crashpad / helper 进程当成 Codex 仍在运行
    execFile("pgrep", ["-f", `^${CODEX_MAIN_EXEC}`], (err) => resolve(!err));
  });
}

async function quitCodexApp() {
  if (!(await isCodexRunning())) return false;
  // 用 bundle id 定位，且只在运行时才发 quit（避免 AppleScript 为了发 quit 先把未运行的 App 拉起来）
  const script = `if application id "${CODEX_BUNDLE_ID}" is running then tell application id "${CODEX_BUNDLE_ID}" to quit`;
  await new Promise((r) => execFile("osascript", ["-e", script], { timeout: 15000 }, () => r()));
  for (let i = 0; i < 50; i++) { // 最多等 15 秒
    if (!(await isCodexRunning())) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  // 旧实例还没退出（例如弹出了“确认退出”）：此时 open 只会激活正在退出的旧窗口，最后 Codex 反而被关掉
  throw new Error("Codex 未能在 15 秒内退出");
}

function openCodexApp() {
  return new Promise((resolve) => {
    execFile("open", ["-b", CODEX_BUNDLE_ID], (err) => {
      resolve(err ? { restarted: false, reason: `重新打开 Codex 失败：${err.message}` } : { restarted: true });
    });
  });
}

async function restartCodexApp() {
  try {
    await quitCodexApp();
  } catch (err) {
    return { restarted: false, reason: `${err.message}，请手动重启 Codex` };
  }
  return openCodexApp();
}

// 自动切号只认刚确认过的额度；旧读数可能早已重置
function isQuotaTrusted(account) {
  const q = account?.quota;
  const reset = [q?.primary, q?.secondary].some((w) => w?.resetAtMs && w.resetAtMs <= Date.now());
  return Boolean(q && !reset && !account.lastQuotaError && Date.now() - q.fetchedAt <= MAX_DECISION_AGE_MS);
}

let switchInProgress = false;
async function switchToAccount(targetId, options) {
  if (switchInProgress) throw new Error("正在切换账号，请稍候");
  switchInProgress = true;
  try {
    return await switchToAccountInner(targetId, options);
  } finally {
    switchInProgress = false;
  }
}

async function switchToAccountInner(targetId, { restart = true, confirm } = {}) {
  const target = state.accounts.find((a) => a.id === targetId);
  if (!target) {
    throw new Error("未找到目标账号");
  }
  if (!target.auth || !target.auth.tokens) {
    throw new Error("目标账号缺少凭证，请重新登录");
  }

  // 先实际查一次额度来验证登录：令牌可能未过期但已被吊销
  await fetchAccountQuota(target);
  saveAccounts(); // 验证失败也要落盘，否则重启后旧读数又会显示成当前额度
  if (target.authInvalid) throw new Error("账号未切换：目标登录已失效，请重新添加此账号");
  if (target.forbidden) throw new Error("账号未切换：目标账号被 OpenAI 拒绝访问（HTTP 403）");
  // 快过期的登录先刷新；刷新不了就不切换，避免用失效登录替换掉能用的
  const payload = decodeJwtPayload(target.auth.tokens.access_token);
  if (payload?.exp && payload.exp - Date.now() / 1000 < 180) {
    try {
      await refreshAccountToken(target);
    } catch (err) {
      throw new Error(`账号未切换：${err.message}`);
    }
  }

  syncActiveFromCodexAuth(); // 用户可能刚退出登录或换了账号，以磁盘为准
  if (confirm && !confirm()) throw new Error("切换条件已变化");
  let wasClosed = false;
  // 先退出再写凭证：运行中的 Codex 可能在退出前把旧账号的令牌写回 auth.json，覆盖这次切换
  if (restart) {
    try {
      wasClosed = await quitCodexApp();
    } catch (err) {
      throw new Error(`${err.message}，账号未切换`);
    }
  }
  try {
    // 额度查询可能正在轮换目标账号的令牌，等它完成，否则写入的是已作废的旧令牌
    while (tokenRefreshes.has(target.id) || quotaFetches.has(target.id)) {
      await (tokenRefreshes.get(target.id) || quotaFetches.get(target.id));
    }
    // 退出后再收录磁盘上的最新令牌，避免丢失旧账号刚刷新的登录
    syncActiveFromCodexAuth();
    // 等待退出期间情况可能已变：目标登录被判失效、规则被关闭或额度已重置
    if (target.authInvalid) throw new Error("目标账号登录已失效，请重新添加");
    if (target.forbidden) throw new Error("目标账号被 OpenAI 拒绝访问（HTTP 403）");
    if (confirm && !confirm()) throw new Error("切换条件已变化");
    if (fs.existsSync(CODEX_AUTH_PATH)) {
      fs.copyFileSync(CODEX_AUTH_PATH, `${CODEX_AUTH_PATH}.aether.bak`);
    }
    writeJsonAtomic(CODEX_AUTH_PATH, target.auth, 0o600);
  } catch (err) {
    if (wasClosed) await openCodexApp();
    throw new Error(`账号未切换：${err.message}`);
  }
  state.activeAccountId = target.id;
  let saveNote = null;
  state.config.autoSwitch.lastSwitchAt = Date.now(); // 手动切换同样开始冷却，避免马上又被自动切回
  try {
    saveAccounts();
    saveConfig();
  } catch (err) {
    saveNote = `账号列表保存失败：${err.message}`; // 凭证已换好，仍要重新打开 Codex
  }

  let restartInfo = { restarted: false };
  if (restart) {
    restartInfo = await openCodexApp();
  }
  // Re-fetch quota asynchronously
  fetchAccountQuota(target).then(() => saveAccounts()).catch(() => {});
  return { switchedTo: target.email, id: target.id, restarted: Boolean(restartInfo.restarted), restartNote: restartInfo.reason || saveNote };
}

// 返回当前规则下可切换的账号，按余量从高到低；不需要切换时为空
function findSwitchCandidates() {
  const rule = state.config.autoSwitch;
  if (!rule || !rule.enabled) return [];

  const active = state.accounts.find((a) => a.id === state.activeAccountId);
  if (!isQuotaTrusted(active)) return [];

  const currentVal = getEffectiveMetricRemaining(active, rule.metric);
  if (currentVal === null || currentVal > Number(rule.thresholdPercent ?? 10)) return [];

  const candidates = state.accounts.filter((a) => {
    if (a.id === active.id) return false;
    if (Array.isArray(rule.candidateIds) && rule.candidateIds.length > 0 && !rule.candidateIds.includes(a.id)) {
      return false;
    }
    // 任一窗口用完的账号切过去也不能用，不能只看规则监控的那个窗口
    if (!isQuotaTrusted(a) || !(getEffectiveMetricRemaining(a, "any") > 0)) return false;
    const rem = getEffectiveMetricRemaining(a, rule.metric);
    return rem !== null && rem > Number(rule.thresholdPercent ?? 10);
  });

  candidates.sort((a, b) => {
    const ra = getEffectiveMetricRemaining(a, rule.metric) ?? -1;
    const rb = getEffectiveMetricRemaining(b, rule.metric) ?? -1;
    return rb - ra;
  });
  return candidates;
}

async function evaluateAutoSwitch() {
  const best = findSwitchCandidates()[0];
  if (!best) return;
  const previousAttemptAt = state.config.autoSwitch.lastAttemptAt || 0;
  const cooledDown = () => {
    const rule = state.config.autoSwitch;
    const cooldownMs = Math.max(1, Number(rule.cooldownMinutes ?? 15)) * 60 * 1000;
    return Date.now() - Math.max(rule.lastSwitchAt || 0, previousAttemptAt) >= cooldownMs;
  };
  if (!cooledDown()) return;

  state.config.autoSwitch.lastAttemptAt = Date.now(); // 失败也要冷却，避免反复要求 Codex 退出；重启后仍有效
  saveConfig();
  try {
    const result = await switchToAccount(best.id, {
      restart: true,
      confirm: () => cooledDown() && findSwitchCandidates().includes(best),
    });
    state.autoSwitchError = result.restartNote;
  } catch (err) {
    state.autoSwitchError = err.message;
  }
}

function startOAuthAddAccount() {
  if (state.oauthLoginInProgress) {
    return { ok: false, message: "已有登录流程在进行中，请在浏览器完成授权" };
  }
  if (!fs.existsSync(CODEX_CLI_PATH)) {
    return { ok: false, message: `未找到 Codex CLI: ${CODEX_CLI_PATH}` };
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-aether-oauth-"));
  state.oauthLoginInProgress = true;
  state.oauthLoginStatus = "正在打开浏览器进行 OpenAI 授权登录…";

  const child = spawn(CODEX_CLI_PATH, ["login"], {
    env: {
      ...process.env,
      CODEX_HOME: tmpHome,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderrBuf = "";
  child.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });
  child.on("error", (err) => {
    // spawn 失败时 Node 只发 error 不一定发 close；未监听 error 会直接让守护进程崩溃
    state.oauthLoginStatus = `无法启动 Codex CLI 登录：${err.message}`;
    state.oauthLoginInProgress = false;
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
  });

  // Safety timeout: 5 minutes
  const timer = setTimeout(() => {
    try {
      child.kill("SIGTERM");
    } catch {}
  }, 5 * 60 * 1000);

  child.on("close", async (code) => {
    clearTimeout(timer);
    try {
      const newAuthPath = path.join(tmpHome, "auth.json");
      if (fs.existsSync(newAuthPath)) {
        const authObj = readJsonSafe(newAuthPath);
        const active = syncActiveFromCodexAuth();
        const isActive = active && extractAuthIdentity(authObj)?.id === active.id;
        const rec = isActive ? null : upsertAccountFromAuth(authObj, { markActive: false });
        if (isActive) {
          // 当前账号始终以 Codex 自己的登录为准，存下来也会被覆盖
          state.oauthLoginStatus = `${active.email} 正在使用中，如需重新登录请在 Codex 里操作`;
        } else if (rec) {
          state.oauthLoginStatus = `已添加 ${rec.email}，正在拉取额度…`;
          await quotaFetches.get(rec.id); // 先让旧登录的查询结束，再用新登录查一次
          await fetchAccountQuota(rec);
          saveAccounts();
          state.oauthLoginStatus = `已成功添加 ${rec.email}`;
        } else {
          state.oauthLoginStatus = "未能解析登录凭证";
        }
      } else {
        state.oauthLoginStatus = code === 0 ? "登录未生成凭证" : `登录已取消或失败 (${stderrBuf.trim().slice(0, 80) || code})`;
      }
    } catch (err) {
      state.oauthLoginStatus = `添加失败: ${err.message}`;
    } finally {
      state.oauthLoginInProgress = false;
      try {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      } catch {}
    }
  });

  return { ok: true, message: "已拉起浏览器登录，请完成授权（不影响当前 Codex 会话）" };
}

function sanitizeAccountForClient(acc) {
  return {
    id: acc.id,
    email: acc.email,
    planType: acc.quota?.planType || acc.planType || null,
    isActive: acc.id === state.activeAccountId,
    quota: acc.quota || null,
    lastQuotaError: acc.lastQuotaError || null,
    stale: Boolean(acc.quota) && (Boolean(acc.lastQuotaError) || Date.now() - acc.quota.fetchedAt > STALE_MS),
    updatedAt: acc.updatedAt || 0,
  };
}

function getClientState() {
  const accounts = state.accounts.map(sanitizeAccountForClient);
  // 同一邮箱可以属于多个工作区，附上工作区标识才分得清
  for (const acc of accounts) {
    const same = state.accounts.filter((a) => a.email === acc.email);
    const { accountId } = state.accounts.find((a) => a.id === acc.id);
    if (same.length > 1 && accountId) acc.label = `${acc.email} · ${accountId.slice(-4)}`;
  }
  // Active account first
  accounts.sort((a, b) => (a.isActive === b.isActive ? a.email.localeCompare(b.email) : a.isActive ? -1 : 1));
  const active = accounts.find((a) => a.isActive) || null;
  return {
    activeAccountId: state.activeAccountId,
    active,
    accounts,
    config: state.config,
    lastPollAt: state.lastPollAt,
    isPolling: state.isPolling,
    oauthLoginInProgress: state.oauthLoginInProgress,
    oauthLoginStatus: state.oauthLoginStatus,
    lastError: state.lastError,
    autoSwitchError: state.autoSwitchError,
  };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) reject(new Error("Payload too large"));
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

// 本守护进程只服务本机面板（同源 WebView）与 HUD。拒绝其他网站跨域读取账号/额度或触发切号、删号：
// - Host 必须是 127.0.0.1 / localhost（防 DNS 重绑定）
// - 若带 Origin，必须是本服务自身
// - 写操作必须带自定义头 X-Codex-Aether（浏览器跨域无法在不预检的情况下携带，而我们不再返回任何 CORS 许可）
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
function rejectForeign(req) {
  const host = String(req.headers.host || "").toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return "forbidden host";
  const origin = req.headers.origin;
  if (origin && origin !== "null" && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) return "forbidden origin";
  if (origin === "null") return "forbidden origin";
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-codex-aether"] !== "1") return "missing X-Codex-Aether header";
  return null;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function serveStatic(res, relPath) {
  const clean = relPath === "/" ? "/index.html" : relPath.split("?")[0];
  const full = path.resolve(UI_DIR, "." + clean);
  if (!full.startsWith(UI_DIR + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const ext = path.extname(full);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(full).pipe(res);
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    // 不授予任何跨域许可：预检失败，跨站页面的写请求不会被浏览器发出
    res.writeHead(403);
    return res.end();
  }
  const foreign = rejectForeign(req);
  if (foreign) {
    return sendJson(res, 403, { ok: false, error: foreign });
  }

  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = urlObj.pathname;

  try {
    if (req.method === "GET" && p === "/api/state") {
      syncActiveFromCodexAuth();
      return sendJson(res, 200, getClientState());
    }
    if (req.method === "POST" && p === "/api/refresh") {
      const body = await readRequestBody(req);
      if (body.accountId) {
        const acc = state.accounts.find((a) => a.id === body.accountId);
        if (!acc) return sendJson(res, 404, { ok: false, error: "账号不存在" });
        await fetchAccountQuota(acc);
        saveAccounts();
        return sendJson(res, 200, {
          ok: !acc.lastQuotaError,
          message: acc.lastQuotaError ? `更新失败：${acc.lastQuotaError}` : "额度已更新",
          state: getClientState(),
        });
      }
      const { passed, failed } = await pollAllQuotas();
      return sendJson(res, 200, {
        ok: failed === 0,
        message: failed ? `${passed} 个账号已更新，${failed} 个失败` : `${passed} 个账号已更新`,
        state: getClientState(),
      });
    }
    if (req.method === "POST" && p === "/api/accounts/capture") {
      const rec = syncActiveFromCodexAuth();
      if (!rec) {
        return sendJson(res, 400, { ok: false, error: "当前 ~/.codex/auth.json 未检测到有效登录" });
      }
      await fetchAccountQuota(rec);
      saveAccounts();
      return sendJson(res, 200, { ok: true, email: rec.email, state: getClientState() });
    }
    if (req.method === "POST" && p === "/api/accounts/add-oauth") {
      const result = startOAuthAddAccount();
      return sendJson(res, result.ok ? 200 : 400, { ...result, state: getClientState() });
    }
    if (req.method === "POST" && p === "/api/accounts/switch") {
      const body = await readRequestBody(req);
      const result = await switchToAccount(body.accountId, { restart: body.restart !== false });
      return sendJson(res, 200, { ok: true, ...result, state: getClientState() });
    }
    if (req.method === "POST" && p === "/api/accounts/delete") {
      const body = await readRequestBody(req);
      const idx = state.accounts.findIndex((a) => a.id === body.accountId);
      if (idx === -1) return sendJson(res, 404, { ok: false, error: "账号不存在" });
      if (switchInProgress) return sendJson(res, 409, { ok: false, error: "正在切换账号，请稍候" });
      if (state.accounts[idx].id === state.activeAccountId) {
        return sendJson(res, 400, { ok: false, error: "正在使用的账号无法移除（会立刻从 Codex 登录状态重新同步回来），请先切换到其他账号" });
      }
      state.accounts.splice(idx, 1);
      const rule = state.config.autoSwitch;
      if (rule.candidateIds?.includes(body.accountId)) {
        rule.candidateIds = rule.candidateIds.filter((id) => id !== body.accountId);
        // 空列表代表“全部账号”；移除唯一候选时关闭规则，不能把用户排除过的账号放进来
        if (!rule.candidateIds.length) rule.enabled = false;
      }
      saveAccounts();
      saveConfig();
      return sendJson(res, 200, { ok: true, state: getClientState() });
    }
    if (req.method === "POST" && p === "/api/rules") {
      const body = await readRequestBody(req);
      const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
      const knownIds = new Set(state.accounts.map((a) => a.id));
      state.config.autoSwitch = {
        ...state.config.autoSwitch,
        enabled: Boolean(body.enabled),
        thresholdPercent: Math.max(0, Math.min(95, num(body.thresholdPercent, 10))),
        metric: ["primary", "secondary", "any"].includes(body.metric) ? body.metric : "any",
        cooldownMinutes: Math.max(1, Math.min(1440, Math.round(num(body.cooldownMinutes, 15)))),
        candidateIds: Array.isArray(body.candidateIds) ? body.candidateIds.filter((id) => typeof id === "string" && knownIds.has(id)) : [],
      };
      saveConfig();
      state.autoSwitchError = null;
      return sendJson(res, 200, { ok: true, state: getClientState() });
    }
    if (req.method === "POST" && p === "/api/restart-codex") {
      const info = await restartCodexApp();
      return sendJson(res, 200, { ok: true, ...info });
    }
    if (req.method === "GET") {
      return serveStatic(res, p);
    }
    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || String(err) });
  }
});

// Watch ~/.codex/auth.json for external login/switch changes
function watchCodexAuth() {
  try {
    let debounce = null;
    fs.watch(CODEX_HOME, (_event, filename) => {
      if (filename === "auth.json") {
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          try {
            const rec = syncActiveFromCodexAuth();
            if (rec) fetchAccountQuota(rec).then(() => saveAccounts()).catch(() => {});
          } catch (err) {
            state.lastError = err.message; // 定时器里未捕获的异常会让守护进程退出
          }
        }, 600);
      }
    });
  } catch {
    // fallback polling still catches it
  }
}

if (require.main === module) {
  // 退出前等切号写完凭证并重新打开 Codex，也等已换发的令牌落盘
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, async () => {
      server.close();
      while (switchInProgress || tokenRefreshes.size) await new Promise((r) => setTimeout(r, 100));
      process.exit(0);
    });
  }
  loadStore();
  syncActiveFromCodexAuth();
  watchCodexAuth();

  server.listen(PORT, HOST, () => {
    console.log(`[CodexAether] Daemon listening on http://${HOST}:${PORT}`);
    pollAllQuotas();
    setInterval(() => {
      pollAllQuotas();
    }, Math.max(30, Number(state.config.pollIntervalSec || 120)) * 1000);
  });
}

module.exports = { state, loadStore, syncActiveFromCodexAuth, switchToAccount, parseUsagePayload, fetchAccountQuota, evaluateAutoSwitch, getClientState };
