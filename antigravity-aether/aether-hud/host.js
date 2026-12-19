'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { discoverLiveDaemonHubs } = require('../local-api');
const { normalizeEmail, requestGetUserStatusDirect, requestLanguageServerDirect } = require('../meter-accounts');
const { buildModelQuotaSnapshot } = require('../meter-core');

const run = promisify(execFile);
const APP_PATH = '/Applications/Antigravity.app';
const APP_EXECUTABLE = APP_PATH + '/Contents/MacOS/Antigravity';

// 与已安装的 Antigravity 使用同一版本标识；应用更新后自动跟随。
function quotaUserAgent() {
  let version = '2.42.0';
  try {
    version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', APP_PATH + '/Contents/Info.plist'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || version;
  } catch { }
  return `antigravity/hub/${version} ${process.platform}/${process.arch === 'x64' ? 'amd64' : process.arch}`;
}

async function readProcesses() {
  const { stdout } = await run('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm='], {
    timeout: 3000,
    maxBuffer: 4 * 1024 * 1024
  });
  const processes = new Map();
  const apps = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, pid, parent, executable] = match;
    processes.set(Number(pid), Number(parent));
    if (executable === APP_EXECUTABLE) apps.push(Number(pid));
  }
  if (apps.length > 1) throw new Error('检测到多个 Antigravity 进程，无法安全切换');
  return { clientProcessId: apps[0] ?? null, processes };
}

function getAppHubs({ clientProcessId, processes }) {
  if (clientProcessId === null) return [];
  return discoverLiveDaemonHubs().filter(({ pid }) => {
    let parent = pid;
    while (parent > 1 && parent !== clientProcessId) {
      parent = processes.get(parent);
    }
    return parent === clientProcessId;
  });
}

async function getClientProcessId() {
  return (await readProcesses()).clientProcessId;
}

async function getHostUserStatus() {
  const host = await readProcesses();
  let answered = false;
  for (const hub of getAppHubs(host)) {
    try {
      const status = await requestGetUserStatusDirect(hub.origin, hub.csrfToken);
      if (status.email) return { ...status, clientProcessId: host.clientProcessId };
      answered = true;
    } catch { }
  }
  return answered ? { email: '', loggedOut: true, clientProcessId: host.clientProcessId } : null;
}

async function getHostQuotaSnapshot(email, nowMs) {
  const host = await readProcesses();
  for (const { origin, csrfToken } of getAppHubs(host)) {
    try {
      const status = await requestGetUserStatusDirect(origin, csrfToken);
      if (normalizeEmail(status.email) !== email) continue;
      // GetUserStatus identifies the account. RetrieveUserQuotaSummary supplies the timed buckets.
      const quotaSummaryRes = await requestLanguageServerDirect(origin, csrfToken, 'RetrieveUserQuotaSummary');
      const confirmed = await requestGetUserStatusDirect(origin, csrfToken);
      if (normalizeEmail(confirmed.email) !== email) continue;
      return {
        email: normalizeEmail(confirmed.email),
        snapshot: buildModelQuotaSnapshot({
          userStatusRes: confirmed,
          quotaSummaryRes,
          fetchMeta: { fetchedAtMs: nowMs },
          nowMs
        }),
        fetchedAtMs: nowMs
      };
    } catch { }
  }
  return null;
}

async function checkHostBusy() {
  try {
    const host = await readProcesses();
    if (host.clientProcessId === null) return { isGenerating: false };
    const hubs = getAppHubs(host);
    if (hubs.length === 0) return { isGenerating: true };
    const states = await Promise.all(hubs.map(({ origin, csrfToken }) =>
      requestLanguageServerDirect(origin, csrfToken, 'GetAllCascadeTrajectories')
    ));
    return {
      isGenerating: states.some(state =>
        Object.values(state.trajectorySummaries ?? {}).some(item => item?.status !== 'CASCADE_RUN_STATUS_IDLE')
      )
    };
  } catch {
    // 运行中的客户端无法确认空闲时，沿用账号管理器的忙碌保护。
    return { isGenerating: true };
  }
}

async function restartClient(previousPid) {
  try {
    const host = await readProcesses();
    if (host.clientProcessId !== previousPid) throw new Error('切换期间 Antigravity 进程已变化');
    if (previousPid !== null) {
      const hubPids = getAppHubs(host).map(hub => hub.pid).filter(pid => pid !== previousPid);
      const quit = [
        'ObjC.import("AppKit");',
        `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${previousPid});`,
        'if (ObjC.unwrap(app.bundleIdentifier) !== "com.google.antigravity" || !app.terminate) {',
        '  throw Error("Antigravity did not accept the quit request");',
        '}'
      ].join('\n');
      await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', quit], { timeout: 5000 });
      const deadline = Date.now() + 12000;
      for (;;) {
        const running = await readProcesses();
        if (running.clientProcessId === null && hubPids.every(pid => !running.processes.has(pid))) break;
        if (Date.now() >= deadline) throw new Error('Antigravity 或其语言服务未及时退出');
        await delay(300);
      }
    }

    // Launch Services 使用默认启动方式，并复用可能已由用户重新打开的实例。
    await run('/usr/bin/open', ['-a', APP_PATH], { timeout: 5000 });
    return { ok: true, supported: true };
  } catch {
    return { ok: false, supported: true, error: '无法完成 Antigravity 重启，账号管理器将恢复原凭据' };
  }
}

function openOAuthBrowser(url) {
  return run('/usr/bin/open', [url], { timeout: 5000 });
}

module.exports = { quotaUserAgent, getClientProcessId, getHostUserStatus, getHostQuotaSnapshot, checkHostBusy, restartClient, openOAuthBrowser };
