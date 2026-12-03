// A named set of backends with its balancer, and the routes that lead to it.

import { Backend, type BackendSpec } from "./backend.js";
import { createBalancer, type Algorithm, type Balancer } from "./balance.js";
import { ACTIVE_DEFAULTS, ActiveChecker, OutlierDetector, PASSIVE_DEFAULTS, type ActiveConfig, type PassiveConfig } from "./health.js";
import { cookie, get } from "./http/headers.js";
import type { RequestHead } from "./http/parser.js";

export interface GroupConfig {
  name: string;
  algorithm?: Algorithm;
  backends: BackendSpec[];
  /** for maglev: what to hash. "ip", "path", "header:<name>" or "cookie:<name>" */
  hash?: string;
  /** extra attempts on another backend when one can't be reached */
  retries?: number;
  /** active health checks; off unless given */
  health?: Partial<ActiveConfig>;
  /** passive outlier detection; on unless false */
  outlier?: Partial<PassiveConfig> | false;
}

export class Group {
  readonly name: string;
  backends: Backend[];
  balancer: Balancer;
  readonly algorithm: Algorithm;
  readonly retries: number;
  readonly checker: ActiveChecker | null;
  readonly outlier: OutlierDetector | null;
  private readonly keyOf: (head: RequestHead, ip: string) => string;

  constructor(cfg: GroupConfig, reuse: Map<string, Backend> = new Map()) {
    this.name = cfg.name;
    this.algorithm = cfg.algorithm ?? "round-robin";
    this.retries = cfg.retries ?? 2;
    // a backend that survives a reload keeps its counters and health
    this.backends = cfg.backends.map((spec) => {
      const old = reuse.get(`${spec.host}:${spec.port}`);
      if (old) {
        old.weight = spec.weight ?? 1;
        old.draining = false;
        return old;
      }
      return new Backend(spec);
    });
    this.balancer = createBalancer(this.algorithm, this.backends);
    this.keyOf = hashKey(cfg.hash ?? "ip");
    const changed = (b: Backend, what: string) => {
      this.balancer.update();
      this.onEvent(`${this.name}: ${b.id} ${what}`);
    };
    this.checker = cfg.health
      ? new ActiveChecker(() => this.backends, { ...ACTIVE_DEFAULTS, ...cfg.health }, (b, up) => changed(b, up ? "is healthy" : "failed its health check"))
      : null;
    this.outlier =
      cfg.outlier === false
        ? null
        : new OutlierDetector(() => this.backends, { ...PASSIVE_DEFAULTS, ...cfg.outlier }, (b) =>
            changed(b, `ejected for ${Math.round((b.ejectedUntil - Date.now()) / 1000)}s after repeated failures`),
          );
  }

  /** where health changes are reported */
  onEvent: (msg: string) => void = () => {};

  pick(head: RequestHead, ip: string, exclude?: Set<Backend>): Backend | null {
    const key = this.keyOf(head, ip);
    if (!exclude || exclude.size === 0) return this.balancer.pick({ key });
    // a retry: try the balancer a few times for one we haven't tried,
    // then anything available
    for (let i = 0; i < 4; i++) {
      const b = this.balancer.pick({ key: key + "#" + i });
      if (b && !exclude.has(b)) return b;
    }
    const now = Date.now();
    return this.backends.find((b) => b.available(now) && !exclude.has(b)) ?? null;
  }
}

function hashKey(spec: string): (head: RequestHead, ip: string) => string {
  if (spec === "ip") return (_h, ip) => ip;
  if (spec === "path") return (h) => h.target.split("?")[0];
  if (spec.startsWith("header:")) {
    const name = spec.slice(7);
    return (h, ip) => get(h.headers, name) ?? ip;
  }
  if (spec.startsWith("cookie:")) {
    const name = spec.slice(7);
    return (h, ip) => cookie(h.headers, name) ?? ip;
  }
  throw new Error(`unknown hash key "${spec}" (use ip, path, header:<name> or cookie:<name>)`);
}

export interface RouteConfig {
  /** exact host, or "*.example.com" for any subdomain */
  host?: string;
  /** path prefix, matched on whole segments */
  path?: string;
  /** remove the path prefix before forwarding */
  strip?: boolean;
  group: string;
}

export class Router {
  constructor(
    private readonly routes: RouteConfig[],
    private readonly groups: Map<string, Group>,
  ) {
    for (const r of routes) {
      if (!groups.has(r.group)) throw new Error(`route points at unknown group "${r.group}"`);
    }
  }

  match(host: string, path: string): { group: Group; route: RouteConfig } | null {
    const h = host.replace(/:\d+$/, "").toLowerCase();
    for (const route of this.routes) {
      if (route.host) {
        const want = route.host.toLowerCase();
        if (want.startsWith("*.")) {
          if (!h.endsWith(want.slice(1)) || h.length === want.length - 1) continue;
        } else if (h !== want) continue;
      }
      if (route.path && !pathMatches(path, route.path)) continue;
      return { group: this.groups.get(route.group)!, route };
    }
    return null;
  }
}

function pathMatches(path: string, prefix: string): boolean {
  if (prefix === "/" || prefix === "") return true;
  const p = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (!path.startsWith(p)) return false;
  const next = path[p.length];
  return next === undefined || next === "/" || next === "?";
}

export function stripPrefix(target: string, prefix: string): string {
  const p = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const rest = target.slice(p.length);
  return rest.startsWith("/") ? rest : "/" + rest;
}
