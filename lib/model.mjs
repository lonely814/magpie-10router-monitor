// Pure normalizers: turn 10Router's dashboard payloads into the small,
// secret-free snapshot this plugin's page renders.

import { readFileSync } from "node:fs";

const LOCK_PREFIX = "modelLock_";
const LOCK_ALL = "modelLock___all";

// Provider metadata snapshot generated from 10Router's own registry
// (open-sse/providers/registry) plus its icon alias table. Used to build the
// usage topology exactly the way 10Router's ProviderTopology does.
const REGISTRY = JSON.parse(readFileSync(new URL("./providers.json", import.meta.url), "utf8"));
const REG_META = REGISTRY.meta || {};
const REG_PROVIDERS = REGISTRY.providers || {};

/** Resolve the icon file id for a provider (aliases applied); "" when unknown. */
export function resolveIconId(providerId) {
  const id = String(providerId || "").trim().toLowerCase();
  if (!id) return "";
  const aliased = (REG_META.aliases && REG_META.aliases[id]) || id;
  return REG_PROVIDERS[aliased] ? aliased : "";
}

/** File name under 10Router's /providers/ for a provider, or "" when unknown. */
export function iconFileFor(providerId) {
  const id = resolveIconId(providerId);
  if (!id) return "";
  return `${id}${(REG_META.ext && REG_META.ext[id]) || ".png"}`;
}

function isLLMProvider(id) {
  const p = REG_PROVIDERS[id];
  if (!p) return false;
  if (!p.k) return true;
  return p.k.includes("llm");
}

/**
 * Build the usage topology node list the way 10Router's UsageStats /
 * ProviderTopology does: active LLM connections (deduped by provider), plus
 * no-auth free providers that are visible, then drop hidden / community-gated
 * entries. `connections` is /api/providers's `connections` array;
 * `providerNodes` is /api/provider-nodes's `nodes` array; `settings` is
 * /api/settings.
 */
export function buildTopology(connections, providerNodes, settings) {
  const nodes = Array.isArray(providerNodes) ? providerNodes : [];
  const s = settings && typeof settings === "object" ? settings : {};
  const nodeById = {};
  for (const n of nodes) if (n && n.id) nodeById[n.id] = n;
  const showCommunity = s.showCommunityProviders !== false;
  const visibility = s.topologyVisibility && typeof s.topologyVisibility === "object" ? s.topologyVisibility : {};

  const list = [];
  const seen = new Set();
  for (const c of Array.isArray(connections) ? connections : []) {
    if (!c || c.isActive === false) continue;
    const raw = String(c.provider || "");
    const id = raw.toLowerCase();
    if (seen.has(id)) continue;
    // Aligned with 10Router's own ProviderTopology: only providers in its
    // registry appear; custom compatible nodes and unknown ids are left out.
    const meta = REG_PROVIDERS[id];
    if (!meta) continue;
    if (!isLLMProvider(id)) continue;
    if (meta.h === 1) continue;
    if (!showCommunity && meta.m === 1) continue;
    seen.add(id);
    const nodeName = nodeById[id]?.name ? String(nodeById[id].name) : null;
    list.push({
      provider: id,
      name: meta.n || id,
      label: meta.n || nodeName || id,
      nodeName,
      color: meta.c || "#6b7280",
      textIcon: meta.t || id.slice(0, 2).toUpperCase(),
      icon: iconFileFor(id),
      free: meta.f === 1,
      noAuth: false,
    });
  }

  for (const [id, meta] of Object.entries(REG_PROVIDERS)) {
    if (meta.a !== 1) continue;
    if (meta.h === 1) continue;
    if (!isLLMProvider(id)) continue;
    if (seen.has(id)) continue;
    if (!showCommunity && meta.m === 1) continue;
    const setting = visibility[id];
    if (setting === false) continue;
    if (setting !== true && meta.d === 1) continue;
    seen.add(id);
    list.push({
      provider: id,
      name: meta.n || id,
      label: meta.n || id,
      nodeName: null,
      color: meta.c || "#6b7280",
      textIcon: meta.t || id.slice(0, 2).toUpperCase(),
      icon: iconFileFor(id),
      free: true,
      noAuth: true,
    });
  }
  return list;
}

/**
 * Normalize the live activity fields from /api/usage/stats or the SSE stream
 * into what the topology needs to light edges: the set of providers with
 * requests in flight, the most recent provider, and the erroring provider.
 */
