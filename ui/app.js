// 10Router 值守台: page script. Talks only to this plugin's local service on
// 127.0.0.1 (same origin), which in turn only reads 10Router.
(() => {
  "use strict";

  const KEY = document.querySelector('meta[name="10r-monitor-key"]')?.getAttribute("content") || "";
  const params = new URLSearchParams(location.search);

  // theme tokens handed over by page/boot.js
  const initTheme = params.get("theme");
  if (initTheme === "dark" || initTheme === "light") {
    document.documentElement.dataset.theme = initTheme;
  }
  const encodedTokens = params.get("tokens");
  if (encodedTokens) {
    try {
      const bin = atob(encodedTokens);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const tokens = JSON.parse(new TextDecoder().decode(bytes));
      for (const [k, v] of Object.entries(tokens)) {
        if (typeof v !== "string" || !v.trim()) continue;
        document.documentElement.style.setProperty(k.startsWith("--") ? k : `--${k}`, v);
      }
    } catch {
      /* tokens are optional */
    }
  }

  const $ = (id) => document.getElementById(id);
  const state = {
    snapshot: null,
    usage: null,
    usagePeriod: "today",
    quotas: null,
    quotasLoaded: false,
    duty: null,
    dutyExpanded: false,
    dutyEventsOpen: false,
    busy: false,
    keyRejected: false,
    pollTimer: 0,
    lastLoadedAt: 0,
    config: null,
  };
  state.quotaExpanded = new Set(); // conn id → 逐包明细 open

  // layout density (舒适 / 紧凑高密度)
  const LAYOUTS = ["comfortable", "compact"];
  const LAYOUT_KEY = "10r.layout";
  const forcedLayout = LAYOUTS.includes(params.get("layout")) ? params.get("layout") : "";
  state.layout = "comfortable";
  if (forcedLayout) {
    state.layout = forcedLayout;
  } else {
    try {
      const savedLayout = localStorage.getItem(LAYOUT_KEY);
      if (LAYOUTS.includes(savedLayout)) state.layout = savedLayout;
    } catch { /* storage unavailable */ }
  }
  // Applied before the first paint so a saved compact layout does not flash.
  document.documentElement.dataset.layout = state.layout;
  const isCompact = () => state.layout === "compact";
  function syncCompactFlag() {
    document.documentElement.dataset.compact = isCompact() ? "true" : "false";
  }

  let lastAppliedLayout = "";
  function applyLayout() {
    const changed = lastAppliedLayout !== state.layout;
    lastAppliedLayout = state.layout;
    document.documentElement.dataset.layout = state.layout;
    document.documentElement.dataset.compact = state.layout === "compact" ? "true" : "false";
    if (!forcedLayout) {
      try { localStorage.setItem(LAYOUT_KEY, state.layout); } catch { /* ignore */ }
    }
    const compact = isCompact();
    const btn = $("btnLayout");
    if (btn) {
      btn.setAttribute("aria-pressed", compact ? "true" : "false");
      btn.setAttribute("aria-label", compact ? "切换到舒适布局" : "切换到紧凑布局");
      btn.title = compact ? "切换到舒适布局" : "切换到紧凑布局";
    }
    const c = $("btnLayoutComfort");
    const k = $("btnLayoutCompact");
    if (c) c.setAttribute("aria-checked", compact ? "false" : "true");
    if (k) k.setAttribute("aria-checked", compact ? "true" : "false");
    if (c) c.tabIndex = compact ? -1 : 0;
    if (k) k.tabIndex = compact ? 0 : -1;
    // The bar chart height is layout-dependent; re-render it only on a real change.
    if (changed && state.usage) renderUsage();
  }

  function setLayout(mode, { save = false } = {}) {
    const next = LAYOUTS.includes(mode) ? mode : "comfortable";
    const changed = next !== state.layout;
    state.layout = next;
    applyLayout();
    if (changed) {
      // The topology geometry depends on density (node size, ring height).
      if (typeof TOPO !== "undefined" && TOPO.nodes.length && TOPO.svg && document.body.contains(TOPO.svg)) {
        buildTopologyDom();
      }
      if (state.snapshot) {
        renderProviders(state.snapshot);
        renderTopoRecent(state.snapshot);
      }
      syncTopoHeightToRail();
      syncTopoRecentHeight();
      // Expose the state for CSS-driven modules and the next render pass.
      document.documentElement.dataset.compact = next === "compact" ? "true" : "false";
      if (save && !forcedLayout) {
        api("/api/config", { method: "POST", body: { layout: next } }).catch(() => {});
      }
    }
    return changed;
  }

  // panel visibility (面板显示)
  // Every top-level section is a panel the reader can switch off. Order here
  // is the dialog's order and the page's order.
  const PANELS = [
    { id: "duty", label: "值守", desc: "需要处理的事项与最近发生的异常" },
    { id: "overview", label: "概览", desc: "今日请求、Tokens、熔断与需关注账号" },
    { id: "topology", label: "调用拓扑", desc: "渠道实时调用关系与在途请求" },
    { id: "families", label: "活跃模型家族", desc: "按厂商汇总今日模型用量" },
    { id: "providers", label: "账号健康", desc: "渠道账号状态、模型锁与熔断" },
    { id: "usage", label: "用量", desc: "趋势图、模型/供应商明细与最近请求" },
    { id: "quotas", label: "渠道配额", desc: "各渠道资源包与配额窗口" },
    { id: "about", label: "实例信息", desc: "版本、数据库与刷新时间" },
  ];
  state.hiddenPanels = new Set();
  // Persisted both on the local service (config.json, survives reloads and
  // restarts) and mirrored in localStorage so the first paint is already right.
  const PANEL_STORE_KEY = "10r.hiddenPanels";
  try {
    const saved = JSON.parse(localStorage.getItem(PANEL_STORE_KEY) || "[]");
    if (Array.isArray(saved)) state.hiddenPanels = new Set(saved.filter((x) => PANELS.some((p) => p.id === x)));
  } catch { /* storage unavailable */ }

  function persistPanelsLocal() {
    try { localStorage.setItem(PANEL_STORE_KEY, JSON.stringify([...state.hiddenPanels])); } catch { /* ignore */ }
  }

  function applyPanelVisibility() {
    const hidden = state.hiddenPanels;
    for (const p of PANELS) {
      const sec = document.getElementById(p.id);
      if (sec) {
        if (hidden.has(p.id)) sec.setAttribute("data-hidden-panel", "true");
        else sec.removeAttribute("data-hidden-panel");
      }
      const nav = document.querySelector(`.secnav a[href="#${p.id}"]`);
      if (nav) nav.hidden = hidden.has(p.id);
    }
    const allHidden = PANELS.every((p) => hidden.has(p.id));
    const empty = $("panelsEmpty");
    if (empty) empty.hidden = !allHidden;
    const shell = $("compactShell");
    if (shell) shell.hidden = allHidden;
  }

  function setPanelsHidden(ids) {
    state.hiddenPanels = new Set(ids.filter((x) => PANELS.some((p) => p.id === x)));
    persistPanelsLocal();
    applyPanelVisibility();
  }

  // Collapsed-by-default quota cards keep the page short; remember which ones
  // the reader opened across refreshes in this session.
  try {
    const saved = JSON.parse(sessionStorage.getItem("10r.quotaExpanded") || "[]");
    if (Array.isArray(saved)) state.quotaExpanded = new Set(saved.filter((x) => typeof x === "string"));
  } catch { /* storage unavailable */ }
  function persistQuotaExpanded() {
    try { sessionStorage.setItem("10r.quotaExpanded", JSON.stringify([...state.quotaExpanded])); } catch { /* ignore */ }
  }

  // Quota card order ("最先重置", 10Router's hourglass): the default order or
  // earliest quota reset / expiry first. Saved on the local service like the
  // layout, and mirrored in localStorage so a reload opens on the same order.
  const QUOTA_SORTS = ["default", "resets"];
  const QUOTA_SORT_KEY = "10r.quotaSort";
  state.quotaSort = "default";
  try {
    const savedSort = localStorage.getItem(QUOTA_SORT_KEY);
    if (QUOTA_SORTS.includes(savedSort)) state.quotaSort = savedSort;
  } catch { /* storage unavailable */ }
  let quotaSortTouched = false;

  // formatting
  const nfInt = new Intl.NumberFormat("zh-CN");
  const fmtInt = (n) => nfInt.format(Math.round(Number(n) || 0));
  const isZh = () => String(document.documentElement.lang || "").toLowerCase().startsWith("zh");
  function fmtTokens(n) {
    const v = Number(n) || 0;
    if (isZh()) {
      // 10Router's zh dashboard reads 亿 / 万 rather than B / M.
      if (v >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
      if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
      return String(Math.round(v));
    }
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
  }
  // Costs from 10Router are USD. On a zh UI show them the way 10Router does:
  // regional currency (CNY × 7.2) with a leading "~", as an estimate.
  const USD_CNY = 7.2;
  function fmtCost(n, { approx = false } = {}) {
    const usd = Number(n) || 0;
    const zh = isZh();
    const v = zh ? usd * USD_CNY : usd;
    const sym = zh ? "￥" : "$";
    let out;
    if (v <= 0) out = `${sym}0`;
    else if (v < 0.01) out = `${sym}${v.toFixed(4)}`;
    else if (v < 10) out = `${sym}${v.toFixed(2)}`;
    else out = `${sym}${v.toFixed(1)}`;
    return approx ? `~${out}` : out;
  }
  function fmtDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "0 秒";
    const s = Math.ceil(ms / 1000);
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} 分 ${s % 60} 秒`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时 ${m % 60} 分`;
    return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
  }
  function fmtTime(iso) {
    if (!iso) return "无";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "无";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function fmtDateTime(iso) {
    if (!iso) return "无";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "无";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // safe DOM builders
  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const kid of kids.flat()) {
      if (kid === undefined || kid === null || kid === false) continue;
      node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }
  const svgIcon = (paths, size = 14) => {
    const ns = "http://www.w3.org/2000/svg";
    const s = document.createElementNS(ns, "svg");
    s.setAttribute("viewBox", "0 0 20 20");
    s.setAttribute("fill", "none");
    s.setAttribute("stroke", "currentColor");
    s.setAttribute("stroke-width", "1.7");
    s.setAttribute("stroke-linecap", "round");
    s.setAttribute("stroke-linejoin", "round");
    s.setAttribute("aria-hidden", "true");
    s.setAttribute("width", size);
    s.setAttribute("height", size);
    for (const d of paths) {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      s.append(p);
    }
    return s;
  };
  const CHEV = () => svgIcon(["M7 4.5 12.5 10 7 15.5"], 14);
  // Letter fallback when 10Router has no icon for a provider: ink on the tint,
  // because provider brand colours are not contrast-safe on a dark surface.
  function iconText(ico, text) {
    ico.textContent = text;
    ico.classList.add("is-text");
    ico.style.color = "";
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  // A poll or a refresh rebuilds panels from scratch. Controls that survive the
  // rebuild carry a data-fkey; focus goes back to the same key afterwards.
  function focusKey() {
    const active = document.activeElement;
    return active && active !== document.body ? active.getAttribute("data-fkey") : null;
  }
  function restoreFocusKey(key) {
    if (!key) return;
    const next = document.querySelector(`[data-fkey="${CSS.escape(key)}"]`);
    if (next && document.activeElement !== next) next.focus({ preventScroll: true });
  }
  function keepFocus(fn) {
    return (...args) => {
      const key = focusKey();
      try {
        return fn(...args);
      } finally {
        restoreFocusKey(key);
      }
    };
  }
  // Loading says what is loading in words; the bars stay decorative.
  function setLoading(node, on) {
    if (on) node.setAttribute("aria-busy", "true");
    else node.removeAttribute("aria-busy");
  }
  function loadingBlock(rows = 3, label = "正在读取…") {
    const wrap = el("div", { class: "loading" }, el("p", { class: "loading-text", text: label }));
    const widths = ["w80", "w60", "w40"];
    for (let i = 0; i < rows; i++) wrap.append(el("div", { class: `sk ${widths[i % widths.length]}`, "aria-hidden": "true" }));
    return wrap;
  }
  function emptyBlock(title, text) {
    return el("div", { class: "empty" }, el("strong", { text: title }), text || "");
  }

  // HTTP to the local service
  function reloadForFreshKey() {
    const u = new URL(location.href);
    if (u.searchParams.has("reauth") && state.keyRejected) return false;
    state.keyRejected = true;
    u.searchParams.set("reauth", String(Date.now()));
    location.replace(u.href);
    return true;
  }

  async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(path, {
      method,
      headers: {
        "x-10r-monitor-key": KEY,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    if (res.status === 401 && reloadForFreshKey()) return new Promise(() => {});
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // banner
  function hideBanner() {
    $("banner").hidden = true;
  }
  function showBanner(kind, title, text, actionLabel, action) {
    const b = $("banner");
    b.hidden = false;
    b.className = `banner is-${kind}`;
    $("bannerTitle").textContent = title;
    $("bannerText").textContent = text || "";
    const btn = $("bannerAction");
    if (actionLabel && action) {
      btn.hidden = false;
      btn.textContent = actionLabel;
      btn.onclick = action;
    } else {
      btn.hidden = true;
      btn.onclick = null;
    }
  }

  // top-level render
  function providerLabel(id) {
    const raw = String(id || "");
    if (!raw) return "";
    const snap = state.snapshot?.sections || {};
    const node = (snap.topology?.nodes || []).find((n) => n.provider === raw || n.provider === raw.toLowerCase());
    if (node) return node.label || node.name || raw;
    const grp = (snap.providers?.groups || []).find((g) => g.provider === raw || g.provider === raw.toLowerCase());
    if (grp) return grp.displayName || grp.provider || raw;
    const q = (state.quotas?.connections || []).find((c) => c.provider === raw || c.provider === raw.toLowerCase());
    if (q) return q.providerName || raw;
    return raw;
  }

  function setConnBadge(kind, text) {
    const b = $("connBadge");
    b.className = `badge ${kind ? `is-${kind}` : ""}`;
    $("connText").textContent = text;
  }

  function renderKpis(snap) {
    const sections = snap?.sections || {};
    const s = snap?.configured === false ? null : sections;
    const set = (id, value) => { $(id).textContent = value; };
    const sub = (id, text, cls) => {
      const n = $(id);
      n.textContent = text;
      n.className = `kpi-sub${cls ? ` is-${cls}` : ""}`;
    };
    if (!s) {
      set("kpiReq", "无"); sub("kpiReqSub", "尚未配置实例地址");
      set("kpiTok", "无"); sub("kpiTokSub", "尚未配置实例地址");
      set("kpiBreaker", "无"); sub("kpiBreakerSub", "尚未配置实例地址");
      set("kpiProblem", "无"); sub("kpiProblemSub", "尚未配置实例地址");
      return;
    }
    const today = s.today;
    const errs = snap?.errors || {};
    if (today) {
      set("kpiReq", fmtInt(today.requests));
      const parts = [];
      if (today.activeRequests) parts.push(`进行中 ${fmtInt(today.activeRequests)}`);
      if (today.gatewayRequests && today.gatewayRequests !== today.requests) parts.push(`其中网关 ${fmtInt(today.gatewayRequests)}`);
      if (today.errorProvider) parts.push(`近期异常 ${providerLabel(today.errorProvider)}`);
      sub("kpiReqSub", parts.join(" · ") || "今日累计", today.errorProvider ? "bad" : "");
      set("kpiTok", fmtTokens(today.tokens));
      sub("kpiTokSub", `输入 ${fmtTokens(today.promptTokens)} · 输出 ${fmtTokens(today.completionTokens)} · 估算 ${fmtCost(today.cost, { approx: true })}`);
    } else {
      set("kpiReq", "无"); sub("kpiReqSub", errs.today?.message || "用量数据不可用", "bad");
      set("kpiTok", "无"); sub("kpiTokSub", "用量数据不可用", "bad");
    }
    if (Array.isArray(s.breakers)) {
      set("kpiBreaker", String(s.breakers.length));
      sub("kpiBreakerSub", s.breakers.length ? `最早恢复 ${fmtDuration(s.breakers[0].remainingMs)}` : "所有渠道正常", s.breakers.length ? "bad" : "ok");
    } else {
      set("kpiBreaker", "无"); sub("kpiBreakerSub", errs.settings?.message || "设置不可读", "bad");
    }
    if (s.providers) {
      set("kpiProblem", fmtInt(s.providers.totals.problems));
      const locked = s.providers.totals.lockedAccounts;
      sub("kpiProblemSub",
        `${s.providers.totals.providers} 个渠道 · ${s.providers.totals.accounts} 个账号${locked ? ` · ${locked} 个有锁定` : ""}`,
        s.providers.totals.problems ? "bad" : "ok");
    } else {
      set("kpiProblem", "无"); sub("kpiProblemSub", errs.providers?.message || "账号数据不可用", "bad");
    }
  }

  function renderBreakers(snap) {
    const body = $("breakersBody");
    clear(body);
    const s = snap?.sections || {};
    const err = snap?.errors?.settings;
    const note = $("breakersNote");
    if (err) {
      note.textContent = "熔断状态不可读";
      body.hidden = true;
      return;
    }
    if (!Array.isArray(s.breakers) || s.breakers.length === 0) {
      note.textContent = "渠道熔断 0";
      body.hidden = true;
      return;
    }
    note.textContent = `渠道熔断 ${s.breakers.length}`;
    body.hidden = false;
    body.className = "breaker-strip";
    for (const b of s.breakers) {
      const row = el("div", { class: "breaker" },
        el("span", { class: "who", text: providerLabel(b.provider) }),
        el("span", { class: "meta" },
          `${fmtDuration(b.remainingMs)}`,
          b.strikes ? ` · strike ${b.strikes}` : "",
          b.escalated ? " · 已升级" : "",
        ),
      );
      if (b.until) row.title = `恢复时间 ${fmtDateTime(b.until)}`;
      body.append(row);
    }
  }

  function errBox(err, fallbackTitle) {
    const title = err?.code === "auth-required" ? "需要面板密码"
      : err?.code === "auth-failed" ? "面板密码无效"
      : err?.code === "rate_limited" ? "请求过于频繁"
      : err?.code === "unreachable" ? "无法连接 10Router"
      : err?.code === "timeout" ? "请求超时"
      : err?.code === "unconfigured" ? "尚未配置"
      : fallbackTitle || "读取失败";
    return el("div", { class: "error-box", role: "status" },
      el("div", { class: "grow" },
        el("strong", { text: title }),
        el("div", { text: err?.message || "未知错误" }),
      ),
    );
  }

  function accountStateChip(a) {
    let kind = "";
    if (a.state === "active") kind = "ok";
    else if (a.state === "partial") kind = "warn";
    else kind = "bad";
    return el("span", { class: `chip ${kind}` }, el("i", { class: "dot" }), a.stateLabel);
  }

  const providerOpen = new Map(); // provider -> last fold state the reader chose
  const renderProviders = keepFocus(function renderProviders(snap) {
    const body = $("providersBody");
    clear(body);
    body.className = "";
    setLoading(body, false);
    const s = snap?.sections || {};
    const err = snap?.errors?.providers;
    if (err) {
      $("providersNote").textContent = "";
      body.append(errBox(err, "无法读取账号状态"));
      return;
    }
    if (!s.providers) {
      $("providersNote").textContent = "";
      body.append(emptyBlock("尚未加载", "等待第一次快照"));
      return;
    }
    if (!s.providers.groups.length) {
      $("providersNote").textContent = "";
      body.append(emptyBlock("没有已配置账号", "在 10Router 面板里添加供应商账号后，这里会显示每个账号的健康状态与模型锁。"));
      return;
    }
    $("providersNote").textContent = `${s.providers.totals.activeAccounts}/${s.providers.totals.accounts} 个账号启用`;
    if (isCompact()) {
      // Compact rebuild: every group is an always-open card in a multi-column
      // grid, accounts shown as dense rows (no accordion to click through).
      const grid = el("div", { class: "provider-grid" });
      for (const g of s.providers.groups) {
        const card = el("section", { class: `pcard${g.counts.active === g.total ? "" : " has-issue"}` });
        const ico = el("span", { class: "p-ico", "aria-hidden": "true", style: `--node-color:${g.color || "#6b7280"};` });
        if (g.icon) {
          const img = el("img", { alt: "", width: "18", height: "18", loading: "lazy", decoding: "async" });
          img.src = `/api/icon/${encodeURIComponent(g.icon)}?k=${encodeURIComponent(KEY)}`;
          img.addEventListener("error", () => { img.remove(); iconText(ico, g.textIcon || "?"); });
          ico.append(img);
        } else {
          iconText(ico, g.textIcon || "?");
        }
        const chips = [];
        if (g.counts.active) chips.push(el("span", { class: "chip ok" }, `正常 ${g.counts.active}`));
        if (g.counts.partial) chips.push(el("span", { class: "chip warn" }, `冷却 ${g.counts.partial}`));
        if (g.counts.unavailable) chips.push(el("span", { class: "chip bad" }, `不可用 ${g.counts.unavailable}`));
        if (g.counts.needsReauth) chips.push(el("span", { class: "chip bad" }, `需重登 ${g.counts.needsReauth}`));
        if (g.counts.other) chips.push(el("span", { class: "chip" }, `其他 ${g.counts.other}`));
        card.append(el("div", { class: "pcard-head" },
          ico,
          el("span", { class: "pname", text: g.displayName || g.provider }),
          el("span", { class: "pcounts" }, ...chips),
        ));
        const rows = el("div", { class: "pcard-rows" });
        for (const a of g.accounts) {
          const row = el("div", { class: `pcard-row${a.active ? "" : " is-off"}` },
            el("div", { class: "pcr-main" },
              el("span", { class: "aname", text: a.name }),
              a.authType ? el("span", { class: "ameta", text: a.authType === "apikey" ? "API Key" : "OAuth" }) : null,
              a.active ? null : el("span", { class: "sub", text: "已停用" }),
            ),
            el("span", { class: "astate" }, accountStateChip(a)),
          );
          const details = [];
          if (a.lockedModels.length) {
            for (const l of a.lockedModels) details.push(`模型 ${l.model} 锁至 ${fmtDateTime(l.until)}`);
          }
          if (a.accountLocked && a.earliestUntil) details.push(`整号锁定至 ${fmtDateTime(a.earliestUntil)}`);
          if (a.lastError) details.push(`最近错误：${a.lastError}${a.lastErrorAt ? `（${fmtDateTime(a.lastErrorAt)}）` : ""}`);
          if (details.length) row.append(el("div", { class: "pcr-detail", text: details.join("；") }));
          rows.append(row);
        }
        card.append(rows);
        grid.append(card);
      }
      body.append(grid);
      return;
    }
    const list = el("div", { class: "provider-list" });
    for (const g of s.providers.groups) {
      const chips = [];
      if (g.counts.active) chips.push(el("span", { class: "chip ok" }, `正常 ${g.counts.active}`));
      if (g.counts.partial) chips.push(el("span", { class: "chip warn" }, `冷却 ${g.counts.partial}`));
      if (g.counts.unavailable) chips.push(el("span", { class: "chip bad" }, `不可用 ${g.counts.unavailable}`));
      if (g.counts.needsReauth) chips.push(el("span", { class: "chip bad" }, `需重登 ${g.counts.needsReauth}`));
      if (g.counts.other) chips.push(el("span", { class: "chip" }, `其他 ${g.counts.other}`));

      const accounts = el("div", { class: "account-list" });
      for (const a of g.accounts) {
        const details = [];
        if (a.lockedModels.length) {
          for (const l of a.lockedModels) {
            details.push(el("span", null, "模型 ", el("code", { text: l.model }), ` 锁至 ${fmtDateTime(l.until)}`), "；");
          }
        }
        if (a.accountLocked && a.earliestUntil) details.push(`整号锁定至 ${fmtDateTime(a.earliestUntil)}`);
        if (a.lastError) details.push(`最近错误：${a.lastError}${a.lastErrorAt ? `（${fmtDateTime(a.lastErrorAt)}）` : ""}`);

        const acc = el("div", { class: `account${a.active ? "" : " is-off"}` },
          el("div", { class: "aname" }, a.name, a.active ? "" : el("span", { class: "sub", text: "（已停用）" }),
            a.authType ? el("span", { class: "ameta", text: a.authType === "apikey" ? "API Key" : "OAuth" }) : null),
          el("div", { class: "astate" }, accountStateChip(a)),
        );
        if (details.length) acc.append(el("div", { class: "adetail" }, ...details));
        accounts.append(acc);
      }
      const hasProblem = g.counts.partial || g.counts.unavailable || g.counts.needsReauth || g.counts.other;
      const ico = el("span", { class: "p-ico", "aria-hidden": "true", style: `--node-color:${g.color || "#6b7280"};` });
      if (g.icon) {
        const img = el("img", { alt: "", width: "18", height: "18", loading: "lazy", decoding: "async" });
        img.src = `/api/icon/${encodeURIComponent(g.icon)}?k=${encodeURIComponent(KEY)}`;
        img.addEventListener("error", () => { img.remove(); iconText(ico, g.textIcon || "?"); });
        ico.append(img);
      } else {
        iconText(ico, g.textIcon || "?");
      }
      const summary = el("summary", { "data-fkey": `prov-${g.provider}` },
        CHEV(),
        ico,
        el("span", { class: "pname", text: g.displayName || g.provider }),
        el("span", { class: "pcounts" }, ...chips),
      );
      const detailsEl = el("details", { class: "provider" }, summary);
      // The reader's own fold state survives a poll; a group with problems
      // starts open.
      detailsEl.open = providerOpen.has(g.provider) ? providerOpen.get(g.provider) : hasProblem;
      detailsEl.addEventListener("toggle", () => providerOpen.set(g.provider, detailsEl.open));
      detailsEl.append(accounts);
      list.append(detailsEl);
    }
    body.append(list);
  });

  // topology
  const TOPO = {
    nodes: [],
    live: { active: [], lastProvider: "", errorProvider: "" },
    selected: "",
    refs: new Map(), // provider → { node, count, edge, flow, state }
    svg: null,
    layout: null,
    width: 0,
    height: 0,
  };
  const NODE_W = 172;
  const NODE_H = 44;
  const ROUTER_W = 128;
  const ROUTER_H = 46;
  // Compact topology geometry: slightly tighter ring, but cards stay natural
  // sized buttons (never fixed-width), so labels never wrap or deform.
  const COMPACT_NODE_W = 164;
  const COMPACT_NODE_H = 40;
  function topoMetrics() {
    return isCompact()
      ? { nodeW: COMPACT_NODE_W, nodeH: COMPACT_NODE_H }
      : { nodeW: NODE_W, nodeH: NODE_H };
  }

  function activeCounts() {
    const m = new Map();
    for (const r of TOPO.live.active || []) {
      const p = String(r.provider || "").toLowerCase();
      if (!p) continue;
      m.set(p, (m.get(p) || 0) + (Number(r.count) || 0));
    }
    return m;
  }
  function liveSets() {
    const active = new Set();
    for (const r of TOPO.live.active || []) {
      if (r.provider) active.add(String(r.provider).toLowerCase());
    }
    const error = TOPO.live.errorProvider ? new Set([String(TOPO.live.errorProvider).toLowerCase()]) : new Set();
    const last = TOPO.live.lastProvider ? new Set([String(TOPO.live.lastProvider).toLowerCase()]) : new Set();
    return { active, error, last };
  }

  /** Ellipse on wide panels; router on top + grid when narrow. */
  function topoLayout(nodes, W, forcedH = 0) {
    const { nodeW, nodeH } = topoMetrics();
    const compact = isCompact();
    const minRing = compact ? 520 : 700;
    if (W >= minRing) {
      const count = Math.max(1, nodes.length);
      // Height grows with the ring, not fixed: 3 nodes don't need 440px.
      // In compact the stage matches the left rail height, so the ring gets
      // that full height and nodes breathe instead of hugging the center.
      const baseH = compact
        ? Math.round(Math.max(250, Math.min(360, 196 + count * 14)))
        : Math.round(Math.max(270, Math.min(440, 220 + count * 16)));
      const H = forcedH > 200 ? Math.round(forcedH) : baseH;
      const ringRx = Math.max(180, Math.min(W / 2 - nodeW / 2 - 12, (count * (nodeW + 24)) / (2 * Math.PI) + 80));
      const rx = Math.min(ringRx, W / 2 - nodeW / 2 - 12);
      const ryMax = H / 2 - nodeH / 2 - 14;
      const ry = Math.max(compact ? 80 : 96, Math.min(ryMax, rx * (compact ? 0.68 : 0.44)));
      const cx = W / 2;
      const cy = H / 2;
      const items = nodes.map((n, i) => {
        const angle = -Math.PI / 2 + (2 * Math.PI * i) / count;
        return { node: n, x: cx + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) };
      });
      return { h: H, cx, cy, items, narrow: false, cardW: nodeW };
    }
    // Narrow: router at the top, providers in a 2-column grid below.
    const cols = W < 360 ? 1 : 2;
    const gapX = 8;
    const gapY = 8;
    const cardW = (W - gapX * (cols - 1)) / cols;
    const rows = Math.ceil(nodes.length / cols);
    const top = compact ? 74 : 86;
    const H = top + rows * (nodeH + gapY) + 6;
    const cx = W / 2;
    const cy = compact ? 28 : 34;
    const items = nodes.map((n, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      return {
        node: n,
        x: col * (cardW + gapX) + cardW / 2,
        y: top + row * (nodeH + gapY) + nodeH / 2,
      };
    });
    return { h: H, cx, cy, items, narrow: true, cardW };
  }

  function topoIcon(node) {
    const ico = el("span", { class: "t-ico", "aria-hidden": "true" });
    if (node.icon) {
      const img = el("img", { alt: "", width: "20", height: "20", loading: "lazy", decoding: "async" });
      img.src = `/api/icon/${encodeURIComponent(node.icon)}?k=${encodeURIComponent(KEY)}`;
      img.addEventListener("error", () => {
        img.remove();
        iconText(ico, node.textIcon || "?");
      });
      ico.append(img);
    } else {
      iconText(ico, node.textIcon || "?");
    }
    return ico;
  }

  function buildTopologyDom() {
    const body = $("topoBody");
    clear(body);
    body.className = "topo-body";
    setLoading(body, false);
    TOPO.refs.clear();
    TOPO.svg = null;
    const nodes = TOPO.nodes;
    if (!nodes.length) {
      body.style.height = "auto";
      body.removeAttribute("style");
      body.style.height = "";
      body.append(emptyBlock("没有可显示的渠道", "10Router 里没有启用的 LLM 渠道账号。添加渠道并启用后，这里会显示它们的实时调用关系。"));
      return;
    }
    const W = Math.max(320, body.clientWidth || 900);
    const forcedH = compactTopoBodyHeight();
    TOPO.forced = forcedH > 0;
    const layout = topoLayout(nodes, W, forcedH);
    TOPO.width = W;
    TOPO.height = layout.h;
    TOPO.layout = layout;
    body.style.height = `${layout.h}px`;
    // Narrow panels draw no edges, so the legend switches to node markers.
    document.querySelector(".topo-legend")?.classList.toggle("is-narrow", layout.narrow === true);
    syncTopoRecentHeight();
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "topo-edges");
    svg.setAttribute("width", String(W));
    svg.setAttribute("height", String(layout.h));
    svg.setAttribute("viewBox", `0 0 ${W} ${layout.h}`);
    svg.setAttribute("aria-hidden", "true");
    body.append(svg);
    TOPO.svg = svg;

    // Nodes (buttons): appended before edges' paths so we can compute paths.
    const nodeEls = new Map();
    for (const it of layout.items) {
      const n = it.node;
      const btn = el("button", {
        class: "topo-node",
        type: "button",
        "aria-pressed": "false",
        "data-provider": n.provider,
        "data-fkey": `topo-${n.provider}`,
        "data-name": n.label || n.name,
        title: `${n.name} · 点击查看该渠道明细`,
        style: `left:${it.x.toFixed(1)}px;top:${it.y.toFixed(1)}px;--node-color:${n.color || "#6b7280"};${layout.narrow ? `width:${(layout.cardW - 2).toFixed(1)}px;` : ""}`,
      },
        topoIcon(n),
        el("span", { class: "t-name", text: n.label || n.name }),
        el("span", { class: "t-count", hidden: true }),
        el("span", { class: "t-warn", "aria-hidden": "true", text: "!" }),
        el("span", { class: "t-dot", "aria-hidden": "true" }),
      );
      btn.addEventListener("click", () => selectTopoNode(n.provider));
      nodeEls.set(n.provider, btn);
      body.append(btn);
    }

    // Edges: one <g> per provider, drawn behind the cards.
    for (const it of layout.items) {
      const n = it.node;
      const g = document.createElementNS(ns, "g");
      g.setAttribute("data-edge", n.provider);
      const base = document.createElementNS(ns, "path");
      base.setAttribute("class", "topo-edge-line");
      base.setAttribute("fill", "none");
      g.append(base);
      const flow = document.createElementNS(ns, "path");
      flow.setAttribute("class", "topo-edge-flow");
      flow.setAttribute("fill", "none");
      flow.setAttribute("stroke-dasharray", "2 10");
      flow.setAttribute("stroke-linecap", "round");
      flow.setAttribute("opacity", "0");
      g.append(flow);
      svg.append(g);
      TOPO.refs.set(n.provider, {
        node: nodeEls.get(n.provider),
        count: nodeEls.get(n.provider)?.querySelector(".t-count"),
        g, base, flow,
        x: it.x, y: it.y,
      });
    }

    // Router card above edges.
    const activeSet = liveSets().active;
    const router = el("div", { class: "topo-router", id: "topoRouter", style: `left:${layout.cx.toFixed(1)}px;top:${layout.cy.toFixed(1)}px;` },
      el("span", { class: "r-mark", "aria-hidden": "true" }, "10R"),
      el("span", { text: "10Router" }),
      el("span", { class: "r-count", hidden: true }),
    );
    body.append(router);
    TOPO.routerEl = router;
    TOPO.routerHalf = router.offsetWidth ? router.offsetWidth / 2 : 58;

    applyTopoLive();
  }

  function edgePathFor(x, y) {
    const L = TOPO.layout;
    if (!L) return "";
    // Narrow panels stack the cards in a grid; a spoke per card would read as
    // a chain through the cards, so the card's own active glow carries state.
    if (L.narrow) return "";
    const dx = x - L.cx;
    const dy = y - L.cy;
    // pull the control points toward the router so lines fan out like spokes
    const c1x = L.cx + dx * 0.35;
    const c1y = L.cy + dy * 0.35;
    return `M ${L.cx.toFixed(1)} ${L.cy.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${x.toFixed(1)} ${(y - dy * 0.25).toFixed(1)}, ${x.toFixed(1)} ${y.toFixed(1)}`;
  }

  function applyTopoLive() {
    if (!TOPO.layout) return;
    const { active, error, last } = liveSets();
    const counts = activeCounts();
    for (const [provider, ref] of TOPO.refs) {
      const isActive = active.has(provider);
      const isError = error.has(provider);
      const isLast = !isActive && last.has(provider);
      const free = TOPO.nodes.find((n) => n.provider === provider)?.free === true;
      ref.node.classList.toggle("is-active", isActive);
      ref.node.classList.toggle("is-error", isError);
      ref.node.classList.toggle("is-last", isLast);
      ref.node.classList.toggle("is-off", !isActive && !isLast && !isError);
      const c = counts.get(provider) || 0;
      if (c > 0) {
        ref.count.hidden = false;
        ref.count.textContent = c > 99 ? "99+" : String(c);
      } else {
        ref.count.hidden = true;
      }
      // State in words for assistive tech; the visible markers are the count
      // badge, "!" and the ring.
      const c0 = counts.get(provider) || 0;
      const stateText = isActive ? `${c0} 个请求在途` : isError ? "异常" : isLast ? "最近调用" : "空闲";
      ref.node.setAttribute("aria-label", `${ref.node.dataset.name || ""}，${stateText}，点击查看该渠道明细`);
      const d = edgePathFor(ref.x, ref.y);
      ref.base.setAttribute("d", d);
      ref.flow.setAttribute("d", d);
      let color = "var(--line-strong)";
      let width = 1.4;
      let opacity = 0.7;
      let dash = "none";
      if (isActive) {
        color = "var(--brand)";
        width = 2.4;
        opacity = 1;
      } else if (isError) {
        color = "var(--danger)";
        width = 2.2;
        opacity = 0.95;
      } else if (isLast) {
        color = "var(--warn)";
        width = 2;
        opacity = 0.85;
      } else if (free) {
        dash = "4 5";
        opacity = 0.55;
      }
      ref.base.setAttribute("stroke", color);
      ref.base.setAttribute("stroke-width", String(width));
      ref.base.setAttribute("stroke-opacity", String(opacity));
      ref.base.setAttribute("stroke-dasharray", dash);
      ref.flow.setAttribute("stroke", "var(--brand)");
      ref.flow.setAttribute("stroke-width", "3.2");
      ref.flow.setAttribute("opacity", isActive ? "0.9" : "0");
      ref.flow.style.display = isActive ? "" : "none";
    }
    // Router state
    if (TOPO.routerEl) {
      const totalActive = active.size;
      TOPO.routerEl.classList.toggle("is-powering", totalActive > 0);
      const rc = TOPO.routerEl.querySelector(".r-count");
      if (rc) {
        rc.hidden = totalActive === 0;
        rc.textContent = String(totalActive);
      }
    }
    // Selected highlight
    for (const [provider, ref] of TOPO.refs) {
      ref.node.setAttribute("aria-pressed", provider === TOPO.selected ? "true" : "false");
    }
    renderTopoDetails();
  }

  function topoProviderStats(provider) {
    const today = state.snapshot?.sections?.today;
    const p = (today?.topProviders || []).find((x) => x.provider === provider);
    return p || null;
  }

  function selectTopoNode(provider) {
    TOPO.selected = TOPO.selected === provider ? "" : provider;
    applyTopoLive();
  }

  function renderTopoDetails() {
    const box = $("topoDetails");
    if (!box) return;
    const provider = TOPO.selected;
    if (!provider) {
      box.hidden = true;
      clear(box);
      return;
    }
    const node = TOPO.nodes.find((n) => n.provider === provider);
    if (!node) {
      box.hidden = true;
      return;
    }
    const stats = topoProviderStats(provider);
    const group = state.snapshot?.sections?.providers?.groups?.find((g) => g.provider === provider);
    const activeRows = (TOPO.live.active || []).filter((r) => r.provider === provider);
    const activeCount = activeRows.reduce((n, r) => n + r.count, 0);
    box.hidden = false;
    clear(box);
    const sw = el("span", { class: "sw", style: `width:10px;height:10px;border-radius:3px;background:${node.color || "#6b7280"};display:inline-block;flex:none;` });
    box.append(el("div", { class: "topo-details-head" },
      sw,
      el("span", { class: "td-name", text: node.label || node.name }),
      el("span", { class: "td-id", text: node.provider }),
      el("button", { class: "btn", type: "button", onclick: () => { TOPO.selected = ""; applyTopoLive(); } }, "关闭"),
    ));
    const grid = el("div", { class: "topo-details-grid" });
    const cell = (label, value, sub) => el("div", { class: "stat" },
      el("div", { class: "stat-label", text: label }),
      el("div", { class: "stat-value", text: value }),
      sub ? el("div", { class: "stat-sub", text: sub }) : null,
    );
    grid.append(
      cell("进行中", activeCount ? fmtInt(activeCount) : "0", activeRows.length ? activeRows.map((r) => `${r.model} ×${r.count}`).join("、").slice(0, 60) : "没有请求在途"),
      cell("今日请求", stats ? fmtInt(stats.requests) : "无", stats ? `占今日 ${((stats.requests / Math.max(1, state.snapshot?.sections?.today?.requests || 1)) * 100).toFixed(1)}%` : "今日无调用"),
      cell("今日 Tokens", stats ? fmtTokens(stats.tokens) : "无", stats ? `成本 ${fmtCost(stats.cost)}` : ""),
    );
    box.append(grid);
    if (group) {
      const list = el("div", { class: "topo-details-list" });
      list.append(el("div", null, `账号 ${group.activeCount}/${group.total} 启用 · 状态 `,
        group.counts.active ? `正常 ${group.counts.active} ` : "",
        group.counts.partial ? `冷却 ${group.counts.partial} ` : "",
        group.counts.unavailable ? `不可用 ${group.counts.unavailable} ` : "",
        group.counts.needsReauth ? `需重登 ${group.counts.needsReauth} ` : "",
        group.counts.other ? `其他 ${group.counts.other}` : "",
      ));
      for (const a of group.accounts) {
        list.append(el("div", null, `${a.name} · ${a.stateLabel}${a.active ? "" : "（已停用）"}`));
      }
      box.append(list);
    }
  }

  function fmtAgo(iso) {
    if (!iso) return "无";
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return "无";
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return `${s} 秒前`;
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
    return `${Math.floor(s / 86400)} 天前`;
  }

  // Compact topology panel is split left/right: the graph on the left and
  // "最近的请求" (model · 输入/输出 · 时间) on the right, like 10Router's
  // own usage topology card.
  // Keep the 最近的请求 column the same height as the graph stage so the
  // topology panel never stretches into a tall empty block; extra rows scroll.
  // In compact mode the topology panel matches the sticky left rail height so
  // the graph has room to breathe and the recent list can show more rows.
  // Below 1080px the rail folds above the main column, so the match is off.
  let lastRailH = 0;
  const TOPO_MIN_H = 320; // never let the graph collapse when the rail is short
  const TOPO_MAX_H = 720;
  function syncTopoHeightToRail() {
    const panel = $("topology");
    const rail = $("compactRail");
    if (!panel || !rail) return 0;
    if (!isCompact() || window.innerWidth <= 1080) {
      panel.style.minHeight = "";
      lastRailH = 0;
      return 0;
    }
    const railH = Math.round(rail.getBoundingClientRect().height);
    if (railH < 120) return 0;
    lastRailH = railH;
    // Match the rail exactly when it is tall enough; otherwise keep a usable
    // minimum height for the graph instead of shrinking to the tiny rail.
    if (railH >= TOPO_MIN_H) panel.style.minHeight = `${railH}px`;
    else panel.style.minHeight = "";
    return railH;
  }

  // Body height that makes the topology panel fill the rail target. Computed
  // from the rail height (not from the panel's current height), so hiding a
  // rail panel never feeds back into a runaway height.
  function compactTopoBodyHeight() {
    const panel = $("topology");
    if (!panel || !isCompact() || !lastRailH) return 0;
    const target = Math.min(TOPO_MAX_H, Math.max(lastRailH, TOPO_MIN_H));
    const cs = getComputedStyle(panel);
    const inner = target - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    const head = panel.querySelector(".panel-head");
    const legend = document.querySelector(".topo-legend");
    const headH = head ? head.offsetHeight + 10 : 0;
    const legendH = legend ? legend.offsetHeight + 8 : 0;
    const h = inner - headH - legendH;
    return h > 200 ? h : 200;
  }

  function syncTopoRecentHeight() {
    const box = $("topoRecent");
    if (!box) return;
    if (!isCompact()) {
      box.style.maxHeight = "";
      return;
    }
    const body = $("topoBody");
    const legend = document.querySelector(".topo-legend");
    // The recent list is capped to the graph + legend height, then surplus
    // rows are dropped (not left behind a scrollbar) so the panel stays tight.
    // Fit is computed from measured row height, not a scrollHeight loop
    // (which can read a stale layout mid-render and over-prune).
    const h = (body?.offsetHeight || 0) + (legend ? legend.offsetHeight + 8 : 0);
    if (h <= 80) return;
    box.style.maxHeight = `${Math.round(h)}px`;
    const list = box.querySelector(".topo-recent-list");
    const head = box.querySelector(".topo-recent-head");
    const rows = list ? [...list.children] : [];
    if (!list || !rows.length) return;
    const total = Number(list.dataset.total) || rows.length;
    const cs = getComputedStyle(box);
    const pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const headH = head ? head.offsetHeight + 6 : 0;
    const avail = h - pad - headH;
    // Measure a row that can be visible right now (skip hidden ones).
    const sample = rows.find((r) => !r.hidden) || rows[0];
    const rowH = sample.offsetHeight || 46;
    const fit = Math.max(1, Math.floor((avail + gap) / (rowH + gap)));
    // Hide surplus rows instead of removing them, so a later re-measure (after
    // fonts/layout settle or on resize) can bring them back.
    rows.forEach((r, i) => { r.hidden = i >= fit; });
    const shown = Math.min(fit, rows.length);
    const note = head ? head.querySelector(".panel-note") : null;
    if (note) note.textContent = shown < total ? `${shown} / ${total} 条` : `${total} 条`;
  }

  function renderTopoRecent(snap) {
    const box = $("topoRecent");
    if (!box) return;
    clear(box);
    const recent = snap?.sections?.today?.recent;
    if (!Array.isArray(recent) || !recent.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.append(el("div", { class: "topo-recent-head" },
      el("h3", { text: "最近的请求" }),
      el("span", { class: "panel-note", text: `${recent.length} 条` }),
    ));
    const list = el("div", { class: "topo-recent-list", "data-total": String(recent.length) });
    // Compact single-line rows; the count matches the graph column height so
    // the list never overflows or stretches the topology panel.
    for (const r of recent.slice(0, 14)) {
      const ok = r.status === "ok";
      list.append(el("div", { class: "topo-recent-row", title: `${r.display || r.model}${r.provider ? ` · ${providerLabel(r.provider)}` : ""} · ${fmtTime(r.timestamp)}` },
        el("span", { class: "tr-model", text: r.display || r.model || "无" }),
        el("span", { class: "tr-io" },
          el("span", { class: "in", text: `↑${fmtInt(r.promptTokens)}` }),
          el("span", { class: "out", text: `↓${fmtInt(r.completionTokens)}` }),
        ),
        ok ? null : el("span", { class: "tr-err", text: "失败" }),
        el("span", { class: "tr-time", text: fmtAgo(r.timestamp) }),
      ));
    }
    box.append(list);
    syncTopoRecentHeight();
  }

  const renderTopology = keepFocus(function renderTopology(snap) {
    const body = $("topoBody");
    if (!body) return;
    syncTopoHeightToRail();
    renderTopoRecent(snap);
    const topo = snap?.sections?.topology;
    const note = $("topoNote");
    if (snap?.configured === false) {
      note.textContent = "";
      TOPO.nodes = [];
      TOPO.layout = null;
      TOPO.refs.clear();
      body.className = "topo-body";
      clear(body);
      setLoading(body, false);
      body.append(emptyBlock("尚未配置", "填写 10Router 地址与面板密码后显示渠道调用拓扑。"));
      $("topoDetails").hidden = true;
      return;
    }
    if (!topo) {
      const err = snap?.errors?.providers || snap?.errors?.settings;
      if (err) {
        body.className = "topo-body loading";
        clear(body);
        setLoading(body, false);
        body.append(errBox(err, "无法读取渠道拓扑"));
        note.textContent = "";
      }
      return;
    }
    const prevKey = TOPO.nodes.map((n) => n.provider).join(",");
    const nextKey = (topo.nodes || []).map((n) => n.provider).join(",");
    TOPO.nodes = topo.nodes || [];
    TOPO.live = topo.live || { active: [], lastProvider: "", errorProvider: "" };
    if (TOPO.selected && !TOPO.nodes.some((n) => n.provider === TOPO.selected)) TOPO.selected = "";
    note.textContent = TOPO.nodes.length ? `${TOPO.nodes.length} 个已启用渠道 · 点击节点看明细` : "";
    if (prevKey !== nextKey || !TOPO.svg || body.clientWidth !== TOPO.width) {
      buildTopologyDom();
    } else {
      applyTopoLive();
    }
  });

  function applyTopoStreamLive(live) {
    TOPO.live = live || { active: [], lastProvider: "", errorProvider: "" };
    if (TOPO.refs.size && document.body.contains(TOPO.svg)) applyTopoLive();
  }

  // usage charts & tables
  const FAMILY_COLORS = ["var(--brand)", "#4a7c59", "#7a6a9c", "#8a6d3b", "#5b7f95", "#9a5a5a", "#6c757d"];

  function renderBarChart(buckets) {
    if (!Array.isArray(buckets) || !buckets.length) return el("div", { class: "chart-empty", text: "这个时间范围内没有用量记录。" });
    const totals = buckets.map((b) => Number(b.tokens) || 0);
    const max = Math.max(1, ...totals);
    const families = new Map();
    for (const b of buckets) {
      for (const [k, v] of Object.entries(b.byModel || {})) families.set(k, (families.get(k) || 0) + (Number(v) || 0));
    }
    const topFams = [...families.entries()].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([k]) => k);
    const colorOf = (fam) => FAMILY_COLORS[topFams.indexOf(fam) % FAMILY_COLORS.length] || FAMILY_COLORS[FAMILY_COLORS.length - 1];

    const wrap = el("div", { class: "chart-wrap" });
    const cols = el("div", {
      class: "chart-cols",
      role: "group",
      "aria-label": `用量柱状图，共 ${buckets.length} 个时间段，峰值 ${fmtTokens(max)} tokens`,
    });
    // One line under the chart shows the bucket that has focus, the pointer or
    // the last tap, so the numbers do not depend on a hover tooltip.
    const readout = el("p", { class: "chart-readout", text: `峰值 ${fmtTokens(max)} tokens` });
    const show = (b) => { readout.textContent = `${b.label || ""} · ${fmtTokens(b.tokens)} tokens · ${fmtCost(b.cost)}`; };
    buckets.forEach((b, i) => {
      const col = el("div", {
        class: "chart-col",
        tabindex: i === 0 ? "0" : "-1",
        role: "img",
        "data-fkey": `chart-col-${i}`,
        "aria-label": `${b.label || ""}：${fmtTokens(b.tokens)} tokens，${fmtCost(b.cost)}`,
        title: `${b.label || ""} · ${fmtTokens(b.tokens)} tokens · ${fmtCost(b.cost)}`,
      });
      col.addEventListener("focus", () => {
        for (const c of cols.children) c.tabIndex = c === col ? 0 : -1;
        show(b);
      });
      col.addEventListener("pointerenter", () => show(b));
      col.addEventListener("click", () => show(b));
      const byModel = b.byModel || {};
      const fams = Object.keys(byModel).sort((x, y) => topFams.indexOf(x) - topFams.indexOf(y));
      let stacked = 0;
      for (const fam of fams) {
        const v = Number(byModel[fam]) || 0;
        if (v <= 0) continue;
        const h = Math.max(1, (v / max) * 100);
        stacked += v;
        col.append(el("div", {
          style: `height:${h.toFixed(2)}%;min-height:1px;background:${colorOf(fam)};border-radius:2px;`,
        }));
      }
      if (!stacked) col.append(el("div", { class: "chart-col-empty" }));
      cols.append(col);
    });
    // One tab stop for the whole chart; Left/Right move between buckets.
    cols.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      const list = [...cols.children];
      const i = list.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const next = e.key === "Home" ? list[0]
        : e.key === "End" ? list[list.length - 1]
        : list[(i + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length];
      next.focus();
    });
    wrap.append(cols, readout);

    // Axis labels as HTML (12px+, accessible) rather than tiny SVG text.
    const labelRow = el("div", {
      class: "chart-axis",
      "aria-hidden": "true",
    });
    const pick = [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1];
    const seen = new Set();
    for (const idx of pick) {
      if (seen.has(idx)) continue;
      seen.add(idx);
      labelRow.append(el("span", { text: buckets[idx].label || "" }));
    }
    wrap.append(labelRow);

    if (topFams.length) {
      const legend = el("div", { class: "chart-legend", "aria-hidden": "true" });
      for (const fam of topFams) {
        legend.append(el("span", null,
          el("i", { class: "sw", style: `background:${colorOf(fam)}` }),
          `${fam} · ${fmtTokens(families.get(fam))}`,
        ));
      }
      wrap.append(legend);
    }
    return wrap;
  }

  function dataTable(columns, rows, emptyText) {
    if (!rows.length) return el("div", { class: "chart-empty", text: emptyText });
    const table = el("table", { class: "data" });
    const thead = el("thead", null, el("tr", null,
      ...columns.map((c) => el("th", { class: c.num ? "num" : "", scope: "col", text: c.label })),
    ));
    const tbody = el("tbody");
    for (const r of rows) {
      const tr = el("tr");
      for (const c of columns) {
        const td = el("td", { class: c.num ? "num" : c.cls || "" });
        const val = c.render(r);
        if (val instanceof Node) td.append(val);
        else td.textContent = val ?? "无";
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    return el("div", { class: "table-wrap" }, table);
  }

  function usagePanelStats(u) {
    const grid = el("div", { class: "stat-grid" });
    const s = u.summary;
    const cell = (label, value, sub) => el("div", { class: "stat" },
      el("div", { class: "stat-label", text: label }),
      el("div", { class: "stat-value", text: value }),
      sub ? el("div", { class: "stat-sub", text: sub }) : null,
    );
    if (s) {
      grid.append(
        cell("请求", fmtInt(s.requests), s.gatewayRequests ? `其中网关 ${fmtInt(s.gatewayRequests)}` : "全部调用"),
        cell("Tokens", fmtTokens(s.tokens), `输入 ${fmtTokens(s.promptTokens)} · 输出 ${fmtTokens(s.completionTokens)}`),
        cell("估算成本", fmtCost(s.cost, { approx: true }), "估算，非实际账单"),
        cell("缓存 Tokens", fmtTokens(s.cachedTokens), s.promptTokens > 0 ? `占输入 ${((s.cachedTokens / (s.promptTokens + s.cachedTokens || 1)) * 100).toFixed(1)}%` : ""),
      );
    } else {
      grid.append(cell("请求", "无", ""), cell("Tokens", "无", ""), cell("估算成本", "无", ""), cell("缓存 Tokens", "无", ""));
    }
    return grid;
  }

  const renderUsage = keepFocus(function renderUsage() {
    const body = $("usageBody");
    clear(body);
    body.className = "";
    setLoading(body, false);
    const u = state.usage;
    const note = $("usageNote");
    if (!u) {
      note.textContent = "";
      setLoading(body, true);
      body.append(loadingBlock(4, "正在读取用量…"));
      return;
    }
    const errs = u.errors || {};
    const hardErr = errs.stats && errs.dashboard && errs.chart;
    if (hardErr) {
      note.textContent = "";
      body.append(errBox(errs.stats || errs.dashboard || errs.chart, "无法读取用量"));
      return;
    }
    const periodNames = { today: "今天", "7d": "近 7 天", "30d": "近 30 天" };
    note.textContent = `${periodNames[u.period] || u.period} · 刷新于 ${fmtTime(u.fetchedAt)}`;

    // Two columns in compact (overview + chart on the left, tables on the
    // right); flattened back to one flow in comfortable via display:contents.
    const frag = document.createDocumentFragment();
    const leftCol = el("div", { class: "usage-col is-left" });
    const rightCol = el("div", { class: "usage-col is-right" });
    const lifeCol = el("div", { class: "usage-col is-life" });
    const cols = el("div", { class: "usage-cols" }, leftCol, rightCol, lifeCol);
    leftCol.append(usagePanelStats(u));

    // Chart: per-bucket tokens, stacked by model family.
    const chart = u.chart;
    if (Array.isArray(chart) && chart.length) {
      leftCol.append(renderBarChart(chart));
    } else if (errs.chart) {
      leftCol.append(errBox(errs.chart, "无法读取趋势图"));
    }

    // Tables: top models, top providers (from stats), recent requests (today).
    const s = u.summary;
    const subhead = (text, extra) => el("div", { class: "subhead" }, el("h3", { text }), extra || null);
    const modelRows = s?.topModels || [];
    rightCol.append(subhead("模型用量"));
    rightCol.append(dataTable([
      { label: "模型", cls: "model", render: (r) => r.display + (r.provider ? ` · ${providerLabel(r.provider)}` : "") },
      { label: "请求", num: true, render: (r) => fmtInt(r.requests) },
      { label: "输入", num: true, render: (r) => fmtTokens(r.promptTokens) },
      { label: "输出", num: true, render: (r) => fmtTokens(r.completionTokens) },
      { label: "Tokens", num: true, render: (r) => fmtTokens(r.tokens) },
      { label: "成本", num: true, render: (r) => fmtCost(r.cost, { approx: true }) },
    ], modelRows, "该时间范围内没有模型调用记录。"));

    const provRows = s?.topProviders || [];
    if (provRows.length) {
      rightCol.append(subhead("供应商用量"));
      rightCol.append(dataTable([
        {
          label: "供应商", cls: "model",
          render: (r) => {
            const name = providerLabel(r.provider);
            return el("span", { class: "pname-inline" }, name,
              r.active > 0 ? el("span", { class: "live-tag", title: `${r.active} 个请求在途` }, `${r.active} 在途`) : null);
          },
        },
        { label: "请求", num: true, render: (r) => fmtInt(r.requests) },
        { label: "Tokens", num: true, render: (r) => fmtTokens(r.tokens) },
        { label: "成本", num: true, render: (r) => fmtCost(r.cost, { approx: true }) },
      ], provRows, "没有供应商用量。"));
    }

    // Who is calling what: usage per virtual key (name + masked value only).
    const keyRows = s?.byKey || [];
    if (keyRows.length) {
      rightCol.append(subhead("按 Key 用量", el("span", { class: "subhead-note", text: "只显示名称与掩码" })));
      rightCol.append(dataTable([
        {
          label: "Key",
          render: (r) => el("span", { class: "key-name" },
            el("span", { text: r.name === "Local (No API Key)" ? "无 Key（本地调用）" : r.name }),
            r.masked && r.masked !== r.name ? el("span", { class: "key-masked", text: r.masked }) : null,
          ),
        },
        { label: "请求", num: true, render: (r) => fmtInt(r.requests) },
        { label: "Tokens", num: true, render: (r) => fmtTokens(r.tokens) },
        { label: "成本", num: true, render: (r) => fmtCost(r.cost, { approx: true }) },
        { label: "主要模型", render: (r) => `${(r.models || []).slice(0, 2).map((m) => m.model).join("、")}${(r.models || []).length > 2 ? ` 等 ${(r.models || []).length} 个` : ""}` },
      ], keyRows, "该时间范围内没有 Key 用量记录。"));
    }

    if (u.period === "today" && s?.recent?.length) {
      rightCol.append(subhead("最近请求", el("span", { class: "subhead-note", text: "最近 " + Math.min(s.recent.length, 10) + " 条" })));
      rightCol.append(dataTable([
        { label: "时间", render: (r) => fmtTime(r.timestamp) },
        { label: "模型", cls: "model", render: (r) => r.display + (r.provider ? ` · ${providerLabel(r.provider)}` : "") },
        { label: "输入", num: true, render: (r) => fmtInt(r.promptTokens) },
        { label: "输出", num: true, render: (r) => fmtInt(r.completionTokens) },
        { label: "状态", render: (r) => el("span", { class: `chip ${r.status === "ok" ? "ok" : "bad"}` }, r.status) },
      ], s.recent.slice(0, 10), "今天还没有请求记录。"));
    }

    // Lifetime from dashboard (range-independent).
    const d = u.dashboard;
    if (d) {
      const grid = el("div", { class: "stat-grid" });
      const cell = (label, value, sub) => el("div", { class: "stat" },
        el("div", { class: "stat-label", text: label }),
        el("div", { class: "stat-value", text: value }),
        sub ? el("div", { class: "stat-sub", text: sub }) : null,
      );
      grid.append(
        cell("累计请求", fmtInt(d.totalRequests), d.currentStreak ? `连续活跃 ${d.currentStreak} 天` : ""),
        cell("累计 Tokens", fmtTokens(d.totalTokens), d.peakDate ? `峰值 ${fmtTokens(d.peakTokens)}（${d.peakDate}）` : ""),
        cell("最常用模型", d.topModel?.model || "无", d.topModel ? `${providerLabel(d.topModel.provider) || "未知供应商"} · ${fmtTokens(d.topModel.tokens)}` : "近 7 天无数据"),
        cell("缓存命中率", d.cacheHitRate == null ? "无" : `${d.cacheHitRate}%`, d.cacheHitRate == null ? "暂无样本" : "按真实缓存请求估算"),
      );
      lifeCol.append(subhead("实例累计"));
      lifeCol.append(grid);
    }

    if (errs.dashboard) lifeCol.append(errBox(errs.dashboard, "实例累计数据不可读"));
    if (errs.chart) leftCol.append(errBox(errs.chart, "趋势图不可读"));

    frag.append(cols);
    body.append(frag);
  });

  // quotas
  const QUOTA_NAME_ZH = {
    "Total Points": "总积分",
    Monthly: "每月",
    "Monthly Credits": "月度额度",
    Weekly: "每周",
    Rolling: "滚动",
    "session (5h)": "滚动",
    "Balance": "余额",
    "Resource Package": "资源包",
    "资源包": "资源包",
  };
  function quotaNameZh(name) {
    const raw = String(name || "").trim();
    if (!raw) return "";
    if (QUOTA_NAME_ZH[raw]) return QUOTA_NAME_ZH[raw];
    let m = /^Bonus Pack (\d+)$/.exec(raw);
    if (m) return `赠送包 ${m[1]}`;
    m = /^Monthly (\d+)$/.exec(raw);
    if (m) return `每月 ${m[1]}`;
    m = /^Balance\s*\((.+)\)$/i.exec(raw);
    if (m) return `余额 (${m[1]})`;
    m = /^Voucher\s*\((.+)\)$/i.exec(raw);
    if (m) return `代金券 (${m[1]})`;
    return raw;
  }
  function fmtNum(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }
  function fmtCountdown(iso) {
    if (!iso) return "";
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return "";
    const s = Math.max(0, Math.round((t - Date.now()) / 1000));
    if (s >= 86400) return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
    if (s >= 3600) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 60)}m${s % 60}s`;
  }
  function quotaDateWord(row, resetAt, opts = {}) {
    const refills = row?.resets === true;
    if (!resetAt) return "";
    const t = new Date(resetAt).getTime();
    if (!Number.isFinite(t)) return "";
    if (opts.usedUp) return `${fmtShortDate(resetAt)} ${refills ? "重置" : "到期"}`;
    if (t <= Date.now()) return `${fmtShortDate(resetAt)} 已过期`;
    return `${fmtCountdown(resetAt)}后${refills ? "重置" : "过期"}`;
  }
  function fmtShortDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // 10Router's segmented pack bar: one segment per live pack, earliest expiry
  // first, stepped opacity, one calm green (red only when the whole pool is
  // nearly gone).
  function poolBar(pool) {
    const segs = pool?.segments || [];
    const tips = [];
    const summary = `${pool.liveCount} 个包，剩余 ${fmtNum(pool.poolRemaining)} / ${fmtNum(pool.poolTotal)}`;
    const track = el("div", { class: "qpool-bar", role: "img", "aria-label": summary });
    for (const seg of segs) {
      const tip = [
        quotaNameZh(seg.name),
        `剩余 ${fmtNum(seg.remaining)} / ${fmtNum(seg.total)}`,
        seg.resetAt ? quotaDateWord(seg, seg.resetAt, { usedUp: seg.remaining <= 0 }) : null,
      ].filter(Boolean).join("，");
      tips.push(tip);
      track.append(el("span", {
        class: "qpool-seg",
        title: tip,
        "data-tip": tip,
        style: `flex:${Math.max(0, seg.remaining / Math.max(1, pool.poolTotal)).toFixed(4)} 1 0;opacity:${seg.alpha};`,
      }));
    }
    const spent = pool.poolTotal > 0 ? Math.max(0, 1 - pool.poolRemaining / pool.poolTotal) : 0;
    if (spent > 0) track.append(el("span", { class: "qpool-seg is-empty", "aria-hidden": "true", style: `flex:${spent.toFixed(4)} 1 0;` }));
    track.classList.toggle("is-bad", pool.poolPct > 0 && pool.poolPct < 10);
    // The bar's accessible name carries the whole breakdown; one line under
    // it shows the pointed pack on hover or tap, so the numbers do not
    // depend on a tooltip.
    const all = tips.join("；");
    if (all) track.setAttribute("aria-label", `${summary}：${all}`);
    const readout = el("p", { class: "qpool-readout", hidden: true });
    track.addEventListener("pointerover", (e) => {
      const tip = e.target.closest(".qpool-seg")?.dataset.tip;
      if (tip) { readout.textContent = tip; readout.hidden = false; }
    });
    track.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") readout.hidden = true; });
    return el("div", { class: "qpool-bar-wrap" }, track, readout);
  }

  function quotaIcon(c) {
    const ico = el("span", { class: "q-ico", "aria-hidden": "true", style: c.providerColor ? `color:${c.providerColor};background:${c.providerColor}1a;` : "" });
    if (c.providerIcon) {
      const img = el("img", { alt: "", width: "26", height: "26", loading: "lazy", decoding: "async" });
      img.src = `/api/icon/${encodeURIComponent(c.providerIcon)}?k=${encodeURIComponent(KEY)}`;
      img.addEventListener("error", () => {
        img.remove();
        iconText(ico, c.providerTextIcon || "?");
      });
      ico.append(img);
    } else {
      iconText(ico, c.providerTextIcon || "?");
    }
    return ico;
  }

  function quotaChip(q) {
    if (q.error) return el("span", { class: "chip bad" }, el("i", { class: "dot" }), "读取失败");
    if (q.message) return el("span", { class: "chip" }, el("i", { class: "dot" }), "无数据");
    if (q.limitReached) return el("span", { class: "chip bad" }, el("i", { class: "dot" }), "已用尽");
    if (!q.quotas?.length) return el("span", { class: "chip" }, el("i", { class: "dot" }), "无配额");
    // A pool card's headline is the pool itself, so its health is the pool's
    // share left: a drained one-shot grant inside the list must not paint
    // the whole card "0%". Other cards judge by their worst live row.
    let worst = 100;
    let any = false;
    const pool = q.pool;
    if (pool && pool.hasPool && pool.poolTotal > 0) {
      any = true;
      worst = Math.max(0, Math.min(100, Math.round(pool.poolPct)));
    } else {
      for (const row of q.quotas) {
        const total = Number(row.total) || 0;
        const remain = Math.max(0, total - (Number(row.used) || 0));
        if (total > 0 && remain <= 0 && row.recurring !== true) continue;
        if (row.remainingPct != null) { any = true; worst = Math.min(worst, row.remainingPct); }
      }
    }
    if (!any) return el("span", { class: "chip" }, el("i", { class: "dot" }), "有配额");
    if (worst <= 10) return el("span", { class: "chip bad" }, el("i", { class: "dot" }), `剩 ${worst}%`);
    if (worst <= 20) return el("span", { class: "chip warn" }, el("i", { class: "dot" }), `剩 ${worst}%`);
    return el("span", { class: "chip ok" }, el("i", { class: "dot" }), `剩 ${worst}%`);
  }

  // Per-pack detail rows (a compact table, hidden until "逐包明细" is opened).
  function quotaDetailTable(c) {
    const rows = (c.quotas || []).filter((r) => !/total|aggregate|summary|^总/i.test(String(r.name || "")));
    if (!rows.length) return el("div", { class: "quota-foot", text: "没有逐包明细。" });
    const table = el("table", { class: "data quota-table" });
    table.append(el("thead", null, el("tr", null,
      el("th", { scope: "col", text: "包 / 窗口" }),
      el("th", { scope: "col", class: "num", text: "剩余 / 总量" }),
      el("th", { scope: "col", text: "时间" }),
    )));
    const tbody = el("tbody");
    for (const r of rows) {
      const total = Number(r.total) || 0;
      const used = Number(r.used) || 0;
      const remain = Math.max(0, total - used);
      const pct = total > 0 ? Math.min(100, Math.max(0, (remain / total) * 100)) : 0;
      const usedUp = total > 0 && remain <= 0 && r.recurring !== true;
      const val = r.unlimited ? "不限" : `${fmtNum(remain)} / ${fmtNum(total)}`;
      const dateText = r.resetAt
        ? (usedUp ? `${fmtShortDate(r.resetAt)} ${r.recurring === false ? "到期" : "重置"}` : quotaDateWord({ resets: r.recurring !== false }, r.resetAt))
        : "无";
      tbody.append(el("tr", null,
        el("td", { class: "q-name" }, quotaNameZh(r.name)),
        el("td", { class: "num" }, val,
          total > 0 ? el("span", { class: `q-mini-bar${pct > 0 && pct < 10 ? " is-bad" : ""}` }, el("i", { style: `width:${pct}%` })) : null),
        el("td", { class: "q-when", text: dateText }),
      ));
    }
    table.append(tbody);
    return el("div", { class: "table-wrap" }, table);
  }

  // One card's quota body (between header and footer), mirroring 10Router's
  // QuotaPackBar: pool total + X/Y, segmented bar, pack count + soonest pack,
  // cycle-window rows, then the collapsed-by-default per-pack details.
  function quotaCardBody(c) {
    const frag = document.createDocumentFragment();
    if (c.error) {
      frag.append(el("div", { class: "quota-msg is-bad", text: c.error }));
      return frag;
    }
    if (c.message) {
      const msg = /usage api not implemented/i.test(c.message)
        ? "10Router 暂不支持查询该渠道的配额。"
        : c.message;
      frag.append(el("div", { class: "quota-msg", text: msg }));
      return frag;
    }
    if (!c.quotas.length) {
      frag.append(el("div", { class: "quota-msg", text: "该渠道没有返回配额窗口。" }));
      return frag;
    }
    const pool = c.pool;
    if (!pool) return frag;

    if (pool.hasPool) {
      const big = pool.poolIsSettledBalance ? fmtNum(pool.poolRemaining) : fmtNum(pool.poolRemaining);
      const right = pool.poolIsSettledBalance
        ? (pool.compactWindow
            ? `${fmtNum(pool.compactWindow.remaining)} · ${quotaDateWord({ resets: true }, pool.compactWindow.resetAt)}`
            : "")
        : `${fmtNum(pool.poolRemaining)} / ${fmtNum(pool.poolTotal)}`;
      const row = el("div", { class: "qpool-top" },
        el("span", { class: "qpool-num" },
          svgIcon(["M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z", "M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"], 12),
          el("b", { text: big }),
          pool.poolIsSettledBalance && pool.poolUnit ? el("span", { class: "qpool-unit", text: `（${pool.poolUnit}）` }) : null,
        ),
        el("span", { class: "qpool-right", text: right }),
      );
      frag.append(row);

      if (!pool.poolIsSettledBalance) frag.append(poolBar(pool));

      // Meta line under the bar.
      const meta = el("div", { class: "qpool-meta" });
      const soonest = pool.meta?.soonest;
      const left = pool.poolIsSettledBalance
        ? (pool.meta?.settledName ? quotaNameZh(pool.meta.settledName) : "")
        : (pool.liveCount ? `${pool.liveCount} 个资源包（可用）` : `${pool.spentCount} 个资源包已耗尽`);
      meta.append(el("span", { class: "qmeta-left", text: left }));
      if (soonest) {
        // Same two readings as 10Router: a live pack → "✦ amount countdown";
        // a drained window → its name + countdown (a bare 0 would read as if
        // the whole pool were empty).
        const soonestText = soonest.remaining > 0
          ? `✦ ${fmtNum(soonest.remaining)}  ${quotaDateWord(soonest, soonest.resetAt, { usedUp: false })}`
          : `${quotaNameZh(soonest.name)}  ${quotaDateWord({ resets: soonest.resets === true }, soonest.resetAt)}`;
        meta.append(el("span", { class: "qmeta-right", text: soonestText }));
      }
      frag.append(meta);
    }

    // Cycle windows not folded into the pool (rolling / weekly / plan monthly).
    for (const w of pool.windows || []) {
      if (pool.compactWindow && w.name === pool.compactWindow.name) continue;
      const pct = w.pct;
      const kind = pct > 0 && pct < 10 ? "bad" : pct <= 25 ? "warn" : "";
      frag.append(el("div", { class: "quota-row" },
        el("div", { class: "qtop" },
          el("span", { class: "qlabel", text: quotaNameZh(w.name) }),
          el("span", { class: "qval", text: `${fmtNum(w.remaining)} / ${fmtNum(w.total)}` }),
        ),
        el("div", { class: `bar ${kind}`, role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct)), "aria-label": `${quotaNameZh(w.name)} 剩余 ${Math.round(pct)}%` },
          el("i", { style: `width:${pct.toFixed(1)}%` })),
        w.resetAt ? el("div", { class: "quota-foot", text: quotaDateWord(w, w.resetAt) }) : null,
      ));
    }
    return frag;
  }

  // "Resets first" ranks a card by the deadline its meta line counts down to
  // (pool.countdowns, earliest first): the first one still ahead of now, and a
  // card with no such date sinks to the end. Enabled accounts stay ahead of
  // disabled ones in both orders, as they are by default.
  function quotaResetTime(c, now) {
    return (c.pool?.countdowns || []).find((t) => t > now) ?? Number.POSITIVE_INFINITY;
  }
  function orderedQuotaConnections(connections) {
    if (state.quotaSort !== "resets") return connections;
    const now = Date.now();
    return connections
      .map((c) => ({
        c,
        off: c.active ? 0 : 1,
        time: quotaResetTime(c, now),
        provider: c.providerName || c.provider || "",
        name: c.name || "",
      }))
      .sort((a, b) =>
        a.off - b.off
        // Compare the values, not the difference: Infinity - Infinity is NaN,
        // and a NaN comparator result would skip the tie-break below.
        || (a.time !== b.time ? a.time - b.time : 0)
        || a.provider.localeCompare(b.provider, "zh-CN")
        || a.name.localeCompare(b.name, "zh-CN"))
      .map((d) => d.c);
  }
  function syncQuotaSortBtn() {
    const btn = $("btnQuotaSort");
    if (!btn) return;
    const on = state.quotaSort === "resets";
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    btn.title = on ? "已按最早的配额重置或到期时间排序，点击恢复默认顺序" : "按最早的配额重置或到期时间排序";
  }
  function setQuotaSort(mode, { save = false } = {}) {
    const next = QUOTA_SORTS.includes(mode) ? mode : "default";
    const changed = next !== state.quotaSort;
    state.quotaSort = next;
    try { localStorage.setItem(QUOTA_SORT_KEY, next); } catch { /* ignore */ }
    syncQuotaSortBtn();
    if (changed && state.quotasLoaded) renderQuotas();
    if (save) api("/api/config", { method: "POST", body: { quotaSort: next } }).catch(() => {});
  }

  const renderQuotas = keepFocus(function renderQuotas() {
    const body = $("quotasBody");
    clear(body);
    body.className = "";
    setLoading(body, false);
    const note = $("quotasNote");
    const q = state.quotas;
    const allBtn = $("btnQuotasAll");
    const sortBtn = $("btnQuotaSort");
    if (!state.quotasLoaded) {
      note.textContent = "";
      if (allBtn) allBtn.hidden = true;
      if (sortBtn) sortBtn.hidden = true;
      setLoading(body, true);
      body.append(loadingBlock(3, "正在读取渠道配额…"));
      return;
    }
    if (!q || q.ok === false) {
      note.textContent = "";
      if (allBtn) allBtn.hidden = true;
      if (sortBtn) sortBtn.hidden = true;
      body.append(errBox(q?.error || { message: "配额接口不可用" }, "无法读取渠道配额"));
      return;
    }
    if (!q.connections.length) {
      note.textContent = "";
      if (allBtn) allBtn.hidden = true;
      if (sortBtn) sortBtn.hidden = true;
      body.append(emptyBlock("没有可查询配额的账号", "10Router 只为支持配额查询的渠道返回配额数据（如 Claude、Antigravity、GitHub 等）。"));
      return;
    }
    note.textContent = `${q.connections.length} 个账号 · 刷新于 ${fmtTime(q.fetchedAt)}`;
    if (sortBtn) {
      sortBtn.hidden = false;
      syncQuotaSortBtn();
    }
    const grid = el("div", { class: "quota-grid" });
    let anyDetails = false;
    for (const c of orderedQuotaConnections(q.connections)) {
      const pool = c.pool;
      const detailCount = pool?.detailCount || 0;
      const showDetails = !!pool?.needsDetails && detailCount > 0;
      if (showDetails) anyDetails = true;
      const expanded = state.quotaExpanded.has(c.id);

      const card = el("div", { class: `quota-card${c.active ? "" : " is-off"}`, "data-conn-id": c.id });
      // Header: icon + provider name + account name, badge on the right.
      card.append(el("div", { class: "q-head" },
        quotaIcon(c),
        el("div", { class: "q-head-text" },
          el("div", { class: "q-provider", text: c.providerName || c.provider }),
          el("div", { class: "q-account" }, c.name, c.plan ? el("span", { class: "q-plan", text: c.plan }) : null),
        ),
        el("span", { class: "qbadge" }, quotaChip(c)),
      ));
      card.append(el("div", { class: "q-body" }, quotaCardBody(c)));

      if (showDetails) {
        const toggle = el("button", {
          class: "q-toggle",
          type: "button",
          "data-fkey": `q-toggle-${c.id}`,
          "aria-expanded": expanded ? "true" : "false",
          "aria-controls": `q-det-${c.id}`,
        },
          CHEV(),
          el("span", { text: "逐包明细" }),
          el("span", { class: "q-toggle-count", text: `(${detailCount})` }),
        );
        const det = el("div", { class: "q-details", id: `q-det-${c.id}`, hidden: !expanded });
        if (expanded) det.append(quotaDetailTable(c));
        toggle.addEventListener("click", () => {
          const nowExpanded = !state.quotaExpanded.has(c.id);
          if (nowExpanded) state.quotaExpanded.add(c.id);
          else state.quotaExpanded.delete(c.id);
          persistQuotaExpanded();
          toggle.setAttribute("aria-expanded", nowExpanded ? "true" : "false");
          if (nowExpanded) {
            if (!det.firstChild) det.append(quotaDetailTable(c));
            det.hidden = false;
          } else {
            det.hidden = true;
          }
          updateQuotasAllBtn();
        });
        card.append(toggle, det);
      }
      grid.append(card);
    }
    body.append(grid);
    if (allBtn) {
      allBtn.hidden = !anyDetails;
      updateQuotasAllBtn();
    }
  });

  function updateQuotasAllBtn() {
    const btn = $("btnQuotasAll");
    if (!btn || btn.hidden) return;
    const ids = (state.quotas?.connections || []).filter((c) => {
      const p = c.pool;
      return p && p.needsDetails && (p.detailCount || 0) > 0;
    }).map((c) => c.id);
    const allOpen = ids.length > 0 && ids.every((id) => state.quotaExpanded.has(id));
    btn.textContent = allOpen ? "收起全部" : "展开全部";
  }

  function renderAbout(snap) {
    const s = snap?.sections || {};
    $("metaVersion").textContent = s.version?.current ? (s.version.hasUpdate ? `${s.version.current} → ${s.version.latest}` : s.version.current) : "无";
    $("metaDriver").textContent = s.health?.driver || "无";
    $("metaFetched").textContent = snap?.fetchedAt ? fmtTime(snap.fetchedAt) : "无";
    $("endpointLabel").textContent = snap?.endpoint || "未配置";
    $("endpointLabel").title = snap?.endpoint || "";
  }

  // Section navigation: highlight the section currently in view and make the
  // links land right under the sticky top bar.
  let navObserver = null;
  let navLinks = null;
  function refreshSectionNav() {
    if (!navLinks) return;
    // The observer keeps watching hidden sections too; that is harmless because
    // a displayed:none section never intersects. Just make sure the current
    // highlight is not stuck on a panel that was switched off.
    const cur = navLinks.find((a) => a.getAttribute("aria-current") === "true");
    if (cur && cur.hidden) cur.removeAttribute("aria-current");
  }
  function initSectionNav() {
    const links = [...document.querySelectorAll(".secnav a")];
    if (!links.length) return;
    navLinks = links;
    const sections = links
      .map((a) => document.getElementById(a.getAttribute("href").slice(1)))
      .filter(Boolean);
    for (const a of links) {
      a.addEventListener("click", (e) => {
        const id = a.getAttribute("href").slice(1);
        const t = document.getElementById(id);
        if (!t || t.hasAttribute("data-hidden-panel")) return;
        e.preventDefault();
        const barH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-h")) || 56;
        const top = t.getBoundingClientRect().top + window.scrollY - barH - 12;
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.scrollTo({ top: Math.max(0, top), behavior: calm ? "auto" : "smooth" });
        history.replaceState(null, "", "#" + id);
      });
    }
    if (typeof IntersectionObserver !== "function") return;
    const setCurrent = (id) => {
      for (const a of links) {
        if (a.getAttribute("href") === "#" + id) a.setAttribute("aria-current", "true");
        else a.removeAttribute("aria-current");
      }
    };
    navObserver = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (vis.length) setCurrent(vis[0].target.id);
    }, { rootMargin: "-72px 0px -55% 0px", threshold: 0 });
    for (const s of sections) navObserver.observe(s);
    window.addEventListener("hashchange", () => {
      const id = location.hash.slice(1);
      if (id) setCurrent(id);
    });
  }

  // active model families (10Router endpoint-page digest card)
  let FAMILIES = [];

  function familyIconEl(icon) {
    const ico = el("span", { class: "fam-ico", "aria-hidden": "true" });
    if (icon) {
      const img = el("img", { alt: "", width: "18", height: "18", loading: "lazy", decoding: "async" });
      img.src = `/api/icon/feige-${encodeURIComponent(icon)}.png?k=${encodeURIComponent(KEY)}`;
      img.addEventListener("error", () => {
        img.remove();
        ico.textContent = icon.slice(0, 2).toUpperCase();
      });
      ico.append(img);
    } else {
      ico.textContent = "…";
    }
    return ico;
  }

  function renderFamilies(snap) {
    const body = $("familiesBody");
    if (!body) return;
    clear(body);
    body.className = "";
    setLoading(body, false);
    const note = $("familiesNote");
    const err = snap?.errors?.keys;
    if (snap?.configured === false) {
      note.textContent = "";
      body.append(emptyBlock("尚未配置", "填写 10Router 地址与面板密码后显示活跃模型家族。"));
      return;
    }
    if (err) {
      note.textContent = "";
      body.append(errBox(err, "无法读取活跃模型家族"));
      return;
    }
    const fams = Array.isArray(snap?.sections?.families) ? snap.sections.families : null;
    if (!fams) {
      note.textContent = "";
      body.append(emptyBlock("尚未加载", "等待第一次快照"));
      return;
    }
    FAMILIES = fams;
    if (!fams.length) {
      note.textContent = "活跃 0";
      body.append(emptyBlock("今日没有模型调用", "有请求经过 10Router 后，这里按厂商家族汇总模型用量。"));
      return;
    }
    note.textContent = `活跃 ${fams.length}`;
    const grid = el("div", { class: "fam-grid" });
    for (const f of fams) {
      const card = el("section", { class: "fam-card" });
      card.append(el("div", { class: "fam-head" },
        familyIconEl(f.icon),
        el("span", { class: "fam-name", text: f.label, title: f.label }),
        el("span", { class: "fam-total", text: `${fmtInt(f.requests)} 次 · ${fmtTokens(f.tokens)} Token` }),
      ));
      const list = el("div", { class: "fam-models" });
      for (const m of f.models || []) {
        list.append(el("div", { class: "fam-model", title: m.raw !== m.display ? m.raw : "" },
          el("span", { class: "fm-name", text: m.display }),
          el("span", { class: "fm-stat", text: `${fmtInt(m.requests)} 次 · ${fmtTokens(m.tokens)} Token` }),
        ));
      }
      card.append(list);
      grid.append(card);
    }
    body.append(grid);
  }

  function applySnapshot(snap) {
    state.snapshot = snap;
    renderKpis(snap);
    renderTopology(snap);
    renderFamilies(snap);
    renderBreakers(snap);
    renderProviders(snap);
    renderAbout(snap);

    const errs = snap?.errors || {};
    if (snap?.configured === false) {
      setConnBadge("warn", "未配置");
      showBanner("info", "先配置 10Router 地址", "填写 10Router 的根地址与面板密码后即可开始只读监控。", "打开设置", openConfig);
      return;
    }
    const hasAny = Object.keys(snap?.sections || {}).length > 0;
    if (!snap?.ok && !hasAny) {
      setConnBadge("bad", "不可达");
      const first = errs.health || errs.providers || errs.today || Object.values(errs)[0];
      const needAuth = first?.code === "auth-required" || first?.code === "auth-failed";
      showBanner("bad",
        needAuth ? "需要 10Router 面板密码" : "无法读取 10Router",
        first?.message || "实例没有返回数据。",
        needAuth ? "填写密码" : "打开设置",
        openConfig);
      return;
    }
    if (errs.auth?.code === "auth-required" || errs.providers?.code === "auth-required") {
      setConnBadge("warn", "需要密码");
      showBanner("warn", "部分接口需要面板密码", "填写 10Router 面板密码后才能读取账号与用量。", "填写密码", openConfig);
      return;
    }
    if (errs.providers?.code === "auth-failed" || errs.today?.code === "auth-failed") {
      setConnBadge("warn", "密码失效");
      showBanner("warn", "面板密码校验失败", errs.providers?.message || errs.today?.message || "请更新面板密码。", "更新密码", openConfig);
      return;
    }
    const partial = Object.keys(errs).length > 0;
    if (partial) {
      setConnBadge("warn", "部分可读");
      const names = { health: "健康检查", auth: "登录状态", version: "版本", settings: "设置", providers: "账号", today: "今日用量", keys: "API 密钥摘要" };
      const list = Object.entries(errs).map(([k, e]) => `${names[k] || k}：${e.message}`).join("；");
      showBanner("warn", "部分数据读取失败", list, "重试", () => refreshAll(true));
      return;
    }
    setConnBadge("ok", "已连接");
    hideBanner();
  }

  // duty (值守): what needs attention now, and what happened
  // The local service samples 10Router in the background and keeps an event
  // log; this panel shows the open items ("需要处理") beside that log, so the
  // reader sees a fault on arrival and can read what happened while away.
  const DUTY_PREVIEW = 6;
  const ISSUE_TONE = { critical: 3, high: 2, medium: 1, info: 0 };
  const SEVERITY_ZH = { critical: "严重", high: "严重", medium: "注意", info: "提示" };
  // Timestamp until which "清空记录" confirms instead of clearing.
  let dutyClearArmed = 0;
  function fmtSpan(ms) {
    if (!Number.isFinite(ms) || ms < 60_000) return "不到 1 分钟";
    const m = Math.floor(ms / 60_000);
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} 小时${m % 60 ? ` ${m % 60} 分` : ""}`;
    return `${Math.floor(h / 24)} 天${h % 24 ? ` ${h % 24} 小时` : ""}`;
  }
  // HH:mm today, M/D HH:mm for anything older.
  function fmtStamp(iso) {
    if (!iso) return "无";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "无";
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? fmtTime(iso).slice(0, 5) : fmtDateTime(iso);
  }
  const msUntil = (iso) => {
    const t = new Date(iso).getTime();
    return Number.isFinite(t) ? t : 0;
  };

  const renderDuty = keepFocus(function renderDuty(d, errMsg) {
    const body = $("dutyBody");
    const badge = $("dutyBadge");
    if (!body || !badge) return;
    const note = $("dutyNote");
    const panel = $("duty");
    clear(body);
    body.className = "duty-body";
    setLoading(body, false);
    const setBadge = (kind, text) => {
      badge.className = `badge ${kind ? `is-${kind}` : ""}`;
      $("dutyBadgeText").textContent = text;
    };
    if (!d) {
      note.textContent = "";
      setBadge(errMsg ? "bad" : "", errMsg ? "读取失败" : "等待采样");
      body.append(errBox({ message: errMsg || "等待第一次采样。" }, "值守记录暂不可读"));
      return;
    }
    const issues = Array.isArray(d.issues) ? d.issues : [];
    // The two lists split by state so nothing is said twice: "需要处理" holds
    // what is still open, "最近事件" what has ended (plus sampling gaps).
    const events = (Array.isArray(d.events) ? d.events : []).filter((e) => e.end !== null);
    const actionable = issues.filter((i) => i.severity !== "info").length;
    const worst = issues.reduce((rank, i) => Math.max(rank, ISSUE_TONE[i.severity] ?? -1), -1);
    if (worst === 3) setBadge("bad", "实例异常");
    else if (actionable) setBadge("warn", `${actionable} 项需要处理`);
    else setBadge("ok", issues.length ? "运行正常" : "一切正常");
    const everySec = (d.intervalMs || 30_000) / 1000;
    note.textContent = d.lastSampleAt
      ? `最近采样 ${fmtAgo(d.lastSampleAt)} · 后台每 ${everySec >= 1 ? Math.round(everySec) : everySec.toFixed(1)} 秒`
      : "尚未采样";

    const grid = el("div", { class: "duty-grid" });

    // 需要处理
    const issuesCol = el("div", { class: "duty-col" });
    issuesCol.append(el("div", { class: "subhead" },
      el("h3", { text: "需要处理" }),
      el("span", { class: "subhead-note", text: issues.length ? `${issues.length} 项` : "" }),
    ));
    if (!issues.length) {
      issuesCol.append(el("div", { class: "duty-empty" },
        el("span", { class: "duty-empty-dot", "aria-hidden": "true" }),
        state.snapshot?.configured === false ? "填写 10Router 地址后开始值守" : "当前没有需要处理的事项",
      ));
    } else {
      const list = el("ul", { class: "duty-list" });
      for (const i of issues) {
        const meta = [];
        if (i.detail) meta.push(i.detail);
        if (i.until) meta.push(`至 ${fmtStamp(i.until)}`);
        list.append(el("li", { class: `duty-item is-${i.severity}` },
          el("span", { class: "duty-sev", text: SEVERITY_ZH[i.severity] || "提示" }),
          el("div", { class: "duty-item-main" },
            el("div", { class: "duty-item-title" }, i.title, i.subject ? el("span", { class: "duty-subject", text: i.subject }) : null),
            meta.length ? el("div", { class: "duty-item-meta", text: meta.join(" · ") }) : null,
          ),
          el("span", { class: "duty-since", text: `已持续 ${fmtSpan(Date.now() - msUntil(i.since))}` }),
        ));
      }
      issuesCol.append(list);
    }

    // 最近事件
    // Narrow screens start with the list folded: the issues come first, the
    // history is one tap away.
    panel.classList.toggle("is-events-open", state.dutyEventsOpen === true);
    const eventsCol = el("div", { class: "duty-col" });
    const tools = el("span", { class: "duty-tools" });
    if (events.length > DUTY_PREVIEW || window.innerWidth <= 640) {
      tools.append(el("button", {
        class: "btn duty-toggle", type: "button",
        "data-duty-toggle": "",
        "data-fkey": "duty-toggle",
        "aria-expanded": state.dutyEventsOpen === true ? "true" : "false",
        onclick: () => {
          state.dutyEventsOpen = state.dutyEventsOpen !== true;
          renderDuty(d);
        },
      }, state.dutyEventsOpen === true ? "收起" : `查看最近事件（${events.length}）`));
    }
    if (events.length) {
      tools.append(el("button", {
        class: "btn duty-clear", type: "button",
        "data-duty-clear": "",
        "data-fkey": "duty-clear",
        text: Date.now() < dutyClearArmed ? "确认清空" : "清空记录",
      }));
    }
    eventsCol.append(el("div", { class: "subhead" },
      el("h3", { text: "最近事件" }),
      el("span", { class: "subhead-note", text: events.length ? `最新 ${events.length} 条` : "" }),
      tools,
    ));
    if (!events.length) {
      eventsCol.append(el("div", { class: "duty-empty" }, "还没有已结束的事件"));
    } else {
      const all = state.dutyExpanded || window.innerWidth <= 640;
      const shown = all ? events : events.slice(0, DUTY_PREVIEW);
      const list = el("ol", { class: "duty-events" });
      for (const e of shown) {
        const open = e.end === null;
        const ms = (open ? Date.now() : msUntil(e.end)) - msUntil(e.start);
        const gap = e.kind === "gap";
        list.append(el("li", { class: `duty-event is-${e.severity}${gap ? " is-gap" : ""}` },
          el("time", { class: "duty-time", datetime: e.start, text: fmtStamp(e.start) }),
          el("span", { class: "duty-sev", text: gap ? "中断" : SEVERITY_ZH[e.severity] || "提示" }),
          el("div", { class: "duty-event-main" },
            el("div", { class: "duty-event-title" }, e.title, !gap && e.subject ? el("span", { class: "duty-subject", text: e.subject }) : null),
            gap ? el("div", { class: "duty-item-meta", text: `${fmtStamp(e.start)} – ${fmtStamp(e.end)}` }) : null,
          ),
          el("span", { class: "duty-dur", text: `${gap ? "" : open ? "已持续 " : "持续 "}${fmtSpan(ms)}` }),
        ));
      }
      eventsCol.append(list);
      if (!all && events.length > shown.length) {
        eventsCol.append(el("button", {
          class: "btn duty-more", type: "button",
          "data-fkey": "duty-more",
          onclick: () => {
            state.dutyExpanded = true;
            renderDuty(d);
          },
        }, `展开全部（${events.length} 条）`));
      }
    }
    grid.append(issuesCol, eventsCol);
    body.append(grid);
  });

  async function loadDuty() {
    if (state.hiddenPanels.has("duty")) return;
    try {
      const d = await api("/api/events?limit=120");
      state.duty = d;
      renderDuty(d);
    } catch (e) {
      renderDuty(null, e.message);
    }
  }

  // data loading
  async function loadUsage(period, force = false) {
    state.usagePeriod = period;
    const res = await api(`/api/usage?period=${encodeURIComponent(period)}${force ? "&refresh=1" : ""}`);
    if (state.usagePeriod === period) {
      state.usage = res;
      renderUsage();
      updateTabs();
    }
  }

  async function loadQuotas(force = false) {
    const key = force ? focusKey() : null;
    if (force) {
      $("btnQuotas").disabled = true;
      $("quotasBody").className = "loading";
      clear($("quotasBody"));
      setLoading($("quotasBody"), true);
      $("quotasBody").append(loadingBlock(3, "正在读取渠道配额…"));
    }
    try {
      const res = await api(`/api/quotas${force ? "?force=1" : ""}`);
      state.quotas = res;
    } catch (e) {
      state.quotas = { ok: false, error: { code: "error", message: e.message } };
    } finally {
      state.quotasLoaded = true;
      $("btnQuotas").disabled = false;
      renderQuotas();
      restoreFocusKey(key);
    }
  }

  async function refreshAll(force = false) {
    if (state.busy) return;
    const key = focusKey();
    state.busy = true;
    $("btnRefresh").disabled = true;
    // A background poll keeps what is on screen until the new data is in: a
    // panel that already has content is replaced by its render, not by a
    // skeleton. Only an empty panel, or a forced refresh, shows loading.
    const showLoading = (id, rows, label) => {
      const body = $(id);
      if (!force && body.firstChild && !body.classList.contains("loading")) return;
      clear(body);
      body.className = id === "topoBody" ? "topo-body loading" : "loading";
      setLoading(body, true);
      body.append(loadingBlock(rows, label));
    };
    showLoading("providersBody", 3, "正在读取账号状态…");
    if (!TOPO.svg) showLoading("topoBody", 3, "正在读取调用拓扑…");
    showLoading("familiesBody", 3, "正在读取活跃模型家族…");
    showLoading("usageBody", 4, "正在读取用量…");
    try {
      const snap = await api(`/api/snapshot${force ? "?refresh=1" : ""}`);
      applySnapshot(snap);
      // The duty log is local and quick: show it before usage and quotas,
      // which can wait on slow upstream endpoints.
      await loadDuty();
      if (snap?.configured !== false) {
        // After the snapshot, hydrate usage + quotas without blocking the KPIs.
        await loadUsage(state.usagePeriod, force);
        if (!state.quotasLoaded || force) {
          await loadQuotas(force);
        }
      } else {
        state.usage = null;
        state.quotas = null;
        state.quotasLoaded = false;
        renderUsage();
        renderQuotas();
      }
      state.lastLoadedAt = Date.now();
    } catch (e) {
      setConnBadge("bad", "服务异常");
      showBanner("bad", "本地监控服务没有响应", e.message || "请确认 Magpie 插件仍在运行。", "重试", () => refreshAll(true));
      renderDuty(null, e.message || "本地监控服务没有响应");
      clear($("providersBody"));
      $("providersBody").append(errBox({ message: e.message }, "读取失败"));
      clear($("usageBody"));
      $("usageBody").append(errBox({ message: e.message }, "读取失败"));
    } finally {
      state.busy = false;
      $("btnRefresh").disabled = false;
      restoreFocusKey(key);
    }
  }

  function updateTabs() {
    document.querySelectorAll(".tab[data-period]").forEach((tab) => {
      const on = tab.getAttribute("data-period") === state.usagePeriod;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      // Roving tabindex: the whole set is one tab stop.
      tab.tabIndex = on ? 0 : -1;
      if (on) $("usageBody")?.setAttribute("aria-labelledby", tab.id);
    });
  }

  // config dialog
  async function openConfig() {
    const dlg = $("configDialog");
    $("configStatus").textContent = "";
    $("configStatus").className = "status";
    clearFieldError("inpEndpoint");
    try {
      const cfg = await api("/api/config");
      state.config = cfg;
      $("inpEndpoint").value = cfg.endpoint || "";
      $("inpPassword").value = "";
      $("inpPassword").placeholder = cfg.hasPassword ? "已保存（留空沿用现有密码）" : "输入 10Router 面板密码";
      $("chkClearPassword").checked = false;
    } catch {
      $("inpEndpoint").value = state.snapshot?.endpoint || "";
    }
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    setTimeout(() => $("inpEndpoint").focus(), 30);
  }
  // Field-level error: text beside the field, tied to it, cleared on edit.
  function setFieldError(id, text) {
    const input = $(id);
    const err = $(`${id}Error`);
    if (err) { err.textContent = text; err.hidden = false; }
    input.setAttribute("aria-invalid", "true");
    input.focus();
  }
  function clearFieldError(id) {
    const input = $(id);
    const err = $(`${id}Error`);
    if (err) { err.textContent = ""; err.hidden = true; }
    input.removeAttribute("aria-invalid");
  }
  function closeConfig() {
    const dlg = $("configDialog");
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
  }

  async function saveConfig(ev) {
    if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
    const endpoint = $("inpEndpoint").value.trim();
    const password = $("inpPassword").value;
    const clearPassword = $("chkClearPassword").checked;
    const status = $("configStatus");
    status.className = "status";
    if (!endpoint) {
      setFieldError("inpEndpoint", "请填写 10Router 地址");
      return;
    }
    if (!/^https?:\/\//i.test(endpoint)) {
      setFieldError("inpEndpoint", "地址必须以 http:// 或 https:// 开头");
      return;
    }
    const body = { endpoint };
    if (clearPassword) body.clearPassword = true;
    else if (password) body.password = password;
    $("btnConfigSave").disabled = true;
    status.textContent = "正在保存…";
    try {
      const res = await api("/api/config", { method: "POST", body });
      state.config = res;
      clearFieldError("inpEndpoint");
      status.className = "status ok";
      status.textContent = "已保存，正在重新连接…";
      state.quotasLoaded = false;
      state.usage = null;
      TOPO.svg = null;
      TOPO.layout = null;
      TOPO.refs.clear();
      closeConfig();
      await refreshAll(true);
      connectTopoStream();
    } catch (e) {
      status.className = "status bad";
      status.textContent = e.message || "保存失败";
    } finally {
      $("btnConfigSave").disabled = false;
    }
  }

  // panel-settings dialog (面板显示)
  function renderPanelList() {
    const list = $("panelList");
    if (!list) return;
    clear(list);
    for (const p of PANELS) {
      const cb = el("input", { type: "checkbox", id: `pnl-${p.id}`, "data-panel": p.id });
      cb.checked = !state.hiddenPanels.has(p.id);
      cb.addEventListener("change", () => {
        if (cb.checked) state.hiddenPanels.delete(p.id);
        else state.hiddenPanels.add(p.id);
        persistPanelsLocal();
        applyPanelVisibility();
        updatePanelAllBtn();
      });
      list.append(el("label", { class: "panel-row", for: `pnl-${p.id}` },
        cb,
        el("span", { class: "pr-text" },
          el("span", { class: "pr-label", text: p.label }),
          el("span", { class: "pr-desc", text: p.desc }),
        ),
        el("span", { class: "pr-id", text: p.id }),
      ));
    }
    updatePanelAllBtn();
  }

  function updatePanelAllBtn() {
    const btn = $("btnPanelsAll");
    if (!btn) return;
    const allShown = PANELS.every((p) => !state.hiddenPanels.has(p.id));
    btn.textContent = allShown ? "全部隐藏" : "全部显示";
  }

  async function openPanelsDialog() {
    const dlg = $("panelDialog");
    const status = $("panelStatus");
    status.textContent = "";
    status.className = "status";
    try {
      const cfg = await api("/api/config");
      state.config = cfg;
      if (Array.isArray(cfg.hiddenPanels)) setPanelsHidden(cfg.hiddenPanels);
      if (LAYOUTS.includes(cfg.layout) && !forcedLayout) setLayout(cfg.layout);
    } catch { /* keep local state */ }
    applyLayout();
    renderPanelList();
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
    const first = $("panelList")?.querySelector("input");
    setTimeout(() => first?.focus(), 30);
  }

  async function savePanelsToServer() {
    const status = $("panelStatus");
    const hidden = [...state.hiddenPanels];
    try {
      const body = forcedLayout ? { hiddenPanels: hidden } : { hiddenPanels: hidden, layout: state.layout };
      await api("/api/config", { method: "POST", body });
      if (status) { status.className = "status ok"; status.textContent = "已保存"; }
    } catch (e) {
      if (status) { status.className = "status bad"; status.textContent = e.message || "保存失败"; }
    }
  }

  function closePanelsDialog(save) {
    const dlg = $("panelDialog");
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
    if (save === true) savePanelsToServer();
  }

  async function initPanelSettings() {
    applyPanelVisibility();
    applyLayout();
    try {
      const cfg = await api("/api/config");
      state.config = cfg;
      if (Array.isArray(cfg.hiddenPanels) && cfg.hiddenPanels.length) {
        setPanelsHidden(cfg.hiddenPanels);
      }
      if (LAYOUTS.includes(cfg.layout) && !forcedLayout && cfg.layout !== state.layout) {
        // The service copy is authoritative (every change here is saved to it).
        setLayout(cfg.layout);
      }
      if (QUOTA_SORTS.includes(cfg.quotaSort) && !quotaSortTouched) setQuotaSort(cfg.quotaSort);
    } catch { /* local defaults stand */ }
  }

  // Compact layout rebuilds the page into a side rail (KPIs, families, about)
  // and a main column (topology, accounts, usage, quotas). In comfortable
  // mode CSS display:contents flattens the wrappers back to one flow.
  let shellBuilt = false;
  function initCompactShell() {
    if (shellBuilt) return;
    const main = document.querySelector("main");
    const empty = $("panelsEmpty");
    if (!main || !empty) return;
    const shell = el("div", { class: "compact-shell", id: "compactShell" });
    const rail = el("aside", { class: "compact-rail", id: "compactRail", "aria-label": "概览栏" });
    const column = el("div", { class: "compact-main", id: "compactMain" });
    for (const id of ["overview", "families", "about"]) {
      const n = $(id);
      if (n) rail.append(n);
    }
    for (const id of ["topology", "providers", "usage", "quotas"]) {
      const n = $(id);
      if (n) column.append(n);
    }
    shell.append(rail, column);
    main.insertBefore(shell, empty);
    shellBuilt = true;
  }

  function initTopoResize() {
    const body = $("topoBody");
    if (!body || typeof ResizeObserver !== "function") return;
    let t = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(() => {
        if (!TOPO.nodes.length || !TOPO.svg) return;
        const w = body.clientWidth;
        if (w && Math.abs(w - TOPO.width) > 2) buildTopologyDom();
      }, 120);
    });
    ro.observe(body);

    // Compact: follow left-rail height changes (font load, families resize,
    // window width crossing the 1080px breakpoint).
    const reflowTopo = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        const railH = syncTopoHeightToRail();
        if (!TOPO.nodes.length || !TOPO.svg) return;
        const want = compactTopoBodyHeight();
        // Rail matched: keep the graph filling the panel. Rail gone (narrow
        // window / comfortable): drop the forced height and rebuild natural.
        if (railH && Math.abs((TOPO.height || 0) - want) > 24) buildTopologyDom();
        else if (!railH && TOPO.forced) buildTopologyDom();
        else syncTopoRecentHeight();
      }, 150);
    };
    window.addEventListener("resize", reflowTopo);
    const rail = $("compactRail");
    if (rail) {
      const rro = new ResizeObserver(reflowTopo);
      rro.observe(rail);
    }
  }

  // topology live stream (SSE via the local service)
  function setTopoLiveBadge(kind, text) {
    const b = $("topoLiveBadge");
    if (!b) return;
    b.className = `badge ${kind ? `is-${kind}` : ""}`;
    $("topoLiveText").textContent = text;
  }

  let topoStream = null;
  let topoStreamRetry = 0;
  function stopTopoStream() {
    if (topoStream) {
      try { topoStream.close(); } catch { /* ignore */ }
      topoStream = null;
    }
    clearTimeout(topoStreamRetry);
  }
  function connectTopoStream() {
    stopTopoStream();
    if (typeof EventSource !== "function") {
      setTopoLiveBadge("", "轮询");
      return;
    }
    setTopoLiveBadge("", "连接中");
    let es;
    try {
      // EventSource cannot set custom headers, so the key rides as a query
      // param; the local service accepts ?k= for this endpoint only.
      es = new EventSource("/api/stream?k=" + encodeURIComponent(KEY));
    } catch {
      setTopoLiveBadge("warn", "离线");
      return;
    }
    topoStream = es;
    es.onopen = () => {
      setTopoLiveBadge("ok", "实时");
    };
    es.onmessage = (ev) => {
      let data;
      try { data = JSON.parse(ev.data); } catch { return; }
      if (data?.error) {
        setTopoLiveBadge("warn", data.error.code === "auth-required" || data.error.code === "auth-failed" ? "需登录" : "离线");
        return;
      }
      if (data?.live) {
        applyTopoStreamLive(data.live);
        setTopoLiveBadge("ok", "实时");
      }
    };
    es.onerror = () => {
      setTopoLiveBadge("warn", "重连中");
      try { es.close(); } catch { /* ignore */ }
      if (topoStream === es) topoStream = null;
      topoStreamRetry = setTimeout(() => {
        if (document.hidden) return;
        if (typeof magpie !== "undefined" && magpie.visible === false) return;
        connectTopoStream();
      }, 5000);
    };
  }

  // polling & wiring
  function startPolling() {
    clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      if (document.hidden) return;
      if (typeof magpie !== "undefined" && magpie.visible === false) return;
      if (state.busy) return;
      refreshAll(false).catch(() => {});
    }, 15_000);
  }

  function init() {
    state.keyRejected = false;
    $("btnRefresh").addEventListener("click", () => refreshAll(true));
    $("btnConfig").addEventListener("click", openConfig);
    $("btnConfigClose").addEventListener("click", closeConfig);
    // Layout density: topbar toggle + segmented control in the panel sheet.
    $("btnLayout").addEventListener("click", () => setLayout(isCompact() ? "comfortable" : "compact", { save: true }));
    for (const [id, mode] of [["btnLayoutComfort", "comfortable"], ["btnLayoutCompact", "compact"]]) {
      const b = $(id);
      if (b) b.addEventListener("click", () => setLayout(mode, { save: false }));
    }
    const seg = document.querySelector(".seg");
    if (seg) seg.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const cur = document.activeElement;
      const next = cur === $("btnLayoutComfort") ? $("btnLayoutCompact") : $("btnLayoutComfort");
      if (!next) return;
      e.preventDefault();
      next.focus();
      next.click();
    });
    // Panel visibility settings
    $("btnPanels").addEventListener("click", openPanelsDialog);
    $("btnPanelClose").addEventListener("click", () => closePanelsDialog(true));
    $("btnPanelsEmpty").addEventListener("click", openPanelsDialog);
    $("btnPanelsAll").addEventListener("click", () => {
      const allShown = PANELS.every((p) => !state.hiddenPanels.has(p.id));
      setPanelsHidden(allShown ? PANELS.map((p) => p.id) : []);
      renderPanelList();
    });
    // `closePanelsDialog(true)` closes the dialog and saves once; the native
    // `close` event only fires for a non-script close (e.g. Escape handled by
    // the cancel listener below), so saving here too would double-post.
    $("panelDialog").addEventListener("cancel", (e) => {
      e.preventDefault();
      closePanelsDialog(true);
    });
    // Sandboxed iframes (sandbox="allow-scripts", no allow-forms) block form
    // submission before any submit listener can run, so the dialog uses a
    // plain button click plus Enter-key handling in the fields.
    $("btnConfigSave").addEventListener("click", saveConfig);
    for (const id of ["inpEndpoint", "inpPassword"]) {
      $(id).addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          saveConfig(e);
        }
      });
    }
    $("btnQuotas").addEventListener("click", () => loadQuotas(true));
    $("btnQuotaSort").addEventListener("click", () => {
      quotaSortTouched = true;
      setQuotaSort(state.quotaSort === "resets" ? "default" : "resets", { save: true });
    });
    syncQuotaSortBtn();
    // Clearing the event history is a two-step click so a stray tap on the
    // only button in the duty panel cannot wipe the log. The button is rebuilt
    // on every render, so the handler lives on the panel body.
    $("dutyBody").addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-duty-clear]");
      if (!btn) return;
      if (Date.now() < dutyClearArmed) {
        dutyClearArmed = 0;
        btn.disabled = true;
        try {
          const d = await api("/api/events/clear", { method: "POST" });
          state.duty = d;
          state.dutyExpanded = false;
          renderDuty(d);
        } catch (err) {
          renderDuty(state.duty, err.message);
        }
        return;
      }
      dutyClearArmed = Date.now() + 4_000;
      btn.textContent = "确认清空";
      setTimeout(() => {
        if (Date.now() < dutyClearArmed) return;
        dutyClearArmed = 0;
        // A poll may have rebuilt the button since; reset every copy.
        document.querySelectorAll("[data-duty-clear]").forEach((b) => { b.textContent = "清空记录"; });
      }, 4_100);
    });
    const btnAll = $("btnQuotasAll");
    if (btnAll) {
      btnAll.addEventListener("click", () => {
        const ids = (state.quotas?.connections || []).filter((c) => {
          const p = c.pool;
          return p && p.needsDetails && (p.detailCount || 0) > 0;
        }).map((c) => c.id);
        const allOpen = ids.length > 0 && ids.every((id) => state.quotaExpanded.has(id));
        if (allOpen) for (const id of ids) state.quotaExpanded.delete(id);
        else for (const id of ids) state.quotaExpanded.add(id);
        persistQuotaExpanded();
        renderQuotas();
      });
    }
    document.querySelectorAll(".tab[data-period]").forEach((tab) => {
      tab.addEventListener("click", () => {
        const period = tab.getAttribute("data-period");
        if (period === state.usagePeriod) return;
        state.usagePeriod = period;
        state.usage = null;
        updateTabs();
        renderUsage();
        loadUsage(period, false).catch((e) => {
          state.usage = { ok: false, period, errors: { stats: { message: e.message } }, chart: null, summary: null, dashboard: null };
          renderUsage();
        });
      });
    });
    const tabList = document.querySelector(".tabs");
    if (tabList) tabList.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      const tabs = [...tabList.querySelectorAll(".tab[data-period]")];
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const next = e.key === "Home" ? tabs[0]
        : e.key === "End" ? tabs[tabs.length - 1]
        : tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
      next.focus();
      next.click();
    });
    $("inpEndpoint").addEventListener("input", () => clearFieldError("inpEndpoint"));
    $("configDialog").addEventListener("cancel", (e) => {
      e.preventDefault();
      closeConfig();
    });
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        if (Date.now() - state.lastLoadedAt > 15_000) refreshAll(false).catch(() => {});
        if (!topoStream) connectTopoStream();
      }
    });
    if (typeof magpie !== "undefined" && typeof magpie.onVisibility === "function") {
      magpie.onVisibility((vis) => {
        if (vis) {
          if (Date.now() - state.lastLoadedAt > 15_000) refreshAll(false).catch(() => {});
          if (!topoStream) connectTopoStream();
        }
      });
    }
    updateTabs();
    const topbar = document.querySelector(".topbar");
    const syncTopbarH = () => document.documentElement.style.setProperty("--topbar-h", `${Math.round(topbar.getBoundingClientRect().height)}px`);
    syncTopbarH();
    if (typeof ResizeObserver === "function") new ResizeObserver(syncTopbarH).observe(topbar);
    initCompactShell();
    applyLayout();
    initSectionNav();
    initPanelSettings();
    initTopoResize();
    refreshAll(false);
    startPolling();
    connectTopoStream();
  }

  init();
})();
