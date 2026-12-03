// The JSON config file: reading it and telling the user exactly what's wrong.

import type { BackendSpec } from "./backend.js";
import type { Algorithm } from "./balance.js";
import type { GroupConfig, RouteConfig } from "./group.js";
import { DEFAULT_LIMITS } from "./http/parser.js";
import { DEFAULTS, type ProxyOptions } from "./proxy.js";

export interface Config {
  listen: { host: string; port: number };
  tls: { host: string; port: number; cert: string; key: string } | null;
  admin: { host: string; port: number } | null;
  accessLog: boolean;
  groups: GroupConfig[];
  routes: RouteConfig[];
  options: Partial<ProxyOptions>;
}

export class ConfigError extends Error {}

const ALGORITHMS: Algorithm[] = ["round-robin", "weighted", "least-conn", "p2c", "peak-ewma", "maglev"];

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class Reader {
  constructor(private readonly path: string) {}
  fail(msg: string): never {
    throw new ConfigError(`${this.path || "config"}: ${msg}`);
  }
  at(key: string | number) {
    return new Reader(typeof key === "number" ? `${this.path}[${key}]` : this.path ? `${this.path}.${key}` : key);
  }
  obj(v: unknown, known: string[]): Obj {
    if (!isObj(v)) this.fail("should be an object");
    for (const k of Object.keys(v)) {
      if (!known.includes(k)) this.at(k).fail(`unknown setting (expected one of: ${known.join(", ")})`);
    }
    return v;
  }
  num(v: unknown, opts: { min?: number; max?: number; int?: boolean } = {}): number {
    if (typeof v !== "number" || !Number.isFinite(v)) this.fail("should be a number");
    if (opts.int && !Number.isInteger(v)) this.fail("should be a whole number");
    if (opts.min !== undefined && v < opts.min) this.fail(`should be at least ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) this.fail(`should be at most ${opts.max}`);
    return v;
  }
  str(v: unknown): string {
    if (typeof v !== "string" || !v) this.fail("should be a non-empty string");
    return v;
  }
  bool(v: unknown): boolean {
    if (typeof v !== "boolean") this.fail("should be true or false");
    return v;
  }
  port(v: unknown): number {
    return this.num(v, { min: 0, max: 65535, int: true });
  }
}

/** "10.0.0.1:8080", "10.0.0.1:8080*3" or { host, port, weight } */
function backendSpec(r: Reader, v: unknown): BackendSpec {
  if (typeof v === "string") {
    const m = /^(\[[^\]]+\]|[^:*\s]+):(\d+)(?:\*(\d+))?$/.exec(v);
    if (!m) r.fail(`"${v}" should look like host:port or host:port*weight`);
    const port = Number(m[2]);
    if (port < 1 || port > 65535) r.fail(`port ${port} is out of range`);
    return { host: m[1].replace(/^\[|\]$/g, ""), port, weight: m[3] ? Number(m[3]) : 1 };
  }
  const o = r.obj(v, ["host", "port", "weight"]);
  return {
    host: r.at("host").str(o.host),
    port: r.at("port").num(o.port, { min: 1, max: 65535, int: true }),
    weight: o.weight === undefined ? 1 : r.at("weight").num(o.weight, { min: 0, int: true }),
  };
}

function address(r: Reader, v: unknown, defaultHost: string) {
  if (typeof v === "number") return { host: defaultHost, port: r.port(v) };
  if (typeof v === "string") {
    const m = /^(?:(.*):)?(\d+)$/.exec(v);
    if (!m) r.fail(`"${v}" should be a port or host:port`);
    return { host: m[1] || defaultHost, port: r.port(Number(m[2])) };
  }
  const o = r.obj(v, ["host", "port"]);
  return { host: o.host === undefined ? defaultHost : r.at("host").str(o.host), port: r.at("port").port(o.port) };
}

export function parseConfig(input: unknown): Config {
  const r = new Reader("");
  const top = r.obj(input, ["listen", "tls", "admin", "accessLog", "groups", "routes", "timeouts", "limits", "retryBodyLimit", "trustForwarded", "rateLimit"]);
  if (top.listen === undefined) r.at("listen").fail("is required");
  const listen = address(r.at("listen"), top.listen, "0.0.0.0");

  let tls: Config["tls"] = null;
  if (top.tls !== undefined) {
    const t = r.at("tls");
    const o = t.obj(top.tls, ["listen", "cert", "key"]);
    tls = { ...address(t.at("listen"), o.listen ?? 443, "0.0.0.0"), cert: t.at("cert").str(o.cert), key: t.at("key").str(o.key) };
  }
  const admin = top.admin === undefined ? null : address(r.at("admin"), top.admin, "127.0.0.1");

  const gr = r.at("groups");
  const groupsObj = gr.obj(top.groups, Object.keys(isObj(top.groups) ? top.groups : {}));
  if (Object.keys(groupsObj).length === 0) gr.fail("needs at least one group");
  const groups: GroupConfig[] = Object.entries(groupsObj).map(([name, v]) => {
    const g = gr.at(name);
    const o = g.obj(v, ["algorithm", "backends", "hash", "retries", "health", "outlier"]);
    if (!Array.isArray(o.backends) || o.backends.length === 0) g.at("backends").fail("should be a non-empty list");
    const algorithm = o.algorithm === undefined ? "round-robin" : g.at("algorithm").str(o.algorithm);
    if (!ALGORITHMS.includes(algorithm as Algorithm)) g.at("algorithm").fail(`"${algorithm}" isn't one of ${ALGORITHMS.join(", ")}`);
    const cfg: GroupConfig = {
      name,
      algorithm: algorithm as Algorithm,
      backends: (o.backends as unknown[]).map((b, i) => backendSpec(g.at("backends").at(i), b)),
    };
    const seen = new Set<string>();
    for (const b of cfg.backends) {
      const id = `${b.host}:${b.port}`;
      if (seen.has(id)) g.at("backends").fail(`${id} is listed twice`);
      seen.add(id);
    }
    if (o.hash !== undefined) {
      const h = g.at("hash").str(o.hash);
      if (!/^(ip|path|header:[!#$%&'*+.^_`|~0-9A-Za-z-]+|cookie:[^\s;=]+)$/.test(h)) g.at("hash").fail(`"${h}" should be ip, path, header:<name> or cookie:<name>`);
      cfg.hash = h;
    }
    if (o.retries !== undefined) cfg.retries = g.at("retries").num(o.retries, { min: 0, max: 10, int: true });
    if (o.health !== undefined) {
      const hr = g.at("health");
      const h = hr.obj(o.health, ["path", "interval", "timeout", "rise", "fall"]);
      cfg.health = {};
      if (h.path !== undefined) {
        const p = hr.at("path").str(h.path);
        if (!/^\/[\x21-\x7e]*$/.test(p)) hr.at("path").fail("should start with / and have no spaces");
        cfg.health.path = p;
      }
      for (const k of ["interval", "timeout", "rise", "fall"] as const) {
        if (h[k] !== undefined) cfg.health[k] = hr.at(k).num(h[k], { min: 1, int: true });
      }
    }
    if (o.outlier !== undefined) {
      const orr = g.at("outlier");
      if (o.outlier === false) cfg.outlier = false;
      else {
        const x = orr.obj(o.outlier, ["failures", "baseEjection", "maxEjection", "maxEjectedPercent"]);
        cfg.outlier = {};
        for (const k of ["failures", "baseEjection", "maxEjection"] as const) {
          if (x[k] !== undefined) cfg.outlier[k] = orr.at(k).num(x[k], { min: 1, int: true });
        }
        if (x.maxEjectedPercent !== undefined) cfg.outlier.maxEjectedPercent = orr.at("maxEjectedPercent").num(x.maxEjectedPercent, { min: 0, max: 100 });
      }
    }
    return cfg;
  });

  let routes: RouteConfig[];
  const rr = r.at("routes");
  if (top.routes === undefined) {
    if (groups.length > 1) rr.fail("are required when there is more than one group");
    routes = [{ group: groups[0].name }];
  } else {
    if (!Array.isArray(top.routes) || top.routes.length === 0) rr.fail("should be a non-empty list");
    routes = (top.routes as unknown[]).map((v, i) => {
      const x = rr.at(i);
      const o = x.obj(v, ["host", "path", "strip", "group"]);
      const route: RouteConfig = { group: x.at("group").str(o.group) };
      if (!groupsObj[route.group]) x.at("group").fail(`there is no group "${route.group}"`);
      if (o.host !== undefined) route.host = x.at("host").str(o.host);
      if (o.path !== undefined) {
        route.path = x.at("path").str(o.path);
        if (route.path[0] !== "/") x.at("path").fail("should start with /");
      }
      if (o.strip !== undefined) route.strip = x.at("strip").bool(o.strip);
      return route;
    });
  }

  const options: Partial<ProxyOptions> = {};
  if (top.timeouts !== undefined) {
    const t = r.at("timeouts");
    const o = t.obj(top.timeouts, Object.keys(DEFAULTS.timeouts));
    const timeouts = { ...DEFAULTS.timeouts };
    for (const k of Object.keys(o) as (keyof typeof timeouts)[]) timeouts[k] = t.at(k).num(o[k], { min: 1, int: true });
    options.timeouts = timeouts;
  }
  if (top.limits !== undefined) {
    const l = r.at("limits");
    const o = l.obj(top.limits, Object.keys(DEFAULT_LIMITS));
    const limits = { ...DEFAULT_LIMITS };
    for (const k of Object.keys(o) as (keyof typeof limits)[]) limits[k] = l.at(k).num(o[k], { min: 1, int: true });
    options.limits = limits;
  }
  if (top.retryBodyLimit !== undefined) options.maxReplayBody = r.at("retryBodyLimit").num(top.retryBodyLimit, { min: 0, int: true });
  if (top.trustForwarded !== undefined) options.trustForwarded = r.at("trustForwarded").bool(top.trustForwarded);
  if (top.rateLimit !== undefined) {
    const x = r.at("rateLimit");
    const o = x.obj(top.rateLimit, ["rate", "burst"]);
    options.rateLimit = { rate: x.at("rate").num(o.rate, { min: 0.001 }), burst: o.burst === undefined ? 0 : x.at("burst").num(o.burst, { min: 0 }) };
  }
  const accessLog = top.accessLog === undefined ? false : r.at("accessLog").bool(top.accessLog);
  return { listen, tls, admin, accessLog, groups, routes, options };
}
