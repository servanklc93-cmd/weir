// Rate limiting with GCRA, the generic cell rate algorithm: a token bucket
// that stores one number per client (when its bucket will next be full)
// instead of a count and a timestamp, and needs no timer to refill.

export interface RateConfig {
  /** requests per second, sustained */
  rate: number;
  /** how many may come at once on top of that */
  burst: number;
}

export class RateLimiter {
  private readonly interval: number; // ms between requests at the sustained rate
  private readonly tolerance: number; // how far ahead of schedule a client may get
  private tat = new Map<string, number>(); // theoretical arrival time per key
  private lastSweep = 0;

  constructor(cfg: RateConfig) {
    if (!(cfg.rate > 0)) throw new Error("rate must be above 0");
    this.interval = 1000 / cfg.rate;
    this.tolerance = this.interval * Math.max(cfg.burst, 0);
  }

  /** 0 if the request may go now, else how many ms until it could. */
  check(key: string, now = performance.now()): number {
    if (now - this.lastSweep > 10_000) this.sweep(now);
    const tat = Math.max(this.tat.get(key) ?? now, now);
    const allowAt = tat - this.tolerance;
    if (now < allowAt) return allowAt - now;
    this.tat.set(key, tat + this.interval);
    return 0;
  }

  get size() {
    return this.tat.size;
  }

  // forget clients whose bucket has refilled; they'd start from scratch anyway
  private sweep(now: number) {
    this.lastSweep = now;
    for (const [k, t] of this.tat) if (t <= now) this.tat.delete(k);
  }
}
