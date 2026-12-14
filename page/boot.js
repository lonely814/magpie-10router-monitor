// Magpie page bootstrap: read the window theme/options, then hand over to the
// local monitor service on 127.0.0.1 (or magpie.service when proxied by
// `magpie web`, where 127.0.0.1 is the viewer's own machine).
(async () => {
  const DEFAULT_PORT = 37431;
  const words = {
    zh: {
      title: "10Router 值守台",
      connecting: "正在连接本地监控服务…",
      stopped: (port) => `本地监控服务未运行（127.0.0.1:${port}），请确认插件已启用后再重试。`,
      remote: (port) => `监控服务只监听 127.0.0.1:${port}，请在运行 Magpie 的电脑上打开。`,
      retry: "重试",
    },
    en: {
      title: "10Router Monitor",
      connecting: "Connecting to the local monitor service…",
      stopped: (port) => `The monitor service is not running (127.0.0.1:${port}). Check that the plugin is enabled, then retry.`,
      remote: (port) => `The monitor service listens on 127.0.0.1:${port} on the machine running Magpie.`,
      retry: "Retry",
    },
  };

  let port = DEFAULT_PORT;
  let theme = "auto";
  let lang = "zh";
  let tokens = null;
  let service = "";

  function followLanguage(value) {
    lang = String(value || "zh").toLowerCase().startsWith("en") ? "en" : "zh";
    const t = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = t.title;
    document.getElementById("title").textContent = t.title;
    document.getElementById("said").textContent = t.connecting;
    document.getElementById("retry").textContent = t.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      if (current.lang) followLanguage(current.lang);
      tokens = current.tokens || null;
    }
  } catch {
    /* bridge unavailable: keep defaults */
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    /* default port */
  }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {
    /* no proxied service */
  }

  followLanguage(lang);
  window.magpie?.onTheme?.((next) => {
    if (!next) return;
    if (typeof next.dark === "boolean") theme = next.dark ? "dark" : "light";
    if (typeof next.lang === "string") followLanguage(next.lang);
  });

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  if (tokens && typeof tokens === "object") {
    try {
      const slim = {};
      for (const [k, v] of Object.entries(tokens)) {
        const s = String(v ?? "").trim();
        if (s) slim[k] = s;
      }
      if (Object.keys(slim).length) {
        const bytes = new TextEncoder().encode(JSON.stringify(slim));
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        query.set("tokens", btoa(bin));
      }
    } catch {
      /* tokens are optional */
    }
  }

  const retry = document.getElementById("retry");
  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  if (service) {
    location.replace(service + "?" + query.toString());
    return;
  }

  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
  if (!local) {
    document.getElementById("said").textContent = words[lang].remote(port);
    return;
  }

  setTimeout(() => {
    const el = document.getElementById("said");
    if (el) el.textContent = words[lang].stopped(port);
  }, 5000);
  location.replace("http://127.0.0.1:" + port + "/?" + query.toString());
})();