export function buildTopologyLive(stats) {
  const s = stats && typeof stats === "object" ? stats : {};
  const active = [];
  for (const r of Array.isArray(s.activeRequests) ? s.activeRequests : []) {
    if (!r || !r.provider) continue;
    const provider = String(r.provider).toLowerCase();
    active.push({
      provider,
      model: String(r.model || ""),
      account: String(r.account || ""),
      count: num(r.count),
    });
  }
  const recent = s.recentRequests && Array.isArray(s.recentRequests) ? s.recentRequests[0] : null;
  return {
    active,
    lastProvider: recent && recent.provider ? String(recent.provider).toLowerCase() : "",
    errorProvider: s.errorProvider ? String(s.errorProvider).toLowerCase() : "",
  };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function clampPct(n) {
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * Classify a connection using the same rules as 10Router's own
 * classifyConnectionCooldown: needs-reauth > account-wide lock > error/expired
 * > per-model cooldown ("partial") > active.
 */
export function classifyConnection(conn, now = Date.now()) {
  const c = conn || {};
  const lockedModels = [];
  let accountLocked = false;
  let earliestMs = null;
  for (const [key, value] of Object.entries(c)) {
    if (!key.startsWith(LOCK_PREFIX) || !value) continue;
    const until = new Date(value).getTime();
    if (!Number.isFinite(until) || until <= now) continue;
    if (earliestMs === null || until < earliestMs) earliestMs = until;
    if (key === LOCK_ALL) accountLocked = true;
    else lockedModels.push({ model: key.slice(LOCK_PREFIX.length) || "__all", until: new Date(until).toISOString() });
  }
  lockedModels.sort((a, b) => new Date(a.until) - new Date(b.until));

  const status = typeof c.testStatus === "string" ? c.testStatus : null;
  let state;
  if (status === "needs-reauth") state = "needs-reauth";
  else if (accountLocked) state = "unavailable";
  else if (status === "error" || status === "expired") state = status;
  else if (lockedModels.length > 0) state = "partial";
  else if (status === "unavailable") state = "active";
  else state = status || "active";

  return {
    state,
    lockedModels,
    accountLocked,
    earliestUntil: earliestMs === null ? null : new Date(earliestMs).toISOString(),
  };
}

const STATE_LABEL = {
  active: "正常",
  partial: "部分模型冷却",
  unavailable: "不可用",
  "needs-reauth": "需要重新登录",
  error: "配置异常",
  expired: "已过期",
  unknown: "未知",
  disabled: "已停用",
};

export function stateLabel(state) {
  return STATE_LABEL[state] || state || "未知";
}

/** Display name for a provider id: node name for compatible nodes, registry name else id. */
export function providerDisplayName(id, nodeById = {}) {
  const raw = String(id || "");
  const n = nodeById[raw];
  if (n && n.name) return String(n.name);
  const meta = REG_PROVIDERS[raw.toLowerCase()];
  return meta?.n || raw;
}

/** Group /api/providers connections by provider, whitelisting fields only. */
export function buildProviders(connections, now = Date.now(), providerNodes = []) {
  const nodeById = {};
  for (const n of Array.isArray(providerNodes) ? providerNodes : []) if (n && n.id) nodeById[n.id] = n;
  const list = Array.isArray(connections) ? connections : [];
  const map = new Map();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw;
    const provider = String(c.provider || "unknown");
    const cooldown = classifyConnection(c, now);
    const account = {
      id: String(c.id || ""),
      provider,
      name: String(c.name || c.displayName || c.email || String(c.id || "").slice(0, 8) || "?"),
      active: c.isActive !== false,
      authType: String(c.authType || ""),
      priority: c.priority ?? null,
      testStatus: c.testStatus ? String(c.testStatus) : null,
      lastError: c.lastError ? String(c.lastError).slice(0, 240) : null,
      lastErrorAt: c.lastErrorAt || null,
      lastUsedAt: c.lastUsedAt || null,
      errorCode: c.errorCode ?? null,
      state: cooldown.state,
      stateLabel: stateLabel(cooldown.state),
      lockedModels: cooldown.lockedModels,
      accountLocked: cooldown.accountLocked,
      earliestUntil: cooldown.earliestUntil,
    };
    if (!map.has(provider)) map.set(provider, []);
    map.get(provider).push(account);
  }

  const groups = [];
  for (const [provider, accounts] of map) {
    accounts.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
    const counts = { active: 0, partial: 0, unavailable: 0, needsReauth: 0, other: 0 };
    let lockedAccounts = 0;
    for (const a of accounts) {
      if (a.state === "active") counts.active += 1;
      else if (a.state === "partial") counts.partial += 1;
      else if (a.state === "unavailable") counts.unavailable += 1;
      else if (a.state === "needs-reauth") counts.needsReauth += 1;
      else counts.other += 1;
      if (a.lockedModels.length || a.accountLocked) lockedAccounts += 1;
    }
    const custom = provider.startsWith("openai-compatible-") || provider.startsWith("anthropic-compatible-");
    const meta = REG_PROVIDERS[provider.toLowerCase()] || {};
    groups.push({
      provider,
      displayName: providerDisplayName(provider, nodeById),
      custom,
      icon: custom ? "" : iconFileFor(provider),
      color: custom ? "#5b7f95" : (meta.c || "#6b7280"),
      textIcon: custom ? providerDisplayName(provider, nodeById).slice(0, 2).toUpperCase() : (meta.t || provider.slice(0, 2).toUpperCase()),
      total: accounts.length,
      activeCount: accounts.filter((a) => a.active).length,
      lockedAccounts,
      counts,
      accounts,
    });
  }
  const problemOf = (g) => g.counts.unavailable + g.counts.needsReauth + g.counts.other + g.counts.partial;
  groups.sort((a, b) => problemOf(b) - problemOf(a) || b.total - a.total || a.displayName.localeCompare(b.displayName, "zh-CN"));

  const totals = {
    providers: groups.length,
    accounts: groups.reduce((n, g) => n + g.total, 0),
    activeAccounts: groups.reduce((n, g) => n + g.activeCount, 0),
    lockedAccounts: groups.reduce((n, g) => n + g.lockedAccounts, 0),
    problems: groups.reduce((n, g) => n + problemOf(g), 0),
  };
  return { groups, totals };
}

/** Active channel-wide breakers from settings.channelBlocks. */
export function buildBreakers(settings, now = Date.now()) {
  const blocks = settings && typeof settings === "object" && settings.channelBlocks && typeof settings.channelBlocks === "object"
    ? settings.channelBlocks
    : {};
  const out = [];
  for (const [provider, block] of Object.entries(blocks)) {
    if (!block || !block.until) continue;
    const untilMs = new Date(block.until).getTime();
    if (!Number.isFinite(untilMs) || untilMs <= now) continue;
    out.push({
      provider,
      until: block.until,
      remainingMs: untilMs - now,
      strikes: num(block.strikes),
      escalated: block.escalated === true,
      lastAt: block.lastAt || null,
    });
  }
  out.sort((a, b) => a.remainingMs - b.remainingMs);
  return out;
}

function topModelsFrom(byModel, limit = 8) {
  const rows = Object.entries(byModel && typeof byModel === "object" ? byModel : {}).map(([key, m]) => {
    const prompt = num(m?.promptTokens);
    const completion = num(m?.completionTokens);
    return {
      key,
      model: String(m?.rawModel || m?.modelDisplay || key),
      display: String(m?.modelDisplay || m?.rawModel || key),
      provider: String(m?.provider || ""),
      requests: num(m?.requests),
      promptTokens: prompt,
      completionTokens: completion,
      tokens: prompt + completion,
      cost: num(m?.cost),
      lastUsed: m?.lastUsed || null,
    };
  });
  rows.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model));
  return rows.slice(0, limit);
}

