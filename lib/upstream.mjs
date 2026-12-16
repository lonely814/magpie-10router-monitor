// Minimal read-only HTTP client for a 10Router / 9Router dashboard.
//
// The only non-GET request this client ever makes is POST /api/auth/login:
// every dashboard endpoint behind dashboardGuard accepts a session cookie
// (issued by that login) and the cookie is what lets this plugin read
// version, settings, providers, usage and logs.

const DEFAULT_TIMEOUT_MS = 9_000;
const LOGIN_TIMEOUT_MS = 12_000;
const LOGIN_BLOCK_MS = 60_000;

export class UpstreamError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "UpstreamError";
    this.code = code;
    this.status = Number.isFinite(extra.status) ? extra.status : 0;
    this.retryAfterMs = Number.isFinite(extra.retryAfterMs) ? Math.max(0, extra.retryAfterMs) : 0;
  }
}

/** Trim and validate an http(s) base URL; "" when unusable. */
export function normalizeEndpoint(raw) {
  const s = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  return s;
}

/** Pull the `auth_token` pair out of a login response's Set-Cookie headers. */
function authCookieFrom(res) {
  let list = [];
  try {
    if (typeof res.headers.getSetCookie === "function") list = res.headers.getSetCookie();
    else {
      const one = res.headers.get("set-cookie");
      if (one) list = [one];
    }
  } catch {
    /* header unavailable */
  }
  for (const raw of list) {
    const first = String(raw).split(";")[0].trim();
    if (first.startsWith("auth_token=")) return first;
  }
  return "";
}

function timeoutError(path) {
  return new UpstreamError("timeout", `请求 ${path} 超时`);
}

async function readJson(res, path) {
  const text = await res.text().catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError("bad_response", `${path} 返回了非 JSON 内容（HTTP ${res.status}）`, { status: res.status });
  }
}

export class TenRouterClient {
  constructor({ endpoint = "", password = "", timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.endpoint = normalizeEndpoint(endpoint);
    this.password = typeof password === "string" ? password : "";
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.cookie = "";
    this.loginPromise = null;
    this.loginBlockedUntil = 0;
    this.loginBlockedReason = "";
  }

  get configured() {
    return !!this.endpoint;
  }

  #url(path) {
    return this.endpoint + path;
  }

