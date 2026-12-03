import http from "node:http";
import net from "node:net";
import { Group, Router, type GroupConfig, type RouteConfig } from "../src/group.js";
import { Proxy, type ProxyOptions } from "../src/proxy.js";

export interface TestBackend {
  name: string;
  port: number;
  server: http.Server;
  hits: number;
  close(): Promise<void>;
}

export type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void;

/** A backend that answers with what it received, as JSON, unless given its own handler. */
export async function backend(name: string, handler?: Handler, opts: http.ServerOptions = {}): Promise<TestBackend> {
  const tb = { name, hits: 0 } as TestBackend;
  const server = http.createServer(opts, (req, res) => {
    tb.hits++;
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (handler) return handler(req, res, body);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          backend: name,
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawHeaders: req.rawHeaders,
          body: body.toString("latin1"),
          trailers: req.trailers,
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  tb.server = server;
  tb.port = (server.address() as net.AddressInfo).port;
  tb.close = () =>
    new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });
  return tb;
}

export async function proxyFor(
  groups: GroupConfig[],
  routes: RouteConfig[] = [{ group: groups[0].name }],
  opts: Partial<ProxyOptions> = {},
) {
  const map = new Map(groups.map((g) => [g.name, new Group(g)]));
  const proxy = new Proxy(new Router(routes, map), map, opts);
  const port = await proxy.listen(0, "127.0.0.1");
  return { proxy, port };
}

export const spec = (b: TestBackend, weight?: number) => ({ host: "127.0.0.1", port: b.port, weight });

export interface Got {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: () => any;
}

export function request(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer; agent?: http.Agent } = {},
): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: opts.headers, agent: opts.agent ?? false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("latin1");
          resolve({ status: res.statusCode!, headers: res.headers, body, json: () => JSON.parse(body) });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** Send raw bytes, collect everything until the server closes (or a timeout). */
export function raw(port: number, data: string | Buffer, opts: { wait?: number; end?: boolean } = {}): Promise<string> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let out = "";
    const done = () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(out);
    };
    const timer = setTimeout(done, opts.wait ?? 1000);
    sock.on("data", (d) => (out += d.toString("latin1")));
    sock.on("close", done);
    sock.on("error", done);
    sock.write(data);
    if (opts.end) sock.end();
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Split a stream of HTTP/1.1 responses with Content-Length bodies, for pipelining tests. */
export function splitResponses(s: string, noBody: number[] = []): { status: number; body: string; head: string }[] {
  const out: { status: number; body: string; head: string }[] = [];
  let i = 0;
  while (i < s.length) {
    const end = s.indexOf("\r\n\r\n", i);
    if (end < 0) break;
    const head = s.slice(i, end);
    const status = Number(head.slice(9, 12));
    const m = /\r\ncontent-length: *(\d+)/i.exec(head);
    const n: number = m && !noBody.includes(out.length) ? Number(m[1]) : 0;
    out.push({ status, head, body: s.slice(end + 4, end + 4 + n) });
    i = end + 4 + n;
  }
  return out;
}
