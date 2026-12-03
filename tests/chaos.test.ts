// Load through the proxy while backends misbehave and restart. Errors are
// allowed (502/503/504); a response that belongs to another request is not,
// and nothing may leak: every in-flight counter returns to zero.

import http from "node:http";
import net from "node:net";
import { afterAll, expect, it } from "vitest";
import { proxyFor } from "./helpers.js";
import { rng } from "./fuzz/requests.js";

const r = rng(42);
const servers: http.Server[] = [];
afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

function chaoticBackend(port: number, name: string): Promise<http.Server> {
  const server = http.createServer({ keepAliveTimeout: 20 + Math.floor(r() * 200) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const roll = r();
      const id = req.headers["x-id"];
      const body = Buffer.concat(chunks).toString();
      const answer = () => {
        const out = JSON.stringify({ id, body, by: name });
        if (r() < 0.5) res.setHeader("content-length", Buffer.byteLength(out));
        // else Node chunks it; weir passes it on chunked
        res.end(out);
      };
      if (roll < 0.04) return req.socket.destroy(); // drop the connection
      if (roll < 0.06) {
        // start answering, then die halfway
        res.writeHead(200, { "content-length": "1000" });
        res.write("{");
        return setTimeout(() => req.socket.destroy(), 2);
      }
      if (roll < 0.1) return setTimeout(answer, 30 + r() * 40); // slow
      answer();
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

it("never hands a client someone else's response, and leaks nothing", async () => {
  const ports = [await freePort(), await freePort(), await freePort()];
  const live = new Map<number, http.Server>();
  for (const [i, p] of ports.entries()) live.set(p, await chaoticBackend(p, `b${i}`));
  for (const s of live.values()) servers.push(s);

  const { proxy, port } = await proxyFor(
    [{ name: "g", algorithm: "p2c", backends: ports.map((p) => ({ host: "127.0.0.1", port: p })), outlier: { failures: 3, baseEjection: 100 } }],
    undefined,
    { timeouts: { response: 50, connect: 200 } as any },
  );

  // restart a random backend every 150 ms while the load runs
  let stop = false;
  const restarts = (async () => {
    while (!stop) {
      await new Promise((res) => setTimeout(res, 150));
      const p = ports[Math.floor(r() * ports.length)];
      const s = live.get(p);
      if (s) {
        s.closeAllConnections();
        await new Promise((res) => s.close(res));
        live.delete(p);
        await new Promise((res) => setTimeout(res, 50));
        const fresh = await chaoticBackend(p, `b${ports.indexOf(p)}`);
        live.set(p, fresh);
        servers.push(fresh);
      }
    }
  })();

  const agent = new http.Agent({ keepAlive: true, maxSockets: 40 });
  const tally: Record<string, number> = {};
  const wrong: string[] = [];
  let seq = 0;
  const one = () =>
    new Promise<void>((resolve) => {
      const id = String(seq++);
      const post = r() < 0.4;
      const body = post ? "x".repeat(Math.floor(r() * 3000)) + id : "";
      const req = http.request(
        { host: "127.0.0.1", port, agent, method: post ? "POST" : "GET", path: "/" + id, headers: { "x-id": id } },
        (res) => {
          let s = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (s += d));
          res.on("end", () => {
            tally[res.statusCode!] = (tally[res.statusCode!] ?? 0) + 1;
            if (res.statusCode === 200) {
              try {
                const j = JSON.parse(s);
                if (j.id !== id || j.body !== body) wrong.push(`${id}: got ${s.slice(0, 80)}`);
              } catch {
                wrong.push(`${id}: unparseable 200 body ${JSON.stringify(s.slice(0, 80))}`);
              }
            }
            resolve();
          });
          res.on("error", () => {
            tally.cut = (tally.cut ?? 0) + 1;
            resolve();
          });
        },
      );
      req.on("error", () => {
        tally.cut = (tally.cut ?? 0) + 1;
        resolve();
      });
      req.end(body);
    });

  const deadline = Date.now() + 2500;
  await Promise.all(
    Array.from({ length: 40 }, async () => {
      while (Date.now() < deadline) await one();
    }),
  );
  stop = true;
  await restarts;
  agent.destroy();
  process.stderr.write(`chaos: ${JSON.stringify(tally)}\n`);

  expect(wrong).toEqual([]);
  expect(tally[200]).toBeGreaterThan(1000);
  // only these ways of failing are acceptable
  for (const k of Object.keys(tally)) expect(["200", "502", "503", "504", "cut"]).toContain(k);
  await new Promise((res) => setTimeout(res, 300));
  for (const { backend } of proxy.backends()) expect(backend.inflight, backend.id).toBe(0);
  await proxy.close(500);
}, 30_000);