function recentFrom(list, limit = 25) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, limit).map((r) => {
    const prompt = num(r?.promptTokens);
    const completion = num(r?.completionTokens);
    return {
      timestamp: r?.timestamp || null,
      provider: String(r?.provider || ""),
      model: String(r?.rawModel || r?.model || ""),
      display: String(r?.model || r?.rawModel || ""),
      promptTokens: prompt,
      completionTokens: completion,
      cachedTokens: num(r?.cachedTokens),
      tokens: prompt + completion,
      status: String(r?.status || "unknown"),
    };
  });
}

/**
 * Usage per virtual key from stats.byApiKey. Upstream already reduces a key
 * to a masked value (`sk-496f00…`) and a display name; the digest it groups by
 * is dropped here, so nothing key-shaped is ever forwarded to the page.
 */
function byKeyFrom(byApiKey, limit = 20) {
  if (!byApiKey || typeof byApiKey !== "object") return [];
  const rows = new Map();
  for (const e of Object.values(byApiKey)) {
    if (!e || typeof e !== "object") continue;
    const masked = typeof e.apiKeyMasked === "string" ? e.apiKeyMasked : "";
    const name = e.keyName ? String(e.keyName) : masked || "Local (No API Key)";
    const rowKey = `${name}\u0000${masked}`;
    let row = rows.get(rowKey);
    if (!row) {
      row = { name, masked, requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, tokens: 0, cost: 0, lastUsed: null, models: new Map() };
      rows.set(rowKey, row);
    }
    const prompt = num(e.promptTokens);
    const completion = num(e.completionTokens);
    row.requests += num(e.requests);
    row.promptTokens += prompt;
    row.completionTokens += completion;
    row.cachedTokens += num(e.cachedTokens);
    row.tokens += prompt + completion;
    row.cost += num(e.cost);
    const lastUsed = e.lastUsed ? String(e.lastUsed) : "";
    if (lastUsed > row.lastUsed) row.lastUsed = lastUsed;
    const modelName = String(e.modelDisplay || e.rawModel || "");
    const modelKey = `${modelName}\u0000${e.provider || ""}`;
    const m = row.models.get(modelKey) || { model: modelName, provider: e.provider ? String(e.provider) : "", requests: 0, tokens: 0 };
    m.requests += num(e.requests);
    m.tokens += prompt + completion;
    row.models.set(modelKey, m);
  }
  return [...rows.values()]
    .map((r) => ({ ...r, models: [...r.models.values()].sort((a, b) => b.tokens - a.tokens || b.requests - a.requests).slice(0, 6) }))
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.name.localeCompare(b.name, "zh-CN"))
    .slice(0, limit);
}

/** Summary numbers from /api/usage/stats?period=… */
export function buildSummary(stats) {
  const s = stats && typeof stats === "object" ? stats : {};
  const byProvider = s.byProvider && typeof s.byProvider === "object" ? s.byProvider : {};
  const providers = Object.entries(byProvider)
    .map(([provider, p]) => ({
      provider,
      requests: num(p?.requests),
      promptTokens: num(p?.promptTokens),
      completionTokens: num(p?.completionTokens),
      cachedTokens: num(p?.cachedTokens),
      tokens: num(p?.promptTokens) + num(p?.completionTokens),
      cost: num(p?.cost),
    }))
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.provider.localeCompare(b.provider));
  const live = buildTopologyLive(s);
  const recent = recentFrom(s.recentRequests, 25);
  // A provider's current in-flight requests, attached to the topProviders rows
  // so the usage table can mark who is serving right now.
  const activeByProvider = new Map();
  for (const r of live.active) activeByProvider.set(r.provider, (activeByProvider.get(r.provider) || 0) + r.count);
  for (const p of providers) {
    p.active = activeByProvider.get(String(p.provider).toLowerCase()) || 0;
    p.live = recent.find((r) => r.provider === p.provider) || null;
  }
  return {
    requests: num(s.totalRequests),
    gatewayRequests: num(s.gatewayRequests),
    promptTokens: num(s.totalPromptTokens),
    completionTokens: num(s.totalCompletionTokens),
    cachedTokens: num(s.totalCachedTokens),
    tokens: num(s.totalPromptTokens) + num(s.totalCompletionTokens),
    cost: num(s.totalCost),
    activeRequests: live.active.reduce((n, r) => n + r.count, 0),
    errorProvider: live.errorProvider,
    topologyLive: live,
    topModels: topModelsFrom(s.byModel, 8),
    topProviders: providers.slice(0, 40),
    byKey: byKeyFrom(s.byApiKey, 20),
    recent,
  };
}

