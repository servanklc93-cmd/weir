// A small HTTP server for operators: Prometheus metrics and a status page.

import http from "node:http";
import type net from "node:net";
import type { Proxy } from "./proxy.js";

export function startAdmin(proxy: Proxy, port: number, host: string): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (path === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(proxy.metrics.render(proxy.backends()));
      return;
    }
    if (path === "/status") {
      const now = Date.now();
      const groups = [...proxy.groups.values()].map((g) => ({
        name: g.name,
        algorithm: g.algorithm,
        backends: g.backends.map((b) => ({
          id: b.id,
          weight: b.weight,
          up: b.available(now),
          healthy: b.healthy,
          ejectedFor: Math.max(0, Math.round((b.ejectedUntil - now) / 1000)),
          inflight: b.inflight,
          requests: b.requests,
          failures: b.failures,
        })),
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ groups, connections: { upstream: proxy.pool.size, idle: proxy.pool.idleCount() } }, null, 2));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("try /metrics or /status\n");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
