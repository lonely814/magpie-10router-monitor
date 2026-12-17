import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startServer } from "../lib/server.mjs";
import { startMockUpstream } from "./mock-upstream.mjs";

async function boot(upstream, dir = mkdtempSync(path.join(tmpdir(), "t10r-")), extra = {}) {
  const srv = await startServer({
    port: 0,
    configDir: dir,
    options: { endpoint: upstream.endpoint, password: upstream.password },
    ...extra,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="10r-monitor-key" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(key && key.length > 16, "page carries a per-start key");
  const get = (p) => fetch(base + p, { headers: { "x-10r-monitor-key": key } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { ...srv, base, key, get, dir };
}

test("snapshot: unauthenticated instance reports auth-required without crashing", async () => {
  const up = await startMockUpstream({ password: "secret" });
  // Point the plugin at the mock with NO password: health + auth status work,
  // protected endpoints 401 and the snapshot reports code auth-required.
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await startServer({ port: 0, configDir: dir, options: { endpoint: up.endpoint, password: "" } });
  const base = `http://127.0.0.1:${srv.port}`;
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="10r-monitor-key" content="([^"]+)"/.exec(html)[1];
  const snap = await fetch(base + "/api/snapshot", { headers: { "x-10r-monitor-key": key } }).then((r) => r.json());
  assert.equal(snap.configured, true);
  assert.equal(snap.sections.health.ok, true);
  assert.equal(snap.sections.auth.requireLogin, true);
  assert.equal(snap.errors.providers.code, "auth-required");
  assert.equal(snap.errors.today.code, "auth-required");
  await srv.close();
  await up.close();
});

test("snapshot + usage + quotas with a password", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const srv = await boot(up);
  try {
    const snap = (await srv.get("/api/snapshot")).body;
    assert.equal(snap.ok, true);
    assert.equal(snap.endpoint, up.endpoint);
    assert.equal(up.state.logins, 1, "logged in once, shared across parallel reads");

    // breakers: only the live one, stale filtered out
    assert.equal(snap.sections.breakers.length, 1);
    assert.equal(snap.sections.breakers[0].provider, "codebuddy");
    assert.ok(snap.sections.breakers[0].remainingMs > 0);

    // providers: 3 groups, problems counted (partial + unavailable + needs-reauth)
    const p = snap.sections.providers;
    assert.equal(p.totals.providers, 3);
    assert.equal(p.totals.accounts, 4);
    assert.equal(p.totals.activeAccounts, 3);
    assert.equal(p.totals.lockedAccounts, 2);
    const claude = p.groups.find((g) => g.provider === "claude");
    assert.equal(claude.counts.active, 1);
    assert.equal(claude.counts.partial, 1);
    const partialAcc = claude.accounts.find((a) => a.state === "partial");
    assert.equal(partialAcc.lockedModels[0].model, "claude-opus-5");
    const cb = p.groups.find((g) => g.provider === "codebuddy");
    assert.equal(cb.counts.unavailable, 1);
    assert.equal(cb.accounts[0].accountLocked, true);
    const gh = p.groups.find((g) => g.provider === "github");
    assert.equal(gh.counts.needsReauth, 1);
    assert.equal(gh.accounts[0].active, false);

    // today summary
    assert.equal(snap.sections.today.requests, 128);
    assert.equal(snap.sections.today.tokens, 812_345 + 145_210);
    assert.equal(snap.sections.today.topModels[0].rawModel ?? snap.sections.today.topModels[0].model, "claude-sonnet-5");

    // version
    assert.equal(snap.sections.version.current, "1.8.7");
    assert.equal(snap.sections.version.hasUpdate, true);

    // usage
    for (const period of ["today", "7d", "30d"]) {
      const u = (await srv.get(`/api/usage?period=${period}`)).body;
      assert.equal(u.ok, true, `usage ${period}`);
      assert.equal(u.period, period);
      assert.equal(u.summary.requests, 128);
      assert.ok(Array.isArray(u.chart) && u.chart.length > 0, `chart ${period}`);
      assert.ok(u.chart.every((b) => typeof b.tokens === "number"));
      assert.ok(u.dashboard && u.dashboard.totalRequests === 4_820);
      assert.equal(u.dashboard.cacheHitRate, 61.4);
    }

    // quotas
    const q = (await srv.get("/api/quotas")).body;
    assert.equal(q.ok, true);
    assert.equal(q.connections.length, 3);
    const work = q.connections.find((c) => c.name === "work@example.com");
    assert.equal(work.quotas.length, 2);
    assert.equal(work.quotas[0].remainingPct, 62);
    assert.equal(work.quotas[1].remainingPct, 18);
    const broken = q.connections.find((c) => c.name === "gh-user");
    assert.equal(broken.error, "refresh token expired");
    // Every live deadline the card could count down to, earliest first — what
    // the page's "resets first" order ranks on.
    const personal = q.connections.find((c) => c.name === "personal@example.com");
    assert.equal(personal.pool.countdowns.length, 1);
    assert.equal(work.pool.countdowns.length, 2);
    assert.ok(work.pool.countdowns[0] < work.pool.countdowns[1], "countdowns ascending");
    assert.ok(work.pool.countdowns[0] > Date.now(), "only future deadlines");
    assert.equal(broken.pool, null, "no quotas → no countdowns");
  } finally {
    await srv.close();
    await up.close();
  }
});

test("wrong password surfaces auth-failed and is not retried in a loop", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await startServer({ port: 0, configDir: dir, options: { endpoint: up.endpoint, password: "wrong" } });
  const base = `http://127.0.0.1:${srv.port}`;
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="10r-monitor-key" content="([^"]+)"/.exec(html)[1];
  const get = (p) => fetch(base + p, { headers: { "x-10r-monitor-key": key } }).then((r) => r.json());
  const snap = await get("/api/snapshot");
  assert.equal(snap.errors.providers.code, "auth-failed");
  // A second call within the block window must not hit /api/auth/login again.
  const snap2 = await get("/api/snapshot?refresh=1");
  assert.equal(snap2.errors.providers.code, "auth-failed");
  assert.equal(up.state.logins, 0, "no successful logins");
  const loginAttempts = up.state.calls.filter((c) => c.startsWith("POST /api/auth/login")).length;
  assert.equal(loginAttempts, 1, "login attempted once, then blocked");
  await srv.close();
  await up.close();
});