/** Normalize /api/usage/chart buckets into [{label, tokens, cost, byModel}] */
export function buildChart(chart) {
  if (!Array.isArray(chart)) return [];
  return chart.map((b) => {
    const byModel = b && b.byModel && typeof b.byModel === "object" ? b.byModel : {};
    return {
      label: String(b?.label || ""),
      tokens: num(b?.tokens),
      cost: num(b?.cost),
      byModel: Object.fromEntries(Object.entries(byModel).map(([k, v]) => [String(k), num(v)])),
    };
  });
}

/** Lifetime stats + daily series from /api/usage/dashboard. */
export function buildDashboard(dash) {
  const d = dash && typeof dash === "object" ? dash : {};
  const l = d.lifetime && typeof d.lifetime === "object" ? d.lifetime : {};
  const daily = Array.isArray(d.daily)
    ? d.daily
        .filter((x) => x && typeof x.date === "string")
        .map((x) => ({ date: x.date, requests: num(x.requests), tokens: num(x.tokens), cost: num(x.cost) }))
        .slice(-30)
    : [];
  const top = l.topModel && typeof l.topModel === "object"
    ? { model: String(l.topModel.model || ""), provider: String(l.topModel.provider || ""), tokens: num(l.topModel.tokens) }
    : null;
  return {
    totalRequests: num(l.totalRequests),
    totalTokens: num(l.totalTokens),
    peakTokens: num(l.peakTokens),
    peakDate: l.peakDate || null,
    currentStreak: num(l.currentStreak),
    longestStreak: num(l.longestStreak),
    cacheHitRate: Number.isFinite(Number(l.cacheHitRate)) && l.cacheHitRate !== null ? Number(l.cacheHitRate) : null,
    topModel: top,
    daily,
  };
}

export function buildVersion(v) {
  const o = v && typeof v === "object" ? v : {};
  return {
    current: o.currentVersion ? String(o.currentVersion) : "",
    latest: o.latestVersion ? String(o.latestVersion) : "",
    hasUpdate: o.hasUpdate === true,
    installChannel: o.installChannel ? String(o.installChannel) : "",
  };
}

export function buildAuth(a) {
  const o = a && typeof a === "object" ? a : {};
  return {
    requireLogin: o.requireLogin !== false,
    hasPassword: o.hasPassword === true,
    authMode: o.authMode ? String(o.authMode) : "",
    authenticated: o.authenticated === true,
    displayName: o.displayName ? String(o.displayName) : "",
    loginMethod: o.loginMethod ? String(o.loginMethod) : "",
  };
}

export function buildHealth(h) {
  const o = h && typeof h === "object" ? h : {};
  return {
    ok: o.ok === true || !!o.ok,
    driver: o.driver ? String(o.driver) : "",
    activeRequests: num(o.activeRequests),
  };
}

const ISSUE_RANK = { critical: 3, high: 2, medium: 1, info: 0 };
const ISSUE_AUTH_CODES = new Set(["auth-required", "auth-failed", "rate_limited"]);
const ISSUE_DOWN_CODES = new Set(["unreachable", "timeout", "redirected", "bad_response"]);

/**
 * Everything in a snapshot that currently needs attention, as items with
 * stable keys: the local service diffs consecutive lists into an event log
 * (a key that appears opens an event, one that disappears closes it).
 * Disabled accounts are left out on purpose — switching one off is a choice,
 * not a fault — and an unreachable instance is reported once instead of as
 * every section failing at once.
 */
