import { afterEach, describe, expect, it } from "vitest";
import { Backend } from "../src/backend.js";
import { ActiveChecker, OutlierDetector, PASSIVE_DEFAULTS, probe } from "../src/health.js";
import { backend, proxyFor, request, sleep, spec } from "./helpers.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

describe("active checks", () => {
  it("probes with a real request and judges the status", async () => {
    let status = 200;
    const tb = await backend("h", (req, res) => res.writeHead(req.url === "/healthz" ? status : 404).end());
    cleanup.push(() => tb.close());
    const b = new Backend(spec(tb));
    expect(await probe(b, "/healthz", 500)).toBe(true);
    expect(await probe(b, "/other", 500)).toBe(false);
    status = 503;
    expect(await probe(b, "/healthz", 500)).toBe(false);
    expect(await probe(new Backend({ host: "127.0.0.1", port: 1 }), "/", 500)).toBe(false);
  });

  it("times out a backend that never answers", async () => {
    const tb = await backend("mute", () => {});
    cleanup.push(() => tb.close());
    const t = Date.now();
    expect(await probe(new Backend(spec(tb)), "/", 100)).toBe(false);
    expect(Date.now() - t).toBeLessThan(400);
  });

  it("needs `fall` failures to go down and `rise` successes to come back", async () => {
    let ok = true;
    const tb = await backend("h", (_q, res) => res.writeHead(ok ? 200 : 500).end());
    cleanup.push(() => tb.close());
    const b = new Backend(spec(tb));
    const events: string[] = [];
    const c = new ActiveChecker(() => [b], { path: "/", interval: 10, timeout: 200, rise: 2, fall: 3 }, (_b, up) => events.push(up ? "up" : "down"));
    await c.checkAll();
    ok = false;
    await c.checkAll();
    await c.checkAll();
    expect(b.healthy).toBe(true);
    await c.checkAll();
    expect(b.healthy).toBe(false);
    ok = true;
    await c.checkAll();
    expect(b.healthy).toBe(false);
    await c.checkAll();
    expect(b.healthy).toBe(true);
    expect(events).toEqual(["down", "up"]);
  });

  it("takes a failing backend out of rotation through the proxy", async () => {
    let bOk = true;
    const a = await backend("a", (_q, res) => res.end("a"));
    const b = await backend("b", (req, res) => res.writeHead(req.url === "/health" && !bOk ? 500 : 200).end("b"));
    cleanup.push(() => a.close(), () => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(a), spec(b)], health: { path: "/health", interval: 20, fall: 2, rise: 1 } }]);
    cleanup.push(() => proxy.close(100));
    bOk = false;
    await sleep(150);
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) seen.add((await request(port)).body);
    expect([...seen]).toEqual(["a"]);
    bOk = true;
    await sleep(100);
    for (let i = 0; i < 6; i++) seen.add((await request(port)).body);
    expect(seen.has("b")).toBe(true);
  });
});

describe("outlier detection", () => {
  const bs = () => [1, 2, 3, 4].map((i) => new Backend({ host: "10.0.0." + i, port: 80 }));

  it("ejects after consecutive failures, for longer each time", () => {
    const all = bs();
    const d = new OutlierDetector(() => all, { ...PASSIVE_DEFAULTS, failures: 3, baseEjection: 1000 });
    const b = all[0];
    const now = 1_000_000;
    b.consecutiveFailures = 2;
    d.failed(b, now);
    expect(b.ejectedUntil).toBe(0);
    b.consecutiveFailures = 3;
    d.failed(b, now);
    expect(b.ejectedUntil).toBe(now + 1000);
    b.consecutiveFailures = 3;
    d.failed(b, now + 5000);
    expect(b.ejectedUntil).toBe(now + 5000 + 2000);
    b.consecutiveFailures = 3;
    d.failed(b, now + 10000);
    expect(b.ejectedUntil).toBe(now + 10000 + 4000);
  });

  it("never ejects more than the allowed share", () => {
    const all = bs();
    const d = new OutlierDetector(() => all, { ...PASSIVE_DEFAULTS, failures: 1, maxEjectedPercent: 50 });
    const now = Date.now();
    for (const b of all) {
      b.consecutiveFailures = 1;
      d.failed(b, now);
    }
    expect(all.filter((b) => b.ejectedUntil > now)).toHaveLength(2);
  });

  it("ejects a backend that keeps dropping connections", async () => {
    const good = await backend("good", (_q, res) => res.end("good"));
    const bad = await backend("bad", (req) => req.socket.destroy());
    cleanup.push(() => good.close(), () => bad.close());
    const { proxy, port } = await proxyFor([
      { name: "g", backends: [spec(good), spec(bad)], outlier: { failures: 3, baseEjection: 60_000 } },
    ]);
    cleanup.push(() => proxy.close(100));
    // every request still succeeds: GETs that hit "bad" are retried on "good"
    for (let i = 0; i < 10; i++) expect((await request(port)).body).toBe("good");
    const badBackend = proxy.groups.get("g")!.backends[1];
    expect(badBackend.ejectedUntil).toBeGreaterThan(Date.now());
    const hitsBefore = bad.hits;
    for (let i = 0; i < 10; i++) await request(port);
    expect(bad.hits).toBe(hitsBefore);
  });
});
