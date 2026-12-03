import { describe, expect, it } from "vitest";
import { RateLimiter } from "../src/ratelimit.js";
import { backend, proxyFor, raw, spec } from "./helpers.js";

describe("GCRA rate limiting", () => {
  it("allows a burst, then the sustained rate", () => {
    const rl = new RateLimiter({ rate: 10, burst: 5 });
    let t = 0;
    const allowed = () => rl.check("k", t) === 0;
    // burst + 1 at once (the burst is on top of the one the rate allows)
    expect(Array.from({ length: 8 }, allowed)).toEqual([true, true, true, true, true, true, false, false]);
    // then one per 100 ms
    t = 100;
    expect(allowed()).toBe(true);
    expect(allowed()).toBe(false);
    t = 150;
    expect(rl.check("k", t)).toBeCloseTo(50);
    // a long pause refills the whole burst
    t = 10_000;
    expect(Array.from({ length: 7 }, allowed).filter(Boolean)).toHaveLength(6);
  });

  it("counts clients separately and forgets idle ones", () => {
    const rl = new RateLimiter({ rate: 1, burst: 0 });
    expect(rl.check("a", 0)).toBe(0);
    expect(rl.check("a", 0)).toBeGreaterThan(0);
    expect(rl.check("b", 0)).toBe(0);
    expect(rl.size).toBe(2);
    rl.check("c", 20_000);
    expect(rl.size).toBe(1);
  });

  it("answers 429 with Retry-After through the proxy", async () => {
    const b = await backend("a");
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }], undefined, { rateLimit: { rate: 1, burst: 2 } });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await raw(port, "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")).slice(0, 40));
    expect(statuses.map((s) => s.slice(9, 12))).toEqual(["200", "200", "200", "429", "429"]);
    expect(await raw(port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")).toMatch(/retry-after: 1/i);
    await proxy.close(100);
    await b.close();
  });
});