test("config can be saved from the UI and updates the client", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await startServer({ port: 0, configDir: dir, options: { endpoint: "", password: "" } });
  const base = `http://127.0.0.1:${srv.port}`;
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="10r-monitor-key" content="([^"]+)"/.exec(html)[1];
  const headers = { "x-10r-monitor-key": key, "content-type": "application/json" };
  const before = await fetch(base + "/api/snapshot", { headers }).then((r) => r.json());
  assert.equal(before.configured, false);
  const saved = await fetch(base + "/api/config", { method: "POST", headers, body: JSON.stringify({ endpoint: up.endpoint, password: "secret" }) }).then((r) => r.json());
  assert.equal(saved.endpoint, up.endpoint);
  assert.equal(saved.hasPassword, true);
  const after = await fetch(base + "/api/snapshot", { headers }).then((r) => r.json());
  assert.equal(after.configured, true);
  assert.equal(after.ok, true);
  await srv.close();
  await up.close();
});

test("security: per-start key required, bad Host and cross-site origin refused", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const srv = await boot(up);
  try {
    // missing key
    const r1 = await fetch(srv.base + "/api/snapshot");
    assert.equal(r1.status, 401);
    // wrong key
    const r2 = await fetch(srv.base + "/api/snapshot", { headers: { "x-10r-monitor-key": "nope" } });
    assert.equal(r2.status, 401);
    // cross-site origin on API
    const r3 = await fetch(srv.base + "/api/snapshot", { headers: { "x-10r-monitor-key": srv.key, origin: "https://evil.example" } });
    assert.equal(r3.status, 403);
    // null-origin frame (sandboxed magpie page) allowed with key
    const r4 = await fetch(srv.base + "/api/snapshot", { headers: { "x-10r-monitor-key": srv.key, origin: "null" } });
    assert.equal(r4.status, 200);
    // navigation-only index: a fetch with Origin must not read the key
    const r5 = await fetch(srv.base + "/", { headers: { origin: "https://evil.example" } });
    assert.equal(r5.status, 403);
  } finally {
    await srv.close();
    await up.close();
  }
});