  #assertConfigured() {
    if (!this.configured) throw new UpstreamError("unconfigured", "尚未配置 10Router 地址");
  }

  async #fetch(path, { method = "GET", headers = {}, body, timeoutMs = this.timeoutMs, auth = true } = {}) {
    const h = { accept: "application/json", ...headers };
    if (auth && this.cookie) h.cookie = this.cookie;
    let res;
    try {
      res = await fetch(this.#url(path), {
        method,
        headers: h,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = String(e?.name || "");
      if (name === "TimeoutError" || name === "AbortError") throw timeoutError(path);
      throw new UpstreamError("unreachable", `无法连接 ${this.endpoint}：${e?.message || e}`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new UpstreamError("redirected", `${path} 被重定向（HTTP ${res.status}），请检查 endpoint 是否指向 10Router 根地址`, { status: res.status });
    }
    return res;
  }

  #loginErrorFrom(res, data) {
    if (res.status === 401) {
      this.loginBlockedUntil = Date.now() + LOGIN_BLOCK_MS;
      this.loginBlockedReason = "密码被拒绝";
      return new UpstreamError("auth-failed", "10Router 面板密码校验失败", { status: 401, retryAfterMs: LOGIN_BLOCK_MS });
    }
    if (res.status === 429) {
      const sec = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 30_000;
      this.loginBlockedUntil = Date.now() + wait;
      this.loginBlockedReason = "登录尝试过于频繁";
      return new UpstreamError("rate_limited", "登录尝试过于频繁，10Router 暂时拒绝（HTTP 429）", { status: 429, retryAfterMs: wait });
    }
    const msg = data?.error ? String(data.error) : `HTTP ${res.status}`;
    return new UpstreamError("login_failed", `登录失败：${msg}`, { status: res.status });
  }

  /** Establish (or refresh) the dashboard session. Single-flight. */
  login() {
    if (this.loginPromise) return this.loginPromise;
    if (!this.password) {
      return Promise.reject(new UpstreamError("auth-required", "需要 10Router 面板密码"));
    }
    const now = Date.now();
    if (now < this.loginBlockedUntil) {
      const wait = this.loginBlockedUntil - now;
      const code = this.loginBlockedReason === "密码被拒绝" ? "auth-failed" : "rate_limited";
      return Promise.reject(new UpstreamError(code, this.loginBlockedReason || "登录暂时被拒绝", { retryAfterMs: wait }));
    }
    this.loginPromise = (async () => {
      const res = await this.#fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: this.password }),
        timeoutMs: LOGIN_TIMEOUT_MS,
        auth: false,
      });
      const data = await readJson(res, "/api/auth/login").catch(() => ({}));
      if (!res.ok) throw this.#loginErrorFrom(res, data);
      const cookie = authCookieFrom(res);
      if (!cookie) throw new UpstreamError("login_failed", "登录响应没有返回 auth_token Cookie");
      this.cookie = cookie;
      this.loginBlockedUntil = 0;
      this.loginBlockedReason = "";
    })();
    const pending = this.loginPromise;
    pending.finally(() => {
      if (this.loginPromise === pending) this.loginPromise = null;
    }).catch(() => {});
    return pending;
  }

  /**
   * Hold login attempts until `ms` from now. The background sampler calls
   * this after a rejected password: at a steady cadence it would walk
   * 10Router's login lockout (5 failures → 30 s … 30 min) up on the owner's
   * own dashboard, which shares the address the plugin calls from.
   */
  holdLogin(ms, reason = "登录暂时被拒绝") {
    const until = Date.now() + Math.max(0, Number(ms) || 0);
    if (until > this.loginBlockedUntil) {
      this.loginBlockedUntil = until;
      this.loginBlockedReason = reason;
    }
  }

  /** GET a JSON endpoint. `auth:false` for public routes such as /api/health. */
  async getJson(path, { timeoutMs = this.timeoutMs, auth = true } = {}) {
    this.#assertConfigured();
    if (auth && !this.cookie) {
      if (this.password) await this.login();
      // Without a password the request still goes out: an instance with
      // requireLogin=false answers it, and a protected one returns 401.
    }
    const usedCookie = this.cookie;
    let res = await this.#fetch(path, { timeoutMs, auth });
    if (res.status === 401 && auth) {
      if (!this.password) {
        throw new UpstreamError("auth-required", "10Router 需要面板密码", { status: 401 });
      }
      if (this.cookie === usedCookie) {
        // This session was rejected; obtain a new one once, shared across
        // concurrent callers.
        this.cookie = "";
        await this.login();
      } else if (this.loginPromise) {
        await this.loginPromise;
      }
      res = await this.#fetch(path, { timeoutMs, auth });
    }
    const data = await readJson(res, path);
    if (!res.ok) {
      const message = data?.error ? String(data.error) : `HTTP ${res.status}`;
      if (res.status === 401) throw new UpstreamError("auth-failed", `10Router 拒绝了会话：${message}`, { status: 401 });
      if (res.status === 429) {
        const sec = Number(res.headers.get("retry-after"));
        throw new UpstreamError("rate_limited", `10Router 限流：${message}`, {
          status: 429,
          retryAfterMs: Number.isFinite(sec) && sec > 0 ? sec * 1000 : 10_000,
        });
      }
      throw new UpstreamError("http", `${path} 返回 HTTP ${res.status}：${message}`, { status: res.status });
    }
    return data;
  }

  /** GET raw bytes (provider icons from /providers/<file>). Returns {buf, contentType}. */
  async getRaw(path, { timeoutMs = this.timeoutMs } = {}) {
    this.#assertConfigured();
    const go = async () => {
      const h = { accept: "*/*" };
      if (this.cookie) h.cookie = this.cookie;
      try {
        return await fetch(this.#url(path), {
          headers: h,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const name = String(e?.name || "");
        if (name === "TimeoutError" || name === "AbortError") throw timeoutError(path);
        throw new UpstreamError("unreachable", `无法连接 ${this.endpoint}：${e?.message || e}`);
      }
    };
    let res = await go();
    if (res.status === 401 && this.password) {
      this.cookie = "";
      await this.login();
      res = await go();
    }
    if (!res.ok) {
      throw new UpstreamError("http", `${path} 返回 HTTP ${res.status}`, { status: res.status });
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    return { buf, contentType: res.headers.get("content-type") || "application/octet-stream" };
  }
}

export function isAbortLike(e) {
  const n = String(e?.name || "");
  return n === "AbortError" || n === "TimeoutError";
}
