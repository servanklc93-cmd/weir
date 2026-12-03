// Load balancing algorithms. Each picks among the backends that are
// currently available, or returns null if there are none.

import type { Backend } from "./backend.js";

export interface PickContext {
  /** what hashing balancers hash: client address, a header, a cookie */
  key?: string;
}

export interface Balancer {
  pick(ctx: PickContext): Backend | null;
  /** the set of backends, or one's availability, changed */
  update(): void;
}

export type Algorithm = "round-robin" | "weighted" | "least-conn" | "p2c" | "peak-ewma" | "maglev";

export function createBalancer(algo: Algorithm, backends: Backend[], random: () => number = Math.random): Balancer {
  switch (algo) {
    case "round-robin":
      return new RoundRobin(backends);
    case "weighted":
      return new SmoothWeighted(backends);
    case "least-conn":
      return new LeastConn(backends);
    case "p2c":
      return new PowerOfTwo(backends, random, (b) => b.inflight / b.weight);
    case "peak-ewma":
      return new PowerOfTwo(backends, random, (b) => b.load() / b.weight);
    case "maglev":
      return new Maglev(backends);
  }
}

function availableOf(backends: Backend[]): Backend[] {
  const now = Date.now();
  return backends.filter((b) => b.available(now));
}

export class RoundRobin implements Balancer {
  private next = 0;
  constructor(private backends: Backend[]) {}
  update() {}
  pick(): Backend | null {
    const n = this.backends.length;
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      const b = this.backends[(this.next + i) % n];
      if (b.available(now)) {
        this.next = (this.next + i + 1) % n;
        return b;
      }
    }
    return null;
  }
}

/** nginx's smooth weighted round robin: weights {5,1,1} give
 * a a b a c a a, spreading the heavy backend out instead of a a a a a b c. */
export class SmoothWeighted implements Balancer {
  private current = new Map<Backend, number>();
  constructor(private backends: Backend[]) {}
  update() {}
  pick(): Backend | null {
    let total = 0;
    let best: Backend | null = null;
    let bestWeight = -Infinity;
    const now = Date.now();
    for (const b of this.backends) {
      if (!b.available(now)) continue;
      const w = (this.current.get(b) ?? 0) + b.weight;
      this.current.set(b, w);
      total += b.weight;
      if (w > bestWeight) {
        bestWeight = w;
        best = b;
      }
    }
    if (best) this.current.set(best, bestWeight - total);
    return best;
  }
}

export class LeastConn implements Balancer {
  private rr = 0;
  constructor(private backends: Backend[]) {}
  update() {}
  pick(): Backend | null {
    let best: Backend | null = null;
    let bestScore = Infinity;
    const n = this.backends.length;
    const now = Date.now();
    // start somewhere different each time so ties are spread out
    this.rr = (this.rr + 1) % Math.max(n, 1);
    for (let i = 0; i < n; i++) {
      const b = this.backends[(this.rr + i) % n];
      if (!b.available(now)) continue;
      const score = b.inflight / b.weight;
      if (score < bestScore) {
        bestScore = score;
        best = b;
      }
    }
    return best;
  }
}

/** Pick two at random and take the less loaded one ("the power of two
 * choices"): nearly as good as asking everyone, at a constant cost, and
 * without the herd that least-conn sends to a backend that just freed up. */
export class PowerOfTwo implements Balancer {
  constructor(
    private backends: Backend[],
    private random: () => number,
    private score: (b: Backend) => number,
  ) {}
  update() {}
  pick(): Backend | null {
    const live = availableOf(this.backends);
    if (live.length === 0) return null;
    if (live.length === 1) return live[0];
    const i = Math.floor(this.random() * live.length);
    let j = Math.floor(this.random() * (live.length - 1));
    if (j >= i) j++;
    const a = live[i];
    const b = live[j];
    return this.score(a) <= this.score(b) ? a : b;
  }
}

// --- Maglev consistent hashing ------------------------------------------------

/** Google's Maglev hashing (NSDI 2016). Every backend fills slots of a
 * lookup table in its own pseudo-random order, taking turns, so each gets
 * an almost equal share; when one leaves, mostly only its own slots move. */
export class Maglev implements Balancer {
  static readonly SIZE = 65537; // prime, well above 100 x the backend count
  private table: Int32Array = new Int32Array(0);
  private live: Backend[] = [];
  private signature = "";

  constructor(
    private backends: Backend[],
    private readonly size = Maglev.SIZE,
  ) {
    this.update();
  }

  update() {
    const live = availableOf(this.backends);
    const sig = live.map((b) => `${b.id}*${b.weight}`).join(",");
    if (sig === this.signature) return;
    this.signature = sig;
    this.live = live;
    this.table = populate(live, this.size);
  }

  pick(ctx: PickContext): Backend | null {
    this.update();
    if (this.live.length === 0) return null;
    const h = hash32(ctx.key ?? "", 0x9747b28c);
    return this.live[this.table[h % this.size]];
  }

  /** for tests: the slot owners */
  slots(): string[] {
    return Array.from(this.table, (i) => this.live[i].id);
  }
}

export function populate(backends: Backend[], size: number): Int32Array {
  const table = new Int32Array(size).fill(-1);
  const n = backends.length;
  if (n === 0) return table;
  const offset = new Uint32Array(n);
  const skip = new Uint32Array(n);
  const next = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    offset[i] = hash32(backends[i].id, 0x1b873593) % size;
    skip[i] = (hash32(backends[i].id, 0xcc9e2d51) % (size - 1)) + 1;
  }
  // weights: a backend with weight w takes w turns per round (the paper's
  // suggestion), relative to the smallest weight
  const minW = Math.min(...backends.map((b) => b.weight));
  const turns = backends.map((b) => Math.max(1, Math.round(b.weight / minW)));
  let filled = 0;
  for (;;) {
    for (let i = 0; i < n; i++) {
      for (let t = 0; t < turns[i]; t++) {
        let c = (offset[i] + next[i] * skip[i]) % size;
        while (table[c] >= 0) {
          next[i]++;
          c = (offset[i] + next[i] * skip[i]) % size;
        }
        table[c] = i;
        next[i]++;
        if (++filled === size) return table;
      }
    }
  }
}

/** MurmurHash3, 32-bit. */
export function hash32(s: string, seed: number): number {
  let h = seed >>> 0;
  const len = s.length;
  let i = 0;
  const mix = (k: number) => {
    k = Math.imul(k, 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    return Math.imul(k, 0x1b873593);
  };
  // UTF-16 code units, two per block, are fine for keys we make ourselves
  for (; i + 2 <= len; i += 2) {
    const k = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 16);
    h ^= mix(k);
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  if (i < len) h ^= mix(s.charCodeAt(i));
  h ^= len * 2;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
