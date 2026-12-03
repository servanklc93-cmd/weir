#!/usr/bin/env node
// weir config.json                     run from a config file (reloads on change or SIGHUP)
// weir --check config.json             validate a config file and exit
// weir -l 8080 -b 127.0.0.1:3000 ...   quick start without a file

import fs from "node:fs";
import { parseArgs } from "node:util";
import { startAdmin } from "./admin.js";
import type { Backend } from "./backend.js";
import { ConfigError, parseConfig, type Config } from "./config.js";
import { Group, Router } from "./group.js";
import { Proxy } from "./proxy.js";

const HELP = `usage:
  weir <config.json>                 run with a config file
  weir --check <config.json>         check a config file and exit
  weir -l <port> -b <host:port> ...  proxy to backends without a file

options for the quick start:
  -l, --listen <[host:]port>   where to listen (default 8080)
  -b, --backend <host:port>    a backend; repeat for more, add *<n> for a weight
  -a, --algorithm <name>       round-robin, weighted, least-conn, p2c, peak-ewma, maglev
      --health <path>          check backends with GET <path> every 5 s
      --admin <[host:]port>    serve /metrics and /status
      --log                    print one JSON line per request
`;

function build(cfg: Config, previous?: Proxy) {
  const reuse = new Map<string, Backend>();
  if (previous) for (const { backend } of previous.backends()) reuse.set(backend.id, backend);
  const groups = new Map(cfg.groups.map((g) => [g.name, new Group(g, reuse)]));
  for (const g of groups.values()) g.onEvent = (msg) => log(msg);
  return { groups, router: new Router(cfg.routes, groups) };
}

function log(msg: string) {
  process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
}

function load(path: string): Config {
  let text: string;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`can't read ${path}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(json);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      check: { type: "boolean" },
      listen: { type: "string", short: "l" },
      backend: { type: "string", short: "b", multiple: true },
      algorithm: { type: "string", short: "a" },
      health: { type: "string" },
      admin: { type: "string" },
      log: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return void process.stdout.write(pkg.version + "\n");
  }

  const file = positionals[0];
  let cfg: Config;
  if (file) {
    cfg = load(file);
    if (values.check) {
      process.stdout.write(`${file} is fine: ${cfg.groups.length} group(s), ${cfg.routes.length} route(s)\n`);
      return;
    }
  } else if (values.backend?.length) {
    const raw: Record<string, unknown> = {
      listen: values.listen ?? 8080,
      groups: { default: { backends: values.backend, algorithm: values.algorithm ?? "round-robin", ...(values.health ? { health: { path: values.health } } : {}) } },
      accessLog: !!values.log,
    };
    if (values.admin) raw.admin = values.admin;
    if (/^\d+$/.test(String(raw.listen))) raw.listen = Number(raw.listen);
    if (typeof raw.admin === "string" && /^\d+$/.test(raw.admin)) raw.admin = Number(raw.admin);
    cfg = parseConfig(raw);
  } else {
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }

  const { groups, router } = build(cfg);
  const proxy = new Proxy(router, groups, {
    ...cfg.options,
    onLog: cfg.accessLog ? (e) => process.stdout.write(JSON.stringify(e) + "\n") : undefined,
  });
  const port = await proxy.listen(cfg.listen.port, cfg.listen.host);
  log(`weir listening on ${cfg.listen.host}:${port}`);
  if (cfg.tls) {
    const tp = await proxy.listenTls(cfg.tls.port, cfg.tls.host, { cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) });
    log(`weir terminating TLS on ${cfg.tls.host}:${tp}`);
  }
  let admin: Awaited<ReturnType<typeof startAdmin>> | null = null;
  if (cfg.admin) {
    admin = await startAdmin(proxy, cfg.admin.port, cfg.admin.host);
    log(`admin on http://${cfg.admin.host}:${admin.port}/status and /metrics`);
  }

  if (file) {
    // Reload routes and groups in place. Listen addresses, TLS and limits
    // need a restart; they're compared so a change there is reported.
    const reload = (why: string) => {
      try {
        const next = load(file);
        const { groups, router } = build(next, proxy);
        proxy.reload(router, groups);
        const fixed = ["listen", "tls", "admin", "options", "accessLog"] as const;
        const changed = fixed.filter((k) => JSON.stringify(next[k]) !== JSON.stringify(cfg[k]));
        log(`reloaded ${file} (${why})${changed.length ? `; restart to apply changes to ${changed.join(", ")}` : ""}`);
      } catch (e) {
        log(`kept the running config: ${(e as Error).message}`);
      }
    };
    process.on("SIGHUP", () => reload("SIGHUP"));
    let pending: NodeJS.Timeout | null = null;
    fs.watch(file, () => {
      // editors write in several steps; wait for them to finish
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => reload("file changed"), 200);
    }).unref();
  }

  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    log(`${sig}: finishing requests in flight (again to quit now)`);
    await proxy.close(10_000);
    await admin?.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
}

main().catch((e) => {
  if (e instanceof ConfigError || (e as NodeJS.ErrnoException).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    process.stderr.write(`weir: ${e.message}\n`);
  } else {
    process.stderr.write(`weir: ${(e as Error).stack ?? e}\n`);
  }
  process.exit(1);
});