export function detectIssues(snapshot, now = Date.now()) {
  const out = [];
  const snap = snapshot && typeof snapshot === "object" ? snapshot : {};
  if (snap.configured === false) return out;
  const errs = snap.errors && typeof snap.errors === "object" ? snap.errors : {};
  const secs = snap.sections && typeof snap.sections === "object" ? snap.sections : {};
  const codeOf = (e) => String(e?.code || "");
  const allCodes = new Set(Object.values(errs).map(codeOf));
  const firstWith = (code) => Object.values(errs).find((e) => codeOf(e) === code);
  const push = (key, kind, severity, title, extra = {}) => out.push({ key, kind, severity, title, ...extra });

  // ---- instance ----
  const healthErr = errs.health;
  if (healthErr && ISSUE_DOWN_CODES.has(codeOf(healthErr))) {
    push("instance:unreachable", "unreachable", "critical", "实例失联", { detail: String(healthErr.message || "") });
  } else {
    if (secs.health && secs.health.ok === false) {
      push("instance:unhealthy", "unhealthy", "critical", "实例报告异常", {
        detail: secs.health.driver ? `数据库驱动 ${secs.health.driver}` : "",
      });
    }
    if (allCodes.has("auth-failed")) {
      push("instance:auth-failed", "auth-failed", "critical", "面板密码被拒绝", { detail: String(firstWith("auth-failed")?.message || "") });
    } else if (allCodes.has("rate_limited")) {
      push("instance:rate-limited", "rate-limited", "high", "被 10Router 限流", { detail: String(firstWith("rate_limited")?.message || "") });
    } else if (allCodes.has("auth-required")) {
      push("instance:auth-required", "auth-required", "high", "需要面板密码", { detail: "账号、用量等受保护接口无法读取" });
    }
    const partial = Object.keys(errs).filter((k) => k !== "health" && !ISSUE_AUTH_CODES.has(codeOf(errs[k])));
    if (partial.length) push("instance:partial", "partial", "medium", "部分数据读取失败", { detail: partial.join("、") });
  }

  // ---- accounts ----
  const groups = Array.isArray(secs.providers?.groups) ? secs.providers.groups : [];
  const nameOf = (provider) => {
    const p = String(provider || "").toLowerCase();
    const g = groups.find((x) => String(x.provider).toLowerCase() === p);
    return g?.displayName || providerDisplayName(provider);
  };
  for (const g of groups) {
    for (const a of Array.isArray(g.accounts) ? g.accounts : []) {
      if (!a || a.active === false) continue;
      const where = `${g.displayName || g.provider} · ${a.name}`;
      const id = a.id || a.name;
      if (a.state === "needs-reauth") {
        push(`reauth:${g.provider}:${id}`, "reauth", "high", "需要重新登录", { subject: where, detail: a.lastError || "" });
      } else if (a.state === "unavailable") {
        push(`locked:${g.provider}:${id}`, "locked", "high", "账号被整体锁定", { subject: where, detail: a.lastError || "", until: a.earliestUntil || null });
      } else if (a.state === "error" || a.state === "expired") {
        push(`account:${g.provider}:${id}`, "account-error", "high", a.stateLabel || "账号异常", { subject: where, detail: a.lastError || "" });
      } else if (a.state === "partial") {
        const locks = Array.isArray(a.lockedModels) ? a.lockedModels : [];
        const until = locks.reduce((m, l) => (l.until && (!m || l.until > m) ? l.until : m), null);
        push(`cooldown:${g.provider}:${id}`, "cooldown", "medium", `${locks.length} 个模型冷却中`, {
          subject: where,
          detail: `${locks.slice(0, 4).map((l) => l.model).join("、")}${locks.length > 4 ? ` 等 ${locks.length} 个` : ""}`,
          until,
        });
      }
    }
  }

  // ---- channel breakers ----
  for (const b of Array.isArray(secs.breakers) ? secs.breakers : []) {
    if (!b?.provider) continue;
    push(`breaker:${b.provider}`, "breaker", "high", "渠道熔断", {
      subject: nameOf(b.provider),
      detail: `第 ${b.strikes || 0} 次触发${b.escalated ? "，已升级" : ""}`,
      until: b.until || null,
    });
  }

  // ---- update ----
  const v = secs.version;
  if (v?.hasUpdate && v.latest) {
    push(`update:${v.latest}`, "update", "info", "10Router 有新版本", { subject: `${v.current || "?"}\u00a0→\u00a0${v.latest}` });
  }

  out.sort(
    (x, y) =>
      (ISSUE_RANK[y.severity] || 0) - (ISSUE_RANK[x.severity] || 0) ||
      x.title.localeCompare(y.title, "zh-CN") ||
      String(x.subject || "").localeCompare(String(y.subject || ""), "zh-CN"),
  );
  return out;
}

/** Remaining percentage (0–100) from a normalized 10Router quota row. */
export function quotaRemaining(q) {
  if (!q || typeof q !== "object") return null;
  if (q.unlimited === true) return 100;
  if (Number.isFinite(Number(q.remainingPercentage)) && q.remainingPercentage !== null) {
    return clampPct(Number(q.remainingPercentage));
  }
  const total = num(q.total);
  const used = num(q.used);
  if (total > 0) {
    if (q.percentScale === true) return clampPct(100 - (used / total) * 100);
    return clampPct(((total - used) / total) * 100);
  }
  return null;
}

// ---- quota pack pool (mirrors 10Router's QuotaPackBar / quotaRows rules) ----
const AGGREGATE_RE = /total|aggregate|summary|^总/i;
const RECURRING_NAME_RE = /month|月|week|周|滚动|rolling|5h|hourly|window/i;
const STORED_VALUE_RE = /balance|voucher|cash|余额|代金券|现金/i;
const CRITICAL_PCT = 10;
const MAX_SEGMENTS = 20;

const isAggregateRow = (r) => AGGREGATE_RE.test(String(r?.name || ""));
const isRecurringRow = (r) => r?.recurring === true || RECURRING_NAME_RE.test(String(r?.name || ""));
const isStoredValueRow = (r) => r?.isCreditBalance === true || STORED_VALUE_RE.test(String(r?.name || ""));
const joinsPackPool = (r) => !isRecurringRow(r) || isStoredValueRow(r);
const nameWithoutUnit = (n) => String(n || "").replace(/\s*\([^)]*\)\s*$/, "").trim();
const quotaUnitOf = (n) => {
  const m = /\(([^)]+)\)\s*$/.exec(String(n || ""));
  return m ? m[1].trim() : "";
};
const remainingOf = (r) => Math.max(0, num(r?.total) - num(r?.used));
const pctOf = (r) => {
  const total = num(r?.total);
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (remainingOf(r) / total) * 100));
};
const isResettingRow = (r) => r?.recurring === false ? false : isRecurringRow(r);

