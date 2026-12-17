// Local HTTP service for the Magpie page: serves the UI (with a per-start
// access key) and read-only JSON views of a 10Router instance.
//
// Boundary: this server only ever sends GET requests upstream, plus the one
// POST /api/auth/login that exchanges the dashboard password for a session
// cookie. It never calls a mutating 10Router endpoint.

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile, chmod, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TenRouterClient, normalizeEndpoint, UpstreamError } from "./upstream.mjs";
import {
  buildActiveFamilies,
  buildAuth,
  buildBreakers,
  buildChart,
  buildDashboard,
  buildHealth,
  buildProviders,
  buildQuotas,
  buildSummary,
  buildTopology,
  buildTopologyLive,
  buildVersion,
  detectIssues,
} from "./model.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const UI_ROOT = path.join(here, "..", "ui");
const DEFAULT_PORT = 37431;
const SERVICE_NAME = "magpie-10router-monitor";
const SNAPSHOT_TTL_MS = 4_000;
const USAGE_TTL_MS = 30_000;
const PANEL_IDS = ["duty", "overview", "topology", "families", "providers", "usage", "quotas", "about"];
const LAYOUTS = ["comfortable", "compact"];
const DEFAULT_LAYOUT = "comfortable";
// Quota card order: the default (enabled first, then provider and account) or
// 10Router's "Resets first" (earliest quota reset / expiry first).
const QUOTA_SORTS = ["default", "resets"];
const DEFAULT_QUOTA_SORT = "default";
// The service samples 10Router on its own, including while the page is
// hidden, so the duty log learns about a fault even when nobody is looking.
const SAMPLE_INTERVAL_MS = 30_000;
// A longer silence between two samples means the watcher itself was down
// (host restart, plugin update); it is recorded instead of being read as
// "nothing happened".
const SAMPLE_GAP_MS = 3 * SAMPLE_INTERVAL_MS;
// After a rejected password, wait this long before trying again: one attempt
// per sample would escalate 10Router's login lockout on the owner's dashboard.
const AUTH_HOLD_MS = 30 * 60_000;
const EVENT_LIMIT = 400;
const EVENT_FLUSH_MS = 5 * 60_000;

function normalizeHiddenPanels(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x) => typeof x === "string" && PANEL_IDS.includes(x)))];
}

function normalizeLayout(v) {
  return LAYOUTS.includes(v) ? v : DEFAULT_LAYOUT;
}

