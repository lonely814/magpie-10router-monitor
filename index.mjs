// Magpie plugin host entry. The Bun host calls `server(input, options)`; the
// local service stays up on 127.0.0.1 for as long as the plugin is enabled.

import { startServer } from "./lib/server.mjs";

let started = null;
let startedKey = "";

function optionsKey(options) {
  return JSON.stringify([options?.port, options?.endpoint, options?.password]);
}

export default {
  id: "magpie-10router-monitor",
  server: async (input, options) => {
    const key = optionsKey(options);
    if (!started) {
      started = startServer({
        port: Number.isInteger(options?.port) && options.port > 0 && options.port < 65536 ? options.port : undefined,
        configDir: input?.directory,
        options: options || {},
      }).catch((error) => {
        started = null;
        startedKey = "";
        throw error;
      });
      startedKey = key;
    } else if (key !== startedKey) {
      // Options changed in Magpie (plugins.json) — restart the listener so
      // the endpoint/password take effect. The page's UI-saved config lives
      // in its own file and does not restart the host.
      const previous = started;
      startedKey = key;
      started = previous
        .then((s) => s.close())
        .then(() => startServer({
          port: Number.isInteger(options?.port) && options.port > 0 && options.port < 65536 ? options.port : undefined,
          configDir: input?.directory,
          options: options || {},
        }))
        .catch((error) => {
          started = null;
          startedKey = "";
          throw error;
        });
    }
    const s = await started;
    return { port: s.port };
  },
};
