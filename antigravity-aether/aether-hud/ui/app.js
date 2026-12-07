(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let currentState = null;
  let toastTimer = null;
  let draftCandidates = new Set();
  let ruleDraftDirty = false;
  let writeInFlight = false;
  let stateInFlight = false;
  let pendingDeleteId = null;
  let pendingDeleteTimer = null;

  /* ------------------------------------------------------------------
   * 额度色带：0% 红 (4°) → 50% 琥珀 (42°) → 100% 绿 (146°)
   * 饱和度 / 明度交给 CSS 变量，浅深色各自调到不刺眼。
   * ------------------------------------------------------------------ */
  function quotaHue(pct) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return p <= 50 ? 4 + (p / 50) * 38 : 42 + ((p - 50) / 50) * 104;
  }
  function quotaColor(pct) {
    if (pct === null || pct === undefined || Number.isNaN(Number(pct))) return "";
    // 与 Antigravity Aether specColor 同一曲线：低段更饱和更亮，避免琥珀发灰发棕
    const c = Math.max(0, Math.min(100, Number(pct))) / 100;
    const sat = c <= 0.5 ? 76 : 76 - ((c - 0.5) / 0.5) * 14;
    const light = c <= 0.5 ? 49 : 49 - ((c - 0.5) / 0.5) * 8;
    return `hsl(${quotaHue(pct).toFixed(1)} ${sat.toFixed(0)}% calc(${light.toFixed(0)}% + var(--q-lift)))`;
  }

  let gradSeq = 0;
  function ring(pct, size, stroke, fontSize) {
    const has = pct !== null && pct !== undefined && !Number.isNaN(Number(pct));
    const p = has ? Math.max(0, Math.min(100, Number(pct))) : 0;
    const r = (size - stroke) / 2;
    const c = 2 * Math.PI * r;
    const off = c * (1 - p / 100);
    const half = size / 2;
    const label = has ? `${Math.round(p)}<small>%</small>` : "—";
    // 三位数（100%）在小环里收一点字号，避免顶到描边
    if (has && Math.round(p) >= 100 && size < 60) fontSize *= 0.86;
    const color = quotaColor(pct);
    // 与 Antigravity Aether 相同：弧线从（余量 − 30%）的颜色渐变到余量本身的颜色
    const gid = `rg-${++gradSeq}`;
    const from = has ? quotaColor(Math.max(0, p - 30)) : "";
    return `
      <div class="ring${has ? "" : " empty"}" style="width:${size}px;height:${size}px;${color ? `--q:${color}` : ""}">
        <svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">
          ${has ? `<defs><linearGradient id="${gid}" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" style="stop-color:${from}" /><stop offset="100%" style="stop-color:${color}" />
          </linearGradient></defs>` : ""}
          <circle class="ring-track" cx="${half}" cy="${half}" r="${r}" stroke-width="${stroke}" />
          ${has && p > 0 ? `<circle class="ring-arc" cx="${half}" cy="${half}" r="${r}" stroke-width="${stroke}" style="stroke:url(#${gid})"
            stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"
            transform="rotate(-90 ${half} ${half})" />` : ""}
        </svg>
        <span class="ring-label" style="font-size:${fontSize}px">${label}</span>
      </div>`;
  }

  /* ------------------------------ 时间格式 ------------------------------ */

  const pad = (n) => String(n).padStart(2, "0");

  function dayDiff(ts) {
    const a = new Date(ts); a.setHours(0, 0, 0, 0);
    const b = new Date(); b.setHours(0, 0, 0, 0);
    return Math.round((a - b) / 86400000);
  }

  function formatClock(ts, compact) {
    if (!ts) return "—";
    const d = new Date(ts);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const diff = dayDiff(ts);
    if (diff === 0) return `今天 ${hm}`;
    if (diff === 1) return `明天 ${hm}`;
    return compact ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }

  function formatDuration(sec, spaced = true) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = spaced ? " " : "";
    if (d > 0) return `${d}${s}天${h ? `${s}${h}${s}时` : ""}`;
    if (h > 0) return `${h}${s}时${s}${m}${s}分`;
    return `${Math.max(1, m)}${s}分钟`;
  }

  const secsUntil = (ts) => (ts ? Math.max(0, (ts - Date.now()) / 1000) : 0);

  /* 按“已用 / 已过时间”线性外推，判断能否撑到重置。 */
  function pace(win) {
    if (!win || !win.limitWindowSeconds || !win.resetAtMs) return null;
    const left = secsUntil(win.resetAtMs);
    const elapsed = win.limitWindowSeconds - left;
    if (win.remainingPercent <= 0) return { text: "已用完，等待重置", warn: true };
    if (elapsed < win.limitWindowSeconds * 0.04 || win.usedPercent < 1) return { text: "本窗口刚开始计时", warn: false };
    const rate = win.usedPercent / elapsed; // % / 秒
    const exhaustIn = win.remainingPercent / rate;
    if (exhaustIn >= left) return { text: "按当前节奏，可撑到重置", warn: false };
    return { text: `按当前节奏，约 ${formatDuration(exhaustIn, false)}后用完`, warn: true };
  }

  function statusOf(rem) {
    if (rem <= 15) return "告急";
    if (rem <= 45) return "偏低";
    return "充足";
  }

  /* ------------------------------ 工具 ------------------------------ */

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const ICON = {
    refresh: `<svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5"/><path d="M20 3.5v5h-5"/></svg>`,
    trash: `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>`,
  };

  function showToast(msg, isError = false) {
    const el = $("toast");
    el.textContent = msg;
    el.className = `toast${isError ? " error" : ""}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  function notifyHostHeight() {
    requestAnimationFrame(() => {
      const h = Math.ceil($("app").getBoundingClientRect().height);
      window.webkit?.messageHandlers?.resizePanel?.postMessage(h);
    });
  }


  function renderWindow(id, win, redrawRing = true) {
    const root = $(id);
    const q = (name) => root.querySelector(`[data-${name}]`);
    if (redrawRing) q("ring").innerHTML = ring(win?.remainingPercent, 84, 7, 22);
    q("status").textContent = win ? statusOf(win.remainingPercent) : "";
    if (!win) {
      q("reset").textContent = "暂无数据";
      q("detail").textContent = "同步账号后显示";
      q("pace").textContent = "";
      return;
    }
    const used = `已用 ${Math.round(win.usedPercent)}%`;
    if (win.resetAtMs && win.resetAtMs <= Date.now()) {
      q("reset").innerHTML = "已重置<small>，等待下次刷新</small>";
      q("detail").textContent = `上次读数 · ${used}`;
      q("pace").textContent = "";
      return;
    }
    q("reset").innerHTML = win.resetAtMs
      ? `${formatDuration(secsUntil(win.resetAtMs))}<small>后重置</small>` : "重置时间未知";
    q("detail").textContent = win.resetAtMs ? `${used} · ${formatClock(win.resetAtMs, false)}` : used;
    const prediction = pace(win);
    q("pace").textContent = prediction?.text || "";
    q("pace").className = `window-pace${prediction?.warn ? " warn" : ""}`;
  }

  function renderActiveQuota(quota, redrawRing = true) {
    const single = quota?.single;
    if (redrawRing) {
      $("active-windows").classList.toggle("single", Boolean(single));
      $("win-primary-name").textContent = single ? "配额" : "5 小时窗口";
    }
    renderWindow("win-primary", single || quota?.primary, redrawRing);
    if (!single) renderWindow("win-secondary", quota?.secondary, redrawRing);
  }

  function renderHeader({ active, lastSyncAtMs }) {
    $("active-account").textContent = active?.email || "未检测到登录账号";
    $("active-plan").textContent = active?.planType || "";
    $("active-plan").classList.toggle("hidden", !active?.planType);
    $("sync-time").textContent = lastSyncAtMs ? `${formatClock(lastSyncAtMs, true)} 更新` : "尚未同步";
  }

  function metricCell(name, win) {
    const reset = win?.resetAtMs && win.resetAtMs <= Date.now() ? "已重置" : formatClock(win?.resetAtMs, true);
    return `
      <div class="metric">
        ${ring(win?.remainingPercent, 36, 3.5, 11)}
        <div class="metric-text">
          <div class="metric-name">${name}</div>
          <div class="metric-reset">${reset}</div>
        </div>
      </div>`;
  }

  function renderAccounts(state) {
    const el = $("accounts-list");
    if (!state.accounts.length) {
      el.innerHTML = '<div class="empty">同步当前登录的账号，或通过 Google 授权添加账号。</div>';
      return;
    }
    el.innerHTML = state.accounts.map(acc => {
      const id = escapeHtml(acc.id);
      const email = escapeHtml(acc.email);
      const plan = acc.planType ? `<span class="plan-tag">${escapeHtml(acc.planType)}</span>` : "";
      const statuses = [
        acc.isActive && '<span class="in-use">使用中</span>',
        acc.quotaStatus && `<span class="err">${escapeHtml(acc.quotaStatus)}</span>`
      ].filter(Boolean).join("");
      const extra = acc.quota.extraPools.flatMap(pool => {
        const name = pool.key === "shared_gemini_argon" ? "Argon" : "Carbon";
        return Object.entries(pool.windows).map(([key, win]) => metricCell(`${name} · ${key === "quota" ? "配额" : key}`, win));
      });
      const main = acc.quota.single
        ? metricCell("配额", acc.quota.single)
        : metricCell("5 小时", acc.quota.primary) + metricCell("7 天", acc.quota.secondary);
      const controls = [];
      if (acc.canRefresh) {
        controls.push(`<button class="icon-btn" data-action="refresh" data-id="${id}" title="刷新此账号额度" aria-label="刷新此账号额度">${ICON.refresh}</button>`);
      }
      if (!acc.isActive && acc.canSwitch) {
        const disabled = state.autoSwitchStatus.restartPending ? " disabled" : "";
        controls.push(`<button class="btn small ghost" data-action="switch" data-id="${id}" title="切换到此账号并重启 Antigravity"${disabled}>切换</button>`);
      }
      if (!acc.isActive) {
        controls.push(pendingDeleteId === acc.id
          ? `<button class="btn small confirm-danger" data-action="remove" data-id="${id}">确认移除</button>`
          : `<button class="icon-btn danger" data-action="remove" data-id="${id}" title="移出列表" aria-label="移出列表">${ICON.trash}</button>`);
      }
      return `
        <div class="account${acc.isActive ? " active" : ""}${acc.quota.single ? " single" : ""}">
          <div class="account-id">
            <div class="avatar" aria-hidden="true">${escapeHtml(acc.email.charAt(0).toUpperCase())}</div>
            <div class="account-text">
              <div class="account-email" title="${email}">${email}</div>
              <div class="account-meta">${plan}${statuses}</div>
            </div>
          </div>
          ${main}
          <div class="account-actions">${controls.join("")}</div>
          ${extra.length ? `<div class="account-extra">${extra.join("")}</div>` : ""}
        </div>`;
    }).join("");
  }

  const ruleInputs = ["rule-enabled", "rule-window", "rule-metric", "rule-threshold", "rule-cooldown"];
  const ruleStatuses = {
    watching: "监控中",
    cooldown: "切号冷却中",
    pending_debounce: "等待阈值持续满足",
    waiting_idle: "等待 Antigravity 空闲",
    switching: "正在切换账号",
    restarting: "正在验证重启",
    blocked_untrusted_quota: "等待可确认的额度快照",
    blocked_missing_pool: "当前账号缺少该窗口",
    blocked_missing_account: "等待检测当前账号",
    no_candidates: "请选择其他候选账号",
    all_candidates_exhausted: "候选账号额度不足",
    error: "上次自动切换失败"
  };

  function readRuleInputs() {
    return {
      enabled: $("rule-enabled").checked,
      windowKey: $("rule-window").value,
      metricMode: $("rule-metric").value,
      thresholdPct: $("rule-threshold").valueAsNumber,
      cooldownSec: $("rule-cooldown").valueAsNumber,
      candidates: [...draftCandidates]
    };
  }

  function hydrateRules({ autoSwitch: rule }) {
    $("rule-enabled").checked = rule.enabled;
    $("rule-window").value = rule.windowKey === "7d" ? "7d" : "5h";
    $("rule-metric").value = rule.metricMode;
    $("rule-threshold").value = rule.thresholdPct;
    $("rule-cooldown").value = rule.cooldownSec;
    draftCandidates = new Set(rule.candidates);
  }

  function renderRules(state) {
    const { autoSwitch: rule, autoSwitchStatus: status } = state;
    const enabled = $("rule-enabled").checked;
    const available = state.accounts.filter(account => account.canRefresh);
    const candidatesValid = [...draftCandidates].every(email => available.some(account => account.email === email));
    const valid = candidatesValid && (!enabled || draftCandidates.size > 0) &&
      $("rule-threshold").value !== "" && $("rule-threshold").checkValidity() &&
      $("rule-cooldown").value !== "" && $("rule-cooldown").checkValidity();

    document.querySelector(".rules").classList.toggle("off", !enabled);
    $("btn-save-rules").disabled = writeInFlight || !valid || (!ruleDraftDirty && !status.needsGeminiRule);
    $("btn-save-rules").className = ruleDraftDirty || status.needsGeminiRule ? "btn primary" : "btn ghost";
    let label = status.restartPending ? "正在验证重启" : rule.enabled ? (ruleStatuses[status.state] || "监控中") : "未开启";
    if (status.needsGeminiRule) label = "请保存 Gemini 窗口以更新旧规则";
    if (ruleDraftDirty) label = candidatesValid ? "有未保存的修改" : "候选账号已变化，请重新选择";
    $("rule-status").textContent = label;

    const selected = new Set(draftCandidates);
    // 保留已消失的候选项供用户移除，避免保存时静默改掉草稿。
    const emails = new Set([...available.map(account => account.email), ...selected]);
    $("candidate-chips").innerHTML = emails.size
      ? [...emails].map(email => {
          const checked = selected.has(email);
          const escaped = escapeHtml(email);
          return `<button type="button" class="chip${checked ? " selected" : ""}" aria-pressed="${checked}"
            data-cand="${escaped}" title="${escaped}">${escaped}</button>`;
        }).join("")
      : '<span class="muted">添加账号后可选择</span>';
  }

  function render(state) {
    const oauthJustFinished = currentState?.oauth.inProgress && !state.oauth.inProgress;
    currentState = state;
    renderHeader(state);
    renderActiveQuota(state.active?.quota);
    renderAccounts(state);
    if (!ruleDraftDirty) hydrateRules(state);
    renderRules(state);
    $("oauth-banner").classList.toggle("hidden", !state.oauth.inProgress);
    $("oauth-banner-text").textContent = state.oauth.message || "";
    $("btn-add-oauth").disabled = state.oauth.inProgress;
    if (oauthJustFinished) showToast(state.oauth.message);
    notifyHostHeight();
  }

  async function api(path, body) {
    const options = body === undefined ? {} : {
      method: "POST",
      headers: { "X-Aether": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body)
    };
    const response = await fetch(path, options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || result.message || `HTTP ${response.status}`);
    return result;
  }

  let stateTimer;
  function scheduleState() {
    clearTimeout(stateTimer);
    stateTimer = setTimeout(loadState, currentState?.oauth.inProgress ? 1800 : 15000);
  }

  async function loadState() {
    if (stateInFlight || writeInFlight) return;
    const oldState = currentState;
    stateInFlight = true;
    try {
      const state = await api("/api/state");
      if (!writeInFlight && currentState === oldState) render(state);
    } catch {
      if (!currentState) $("active-account").textContent = "本地服务未响应";
    } finally {
      stateInFlight = false;
      scheduleState();
    }
  }

  async function write(path, body, { button, fallback, saveRule } = {}) {
    if (writeInFlight) return;
    writeInFlight = true;
    if (button) button.disabled = true;
    if (saveRule) {
      ruleInputs.forEach(id => { $(id).disabled = true; });
      $("candidate-chips").inert = true;
    }
    try {
      const result = await api(path, body);
      if (saveRule) ruleDraftDirty = false;
      render(result.state);
      showToast(result.message || fallback);
    } catch (error) {
      showToast(error.message, true);
    } finally {
      writeInFlight = false;
      if (button?.isConnected) button.disabled = false;
      if (saveRule) {
        ruleInputs.forEach(id => { $(id).disabled = false; });
        $("candidate-chips").inert = false;
      }
      if (currentState) {
        $("btn-add-oauth").disabled = currentState.oauth.inProgress;
        renderRules(currentState);
      }
      scheduleState();
    }
  }

  $("btn-refresh-all").addEventListener("click", event => {
    write("/api/refresh", {}, { button: event.currentTarget });
  });
  $("btn-close-panel").addEventListener("click", () => {
    window.webkit?.messageHandlers?.closePanel?.postMessage(true);
  });
  $("btn-capture").addEventListener("click", event => {
    write("/api/accounts/import-current", {}, { button: event.currentTarget, fallback: "已同步当前账号" });
  });
  $("btn-add-oauth").addEventListener("click", event => {
    write("/api/accounts/add-oauth", {}, { button: event.currentTarget, fallback: "请在浏览器完成 Google 登录" });
  });

  $("accounts-list").addEventListener("click", event => {
    const button = event.target.closest("button[data-action]");
    if (!button || writeInFlight) return;
    const { action, id } = button.dataset;
    if (action === "refresh") {
      write("/api/refresh", { accountId: id }, { button });
    } else if (action === "switch") {
      write("/api/accounts/switch", { accountId: id }, { button, fallback: "正在重启 Antigravity" });
    } else if (pendingDeleteId === id) {
      pendingDeleteId = null;
      clearTimeout(pendingDeleteTimer);
      renderAccounts(currentState);
      write("/api/accounts/remove", { accountId: id }, { fallback: "已移出账号列表" });
    } else {
      pendingDeleteId = id;
      clearTimeout(pendingDeleteTimer);
      pendingDeleteTimer = setTimeout(() => {
        pendingDeleteId = null;
        renderAccounts(currentState);
      }, 4000);
      renderAccounts(currentState);
      $("accounts-list").querySelector(".confirm-danger")?.focus();
    }
  });

  ruleInputs.forEach(id => $(id).addEventListener("input", () => {
    if (!currentState) return;
    ruleDraftDirty = true;
    renderRules(currentState);
  }));
  $("candidate-chips").addEventListener("click", event => {
    const chip = event.target.closest("button[data-cand]");
    if (!chip || !currentState) return;
    const email = chip.dataset.cand;
    if (draftCandidates.has(email)) {
      if (draftCandidates.size === 1 && currentState.accounts.some(account => account.email === email && account.canRefresh)) {
        showToast("至少保留一个候选账号", true);
        return;
      }
      draftCandidates.delete(email);
    } else {
      draftCandidates.add(email);
    }
    ruleDraftDirty = true;
    renderRules(currentState);
    [...$("candidate-chips").children].find(item => item.dataset.cand === email)?.focus();
  });
  $("btn-save-rules").addEventListener("click", event => {
    write("/api/rules", readRuleInputs(), { button: event.currentTarget, saveRule: true, fallback: "已保存自动切号规则" });
  });

  window.__aetherReload = loadState;
  new ResizeObserver(notifyHostHeight).observe($("app"));
  loadState();
  setInterval(() => {
    if (!currentState) return;
    renderActiveQuota(currentState.active?.quota, false);
  }, 1000);
})();