function normalizeQuotaSort(v) {
  return QUOTA_SORTS.includes(v) ? v : DEFAULT_QUOTA_SORT;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function defaultDataDir(configDir) {
  if (process.env.MAGPIE_10ROUTER_MONITOR_DIR) return process.env.MAGPIE_10ROUTER_MONITOR_DIR;
  if (configDir) return path.join(configDir, "10router-monitor");
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? path.join(xdg, "magpie") : path.join(os.homedir(), ".config", "magpie");
  return path.join(base, "10router-monitor");
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function errorInfo(e) {
  if (e instanceof UpstreamError) {
    return {
      code: e.code,
      message: e.message,
      status: e.status || undefined,
      retryAfterMs: e.retryAfterMs || undefined,
    };
  }
  return { code: "error", message: e?.message ? String(e.message) : String(e) };
}

function sectionError(e) {
  return errorInfo(e);
}

export async function startServer({
  port = DEFAULT_PORT,
  configDir,
  options = {},
  sampleIntervalMs = SAMPLE_INTERVAL_MS,
  sampleGapMs = SAMPLE_GAP_MS,
} = {}) {
  const dataDir = defaultDataDir(configDir);
  const configPath = path.join(dataDir, "config.json");
  await mkdir(dataDir, { recursive: true, mode: 0o700 }).catch(() => {});

  const optionsConfig = {
    endpoint: normalizeEndpoint(options.endpoint),
    password: typeof options.password === "string" ? options.password : "",
  };

  /** @type {{endpoint:string,password:string,hiddenPanels:string[],layout:string,quotaSort:string}|null} */
  let fileConfig = null;
  const saved = readJsonFile(configPath, null);
  if (saved && typeof saved === "object") {
    fileConfig = {
      endpoint: normalizeEndpoint(saved.endpoint),
      password: typeof saved.password === "string" ? saved.password : "",
      hiddenPanels: normalizeHiddenPanels(saved.hiddenPanels),
      layout: normalizeLayout(saved.layout),
      quotaSort: normalizeQuotaSort(saved.quotaSort),
    };
  }

  let config = mergeConfig();
  let client = makeClient(config);

  function mergeConfig() {
    const base = fileConfig
      ? { endpoint: fileConfig.endpoint, password: fileConfig.password, hiddenPanels: fileConfig.hiddenPanels, layout: fileConfig.layout, quotaSort: fileConfig.quotaSort }
      : { endpoint: optionsConfig.endpoint, password: optionsConfig.password, hiddenPanels: [], layout: DEFAULT_LAYOUT, quotaSort: DEFAULT_QUOTA_SORT };
    return {
      endpoint: base.endpoint || "",
      password: base.password || "",
      hiddenPanels: normalizeHiddenPanels(base.hiddenPanels),
      layout: normalizeLayout(base.layout),
      quotaSort: normalizeQuotaSort(base.quotaSort),
      source: fileConfig ? "ui" : optionsConfig.endpoint || optionsConfig.password ? "plugin" : "default",
    };
  }

  function makeClient(cfg) {
    return new TenRouterClient({ endpoint: cfg.endpoint, password: cfg.password });
  }

  async function saveConfig(patch) {
    const next = {
      endpoint: "endpoint" in patch ? normalizeEndpoint(patch.endpoint) : config.endpoint,
      password: "password" in patch ? String(patch.password ?? "") : config.password,
      hiddenPanels: "hiddenPanels" in patch ? normalizeHiddenPanels(patch.hiddenPanels) : config.hiddenPanels,
      layout: "layout" in patch ? normalizeLayout(patch.layout) : config.layout,
      quotaSort: "quotaSort" in patch ? normalizeQuotaSort(patch.quotaSort) : config.quotaSort,
    };
    if ("endpoint" in patch && patch.endpoint && !next.endpoint) {
      throw new UpstreamError("bad_config", "地址必须是 http:// 或 https:// 开头的 URL");
    }
    const connectionChanged =
      next.endpoint !== config.endpoint || next.password !== config.password;
    await mkdir(dataDir, { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(configPath, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await chmod(configPath, 0o600).catch(() => {});
    fileConfig = next;
    config = mergeConfig();
    if (connectionChanged) {
      client = makeClient(config);
      lastSnapshot = { at: 0, value: null };
      usageCache.clear();
      lastQuota = { at: 0, value: null };
    }
  }

  // ---- per-start secrets / allow lists -----------------------------------
  const KEY = randomBytes(24).toString("base64url");
  let actualPort = 0;
  let OWN_ORIGINS = new Set();
  let ALLOWED_HOSTS = new Set();

  function bindPort(p) {
    actualPort = p;
    OWN_ORIGINS = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    ALLOWED_HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
  }

  const hostAllowed = (req) => ALLOWED_HOSTS.has(String(req.headers.host || "").toLowerCase());
  const originAllowed = (req) => {
    const o = req.headers.origin;
    return o === undefined || o === "null" || OWN_ORIGINS.has(o);
  };
  const corsHeaders = (req) => {
    const o = req.headers.origin;
    const h = { vary: "Origin" };
    if (o === "null") h["access-control-allow-origin"] = "null";
    else if (o && OWN_ORIGINS.has(o)) h["access-control-allow-origin"] = o;
    return h;
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.headers["x-10r-monitor-key"] || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  // EventSource cannot send custom headers; /api/stream accepts ?k= instead.
  const keyOkQuery = (url) => {
    const got = Buffer.from(String(url.searchParams.get("k") || ""));
    const want = Buffer.from(KEY);
    return got.length === want.length && timingSafeEqual(got, want);
  };

  const send = (req, res, status, body, type = "application/json; charset=utf-8", { cors = false } = {}) => {
    const payload = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
    const headers = {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    if (cors) Object.assign(headers, corsHeaders(req));
    res.writeHead(status, headers);
    res.end(payload);
  };

  // ---- cached upstream reads ---------------------------------------------
  let snapshotFlight = null;
  let lastSnapshot = { at: 0, value: null };
  const usageCache = new Map(); // period → { at, value }
  const usageFlights = new Map();
  let quotaFlight = null;
  let lastQuota = { at: 0, value: null };

  async function safe(promise) {
    try {
      return { ok: true, value: await promise };
    } catch (e) {
      return { ok: false, error: sectionError(e) };
    }
  }

  async function buildSnapshot() {
    if (!client.endpoint) {
      return {
        ok: false,
        configured: false,
        endpoint: "",
        fetchedAt: new Date().toISOString(),
        durationMs: 0,
        sections: {},
        errors: { config: { code: "unconfigured", message: "尚未配置 10Router 地址" } },
      };
    }
    const started = Date.now();
    const c = client;
    const [health, auth, version, settings, providers, providerNodes, today, keys] = await Promise.all([
      safe(c.getJson("/api/health", { auth: false })),
      safe(c.getJson("/api/auth/status", { auth: false })),
      safe(c.getJson("/api/version")),
      safe(c.getJson("/api/settings")),
      safe(c.getJson("/api/providers")),
      safe(c.getJson("/api/provider-nodes")),
      safe(c.getJson("/api/usage/stats?period=today")),
      safe(c.getJson("/api/keys")),
    ]);

    const errors = {};
    for (const [name, r] of Object.entries({ health, auth, version, settings, providers, today })) {
      if (!r.ok) errors[name] = r.error;
    }
    // /api/keys also carries the per-key endpoint digests; a failure there only
    // hides the active-model-families card, so it gets its own error key.
    if (!keys.ok) errors.keys = keys.error;
    // A rejected password must not be retried on every sample (see holdLogin).
    if (Object.values(errors).some((e) => e?.code === "auth-failed")) c.holdLogin(AUTH_HOLD_MS, "密码被拒绝");

    const now = Date.now();
    const sections = {};
    if (health.ok) sections.health = buildHealth(health.value);
    if (auth.ok) sections.auth = buildAuth(auth.value);
    if (version.ok) sections.version = buildVersion(version.value);
    if (settings.ok) sections.breakers = buildBreakers(settings.value, now);
    if (providers.ok) sections.providers = buildProviders(providers.value?.connections, now, providerNodes.ok ? providerNodes.value?.nodes : []);
    if (today.ok) sections.today = buildSummary(today.value);
    if (keys.ok) sections.families = buildActiveFamilies(keys.value);
    if (providers.ok && settings.ok) {
      sections.topology = {
        nodes: buildTopology(providers.value?.connections, providerNodes.ok ? providerNodes.value?.nodes : [], settings.value),
        live: buildTopologyLive(today.ok ? today.value : null),
      };
    }

    const hardFailure = !health.ok && !providers.ok && !today.ok;
    return {
      ok: !hardFailure,
      configured: true,
      endpoint: c.endpoint,
      fetchedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      sections,
      errors,
    };
  }

  async function getSnapshot({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastSnapshot.value && now - lastSnapshot.at < SNAPSHOT_TTL_MS) return lastSnapshot.value;
    if (snapshotFlight) return snapshotFlight;
    snapshotFlight = buildSnapshot()
      .then((v) => {
        lastSnapshot = { at: Date.now(), value: v };
        observeSnapshot(v);
        return v;
      })
      .finally(() => {
        snapshotFlight = null;
      });
    return snapshotFlight;
  }

  // ---- duty log: what needs attention, and what happened -------------------
  // Every fresh sample is turned into a list of conditions (detectIssues) and
  // diffed against the open events: a condition that appears opens an event,
  // one that disappears closes it. The log lives on disk so it survives host
  // restarts; a silence longer than the gap threshold becomes a "采样中断"
  // marker of its own, so the reader can tell "quiet" from "not watched".
  const eventsPath = path.join(dataDir, "events.json");
  const duty = { events: [], seq: 0, lastSampleAt: 0, lastFlushAt: 0, flushing: null, dirty: false, startedAt: Date.now(), ticks: 0, lastError: null };
  (function loadDuty() {
    const saved = readJsonFile(eventsPath, null);
    if (!saved || typeof saved !== "object" || !Array.isArray(saved.events)) return;
    const text = (v) => (typeof v === "string" ? v : "");
    duty.events = saved.events
      .filter((e) => e && typeof e === "object" && typeof e.start === "string" && typeof e.key === "string")
      .map((e) => ({
        id: Number(e.id) || 0,
        key: text(e.key),
        kind: text(e.kind),
        severity: text(e.severity) || "medium",
        title: text(e.title),
        subject: text(e.subject),
        detail: text(e.detail),
        until: text(e.until) || null,
        start: e.start,
        end: text(e.end) || null,
      }))
      .sort((a, b) => a.start.localeCompare(b.start) || a.id - b.id);
    duty.seq = duty.events.reduce((m, e) => Math.max(m, e.id), 0);
    duty.lastSampleAt = Number(saved.lastSampleAt) || 0;
  })();

  function flushDuty() {
    const run = async () => {
      const payload = JSON.stringify({ v: 1, lastSampleAt: duty.lastSampleAt, events: duty.events }) + "\n";
      await writeFile(`${eventsPath}.tmp`, payload, { encoding: "utf8", mode: 0o600 });
      await rename(`${eventsPath}.tmp`, eventsPath);
      duty.lastFlushAt = Date.now();
    };
    // Writes are chained so a flush that is already running finishes first;
    // a change arriving meanwhile sets `dirty` and is written right after.
    const next = (duty.flushing || Promise.resolve()).then(run).catch((e) => {
      duty.lastError = errorInfo(e);
    });
    duty.flushing = next;
    next.finally(() => {
      if (duty.flushing !== next) return;
      duty.flushing = null;
      if (duty.dirty) scheduleFlushDuty();
    });
    return next;
  }

  function scheduleFlushDuty() {
    if (duty.flushing) {
      duty.dirty = true;
      return duty.flushing;
    }
    duty.dirty = false;
    return flushDuty();
  }

  /** Fold one fresh sample into the log. */
  function observeSnapshot(snap) {
    const t = Date.now();
    let changed = false;
    if (duty.lastSampleAt && t - duty.lastSampleAt > sampleGapMs) {
      duty.events.push({
        id: ++duty.seq,
        key: `gap:${duty.lastSampleAt}`,
        kind: "gap",
        severity: "info",
        title: "采样中断",
        subject: "",
        detail: "",
        until: null,
        start: new Date(duty.lastSampleAt).toISOString(),
        end: new Date(t).toISOString(),
      });
      changed = true;
    }
    const issues = detectIssues(snap, t);
    const seen = new Set();
    for (const ev of duty.events) {
      if (ev.end !== null) continue;
      const cur = issues.find((i) => i.key === ev.key);
      if (!cur) {
        ev.end = new Date(t).toISOString();
        changed = true;
        continue;
      }
      seen.add(cur.key);
      const until = cur.until ?? null;
      if (ev.title !== cur.title || ev.subject !== (cur.subject || "") || ev.detail !== (cur.detail || "") || ev.until !== until) {
        ev.title = cur.title;
        ev.subject = cur.subject || "";
        ev.detail = cur.detail || "";
        ev.until = until;
        changed = true;
      }
    }
    for (const i of issues) {
      if (seen.has(i.key)) continue;
      duty.events.push({
        id: ++duty.seq,
        key: i.key,
        kind: i.kind,
        severity: i.severity,
        title: i.title,
        subject: i.subject || "",
        detail: i.detail || "",
        until: i.until ?? null,
        start: new Date(t).toISOString(),
        end: null,
      });
      changed = true;
    }
    if (changed) {
      // Keep the newest events; an open event is never dropped.
      while (duty.events.length > EVENT_LIMIT) {
        const idx = duty.events.findIndex((e) => e.end !== null);
        if (idx < 0) break;
        duty.events.splice(idx, 1);
      }
    }
    duty.lastSampleAt = t;
    if (changed || (duty.events.length && t - duty.lastFlushAt > EVENT_FLUSH_MS)) scheduleFlushDuty();
  }

  function dutyView(limit) {
    const rank = { critical: 3, high: 2, medium: 1, info: 0 };
    const issues = duty.events
      .filter((e) => e.end === null && e.kind !== "gap")
      .map((e) => ({ key: e.key, kind: e.kind, severity: e.severity, title: e.title, subject: e.subject, detail: e.detail, until: e.until, since: e.start }));
    issues.sort((a, b) => (rank[b.severity] || 0) - (rank[a.severity] || 0) || String(a.since).localeCompare(String(b.since)));
    return {
      ok: true,
      intervalMs: sampleIntervalMs,
      lastSampleAt: duty.lastSampleAt ? new Date(duty.lastSampleAt).toISOString() : null,
      total: duty.events.length,
      issues,
      events: duty.events.slice(-limit).reverse().map((e) => ({ ...e })),
    };
  }

  async function sampleTick() {
    try {
      // Always fresh: a tick that reused a cached sample could miss a change
      // for as long as the snapshot cache lives.
      await getSnapshot({ force: true });
      duty.lastError = null;
    } catch (e) {
      duty.lastError = errorInfo(e);
    } finally {
      duty.ticks += 1;
    }
  }
  const sampler = setInterval(() => {
    sampleTick();
  }, sampleIntervalMs);
  sampler.unref?.();
  const firstSample = setTimeout(() => {
    sampleTick();
  }, 1_500);
  firstSample.unref?.();

  const PERIODS = new Set(["today", "7d", "30d"]);

  async function buildUsage(period) {
    if (!client.endpoint) throw new UpstreamError("unconfigured", "尚未配置 10Router 地址");
    const started = Date.now();
    const c = client;
    const qs = encodeURIComponent(period);
    const [stats, chart, dashboard] = await Promise.all([
      safe(c.getJson(`/api/usage/stats?period=${qs}`)),
      safe(c.getJson(`/api/usage/chart?period=${qs}`)),
      safe(c.getJson("/api/usage/dashboard")),
    ]);
    const errors = {};
    if (!stats.ok) errors.stats = stats.error;
    if (!chart.ok) errors.chart = chart.error;
    if (!dashboard.ok) errors.dashboard = dashboard.error;
    return {
      ok: stats.ok || dashboard.ok,
      period,
      fetchedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      summary: stats.ok ? buildSummary(stats.value) : null,
      chart: chart.ok ? buildChart(chart.value) : null,
      dashboard: dashboard.ok ? buildDashboard(dashboard.value) : null,
      errors,
    };
  }

  async function getUsage(period, { force = false } = {}) {
    const p = PERIODS.has(period) ? period : "today";
    const hit = usageCache.get(p);
    const now = Date.now();
    if (!force && hit && now - hit.at < USAGE_TTL_MS) return hit.value;
    if (usageFlights.has(p)) return usageFlights.get(p);
    const flight = buildUsage(p)
      .then((v) => {
        usageCache.set(p, { at: Date.now(), value: v });
        return v;
      })
      .finally(() => {
        usageFlights.delete(p);
      });
    usageFlights.set(p, flight);
    return flight;
  }

  async function getQuotas() {
    if (!client.endpoint) throw new UpstreamError("unconfigured", "尚未配置 10Router 地址");
    if (quotaFlight) return quotaFlight;
    quotaFlight = (async () => {
      const started = Date.now();
      const data = await client.getJson("/api/usage/quotas", { timeoutMs: 60_000 });
      const out = {
        ok: true,
        fetchedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        ...buildQuotas(data),
      };
      lastQuota = { at: Date.now(), value: out };
      return out;
    })().finally(() => {
      quotaFlight = null;
    });
    return quotaFlight;
  }

  // ---- provider icons (proxied from 10Router's /providers/) ---------------
  const iconCache = new Map(); // file → { at, buf, type }
  const ICON_TTL_MS = 10 * 60_000;
  const ICON_LIMIT = 160;

  async function getIcon(file) {
    const hit = iconCache.get(file);
    if (hit && Date.now() - hit.at < ICON_TTL_MS) return hit;
    if (hit) iconCache.delete(file);
    const got = await client.getRaw(`/providers/${file}`);
    const entry = { at: Date.now(), buf: got.buf, type: got.contentType };
    if (iconCache.size >= ICON_LIMIT) iconCache.delete(iconCache.keys().next().value);
    iconCache.set(file, entry);
    return entry;
  }

  // ---- live request activity (proxied SSE from 10Router) -------------------
  // Streams only the fields the topology needs: which providers have requests
  // in flight, the most recent provider, and the erroring provider.
  async function streamLive(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...corsHeaders(req),
    });
    let closed = false;
    const cleanup = () => {
      closed = true;
      try { upstreamAbort?.abort(); } catch { /* ignore */ }
    };
    req.on("close", cleanup);
    res.on("close", cleanup);

    const sendEvent = (obj) => {
      if (closed) return;
      try {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      } catch {
        cleanup();
      }
    };

    if (!client.endpoint) {
      sendEvent({ error: { code: "unconfigured", message: "尚未配置 10Router 地址" } });
      res.end();
      return;
    }
    if (!client.cookie && client.password) {
      try {
        await client.login();
      } catch (e) {
        sendEvent({ error: errorInfo(e) });
        res.end();
        return;
      }
    } else if (!client.cookie && !client.password) {
      // Instance with requireLogin=false may still answer the stream; try once.
    }

    let upstreamAbort = null;
    const raw = async () => {
      upstreamAbort = new AbortController();
      const headers = { accept: "text/event-stream" };
      if (client.cookie) headers.cookie = client.cookie;
      return fetch(client.endpoint + "/api/usage/stream", { headers, signal: upstreamAbort.signal });
    };

    let up;
    try {
      up = await raw();
      if (up.status === 401 && client.password) {
        client.cookie = "";
        await client.login();
        up = await raw();
      }
    } catch (e) {
      sendEvent({ error: errorInfo(e) });
      res.end();
      return;
    }
    if (!up.ok || !up.body) {
      const code = up.status === 401 ? (client.password ? "auth-failed" : "auth-required") : up.status === 429 ? "rate_limited" : "http";
      sendEvent({ error: { code, status: up.status, message: up.status === 401 ? "10Router 需要面板登录" : `上游返回 HTTP ${up.status}` } });
      res.end();
      return;
    }

    const reader = up.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || closed) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!block.startsWith("data:")) continue; // ": ping" keep-alives
          const payload = block.slice(5).trim();
          if (!payload) continue;
          let data;
          try { data = JSON.parse(payload); } catch { continue; }
          const live = buildTopologyLive(data);
          sendEvent({ live, at: new Date().toISOString() });
        }
      }
    } catch {
      /* aborted or upstream closed */
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
      if (!closed) res.end();
    }
  }

  // ---- HTTP handler -------------------------------------------------------
  const server = createServer(async (req, res) => {
    try {
      if (!hostAllowed(req)) {
        send(req, res, 403, { error: "forbidden host" });
        return;
      }
      const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort || port}`);
      const pathname = url.pathname;

      if (pathname.startsWith("/api/")) {
        if (!originAllowed(req)) {
          send(req, res, 403, { error: "forbidden origin" });
          return;
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            vary: "Origin",
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "content-type, x-10r-monitor-key",
            "access-control-max-age": "600",
            ...corsHeaders(req),
          });
          res.end();
          return;
        }
        if (pathname === "/api/ping") {
          send(req, res, 200, { ok: true, service: SERVICE_NAME, version: "0.5.1" }, "application/json; charset=utf-8", { cors: true });
          return;
        }
        if (!keyOk(req) && !((pathname === "/api/stream" || pathname.startsWith("/api/icon/")) && keyOkQuery(url))) {
          send(req, res, 401, { error: "unauthorized" }, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/config") {
          send(req, res, 200, {
            endpoint: config.endpoint,
            hasPassword: !!config.password,
            hiddenPanels: config.hiddenPanels,
            layout: config.layout,
            layouts: LAYOUTS,
            quotaSort: config.quotaSort,
            quotaSorts: QUOTA_SORTS,
            panels: PANEL_IDS,
            source: config.source,
            dataDir,
          }, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "POST" && pathname === "/api/config") {
          const body = await readBody(req, 16 * 1024);
          let patch;
          try {
            patch = JSON.parse(body || "{}");
          } catch {
            send(req, res, 400, { error: "请求体不是合法 JSON" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
            send(req, res, 400, { error: "请求体必须是 JSON 对象" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          const allowedPatch = {};
          if (typeof patch.endpoint === "string") allowedPatch.endpoint = patch.endpoint.trim();
          if (typeof patch.password === "string") {
            if (patch.password.length > 512) {
              send(req, res, 400, { error: "密码过长" }, "application/json; charset=utf-8", { cors: true });
              return;
            }
            allowedPatch.password = patch.password;
          }
          if (patch.clearPassword === true) allowedPatch.password = "";
          if ("hiddenPanels" in patch) {
            if (!Array.isArray(patch.hiddenPanels) || patch.hiddenPanels.some((x) => typeof x !== "string")) {
              send(req, res, 400, { error: "hiddenPanels 必须是字符串数组" }, "application/json; charset=utf-8", { cors: true });
              return;
            }
            allowedPatch.hiddenPanels = normalizeHiddenPanels(patch.hiddenPanels);
          }
          if ("layout" in patch) {
            if (typeof patch.layout !== "string" || !LAYOUTS.includes(patch.layout)) {
              send(req, res, 400, { error: "layout 只能是 comfortable 或 compact" }, "application/json; charset=utf-8", { cors: true });
              return;
            }
            allowedPatch.layout = patch.layout;
          }
          if ("quotaSort" in patch) {
            if (typeof patch.quotaSort !== "string" || !QUOTA_SORTS.includes(patch.quotaSort)) {
              send(req, res, 400, { error: "quotaSort 只能是 default 或 resets" }, "application/json; charset=utf-8", { cors: true });
              return;
            }
            allowedPatch.quotaSort = patch.quotaSort;
          }
          try {
            await saveConfig(allowedPatch);
          } catch (e) {
            const info = errorInfo(e);
            send(req, res, 400, { error: info.message }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          send(req, res, 200, {
            endpoint: config.endpoint,
            hasPassword: !!config.password,
            hiddenPanels: config.hiddenPanels,
            layout: config.layout,
            layouts: LAYOUTS,
            quotaSort: config.quotaSort,
            quotaSorts: QUOTA_SORTS,
            panels: PANEL_IDS,
            source: config.source,
          }, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/snapshot") {
          const force = url.searchParams.get("refresh") === "1";
          const out = await getSnapshot({ force });
          send(req, res, 200, out, "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/usage") {
          const force = url.searchParams.get("refresh") === "1";
          const period = url.searchParams.get("period") || "today";
          try {
            const out = await getUsage(period, { force });
            send(req, res, 200, out, "application/json; charset=utf-8", { cors: true });
          } catch (e) {
            send(req, res, 200, { ok: false, period, fetchedAt: new Date().toISOString(), summary: null, chart: null, dashboard: null, errors: { usage: errorInfo(e) } }, "application/json; charset=utf-8", { cors: true });
          }
          return;
        }

        if (req.method === "GET" && pathname === "/api/quotas") {
          try {
            const out = await getQuotas();
            send(req, res, 200, out, "application/json; charset=utf-8", { cors: true });
          } catch (e) {
            send(req, res, 200, { ok: false, fetchedAt: new Date().toISOString(), connections: [], generatedAt: null, error: errorInfo(e) }, "application/json; charset=utf-8", { cors: true });
          }
          return;
        }

        if (req.method === "GET" && pathname === "/api/events") {
          const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 60));
          // Make sure the log reflects a sample from now, not just the last
          // background tick: an open issue must not outlive its cause by a tick.
          try {
            await getSnapshot();
          } catch {
            /* the log still answers with what it has */
          }
          send(req, res, 200, dutyView(limit), "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "POST" && pathname === "/api/events/clear") {
          // History only: what is still open stays on the list.
          duty.events = duty.events.filter((e) => e.end === null && e.kind !== "gap");
          scheduleFlushDuty();
          send(req, res, 200, dutyView(60), "application/json; charset=utf-8", { cors: true });
          return;
        }

        if (req.method === "GET" && pathname === "/api/stream") {
          await streamLive(req, res);
          return;
        }

        // /api/icon/<file> — provider icons from 10Router's /providers/.
        // Only plain file names from the provider metadata table are served;
        // no arbitrary upstream paths.
        if (req.method === "GET" && pathname.startsWith("/api/icon/")) {
          const file = decodeURIComponent(pathname.slice("/api/icon/".length));
          if (!/^[a-z0-9._-]+\.(png|svg)$/i.test(file) || file.includes("..")) {
            send(req, res, 400, { error: "bad icon name" }, "application/json; charset=utf-8", { cors: true });
            return;
          }
          try {
            const got = await getIcon(file);
            res.writeHead(200, {
              "content-type": got.type,
              "cache-control": "private, max-age=600",
              "x-content-type-options": "nosniff",
              ...corsHeaders(req),
            });
            res.end(Buffer.from(got.buf));
          } catch (e) {
            const info = errorInfo(e);
            send(req, res, info.status === 404 ? 404 : 502, { error: info.message }, "application/json; charset=utf-8", { cors: true });
          }
          return;
        }

        send(req, res, 404, { error: "not found" }, "application/json; charset=utf-8", { cors: true });
        return;
      }

      // ---- static UI ----
      if (req.method !== "GET" && req.method !== "HEAD") {
        send(req, res, 405, { error: "method not allowed" });
        return;
      }
      if (pathname === "/" || pathname === "/index.html") {
        // Document navigation only: the page carries the per-start key, so a
        // cross-site fetch must not be able to read it.
        if (req.headers.origin !== undefined) {
          send(req, res, 403, "navigation only", "text/plain; charset=utf-8");
          return;
        }
        const dest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        if (dest && dest !== "document" && dest !== "iframe") {
          send(req, res, 403, "navigation only", "text/plain; charset=utf-8");
          return;
        }
        const html = (await readFile(path.join(UI_ROOT, "index.html"), "utf8")).replace("__MONITOR_KEY__", KEY);
        send(req, res, 200, html, "text/html; charset=utf-8");
        return;
      }
      const rel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "").replace(/^[/\\]+/, "");
      const target = path.resolve(UI_ROOT, rel);
      if (!target.startsWith(UI_ROOT + path.sep) || !existsSync(target) || !statSync(target).isFile()) {
        send(req, res, 404, "Not Found", "text/plain; charset=utf-8");
        return;
      }
      const data = await readFile(target);
      send(req, res, 200, data, MIME[path.extname(target).toLowerCase()] || "application/octet-stream");
    } catch (e) {
      try {
        send(req, res, 500, { error: e?.message ? String(e.message) : String(e) }, "application/json; charset=utf-8", { cors: true });
      } catch {
        /* socket already gone */
      }
    }
  });

  // ---- bind (tolerate a previous instance still shutting down) -----------
  async function bindOnce(p) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        server.removeListener("listening", onOk);
        server.removeListener("error", onErr);
      };
      const onOk = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const addr = server.address();
        bindPort(typeof addr === "object" && addr ? addr.port : p);
        resolve(true);
      };
      const onErr = (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (e?.code === "EADDRINUSE" || e?.code === "EACCES") resolve(false);
        else reject(e);
      };
      server.once("listening", onOk);
      server.once("error", onErr);
      try {
        server.listen(p, "127.0.0.1");
      } catch (e) {
        onErr(e);
      }
    });
  }

  const deadline = Date.now() + 15_000;
  for (;;) {
    if (await bindOnce(port)) break;
    if (Date.now() >= deadline) {
      throw new Error(`端口 ${port} 被其他程序占用，请在插件选项或配置中修改 port`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    server,
    port: actualPort,
    close: () =>
      new Promise((r) => {
        clearInterval(sampler);
        clearTimeout(firstSample);
        // The log is written before the listener goes, so a shutdown (tests,
        // host restart) never loses the events it just observed.
        flushDuty().then(
          () => (server.listening ? server.close(() => r()) : r()),
          () => (server.listening ? server.close(() => r()) : r()),
        );
      }),
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