test("active model families: flatten digests, group by family, sort by requests", async () => {
  const { buildActiveFamilies, activeModelFamily } = await import("../lib/model.mjs");
  assert.equal(activeModelFamily("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash").label, "DeepSeek");
  assert.equal(activeModelFamily("mimo-v2.6-pro", "MiMo V2.6 Pro").label, "MiMo");
  assert.equal(activeModelFamily("zhipu/glm-5.3", "").label, "GLM");
  assert.equal(activeModelFamily("mystery-x", "Mystery X").label, "Other");

  const up = await startMockUpstream({ password: "secret" });
  const srv = await boot(up);
  try {
    const snap = (await srv.get("/api/snapshot")).body;
    const fams = snap.sections.families;
    assert.equal(fams.length, 3);
    // DeepSeek 150 + Claude 10; MiMo 50; sorted by requests desc.
    assert.equal(fams[0].label, "DeepSeek");
    assert.equal(fams[0].requests, 150);
    assert.equal(fams[0].tokens, 200000);
    const claude = fams.find((f) => f.label === "Claude");
    assert.equal(claude.requests, 10);
    assert.equal(claude.models[0].raw, "claude-opus-5");
    const mimo = fams.find((f) => f.label === "MiMo");
    assert.equal(mimo.requests, 50);
    // keylessDigest is folded in too.
    assert.equal(fams.reduce((n, f) => n + f.requests, 0), 210);
  } finally {
    await srv.close();
    await up.close();
  }
});

test("panel visibility: hiddenPanels honoured, validated and persisted across reloads", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await boot(up, dir);
  try {
    // default: none hidden
    const cfg0 = (await srv.get("/api/config")).body;
    assert.deepEqual(cfg0.hiddenPanels, []);
    assert.ok(Array.isArray(cfg0.panels) && cfg0.panels.includes("quotas"));
    assert.ok(cfg0.panels.includes("families"));

    // Save a subset (plus an unknown id that must be filtered out).
    const saved = await fetch(srv.base + "/api/config", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv.key, "content-type": "application/json" },
      body: JSON.stringify({ hiddenPanels: ["usage", "about", "bogus"] }),
    }).then((r) => r.json());
    assert.deepEqual(saved.hiddenPanels, ["usage", "about"]);

    // A bad type is rejected.
    const bad = await fetch(srv.base + "/api/config", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv.key, "content-type": "application/json" },
      body: JSON.stringify({ hiddenPanels: "usage" }),
    });
    assert.equal(bad.status, 400);

    // Saving panel visibility must not drop the saved connection settings.
    const cfg1 = (await srv.get("/api/config")).body;
    assert.equal(cfg1.endpoint, up.endpoint);
    assert.equal(cfg1.hasPassword, true);
    assert.deepEqual(cfg1.hiddenPanels, ["usage", "about"]);

    // A fresh server on the same data dir reads the persisted choice back.
    await srv.close();
    const srv2 = await boot(up, dir);
    const cfg2 = (await srv2.get("/api/config")).body;
    assert.deepEqual(cfg2.hiddenPanels, ["usage", "about"]);
    await srv2.close();
  } finally {
    await up.close();
  }
});