function shortDuration(iso, now) {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((t - now) / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * Every live deadline on a quota list, earliest first (`earliestCountdown`
 * is the first of them), using 10Router's display rule
 * (open-sse/utils/quotaTiming.js drivesEarliestExpiry + quotaRows):
 *   excluded: unlimited / stored-value / aggregate rows; dates past 2099 or <= now
 *   live remaining → counts; drained & not refilling → out; drained & refilling → counts
 */
function countdowns(rows, now) {
  const out = [];
  for (const r of rows || []) {
    if (!r || typeof r !== "object") continue;
    if (r.unlimited === true || isStoredValueRow(r) || isAggregateRow(r)) continue;
    if (r.isCreditBalance === true) continue;
    const raw = r.resetAt ?? r.expiresAt;
    if (!raw) continue;
    const t = new Date(raw).getTime();
    if (!Number.isFinite(t)) continue;
    if (new Date(t).getFullYear() > 2099) continue;
    if (!(t > now)) continue;
    const remain = remainingOf(r);
    const total = num(r.total);
    const drained = remain <= 0 && total > 0;
    const refills = r.recycles === true || r.recurring === true || (r.recurring !== false && isRecurringRow(r));
    if (drained && !refills) continue;
    out.push({ time: t, row: r, raw, remaining: remain, resets: refills });
  }
  return out.sort((a, b) => a.time - b.time);
}
function earliestCountdown(rows, now) {
  return countdowns(rows, now)[0] || null;
}

/**
 * Build the pack-pool view of one connection the way 10Router's QuotaPackBar
 * does for CodeBuddy-style credit pools (CodeBuddy CN, Qoder, …).
 */
function summarizePool(quotas, now) {
  const rows = (quotas || []).filter((p) => p && typeof p === "object" && p.detailOnly !== true && !isAggregateRow(p));
  const withNums = rows.map((p) => ({ ...p, totalNum: num(p.total), remainingNum: remainingOf(p) }));
  const recurring = withNums.filter((r) => isRecurringRow(r) && !isStoredValueRow(r));
  const monthlyAll = recurring.filter((r) => /month|月/i.test(String(r.name || "")));
  const cycleWindows = recurring.filter((r) => !monthlyAll.includes(r));
  const hasCollectionRow = withNums.some((p) => String(p.name || "") === "资源包");
  const nonRecurring = withNums
    .filter((p) => joinsPackPool(p))
    .filter((p) => !(hasCollectionRow && String(p.name || "").startsWith("赠送包")));

  const groups = new Map();
  for (const p of nonRecurring) {
    const base = String(p.name || "").replace(/\s*\d+\s*$/, "").trim();
    if (!base) continue;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(p);
  }
  const families = [...groups.entries()]
    .map(([base, members]) => ({
      base,
      members,
      totalNum: members.reduce((s, p) => s + p.totalNum, 0),
      usedNum: members.reduce((s, p) => s + num(p.used), 0),
      remainingNum: members.reduce((s, p) => s + p.remainingNum, 0),
      live: members.filter((p) => p.remainingNum > 0 && p.totalNum > 0),
    }))
    .filter((f) => f.members.length >= 2 && f.totalNum > 0);
  const familyMemberSet = new Set(families.flatMap((f) => f.members));

  const monthlyPacks = monthlyAll.filter((r) =>
    !(r.giftPack === true && pctOf(r) <= 0) &&
    (families.length > 0 || r.giftPack === true || r.displayRemaining === true));

  const seenSig = new Set();
  const singletonPools = nonRecurring.filter((p) => {
    if (familyMemberSet.has(p)) return false;
    const sig = `${num(p.used)}|${num(p.total)}|${p.resetAt || ""}`;
    if (seenSig.has(sig)) return false;
    seenSig.add(sig);
    return true;
  });

  const pool = [...families.flatMap((f) => f.members), ...monthlyPacks, ...singletonPools];
  const poolTotal = pool.reduce((s, p) => s + p.totalNum, 0);
  const poolRemaining = pool.reduce((s, p) => s + p.remainingNum, 0);
  const poolRowCount = families.length + singletonPools.length + monthlyPacks.length;
  const isPoolFullyRepresented = poolRowCount <= 1;
  const poolIsSettledBalance = poolRowCount === 1 && pool.length > 0 && pool.every((p) => isStoredValueRow(p));
  const poolUnit = poolIsSettledBalance ? quotaUnitOf(pool[0]?.name) : "";
  const cycleLines = [...cycleWindows, ...monthlyAll.filter((r) => r.giftPack !== true)];
  const compactWindow = poolIsSettledBalance && cycleLines.length === 1 ? cycleLines[0] : null;
  const poolHasExpiry = pool.some((p) => p.resetAt);

  const liveCountdowns = countdowns([...withNums, ...(quotas || []).filter((p) => p?.detailOnly === true)], now);
  const soonest = liveCountdowns[0] || null;
  const soonestAmount = soonest ? soonest.remaining : 0;

  // Segmented bar: one segment per live pack, earliest expiry first, capped at
  // MAX_SEGMENTS with a tail bucket (same as 10Router's renderPoolBar).
  const livePacks = pool.filter((p) => p.remainingNum > 0 && p.totalNum > 0)
    .sort((a, b) => String(a.resetAt || "").localeCompare(String(b.resetAt || "")));
  // Headline count: every pack row still holding credit (family members + the
  // live monthly windows + live stored-value singletons) — 10Router's
  // `barPacks.filter(remainingNum > 0).length`. For a live pack family with a
  // drained monthly grant this is the family count, not +1.
  const liveCount = pool.filter((p) => p.remainingNum > 0).length;
  const spentCount = withNums.filter((r) => r.totalNum > 0 && r.remainingNum <= 0 && !isResettingRow(r)).length;
  let oneShotIdx = 0;
  const withAlpha = livePacks.map((p) => ({
    name: String(p.name || "配额包"),
    remaining: p.remainingNum,
    total: p.totalNum,
    resetAt: p.resetAt || null,
    resets: isResettingRow(p),
    alpha: isResettingRow(p) ? 1 : Math.max(0.45, 0.85 - oneShotIdx++ * 0.05),
  }));
  let segments = withAlpha;
  if (withAlpha.length > MAX_SEGMENTS) {
    const kept = withAlpha.slice(0, MAX_SEGMENTS - 1);
    const rest = withAlpha.slice(MAX_SEGMENTS - 1);
    segments = [...kept, {
      name: `其余 ${rest.length} 个包`,
      remaining: rest.reduce((s, p) => s + p.remaining, 0),
      total: rest.reduce((s, p) => s + p.total, 0),
      resetAt: rest[0]?.resetAt || null,
      resets: false,
      alpha: 0.6,
    }];
  }

  return {
    poolRemaining,
    poolTotal,
    poolIsSettledBalance,
    poolUnit,
    poolHasExpiry,
    hasPool: pool.length > 0,
    segments,
    liveCount,
    spentCount,
    // Every deadline that passed the same rule, earliest first. The page's
    // "resets first" order takes the first one still ahead of it at render
    // time, so a window that has reset since the data was built does not pin
    // the card to a date the card no longer counts.
    countdowns: liveCountdowns.map((x) => x.time),
    poolPct: poolTotal > 0 ? (poolRemaining / poolTotal) * 100 : 0,
    meta: {
      live: liveCount,
      settledName: isPoolFullyRepresented && !poolHasExpiry && pool.length === 1 ? nameWithoutUnit(pool[0].name) : "",
      soonest: soonest ? { name: String(soonest.row.name || ""), remaining: soonestAmount, resetAt: soonest.raw, resets: soonest.resets } : null,
    },
    cycleWindows: cycleWindows.map((r) => ({
      name: String(r.name || ""), remaining: remainingOf(r), total: num(r.total), resetAt: r.resetAt || null, resets: true,
    })),
    // Cycle rows that keep their own line under the pool bar: rolling/weekly
    // windows + monthly rows that are plan windows (not gift grants).
    windows: cycleLines.map((r) => ({
      name: String(r.name || ""),
      remaining: remainingOf(r),
      total: num(r.total),
      resetAt: r.resetAt || null,
      resets: isResettingRow(r),
      pct: pctOf(r),
    })),
    compactWindow: compactWindow ? { name: String(compactWindow.name || ""), remaining: remainingOf(compactWindow), total: num(compactWindow.total), resetAt: compactWindow.resetAt || null } : null,
    detailCount: detailRows(quotas).length,
    // 10Router's needsPerPackDetails: details carry information only when rows
    // were collapsed into a total (a breakdown, a monthly grant, or ≥2 one-shot
    // / stored-value rows). A lone Balance or a simple cycle card needs none.
    needsDetails: (() => {
      const list = detailRows(quotas);
      if (list.some((r) => r.detailOnly === true || r.giftPack === true)) return true;
      return list.filter((r) => !isResettingRow(r)).length >= 2;
    })(),
  };
}

function detailRows(quotas) {
  return (quotas || []).filter((r) => r && typeof r === "object" && !isAggregateRow(r));
}

/** Normalize /api/usage/quotas into a secret-free list. */
export function buildQuotas(data, now = Date.now()) {
  const d = data && typeof data === "object" ? data : {};
  const list = Array.isArray(d.connections) ? d.connections : [];
  const connections = list.map((c) => {
    const quotas = Array.isArray(c?.quotas)
      ? c.quotas.map((q) => ({
          name: String(q?.name || q?.modelKey || "配额"),
          used: num(q?.used),
          total: num(q?.total),
          unlimited: q?.unlimited === true,
          percentScale: q?.percentScale === true,
          recurring: q?.recurring === true,
          giftPack: q?.giftPack === true,
          detailOnly: q?.detailOnly === true,
          displayRemaining: q?.displayRemaining === true,
          resetAt: q?.resetAt || null,
          remainingPct: quotaRemaining(q),
        }))
      : [];
    const meta = REG_PROVIDERS[String(c?.provider || "").toLowerCase()] || {};
    return {
      id: String(c?.id || ""),
      provider: String(c?.provider || ""),
      providerName: String(c?.providerName || meta.n || c?.provider || ""),
      providerIcon: iconFileFor(c?.provider),
      providerColor: meta.c || "",
      providerTextIcon: meta.t || String(c?.provider || "?").slice(0, 2).toUpperCase(),
      name: String(c?.name || c?.email || String(c?.id || "").slice(0, 8) || "?"),
      active: c?.isActive !== false,
      plan: typeof c?.plan === "string" ? c.plan : null,
      cached: c?.cached === true,
      checkedAt: c?.checkedAt || null,
      message: c?.message ? String(c.message).slice(0, 400) : null,
      error: c?.error ? String(c.error).slice(0, 200) : null,
      limitReached: c?.limitReached === true,
      quotas,
      pool: quotas.length ? summarizePool(quotas, now) : null,
    };
  });
  // Active first; inside a provider keep a stable, readable order (provider
  // display name, then account name) so refreshed numbers don't reshuffle cards.
  connections.sort((a, b) =>
    Number(b.active) - Number(a.active)
    || a.providerName.localeCompare(b.providerName, "zh-CN")
    || a.provider.localeCompare(b.provider)
    || a.name.localeCompare(b.name, "zh-CN"));
  return { generatedAt: d.generatedAt || null, connections };
}

// ---- active model families (10Router's endpoint-page digest card) ----------
// Mirrors EndpointPageClient.js ACTIVE_MODEL_FAMILIES / activeModelFamily:
// model ids and display names are folded into vendor families by a word-boundary
// regex, with the same needles → (family icon, label) table.
const ACTIVE_MODEL_FAMILIES = [
  ["deepseek", "deepseek", "DeepSeek"],
  ["hy4", "hunyuan", "Hy4"],
  ["hunyuan", "hunyuan", "Hunyuan"],
  ["qwen", "qwen", "Qwen"],
  ["qwork", "qwen", "Qwen"],
  ["zhipu", "zhipu", "Zhipu"],
  ["glm", "zhipu", "GLM"],
  ["zcode", "zhipu", "ZCode"],
  ["chatglm", "zhipu", "ChatGLM"],
  ["claude", "claude", "Claude"],
  ["anthropic", "claude", "Claude"],
  ["gemini", "gemini", "Gemini"],
  ["kimi", "kimi", "Kimi"],
  ["moonshot", "moonshot", "Moonshot"],
  ["minimax", "minimax", "MiniMax"],
  ["doubao", "doubao", "Doubao"],
  ["gpt", "openai", "GPT"],
  ["openai", "openai", "OpenAI"],
  ["step", "stepfun", "Step"],
  ["codebuddy", "codebuddy", "CodeBuddy"],
  ["grok", "grok", "Grok"],
  ["longcat", "longcat", "LongCat"],
  ["mimo", "xiaomimimo", "MiMo"],
  ["dots", "dotsstudio", "Dots"],
  ["muse", "muse", "Muse"],
  ["ling", "ling", "Ling"],
  ["upstage", "upstage", "Upstage"],
];

export function activeModelFamily(raw, display) {
  const norm = String(raw || "")
    .toLowerCase()
    .replace(/^.*[\/]/, "")
    .replace(/[\s_.:/]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const hay = `${norm} ${String(display || "").toLowerCase()}`;
  for (const [needle, icon, label] of ACTIVE_MODEL_FAMILIES) {
    if (new RegExp(`(?:^|[^a-z])${needle}(?:[0-9.]*(?:[^a-z]|$))`).test(hay)) return { icon, label };
  }
  return { icon: null, label: "Other" };
}

/**
 * Flatten /api/keys's per-key endpointDigest (plus keylessDigest) and group
 * by vendor family, exactly the way EndpointPageClient's ActiveModelsDigestCard
 * does. Returns families sorted by requests, each listing its models.
 */
export function buildActiveFamilies(keysData) {
  const d = keysData && typeof keysData === "object" ? keysData : {};
  const digests = [];
  for (const k of Array.isArray(d.keys) ? d.keys : []) {
    if (k && k.endpointDigest) digests.push(k.endpointDigest);
  }
  if (d.keylessDigest) digests.push(d.keylessDigest);
  const models = new Map();
  for (const digest of digests) {
    if (!digest || !digest.activeEndpoints) continue;
    for (const e of Array.isArray(digest.endpoints) ? digest.endpoints : []) {
      for (const m of Array.isArray(e.models) ? e.models : []) {
        const raw = m && m.rawModel;
        if (!raw) continue;
        const key = `${raw}|${m.provider || ""}`;
        const entry = models.get(key) || {
          key,
          display: m.modelDisplay || raw,
          raw,
          requests: 0,
          tokens: 0,
        };
        entry.requests += num(m.requests);
        entry.tokens += num(m.tokens);
        models.set(key, entry);
      }
    }
  }
  const flat = [...models.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens || a.display.localeCompare(b.display));
  if (!flat.length) return [];
  const families = new Map();
  for (const m of flat) {
    const f = activeModelFamily(m.raw, m.display);
    const key = f.icon || f.label;
    const group = families.get(key) || { key, label: f.label, icon: f.icon, requests: 0, tokens: 0, models: [] };
    group.requests += m.requests;
    group.tokens += m.tokens;
    group.models.push(m);
    families.set(key, group);
  }
  return [...families.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens || a.label.localeCompare(b.label));
}
