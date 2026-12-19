(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  let currentState = null;
  let offline = false;
  let shownResets = 0;
  let toastTimer = null;
  let oauthPollTimer = null;
  let selectedCandidateIds = new Set();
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

  /* ------------------------------ 渲染 ------------------------------ */

  // 重置时间已过而新读数未到时，旧百分比已经失效，不再画出来。
  const hasReset = (win) => Boolean(win?.resetAtMs && win.resetAtMs <= Date.now());
  const currentPct = (win) => (hasReset(win) ? null : win?.remainingPercent);

  // 读数过期的窗口数量；变化时整页重画，圆环不会停在已失效的百分比上
  const countReset = (state) => (state.accounts || [])
    .flatMap((acc) => [acc.quota?.primary, acc.quota?.secondary]).filter(hasReset).length;

  function renderWindow(id, win, stale) {
    const root = $(id);
    const q = (sel) => root.querySelector(sel);
    const ringEl = q("[data-ring]");
    const statusEl = q("[data-status]");
    const resetEl = q("[data-reset]");
    const detailEl = q("[data-detail]");
    const paceEl = q("[data-pace]");

    if (!win) {
      ringEl.innerHTML = ring(null, 84, 7, 22);
      statusEl.textContent = "";
      resetEl.textContent = "暂无数据";
      detailEl.textContent = "登录或同步账号后显示";
      paceEl.textContent = "";
      return;
    }

    const rem = win.remainingPercent;
    ringEl.innerHTML = ring(currentPct(win), 84, 7, 22);
    statusEl.textContent = hasReset(win) ? "" : stale ? "上次读数" : statusOf(rem);
    statusEl.style.setProperty("--q", quotaColor(rem));
    if (hasReset(win)) {
      resetEl.innerHTML = `已重置<small>等待获取新额度</small>`;
      detailEl.textContent = `上次读数：已用 ${Math.round(win.usedPercent)}%`;
      paceEl.textContent = "";
      paceEl.className = "window-pace";
      return;
    }
    resetEl.innerHTML = win.resetAtMs ? `${escapeHtml(formatDuration(secsUntil(win.resetAtMs)))}<small>后重置</small>` : "重置时间未知";
    detailEl.textContent = `已用 ${Math.round(win.usedPercent)}%${win.resetAtMs ? ` · ${formatClock(win.resetAtMs, false)}` : ""}`;
    const pc = stale ? null : pace(win);
    paceEl.textContent = pc ? pc.text : "";
    paceEl.className = `window-pace${pc && pc.warn ? " warn" : ""}`;
  }

  function renderHeader(state) {
    const active = state.active;
    $("active-account").textContent = active ? active.label || active.email : "未检测到登录账号";
    const plan = $("active-plan");
    if (active) {
      plan.textContent = (active.planType || "plus").toUpperCase();
      plan.classList.remove("hidden");
    } else {
      plan.classList.add("hidden");
    }

    const p = currentPct(active?.quota?.primary);
    const s = currentPct(active?.quota?.secondary);
    const vals = [p, s].filter((v) => typeof v === "number");
    const mark = document.querySelector(".brand-mark");
    if (vals.length) mark.style.setProperty("--brand-dot", quotaColor(Math.min(...vals)));
    else mark.style.removeProperty("--brand-dot");

    const fetchedAt = active?.quota?.fetchedAt;
    $("sync-time").textContent = fetchedAt ? `${formatClock(fetchedAt, true)} 更新${active.stale ? "，未能更新" : ""}` : "尚未同步";
  }

  function metricCell(name, win) {
    return `
      <div class="metric">
        ${ring(currentPct(win), 36, 3.5, 11)}
        <div class="metric-text">
          <div class="metric-name">${name}</div>
          <div class="metric-reset">${escapeHtml(win ? (hasReset(win) ? "待刷新" : formatClock(win.resetAtMs, true)) : "—")}</div>
        </div>
      </div>`;
  }

  function renderAccounts(state) {
    const list = state.accounts || [];
    $("accounts-count").textContent = String(list.length);
    const el = $("accounts-list");

    if (!list.length) {
      el.innerHTML = `<div class="empty">还没有保存的账号。点「同步当前」收录 Codex 正在用的账号，或「添加账号」登录新的。</div>`;
      return;
    }

    el.innerHTML = list
      .map((acc) => {
        const id = escapeHtml(acc.id);
        const initial = escapeHtml((acc.email || "C").trim().charAt(0).toUpperCase());
        const plan = escapeHtml((acc.planType || "plus").toUpperCase());
        const confirming = pendingDeleteId === acc.id;
        const meta = acc.lastQuotaError
          ? `<span class="err" title="${escapeHtml(acc.lastQuotaError)}">${escapeHtml(acc.lastQuotaError)}</span>`
          : acc.isActive
            ? `<span class="in-use">使用中</span>`
            : acc.stale || offline ? `<span class="err">未更新</span>` : "";
        return `
          <div class="account${acc.isActive ? " active" : ""}${acc.stale || offline ? " stale" : ""}" data-id="${id}">
            <div class="account-id">
              <div class="avatar">${initial}</div>
              <div class="account-text">
                <div class="account-email" title="${escapeHtml(acc.label || acc.email)}">${escapeHtml(acc.label || acc.email)}</div>
                <div class="account-meta"><span class="plan-tag">${plan}</span>${meta}</div>
              </div>
            </div>
            ${metricCell("5 小时", acc.quota?.primary)}
            ${metricCell("7 天", acc.quota?.secondary)}
            <div class="account-actions">
              <button class="icon-btn" data-action="refresh" data-id="${id}" title="刷新此账号额度" aria-label="刷新">${ICON.refresh}</button>
              ${
                confirming
                  ? `<button class="btn small confirm-danger" data-action="delete" data-id="${id}" title="再点一次移出列表（不会登出账号）">移除？</button>`
                  : acc.isActive
                    ? "" /* 正在使用的账号不能移除：它会立刻从 Codex 登录状态重新同步回来 */
                    : `<button class="btn small ghost" data-action="switch" data-id="${id}" title="切换到此账号并重启 Codex">切换</button>
                       <button class="icon-btn danger" data-action="delete" data-id="${id}" title="移出列表" aria-label="移出列表">${ICON.trash}</button>`
              }
            </div>
          </div>`;
      })
      .join("");
  }

  /* ------------------------------ 规则 ------------------------------ */

  function savedRule() {
    return currentState?.config?.autoSwitch || {};
  }

  function readRuleInputs() {
    return {
      enabled: $("rule-enabled").checked,
      metric: $("rule-metric").value,
      thresholdPercent: Number($("rule-threshold").value || 10),
      cooldownMinutes: Number($("rule-cooldown").value || 15),
      candidateIds: Array.from(selectedCandidateIds),
    };
  }

  function rulesDirty() {
    const a = savedRule();
    const b = readRuleInputs();
    const sameSet = (x, y) => {
      const sx = new Set(x || []);
      return sx.size === (y || []).length && (y || []).every((v) => sx.has(v));
    };
    return (
      Boolean(a.enabled) !== b.enabled ||
      (a.metric || "any") !== b.metric ||
      Number(a.thresholdPercent ?? 10) !== b.thresholdPercent ||
      Number(a.cooldownMinutes ?? 15) !== b.cooldownMinutes ||
      !sameSet(a.candidateIds, b.candidateIds)
    );
  }

  function renderRules(state, hydrate) {
    const rule = state.config?.autoSwitch || {};
    if (hydrate) {
      $("rule-enabled").checked = Boolean(rule.enabled);
      $("rule-metric").value = rule.metric || "any";
      $("rule-threshold").value = String(rule.thresholdPercent ?? 10);
      $("rule-cooldown").value = String(rule.cooldownMinutes ?? 15);
      selectedCandidateIds = new Set(Array.isArray(rule.candidateIds) ? rule.candidateIds : []);
    }

    const enabled = $("rule-enabled").checked;
    const dirty = rulesDirty();
    document.querySelector(".rules").classList.toggle("off", !enabled);
    $("btn-save-rules").className = dirty ? "btn primary" : "btn ghost";

    let status;
    const valid = ["rule-threshold", "rule-cooldown"].every((id) => $(id).value !== "" && $(id).checkValidity());
    $("btn-save-rules").disabled = !dirty || !valid;
    if (!valid) status = "请填写有效的数值";
    else if (dirty) status = "有未保存的修改";
    else if (!enabled) status = "未开启";
    else if (state.autoSwitchError) status = "上次自动切换未完成";
    else if (rule.lastSwitchAt) status = `监控中 · 上次切换 ${formatClock(rule.lastSwitchAt, true)}`;
    else status = "监控中";
    $("rule-status").textContent = status;
    $("rule-status").title = state.autoSwitchError || "";

    const chips = $("candidate-chips");
    const accounts = state.accounts || [];
    if (!accounts.length) {
      chips.innerHTML = `<span class="muted">添加账号后可选择</span>`;
      return;
    }
    chips.innerHTML = accounts
      .map((acc) => {
        const sel = selectedCandidateIds.size === 0 || selectedCandidateIds.has(acc.id);
        return `<button type="button" class="chip${sel ? " selected" : ""}" data-cand="${escapeHtml(acc.id)}" title="${escapeHtml(acc.label || acc.email)}">${escapeHtml(acc.label || acc.email)}</button>`;
      })
      .join("");
  }

  function renderActiveQuota(state) {
    const stale = Boolean(state.active?.stale || offline);
    document.querySelector(".windows").classList.toggle("stale", stale);
    renderWindow("win-primary", state.active?.quota?.primary || null, stale);
    renderWindow("win-secondary", state.active?.quota?.secondary || null, stale);
  }

  // 授权在浏览器里完成时面板多半已隐藏，结果保留到用户确认
  let acknowledgedOAuth = null;
  function renderOAuth(inProgress, message) {
    if (inProgress) acknowledgedOAuth = null;
    $("oauth-banner").classList.toggle("hidden", !inProgress && (!message || message === acknowledgedOAuth));
    $("oauth-banner").querySelector(".spinner").classList.toggle("hidden", !inProgress);
    $("oauth-banner-close").classList.toggle("hidden", inProgress);
    $("oauth-banner-text").textContent = message || "";
  }
  $("oauth-banner-close").addEventListener("click", () => {
    acknowledgedOAuth = $("oauth-banner-text").textContent;
    $("oauth-banner").classList.add("hidden");
    notifyHostHeight();
  });

  function render(state, hydrate = false) {
    currentState = state;
    renderHeader(state);
    renderActiveQuota(state);
    shownResets = countReset(state);
    renderAccounts(state);
    renderRules(state, hydrate);

    renderOAuth(state.oauthLoginInProgress, state.oauthLoginStatus);
    if (state.oauthLoginInProgress) startOAuthPolling();
    notifyHostHeight();
  }

  /* ------------------------------ 接口 ------------------------------ */

  async function api(path, method = "GET", body = null) {
    // 写操作必须带 X-Codex-Aether，守护进程据此拒绝其他网站伪造的跨站请求
    const opts = { method, headers: method === "GET" ? {} : { "X-Codex-Aether": "1" } };
    if (method === "GET") opts.signal = AbortSignal.timeout(10000);
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    offline = false;
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  }

  async function loadState(hydrate = false) {
    const before = currentState;
    try {
      const next = await api("/api/state");
      // 等待期间若已有更新的结果（例如刚点了刷新），不用旧响应覆盖它
      if (currentState === before) render(next, hydrate || !rulesDirtySafe());
    } catch {
      if (currentState) {
        offline = true;
        $("sync-time").textContent = "本地服务未响应";
        renderActiveQuota(currentState);
        renderAccounts(currentState);
      }
      else $("active-account").textContent = "本地服务未响应";
    }
  }
  // 规则未改动时随轮询同步服务端配置；有未保存修改时不覆盖用户输入。
  function rulesDirtySafe() {
    return currentState ? rulesDirty() : false;
  }

  function startOAuthPolling() {
    if (oauthPollTimer) return;
    oauthPollTimer = setInterval(async () => {
      try {
        const data = await api("/api/state");
        render(data, false);
        if (!data.oauthLoginInProgress) {
          clearInterval(oauthPollTimer);
          oauthPollTimer = null;
        }
      } catch {}
    }, 1800);
  }

  /* ------------------------------ 事件 ------------------------------ */

  $("btn-refresh-all").addEventListener("click", async () => {
    const btn = $("btn-refresh-all");
    btn.disabled = true;
    btn.classList.add("spinning");
    try {
      const res = await api("/api/refresh", "POST", {});
      render(res.state, false);
      showToast(res.message, !res.ok);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.classList.remove("spinning");
    }
  });

  $("btn-close-panel").addEventListener("click", () => {
    window.webkit?.messageHandlers?.closePanel?.postMessage(true);
  });

  $("btn-capture").addEventListener("click", async () => {
    try {
      const res = await api("/api/accounts/capture", "POST", {});
      render(res.state, false);
      showToast(`已同步当前账号：${res.email}`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("btn-add-oauth").addEventListener("click", async () => {
    try {
      const res = await api("/api/accounts/add-oauth", "POST", {});
      render(res.state, false);
      showToast(res.message || "已打开浏览器登录");
      startOAuthPolling();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $("accounts-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, id } = btn.dataset;

    if (action === "refresh") {
      btn.disabled = true;
      btn.classList.add("spinning");
      try {
        const res = await api("/api/refresh", "POST", { accountId: id });
        render(res.state, false);
        showToast(res.message, !res.ok);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.classList.remove("spinning");
      }
    } else if (action === "switch") {
      btn.disabled = true;
      showToast("正在切换账号并重启 Codex…");
      try {
        const res = await api("/api/accounts/switch", "POST", { accountId: id, restart: true });
        render(res.state, false);
        showToast(res.restartNote ? `已切换到 ${res.switchedTo}，但${res.restartNote}` : `已切换到 ${res.switchedTo}，Codex 正在重启`, Boolean(res.restartNote));
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        loadState(false); // 验证失败时目标账号的读数已作废
      }
    } else if (action === "delete") {
      // 两步确认：第一次点变成「移除？」，3 秒内再点才真正移出列表
      if (pendingDeleteId !== id) {
        pendingDeleteId = id;
        clearTimeout(pendingDeleteTimer);
        pendingDeleteTimer = setTimeout(() => {
          pendingDeleteId = null;
          if (currentState) renderAccounts(currentState);
        }, 3000);
        renderAccounts(currentState);
        return;
      }
      pendingDeleteId = null;
      clearTimeout(pendingDeleteTimer);
      try {
        const dirty = rulesDirty();
        const res = await api("/api/accounts/delete", "POST", { accountId: id });
        if (dirty && selectedCandidateIds.size > 1) selectedCandidateIds.delete(id);
        // 删掉的是唯一候选时，服务端已关闭规则；本地草稿也不能变成“全选”
        render(res.state, !dirty || selectedCandidateIds.has(id));
        showToast("已移出账号列表");
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  const rerenderRules = () => currentState && renderRules(currentState, false);
  ["rule-enabled", "rule-metric"].forEach((id) => $(id).addEventListener("change", rerenderRules));
  ["rule-threshold", "rule-cooldown"].forEach((id) => $(id).addEventListener("input", rerenderRules));

  $("candidate-chips").addEventListener("click", (e) => {
    const chip = e.target.closest("button[data-cand]");
    if (!chip || !currentState) return;
    const id = chip.dataset.cand;
    const all = (currentState.accounts || []).map((a) => a.id);
    if (selectedCandidateIds.size === 0) {
      // 空集合 = 全选；第一次点击视为“取消这一个”
      all.forEach((a) => a !== id && selectedCandidateIds.add(a));
    } else if (selectedCandidateIds.has(id)) {
      if (selectedCandidateIds.size === 1) {
        // 空集合在服务端表示「全部」，取消最后一个会变成全选：至少保留一个
        showToast("至少保留一个候选账号", true);
        return;
      }
      selectedCandidateIds.delete(id);
    } else {
      selectedCandidateIds.add(id);
    }
    // 全部选中时回到空集合，与服务端“空 = 全部”语义保持一致
    if (all.length && all.every((a) => selectedCandidateIds.has(a))) selectedCandidateIds.clear();
    renderRules(currentState, false);
  });

  $("btn-save-rules").addEventListener("click", async () => {
    try {
      const res = await api("/api/rules", "POST", readRuleInputs());
      render(res.state, true);
      showToast("自动切号规则已保存");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  window.__codexAetherReload = () => loadState(false);

  loadState(true);
  setInterval(() => loadState(false), 15000);
  setInterval(() => {
    if (!currentState) return;
    if (countReset(currentState) !== shownResets) render(currentState);
  }, 1000);
})();
