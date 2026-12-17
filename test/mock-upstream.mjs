// Mock 10Router dashboard server for local tests. Shapes mirror the routes in
// techysy/10router: /api/auth/login sets a session cookie; /api/settings,
// /api/providers, /api/usage/*, /api/version require it (or loopback).

import { createServer } from "node:http";

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
};

export function startMockUpstream({ password = "secret", requireLogin = true } = {}) {
  const state = { logins: 0, calls: [], cookie: "auth_token=mock-jwt" };
  const now = Date.now();
  const hour = 3600_000;

  const connections = [
    {
      id: "conn-1",
      provider: "claude",
      authType: "oauth",
      name: "work@example.com",
      isActive: true,
      testStatus: "active",
      priority: 1,
    },
    {
      id: "conn-2",
      provider: "claude",
      authType: "oauth",
      name: "personal@example.com",
      isActive: true,
      testStatus: "active",
      ["modelLock_claude-opus-5"]: new Date(now + 2 * hour).toISOString(),
    },
    {
      id: "conn-3",
      provider: "codebuddy",
      authType: "oauth",
      name: "main",
      isActive: true,
      testStatus: "unavailable",
      lastError: "channel 11128 unapproved channel",
      lastErrorAt: new Date(now - 60_000).toISOString(),
      "modelLock___all": new Date(now + 40 * 60_000).toISOString(),
    },
    {
      id: "conn-4",
      provider: "github",
      authType: "oauth",
      name: "gh-user",
      isActive: false,
      testStatus: "needs-reauth",
      lastError: "refresh token expired",
    },
  ];
  // Exposed so a test can flip an account's state and watch the duty log.
  state.connections = connections;
  const channelBlocks = {
    codebuddy: { until: new Date(now + 25 * 60_000).toISOString(), lastAt: new Date(now - 5 * 60_000).toISOString(), strikes: 2, escalated: false },
    stale: { until: new Date(now - 10_000).toISOString(), lastAt: new Date(now - 20 * 60_000).toISOString(), strikes: 1 },
  };
  state.channelBlocks = channelBlocks;

  const authed = (req) => !requireLogin || req.headers.cookie?.includes("auth_token=");

  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    state.calls.push(`${req.method} ${p}${url.search}`);

    if (p === "/api/health") {
      json(res, 200, { ok: true, driver: "better-sqlite3", lastDriverError: null, activeRequests: 3 });
      return;
    }
    if (p === "/api/auth/status") {
      const isAuthed = authed(req);
      json(res, 200, {
        needsLocalSetup: false, bootstrapLocal: false, requireLogin, authMode: "password",
        hasPassword: true, authenticated: isAuthed, displayName: "Password user", loginMethod: "Password",
      });
      return;
    }
    if (p === "/api/auth/login" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let pw = "";
        try { pw = JSON.parse(body).password; } catch { /* empty */ }
        if (pw !== password) {
          json(res, 401, { error: "Invalid password" });
          return;
        }
        state.logins += 1;
        json(res, 200, { success: true }, { "set-cookie": `${state.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400` });
      });
      return;
    }
    if (p.startsWith("/api/") && !authed(req)) {
      json(res, 401, { error: "Unauthorized" });
      return;
    }

    if (p === "/api/version") {
      json(res, 200, { currentVersion: "1.8.7", latestVersion: "1.8.8", hasUpdate: true, installChannel: "", releaseUrl: null, updateCheck: true });
      return;
    }
    if (p === "/api/settings") {
      json(res, 200, {
        requireLogin: true,
        hasPassword: true,
        channelBlocks: state.channelBlocks,
      });
      return;
    }
    if (p === "/api/providers") {
      json(res, 200, { connections });
      return;
    }
    if (p === "/api/provider-nodes") {
      json(res, 200, { nodes: [] });
      return;
    }
    // Provider icons are public in 10Router; serve a 1x1 transparent PNG so
    // local previews do not log 404s for every icon request.
    if (p.startsWith("/providers/")) {
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(png);
      return;
    }
    if (p === "/api/usage/stats") {
      json(res, 200, {
        totalRequests: 128,
        gatewayRequests: 120,
        totalPromptTokens: 812_345,
        totalCompletionTokens: 145_210,
        totalCachedTokens: 420_000,
        totalCost: 3.214,
        activeRequests: [{ model: "claude-sonnet-5", provider: "claude", account: "work@example.com", count: 2 }],
        errorProvider: "",
        byProvider: {
          claude: { requests: 80, promptTokens: 520_000, completionTokens: 90_000, cachedTokens: 300_000, cost: 2.5 },
          codebuddy: { requests: 48, promptTokens: 292_345, completionTokens: 55_210, cachedTokens: 120_000, cost: 0.714 },
        },
        byModel: {
          "claude-sonnet-5 (claude)": { requests: 80, promptTokens: 520_000, completionTokens: 90_000, cachedTokens: 300_000, cost: 2.5, rawModel: "claude-sonnet-5", modelDisplay: "Claude Sonnet 5", provider: "claude", lastUsed: new Date(now).toISOString() },
          "glm-5.3 (codebuddy)": { requests: 48, promptTokens: 292_345, completionTokens: 55_210, cachedTokens: 120_000, cost: 0.714, rawModel: "glm-5.3", modelDisplay: "GLM-5.3", provider: "codebuddy", lastUsed: new Date(now).toISOString() },
        },
        // Shaped like the real stats.byApiKey: name + masked value, grouped by
        // key × model × provider. The digest and a raw key are included on
        // purpose — the plugin must drop both.
        byApiKey: {
          "hash-a|claude-sonnet-5|claude": { requests: 60, promptTokens: 400_000, completionTokens: 70_000, cachedTokens: 250_000, cost: 2.0, rawModel: "claude-sonnet-5", modelDisplay: "Claude Sonnet 5", provider: "Claude", apiKeyMasked: "sk-496f00***9x2q", keyName: "Agent A", apiKeyKey: "hash-a", apiKeyHash: "hash-a", key: "sk-raw-secret-value-0001", lastUsed: new Date(now - 60_000).toISOString() },
          "hash-a|glm-5.3|codebuddy": { requests: 20, promptTokens: 120_000, completionTokens: 20_000, cachedTokens: 40_000, cost: 0.3, rawModel: "glm-5.3", modelDisplay: "GLM-5.3", provider: "CodeBuddy", apiKeyMasked: "sk-496f00***9x2q", keyName: "Agent A", apiKeyKey: "hash-a", apiKeyHash: "hash-a", key: "sk-raw-secret-value-0001", lastUsed: new Date(now - 90_000).toISOString() },
          "hash-b|glm-5.3|codebuddy": { requests: 28, promptTokens: 172_345, completionTokens: 35_210, cachedTokens: 80_000, cost: 0.414, rawModel: "glm-5.3", modelDisplay: "GLM-5.3", provider: "CodeBuddy", apiKeyMasked: "sk-beef00***aaaa", keyName: "CLI", apiKeyKey: "hash-b", apiKeyHash: "hash-b", key: "sk-raw-secret-value-0002", lastUsed: new Date(now - 30_000).toISOString() },
        },
        recentRequests: [
          { timestamp: new Date(now - 30_000).toISOString(), provider: "claude", model: "Claude Sonnet 5", rawModel: "claude-sonnet-5", promptTokens: 12_000, completionTokens: 1_800, cachedTokens: 8_000, status: "ok" },
          { timestamp: new Date(now - 90_000).toISOString(), provider: "codebuddy", model: "GLM-5.3", rawModel: "glm-5.3", promptTokens: 4_000, completionTokens: 600, cachedTokens: 0, status: "error" },
        ],
      });
      return;
    }
    if (p === "/api/usage/dashboard") {
      json(res, 200, {
        daily: Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${String(8 + i).padStart(2, "0")}`, requests: 100 + i * 10, tokens: 500_000 + i * 40_000, cost: 1 + i * 0.2 })),
        nodes: [],
        models: [],
        lifetime: {
          totalRequests: 4_820, totalTokens: 31_400_000, peakTokens: 2_100_000, peakDate: "2026-12-12",
          currentStreak: 9, longestStreak: 15, topModel: { model: "claude-sonnet-5", provider: "claude", tokens: 12_300_000 },
          cacheHitRate: 61.4,
        },
      });
      return;
    }
    if (p === "/api/usage/chart") {
      const period = url.searchParams.get("period") || "7d";
      if (period === "today") {
        json(res, 200, [
          { label: "00:00", tokens: 12_000, cost: 0.1, byModel: { claude: 9_000, glm: 3_000 } },
          { label: "06:00", tokens: 48_000, cost: 0.4, byModel: { claude: 30_000, glm: 18_000 } },
          { label: "12:00", tokens: 96_000, cost: 0.8, byModel: { claude: 60_000, glm: 36_000 } },
          { label: "18:00", tokens: 64_000, cost: 0.5, byModel: { claude: 40_000, glm: 24_000 } },
        ]);
      } else {
        json(res, 200, [
          { label: "Dec 8", tokens: 510_000, cost: 1.2, byModel: { claude: 350_000, glm: 160_000 } },
          { label: "Dec 9", tokens: 640_000, cost: 1.5, byModel: { claude: 420_000, glm: 220_000 } },
          { label: "Dec 10", tokens: 720_000, cost: 1.7, byModel: { claude: 500_000, glm: 220_000 } },
          { label: "Dec 11", tokens: 390_000, cost: 1.0, byModel: { claude: 260_000, glm: 130_000 } },
          { label: "Dec 12", tokens: 880_000, cost: 2.1, byModel: { claude: 610_000, glm: 270_000 } },
          { label: "Dec 13", tokens: 470_000, cost: 1.2, byModel: { claude: 300_000, glm: 170_000 } },
          { label: "Dec 14", tokens: 560_000, cost: 1.3, byModel: { claude: 380_000, glm: 180_000 } },
        ]);
      }
      return;
    }
    if (p === "/api/keys") {
      json(res, 200, {
        keys: [
          {
            id: "k1", name: "Default Key", isActive: true,
            endpointDigest: {
              activeEndpoints: 1, requests: 200, tokens: 300000,
              endpoints: [{
                endpoint: "/v1/chat/completions", requests: 200, tokens: 300000,
                models: [
                  { rawModel: "deepseek-v4.1-flash", provider: "claude", modelDisplay: "DeepSeek-V4.1-Flash", requests: 150, tokens: 200000 },
                  { rawModel: "mimo-v2.6-pro", provider: "claude", modelDisplay: "MiMo V2.6 Pro", requests: 50, tokens: 100000 },
                ],
              }],
            },
          },
        ],
        keylessDigest: {
          activeEndpoints: 1, requests: 10, tokens: 5000,
          endpoints: [{
            endpoint: "/v1/messages", requests: 10, tokens: 5000,
            models: [
              { rawModel: "claude-opus-5", provider: "claude", modelDisplay: "Claude Opus 5", requests: 10, tokens: 5000 },
            ],
          }],
        },
      });
      return;
    }
    if (p === "/api/usage/providers") {
      json(res, 200, { providers: [{ id: "claude", name: "Claude" }, { id: "codebuddy", name: "CodeBuddy" }] });
      return;
    }
    if (p === "/api/usage/quotas") {
      json(res, 200, {
        generatedAt: new Date().toISOString(),
        connections: [
          {
            id: "conn-1", provider: "claude", providerName: "Claude", name: "work@example.com", isActive: true,
            plan: "Max", cached: false, checkedAt: new Date().toISOString(), error: null, limitReached: false,
            quotas: [
              { name: "session (5h)", used: 100, total: 100, remainingPercentage: 62, resetAt: new Date(now + 10 * 60_000).toISOString(), recurring: true, percentScale: true },
              { name: "weekly (7d)", used: 100, total: 100, remainingPercentage: 18, resetAt: new Date(now + 3 * 86400_000).toISOString(), recurring: true, percentScale: true },
            ],
          },
          {
            id: "conn-2", provider: "claude", providerName: "Claude", name: "personal@example.com", isActive: true,
            plan: "Pro", cached: true, checkedAt: new Date(now - 120_000).toISOString(), error: null, limitReached: false,
            quotas: [
              { name: "session (5h)", used: 100, total: 100, remainingPercentage: 4, resetAt: new Date(now + 40 * 60_000).toISOString(), recurring: true, percentScale: true },
            ],
          },
          {
            id: "conn-4", provider: "github", providerName: "GitHub Copilot", name: "gh-user", isActive: false,
            plan: null, cached: false, checkedAt: new Date().toISOString(), error: "refresh token expired", limitReached: false, quotas: [],
          },
        ],
      });
      return;
    }
    json(res, 404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        endpoint: `http://127.0.0.1:${port}`,
        state,
        password,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