test("layout density: default comfortable, compact validated and persisted", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await boot(up, dir);
  try {
    const cfg0 = (await srv.get("/api/config")).body;
    assert.equal(cfg0.layout, "comfortable");
    assert.deepEqual(cfg0.layouts, ["comfortable", "compact"]);

    // Compact saves and keeps the connection settings untouched.
    const saved = await fetch(srv.base + "/api/config", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv.key, "content-type": "application/json" },
      body: JSON.stringify({ layout: "compact" }),
    }).then((r) => r.json());
    assert.equal(saved.layout, "compact");
    assert.equal(saved.hasPassword, true);
    assert.equal(saved.endpoint, up.endpoint);

    // Unknown values are rejected with 400, not silently stored.
    const bad = await fetch(srv.base + "/api/config", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv.key, "content-type": "application/json" },
      body: JSON.stringify({ layout: "dense" }),
    });
    assert.equal(bad.status, 400);

    // Saved layout survives a restart of the local service.
    await srv.close();
    const srv2 = await boot(up, dir);
    const cfg1 = (await srv2.get("/api/config")).body;
    assert.equal(cfg1.layout, "compact");
    await srv2.close();
  } finally {
    await up.close();
  }
});

test("quota order: default, resets first validated and persisted; other settings untouched", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await boot(up, dir);
  try {
    const cfg0 = (await srv.get("/api/config")).body;
    assert.equal(cfg0.quotaSort, "default");
    assert.deepEqual(cfg0.quotaSorts, ["default", "resets"]);

    const post = (body) => fetch(srv.base + "/api/config", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv.key, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const saved = await post({ quotaSort: "resets" }).then((r) => r.json());
    assert.equal(saved.quotaSort, "resets");
    assert.equal(saved.layout, "comfortable");
    assert.equal(saved.hasPassword, true);
    assert.equal(saved.endpoint, up.endpoint);

    // Only the two known values are accepted.
    const bad = await post({ quotaSort: "cheapest" });
    assert.equal(bad.status, 400);

    // A layout save keeps the quota order and vice versa.
    const afterLayout = await post({ layout: "compact" }).then((r) => r.json());
    assert.equal(afterLayout.quotaSort, "resets");
    assert.equal(afterLayout.layout, "compact");

    // Saved order survives a restart of the local service.
    await srv.close();
    const srv2 = await boot(up, dir);
    const cfg1 = (await srv2.get("/api/config")).body;
    assert.equal(cfg1.quotaSort, "resets");
    assert.equal(cfg1.layout, "compact");
    await srv2.close();
  } finally {
    await up.close();
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, { timeout = 4000, step = 25 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(step);
  }
}
async function keyFor(srv) {
  const html = await fetch(`http://127.0.0.1:${srv.port}/`).then((r) => r.text());
  return /name="10r-monitor-key" content="([^"]+)"/.exec(html)[1];
}

test("usage per key: grouped by name, masked value only, never the key or its digest", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const srv = await boot(up);
  try {
    const u = (await srv.get("/api/usage?period=today")).body;
    const keys = u.summary.byKey;
    assert.equal(keys.length, 2);
    // "Agent A" (610k tokens over two models) sorts before "CLI".
    assert.equal(keys[0].name, "Agent A");
    assert.equal(keys[0].masked, "sk-496f00***9x2q");
    assert.equal(keys[0].requests, 80);
    assert.deepEqual(keys[0].models.map((m) => m.model), ["Claude Sonnet 5", "GLM-5.3"]);
    assert.equal(keys[1].name, "CLI");
    const raw = JSON.stringify(u) + JSON.stringify((await srv.get("/api/snapshot")).body);
    assert.ok(!raw.includes("sk-raw-secret-value"), "the raw key never leaves the service");
    assert.ok(!/apiKeyHash|apiKeyKey|hash-a|hash-b/.test(raw), "the key digest is dropped");
  } finally {
    await srv.close();
    await up.close();
  }
});

