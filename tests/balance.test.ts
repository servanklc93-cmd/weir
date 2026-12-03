import { describe, expect, it } from "vitest";
import { Backend } from "../src/backend.js";
import { createBalancer, Maglev } from "../src/balance.js";
import { rng } from "./fuzz/requests.js";

const make = (n: number, weights: number[] = []) =>
  Array.from({ length: n }, (_, i) => new Backend({ host: `10.0.0.${i + 1}`, port: 8080, weight: weights[i] }));

function counts(picks: (Backend | null)[]) {
  const m = new Map<string, number>();
  for (const b of picks) m.set(b!.id, (m.get(b!.id) ?? 0) + 1);
  return m;
}

describe("round robin", () => {
  it("takes turns and skips backends that are down", () => {
    const bs = make(3);
    const lb = createBalancer("round-robin", bs);
    expect([1, 2, 3, 4].map(() => lb.pick({})!.id)).toEqual(["10.0.0.1:8080", "10.0.0.2:8080", "10.0.0.3:8080", "10.0.0.1:8080"]);
    bs[1].healthy = false;
    expect([1, 2, 3, 4].map(() => lb.pick({})!.host)).toEqual(["10.0.0.3", "10.0.0.1", "10.0.0.3", "10.0.0.1"]);
    bs[0].ejectedUntil = Date.now() + 10_000;
    bs[2].draining = true;
    expect(lb.pick({})).toBeNull();
  });
});

describe("smooth weighted round robin", () => {
  it("gives nginx's sequence for weights 5, 1, 1", () => {
    const bs = make(3, [5, 1, 1]);
    const lb = createBalancer("weighted", bs);
    const names = { "10.0.0.1:8080": "a", "10.0.0.2:8080": "b", "10.0.0.3:8080": "c" } as Record<string, string>;
    const seq = Array.from({ length: 7 }, () => names[lb.pick({})!.id]).join(" ");
    expect(seq).toBe("a a b a c a a");
  });

  it("keeps exact proportions over any whole cycle", () => {
    const bs = make(4, [3, 2, 7, 1]);
    const lb = createBalancer("weighted", bs);
    const c = counts(Array.from({ length: 13 * 50 }, () => lb.pick({})));
    expect(bs.map((b) => c.get(b.id))).toEqual([150, 100, 350, 50]);
  });
});

describe("least connections", () => {
  it("picks the backend with the fewest requests per unit of weight", () => {
    const bs = make(3, [1, 1, 4]);
    const lb = createBalancer("least-conn", bs);
    bs[0].inflight = 2;
    bs[1].inflight = 1;
    bs[2].inflight = 3;
    expect(lb.pick({})!.host).toBe("10.0.0.3"); // 3/4 < 1
    bs[2].inflight = 8;
    expect(lb.pick({})!.host).toBe("10.0.0.2");
  });
});

describe("power of two choices", () => {
  it("never picks the busiest of two, and spreads load evenly", () => {
    const bs = make(10);
    const lb = createBalancer("p2c", bs, rng(7));
    // simulate: each pick adds a request, a random one finishes
    const r = rng(8);
    const live: Backend[] = [];
    for (let i = 0; i < 20000; i++) {
      const b = lb.pick({})!;
      b.inflight++;
      live.push(b);
      if (live.length > 50) {
        const k = Math.floor(r() * live.length);
        live[k].inflight--;
        live.splice(k, 1);
      }
    }
    const loads = bs.map((b) => b.inflight);
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(3);
  });

  it("peak EWMA steers away from a slow backend", () => {
    const bs = make(3);
    for (const b of bs) b.observe(1e6); // 1 ms
    bs[1].observe(50e6); // one slow response: 50 ms
    const lb = createBalancer("peak-ewma", bs, rng(3));
    const c = counts(Array.from({ length: 3000 }, () => lb.pick({})));
    expect(c.get("10.0.0.2:8080") ?? 0).toBe(0);
  });
});

describe("maglev", () => {
  const keys = Array.from({ length: 20000 }, (_, i) => `client-${i}`);

  it("gives every backend a nearly equal share of the table", () => {
    const bs = make(7);
    const lb = new Maglev(bs);
    const c = counts(lb.slots().map((id) => bs.find((b) => b.id === id)!));
    const ideal = Maglev.SIZE / 7;
    for (const n of c.values()) expect(Math.abs(n - ideal) / ideal).toBeLessThan(0.01);
  });

  it("sends a key to the same backend every time", () => {
    const lb = new Maglev(make(5));
    for (const k of keys.slice(0, 100)) expect(lb.pick({ key: k })).toBe(lb.pick({ key: k }));
  });

  it("moves few keys when a backend goes away", () => {
    const bs = make(10);
    const lb = new Maglev(bs);
    const before = keys.map((k) => lb.pick({ key: k })!);
    bs[3].healthy = false;
    lb.update();
    const after = keys.map((k) => lb.pick({ key: k })!);
    let moved = 0;
    for (let i = 0; i < keys.length; i++) {
      if (before[i] === bs[3]) expect(after[i]).not.toBe(bs[3]);
      else if (before[i] !== after[i]) moved++;
    }
    // keys that weren't on the removed backend: the paper reports a few
    // percent of extra movement at this table size
    expect(moved / keys.length).toBeLessThan(0.03);
  });

  it("respects weights", () => {
    const bs = make(2, [1, 3]);
    const lb = new Maglev(bs);
    const c = counts(keys.map((k) => lb.pick({ key: k })));
    const share = c.get("10.0.0.2:8080")! / keys.length;
    expect(share).toBeGreaterThan(0.72);
    expect(share).toBeLessThan(0.78);
  });

  it("returns null with nothing available", () => {
    const bs = make(2);
    bs[0].healthy = bs[1].healthy = false;
    expect(new Maglev(bs).pick({ key: "x" })).toBeNull();
  });
});
