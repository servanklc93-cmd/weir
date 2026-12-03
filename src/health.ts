// Finding out which backends are fit to take requests.
//
// Active checks ask each backend for a path every few seconds; it goes down
// after `fall` failures in a row and comes back after `rise` successes.
// Passive checks watch real traffic: a backend that fails `failures` requests
// in a row is ejected for a while, longer each time it happens again.

import net from "node:net";
import type { Backend } from "./backend.js";
import { ResponseParser } from "./http/parser.js";

export interface ActiveConfig {
  path: string;
  interval: number;
  timeout: number;
  rise: number;
  fall: number;
}

export interface PassiveConfig {
  /** consecutive failures that eject a backend */
  failures: number;
  /** first ejection; each later one doubles, up to maxEjection */
  baseEjection: number;
  maxEjection: number;
  /** never eject more than this share of a group */
  maxEjectedPercent: number;
}

export const ACTIVE_DEFAULTS: ActiveConfig = { path: "/", interval: 5000, timeout: 2000, rise: 2, fall: 3 };
export const PASSIVE_DEFAULTS: PassiveConfig = { failures: 5, baseEjection: 10_000, maxEjection: 300_000, maxEjectedPercent: 50 };

/** One check: does GET <path> answer with a 2xx or 3xx in time? */
export function probe(b: Backend, path: string, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = net.connect({ host: b.host, port: b.port });
    const timer = setTimeout(() => done(false), timeout);
    const parser = new ResponseParser({
      onHead: (h) => {
        if (h.status >= 200) done(h.status < 400);
      },
      onData: () => {},
      onEnd: () => {},
      onError: () => done(false),
    });
    parser.expect("GET");
    socket.on("connect", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${b.id}\r\nUser-Agent: weir-health\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (d: Buffer) => parser.execute(d));
    socket.on("error", () => done(false));
    socket.on("close", () => done(false));
  });
}

export class ActiveChecker {
  private timer: NodeJS.Timeout | null = null;
  private streak = new Map<Backend, number>(); // >0 successes in a row, <0 failures
  private running = false;

  constructor(
    private readonly backends: () => Backend[],
    private readonly cfg: ActiveConfig,
    private readonly onChange: (b: Backend, healthy: boolean) => void = () => {},
  ) {}

  start() {
    if (this.timer) return;
    const tick = async () => {
      await this.checkAll();
      if (this.timer) this.timer = setTimeout(tick, this.cfg.interval);
    };
    this.timer = setTimeout(tick, 0);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async checkAll() {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all(this.backends().map((b) => this.check(b)));
    } finally {
      this.running = false;
    }
  }

  private async check(b: Backend) {
    const ok = await probe(b, this.cfg.path, this.cfg.timeout);
    const s = this.streak.get(b) ?? 0;
    const next = ok ? Math.max(s, 0) + 1 : Math.min(s, 0) - 1;
    this.streak.set(b, next);
    if (b.healthy && next <= -this.cfg.fall) {
      b.healthy = false;
      this.onChange(b, false);
    } else if (!b.healthy && next >= this.cfg.rise) {
      b.healthy = true;
      this.onChange(b, true);
    }
  }
}

export class OutlierDetector {
  constructor(
    private readonly backends: () => Backend[],
    private readonly cfg: PassiveConfig,
    private readonly onChange: (b: Backend, ejected: boolean) => void = () => {},
  ) {}

  failed(b: Backend, now = Date.now()) {
    if (b.consecutiveFailures < this.cfg.failures || now < b.ejectedUntil) return;
    const all = this.backends();
    const ejected = all.filter((x) => now < x.ejectedUntil).length;
    // ejecting too many would push their traffic onto too few
    if ((ejected + 1) * 100 > all.length * this.cfg.maxEjectedPercent) return;
    const span = Math.min(this.cfg.baseEjection * 2 ** b.ejections, this.cfg.maxEjection);
    b.ejectedUntil = now + span;
    b.ejections++;
    b.consecutiveFailures = 0;
    this.onChange(b, true);
  }

  succeeded(b: Backend, now = Date.now()) {
    // good behaviour long after the last ejection earns back the doubling
    if (b.ejections > 0 && now > b.ejectedUntil + this.cfg.baseEjection * 2 ** b.ejections) b.ejections--;
  }
}