test("duty log: items open and close with the instance; a restart leaves a gap marker and keeps history", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const fast = { sampleIntervalMs: 20, sampleGapMs: 150 };
  const srv = await boot(up, dir, fast);
  try {
    const first = (await srv.get("/api/events")).body;
    // conn-4 is disabled, so its expired token is a choice, not an item.
    assert.deepEqual(
      first.issues.map((i) => i.key).sort(),
      ["breaker:codebuddy", "cooldown:claude:conn-2", "locked:codebuddy:conn-3", "update:1.8.8"],
    );
    assert.ok(first.issues.every((i) => i.since), "every open item says since when");
    assert.equal(first.issues.find((i) => i.kind === "locked").severity, "high");
    assert.equal(first.issues.find((i) => i.kind === "update").severity, "info");

    // A healthy account loses its login: the item appears without anyone
    // opening the page.
    up.state.connections[0].testStatus = "needs-reauth";
    up.state.connections[0].lastError = "refresh token expired";
    await waitFor(async () => (await srv.get("/api/events")).body.issues.some((i) => i.key === "reauth:claude:conn-1"));

    // ...and recovers: the event closes and keeps its duration.
    up.state.connections[0].testStatus = "active";
    const closed = await waitFor(async () =>
      (await srv.get("/api/events")).body.events.find((e) => e.key === "reauth:claude:conn-1" && e.end),
    );
    assert.ok(closed.start < closed.end);
  } finally {
    await srv.close();
  }

  // A new service on the same data dir: history is still there, the downtime
  // is recorded as 采样中断, and nothing recovered in between is resurrected.
  await sleep(250);
  const srv2 = await boot(up, dir, fast);
  try {
    const again = (await srv2.get("/api/events")).body;
    assert.ok(again.events.some((e) => e.key === "reauth:claude:conn-1" && e.end), "history survives a restart");
    assert.ok(again.events.some((e) => e.kind === "gap"), "the restart is a gap marker");
    assert.ok(again.issues.some((i) => i.key === "breaker:codebuddy"), "still-open items survive a restart");
    assert.ok(again.issues.every((i) => !i.key.startsWith("reauth:")), "recovered items stay closed");

    // Clearing drops the history and keeps what is still open.
    const cleared = await fetch(srv2.base + "/api/events/clear", {
      method: "POST",
      headers: { "x-10r-monitor-key": srv2.key },
    }).then((r) => r.json());
    assert.equal(cleared.events.filter((e) => e.end !== null || e.kind === "gap").length, 0);
    assert.ok(cleared.issues.length > 0);
  } finally {
    await srv2.close();
    await up.close();
  }
});

test("duty log: an unreachable instance is one critical item; an unconfigured plugin logs nothing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await startServer({
    port: 0,
    configDir: dir,
    options: { endpoint: "http://127.0.0.1:9", password: "x" },
    sampleIntervalMs: 50,
  });
  try {
    const key = await keyFor(srv);
    const d = await fetch(`http://127.0.0.1:${srv.port}/api/events`, { headers: { "x-10r-monitor-key": key } }).then((r) => r.json());
    assert.deepEqual(d.issues.map((i) => i.key), ["instance:unreachable"]);
    assert.equal(d.issues[0].severity, "critical");
  } finally {
    await srv.close();
  }
  const { detectIssues } = await import("../lib/model.mjs");
  assert.deepEqual(detectIssues({ configured: false }), []);
});

test("duty log: a rejected password is held, not retried on every sample", async () => {
  const up = await startMockUpstream({ password: "secret" });
  const dir = mkdtempSync(path.join(tmpdir(), "t10r-"));
  const srv = await startServer({
    port: 0,
    configDir: dir,
    options: { endpoint: up.endpoint, password: "wrong" },
    sampleIntervalMs: 15,
  });
  try {
    const key = await keyFor(srv);
    for (let i = 0; i < 3; i++) {
      await fetch(`http://127.0.0.1:${srv.port}/api/snapshot?refresh=1`, { headers: { "x-10r-monitor-key": key } }).then((r) => r.json());
    }
    const d = await fetch(`http://127.0.0.1:${srv.port}/api/events`, { headers: { "x-10r-monitor-key": key } }).then((r) => r.json());
    assert.ok(d.issues.some((i) => i.kind === "auth-failed" && i.severity === "critical"));
    const attempts = up.state.calls.filter((c) => c.startsWith("POST /api/auth/login")).length;
    assert.equal(attempts, 1, "one login attempt across every sample");
  } finally {
    await srv.close();
    await up.close();
  }
});
