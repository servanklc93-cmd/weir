// The reverse proxy: client connections in, upstream connections out.

import net from "node:net";
import tls from "node:tls";
import { STATUS_CODES } from "node:http";
import type { Backend } from "./backend.js";
import { Group, Router, stripPrefix } from "./group.js";
import { endToEnd, get, serializeHead, without } from "./http/headers.js";
import { DEFAULT_LIMITS, ParseError, RequestParser, type Header, type Limits, type RequestHead, type ResponseHead } from "./http/parser.js";
import { Metrics } from "./metrics.js";
import { RateLimiter, type RateConfig } from "./ratelimit.js";
import { Pool, type UpstreamConn } from "./upstream.js";

export interface ProxyOptions {
  timeouts: {
    /** connecting to a backend */
    connect: number;
    /** from sending a request until the response starts */
    response: number;
    /** from the first byte of a request until its headers are in */
    clientHeader: number;
    /** an idle keep-alive client connection */
    clientIdle: number;
    /** an idle pooled upstream connection */
    upstreamIdle: number;
  };
  limits: Limits;
  /** request body bytes kept so a failed attempt can be retried elsewhere */
  maxReplayBody: number;
  maxIdlePerBackend: number;
  /** append to X-Forwarded-For from clients instead of replacing it */
  trustForwarded: boolean;
  /** per client address; over the limit gets 429 */
  rateLimit?: RateConfig;
  /** called once per request */
  onLog?: (entry: LogEntry) => void;
}

export interface LogEntry {
  time: string;
  client: string;
  method: string;
  target: string;
  status: number;
  group: string;
  backend: string;
  attempts: number;
  ms: number;
}

export const DEFAULTS: ProxyOptions = {
  timeouts: { connect: 3000, response: 30_000, clientHeader: 10_000, clientIdle: 60_000, upstreamIdle: 30_000 },
  limits: DEFAULT_LIMITS,
  maxReplayBody: 64 * 1024,
  maxIdlePerBackend: 64,
  trustForwarded: false,
};

const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE"]);

export class Proxy {
  readonly server: net.Server;
  private tlsServer: tls.Server | null = null;
  readonly pool: Pool;
  readonly metrics = new Metrics();
  readonly opts: ProxyOptions;
  router: Router;
  groups: Map<string, Group>;
  private clients = new Set<ClientConn>();
  closing = false;
  limiter: RateLimiter | null;

  constructor(router: Router, groups: Map<string, Group>, opts: Partial<ProxyOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts, timeouts: { ...DEFAULTS.timeouts, ...opts.timeouts } };
    this.router = router;
    this.groups = groups;
    this.limiter = this.opts.rateLimit ? new RateLimiter(this.opts.rateLimit) : null;
    this.pool = new Pool({
      connectTimeout: this.opts.timeouts.connect,
      idleTimeout: this.opts.timeouts.upstreamIdle,
      maxIdlePerBackend: this.opts.maxIdlePerBackend,
    });
    this.server = net.createServer({ noDelay: true }, (socket) => this.accept(socket));
  }

  accept(socket: net.Socket, secure = false) {
    if (this.closing) {
      socket.destroy();
      return;
    }
    const c = new ClientConn(this, socket, secure);
    this.clients.add(c);
    socket.on("close", () => this.clients.delete(c));
  }

  listen(port: number, host = "0.0.0.0"): Promise<number> {
    for (const g of this.groups.values()) g.checker?.start();
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve((this.server.address() as net.AddressInfo).port);
      });
    });
  }

  /** Terminate TLS on another port; requests are handled the same way. */
  listenTls(port: number, host: string, creds: { cert: string | Buffer; key: string | Buffer }): Promise<number> {
    const server = tls.createServer({ ...creds, ALPNProtocols: ["http/1.1"] }, (socket) => this.accept(socket, true));
    server.on("tlsClientError", () => {});
    this.tlsServer = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve((server.address() as net.AddressInfo).port);
      });
    });
  }

  /** every backend of every group, for status pages */
  *backends() {
    for (const g of this.groups.values()) for (const b of g.backends) yield { group: g.name, backend: b };
  }

  /** Swap in new routes and groups. Requests already running finish where they are. */
  reload(router: Router, groups: Map<string, Group>) {
    const keep = new Set<Backend>();
    for (const g of groups.values()) for (const b of g.backends) keep.add(b);
    for (const g of this.groups.values()) {
      for (const b of g.backends) {
        if (keep.has(b)) continue;
        b.draining = true;
        this.pool.drop(b);
      }
    }
    for (const g of this.groups.values()) g.checker?.stop();
    for (const g of groups.values()) g.checker?.start();
    this.router = router;
    this.groups = groups;
  }

  /** Stop accepting, let running requests finish (up to graceMs), then close. */
  async close(graceMs = 10_000): Promise<void> {
    this.closing = true;
    for (const g of this.groups.values()) g.checker?.stop();
    const stopped = new Promise<void>((r) => this.server.close(() => r()));
    this.tlsServer?.close();
    for (const c of this.clients) c.shutdown();
    const deadline = Date.now() + graceMs;
    while (this.clients.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    for (const c of this.clients) c.socket.destroy();
    this.pool.closeAll();
    await stopped;
  }
}

class ClientConn {
  readonly parser: RequestParser;
  readonly ip: string;
  ex: Exchange | null = null;
  /** close once the current response is done */
  closing = false;
  private headTimer: NodeJS.Timeout | null = null;
  private readonly onData = (d: Buffer) => this.data(d);

  constructor(
    readonly proxy: Proxy,
    readonly socket: net.Socket,
    readonly secure: boolean,
  ) {
    this.ip = (socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    this.parser = new RequestParser(
      {
        onHead: (h) => this.head(h),
        onData: (b) => this.ex?.requestData(b),
        onEnd: (t) => this.ex?.requestEnd(t),
        onError: (e) => this.parseError(e),
      },
      proxy.opts.limits,
    );
    socket.on("data", this.onData);
    socket.on("end", () => {
      this.parser.eof();
      // a client may send its request and half-close; answer it first
      if (!this.ex) socket.end();
      else this.closing = true;
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.clearHeadTimer();
      this.ex?.abort();
    });
    socket.setTimeout(proxy.opts.timeouts.clientIdle, () => {
      if (!this.ex) socket.destroy();
    });
  }

  private data(d: Buffer) {
    if (!this.ex && !this.headTimer) {
      this.headTimer = setTimeout(() => this.reply(408), this.proxy.opts.timeouts.clientHeader);
    }
    // batch what one read from the client turns into upstream writes
    const up = this.ex?.upstream;
    up?.cork();
    this.parser.execute(d);
    up?.uncork();
    // the request is in; hold anything pipelined behind it until its response is done
    if (this.parser.paused) this.socket.pause();
  }

  private clearHeadTimer() {
    if (this.headTimer) clearTimeout(this.headTimer);
    this.headTimer = null;
  }

  private head(h: RequestHead) {
    this.clearHeadTimer();
    if (h.method === "CONNECT") return this.reply(405);
    const limiter = this.proxy.limiter;
    if (limiter) {
      const wait = limiter.check(this.ip);
      if (wait > 0) return this.reply(429, [["Retry-After", String(Math.ceil(wait / 1000))]]);
    }
    let target = h.target;
    let headers = h.headers;
    if (target[0] !== "/") {
      if (target === "*") {
        if (h.method !== "OPTIONS") return this.reply(400);
      } else {
        // absolute-form: the authority replaces Host (RFC 9112 3.2.2)
        const m = /^https?:\/\/([^/?#@]+)([^#]*)$/i.exec(target);
        if (!m) return this.reply(400);
        target = m[2] || "/";
        if (target[0] !== "/") target = "/" + target;
        headers = [...without(headers, ["host"]), ["Host", m[1]]];
      }
    }
    const host = get(headers, "host") ?? "";
    const found = this.proxy.router.match(host, target);
    if (!found) return this.reply(404);
    if (found.route.strip && found.route.path) target = stripPrefix(target, found.route.path);
    this.ex = new Exchange(this, { ...h, target, headers }, found.group);
    this.ex.start();
  }

  private parseError(e: ParseError) {
    if (this.ex && this.ex.responseStarted) {
      this.socket.destroy();
      return;
    }
    this.ex?.abort();
    this.reply(e.status);
  }

  /** an error answered by the proxy itself; the connection closes after it */
  reply(status: number, extra: Header[] = [], count = true) {
    this.clearHeadTimer();
    if (this.socket.destroyed) return;
    this.socket.off("data", this.onData);
    const body = `${status} ${STATUS_CODES[status] ?? ""}\n`;
    const head = serializeHead(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}`, [
      ["Content-Type", "text/plain; charset=utf-8"],
      ["Content-Length", String(Buffer.byteLength(body))],
      ["Connection", "close"],
      ...extra,
    ]);
    this.socket.end(Buffer.concat([head, Buffer.from(body)]));
    if (count) this.proxy.metrics.local(status);
  }

  /** the exchange is over and the connection stays open */
  next() {
    this.ex = null;
    if (this.closing || this.proxy.closing) {
      this.socket.end();
      return;
    }
    this.socket.resume();
    this.parser.resume();
    if (this.parser.paused) this.socket.pause();
  }

  /** proxy shutdown: idle connections close now, busy ones after their response */
  shutdown() {
    if (!this.ex) this.socket.end();
    else this.closing = true;
  }

  /** after a 101: stop parsing, the socket now carries another protocol */
  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.setTimeout(0);
    return this.parser.takePending();
  }
}

type Mode = "none" | "length" | "chunked" | "close";

class Exchange {
  private readonly started = process.hrtime.bigint();
  private tried = new Set<Backend>();
  private attempts = 0;
  private backend: Backend | null = null;
  private conn: UpstreamConn | null = null;
  /** body chunks waiting for an upstream connection */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** everything received so far, while it fits, for a retry */
  private replay: Buffer[] | null = [];
  private replayBytes = 0;
  private reqEnded = false;
  private trailers: Header[] = [];
  private responseTimer: NodeJS.Timeout | null = null;
  private resp: ResponseHead | null = null;
  responseStarted = false;
  private mode: Mode = "none";

  get upstream(): net.Socket | null {
    return this.conn && !this.done ? this.conn.socket : null;
  }
  private keepClient = false;
  private done = false;
  private status = 0;
  private readonly forwarded: Header[];

  constructor(
    private readonly client: ClientConn,
    private readonly head: RequestHead,
    private readonly group: Group,
  ) {
    this.forwarded = this.forwardHeaders();
  }

  private get proxy() {
    return this.client.proxy;
  }

  private forwardHeaders(): Header[] {
    const h = this.head;
    const opts = this.proxy.opts;
    let headers = endToEnd(h.headers, (lower) => h.upgrade && lower === "upgrade");
    const prior = get(headers, "x-forwarded-for");
    headers = without(headers, ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"]);
    const ip = this.client.ip;
    headers.push(["X-Forwarded-For", opts.trustForwarded && prior ? `${prior}, ${ip}` : ip]);
    headers.push(["X-Forwarded-Proto", this.client.secure ? "https" : "http"]);
    const host = get(h.headers, "host");
    if (host) headers.push(["X-Forwarded-Host", host]);
    if (h.framing.kind === "chunked") headers.push(["Transfer-Encoding", "chunked"]);
    if (h.upgrade) headers.push(["Connection", "upgrade"]);
    return headers;
  }

  private headFor(b: Backend): Buffer {
    const h = this.head;
    // weir always speaks HTTP/1.1 upstream, which needs a Host; an
    // HTTP/1.0 client may not have sent one
    const headers = get(h.headers, "host") === undefined ? [["Host", b.id] as Header, ...this.forwarded] : this.forwarded;
    return serializeHead(`${h.method} ${h.target} HTTP/1.1`, headers);
  }

  start(lastError = 503) {
    const b = this.group.pick(this.head, this.client.ip, this.tried);
    // nothing left to try: report why the last attempt failed
    if (!b) return this.fail(this.attempts ? lastError : 503);
    this.tried.add(b);
    this.backend = b;
    this.attempts++;
    b.inflight++;
    b.requests++;
    this.proxy.pool.acquire(b).then(
      (conn) => {
        if (this.done) {
          this.proxy.pool.release(conn);
          return;
        }
        this.connected(conn);
      },
      () => {
        if (this.done) return;
        this.backendFailed(b);
        this.release();
        this.retryOr(502);
      },
    );
  }

  private connected(conn: UpstreamConn) {
    this.conn = conn;
    conn.attach(
      {
        onHead: (h) => this.responseHead(h),
        onData: (d) => this.responseData(d),
        onEnd: (t) => this.responseEnd(t),
        onError: () => this.badResponse(),
        onClose: (err, seen) => this.upstreamClosed(err, seen),
      },
      this.head.method,
    );
    conn.peer = this.client.socket;
    const sock = conn.socket;
    sock.cork();
    sock.write(this.headFor(conn.backend));
    for (const chunk of this.pending) this.writeUp(chunk);
    this.pending = [];
    this.pendingBytes = 0;
    if (this.reqEnded) this.endUp();
    sock.uncork();
    if (!this.client.parser.paused) this.client.socket.resume();
    this.responseTimer = setTimeout(() => this.timedOut(), this.proxy.opts.timeouts.response);
  }

  // --- request body ---------------------------------------------------------

  requestData(chunk: Buffer) {
    if (this.done) return;
    if (this.replay) {
      this.replayBytes += chunk.length;
      if (this.replayBytes <= this.proxy.opts.maxReplayBody) this.replay.push(chunk);
      else this.replay = null;
    }
    if (!this.conn) {
      this.pending.push(chunk);
      this.pendingBytes += chunk.length;
      // don't buffer without limit while connecting
      if (this.pendingBytes > this.proxy.opts.maxReplayBody) this.client.socket.pause();
      return;
    }
    if (!this.writeUp(chunk)) {
      const client = this.client.socket;
      client.pause();
      this.conn.socket.once("drain", () => {
        if (!this.client.parser.paused) client.resume();
      });
    }
  }

  requestEnd(trailers: Header[]) {
    this.reqEnded = true;
    this.trailers = trailers;
    if (this.conn && !this.done) this.endUp();
  }

  private writeUp(chunk: Buffer): boolean {
    const sock = this.conn!.socket;
    if (this.head.framing.kind === "chunked") {
      sock.write(chunk.length.toString(16) + "\r\n");
      sock.write(chunk);
      return sock.write("\r\n");
    }
    return sock.write(chunk);
  }

  private endUp() {
    if (this.head.framing.kind !== "chunked") return;
    let s = "0\r\n";
    for (const [n, v] of this.trailers) s += `${n}: ${v}\r\n`;
    this.conn!.socket.write(Buffer.from(s + "\r\n", "latin1"));
  }

  // --- response ---------------------------------------------------------------

  private responseHead(h: ResponseHead) {
    this.clearResponseTimer();
    const client = this.client.socket;
    if (h.status === 101) {
      if (!this.head.upgrade) return this.badResponse();
      return this.tunnel(h);
    }
    if (h.status < 200) {
      // 100 Continue, 103 Early Hints: HTTP/1.0 clients don't know them
      if (this.head.minor === 1) {
        client.write(serializeHead(`HTTP/1.1 ${h.status} ${h.reason}`, endToEnd(h.headers)));
      }
      return;
    }
    this.resp = h;
    this.status = h.status;
    const http11 = this.head.minor === 1;
    let keep = this.head.keepAlive && !this.client.closing && !this.proxy.closing;
    switch (h.framing.kind) {
      case "none":
        this.mode = "none";
        break;
      case "length":
        this.mode = "length";
        break;
      default:
        // a body that ends when the backend closes is re-framed as chunked,
        // so the client connection can stay open
        if (http11) this.mode = "chunked";
        else {
          this.mode = "close";
          keep = false;
        }
    }
    this.keepClient = keep;
    const headers = endToEnd(h.headers);
    if (this.mode === "chunked") headers.push(["Transfer-Encoding", "chunked"]);
    if (!keep) headers.push(["Connection", "close"]);
    else if (!http11) headers.push(["Connection", "keep-alive"]);
    this.responseStarted = true;
    client.write(serializeHead(`HTTP/1.1 ${h.status} ${h.reason}`, headers));
  }

  private responseData(d: Buffer) {
    const client = this.client.socket;
    let ok: boolean;
    if (this.mode === "chunked") {
      client.write(d.length.toString(16) + "\r\n");
      client.write(d);
      ok = client.write("\r\n");
    } else {
      ok = client.write(d);
    }
    if (!ok && this.conn) {
      const up = this.conn.socket;
      up.pause();
      client.once("drain", () => up.resume());
    }
  }

  private responseEnd(trailers: Header[]) {
    const client = this.client.socket;
    if (this.mode === "chunked") {
      let s = "0\r\n";
      for (const [n, v] of trailers) s += `${n}: ${v}\r\n`;
      client.write(Buffer.from(s + "\r\n", "latin1"));
    }
    const conn = this.conn!;
    const reusable = this.resp!.keepAlive && this.reqEnded && !conn.closed;
    this.backendSucceeded();
    this.finish();
    if (reusable) this.proxy.pool.release(conn);
    else conn.destroy();
    // a response that came back before the request body was all read
    // leaves the client connection in an unknown place: close it
    if (this.keepClient && this.client.parser.paused) this.client.next();
    else client.end();
  }

  private badResponse() {
    if (this.done) return;
    const b = this.backend;
    if (b) this.backendFailed(b);
    if (this.responseStarted) return this.abortClient();
    this.conn?.destroy();
    this.fail(502);
  }

  private upstreamClosed(err: Error | null, seen: number) {
    if (this.done) return;
    const b = this.backend!;
    const conn = this.conn!;
    if (this.responseStarted) {
      // cut off in the middle of a response; the client can't be told
      this.backendFailed(b);
      return this.abortClient();
    }
    // A reused connection that the backend closed before answering is
    // the keep-alive race, not a failing backend: send it again, if
    // sending it again can't do harm.
    const stale = conn.uses > 1 && seen === 0 && !err;
    if (!stale) this.backendFailed(b);
    this.release();
    if (seen === 0 && this.replayable()) {
      if (stale) this.tried.delete(b);
      return this.retryOr(502);
    }
    this.fail(502);
  }

  private replayable(): boolean {
    return this.replay !== null && !this.head.upgrade && IDEMPOTENT.has(this.head.method);
  }

  private timedOut() {
    if (this.done) return;
    const b = this.backend;
    if (b) this.backendFailed(b);
    this.conn?.destroy();
    if (this.responseStarted) return this.abortClient();
    this.fail(504);
  }

  private retryOr(status: number) {
    if (this.attempts <= this.group.retries && !this.client.socket.destroyed) {
      this.conn = null;
      this.pending = this.replay ? [...this.replay] : this.pending;
      this.pendingBytes = this.pending.reduce((n, c) => n + c.length, 0);
      return this.start(status);
    }
    this.fail(status);
  }

  private tunnel(h: ResponseHead) {
    const conn = this.conn!;
    const up = conn.socket;
    const down = this.client.socket;
    const headers = endToEnd(h.headers, (lower) => lower === "upgrade");
    headers.push(["Connection", "Upgrade"]);
    this.status = 101;
    this.responseStarted = true;
    // the backend connection leaves the pool's care for good
    conn.listener = null;
    this.proxy.pool.forget(conn);
    up.removeAllListeners("data");
    up.setTimeout(0);
    const fromClient = this.client.detach();
    const fromUp = conn.parser.takePending();
    down.write(serializeHead(`HTTP/1.1 101 ${h.reason}`, headers));
    if (fromUp.length) down.write(fromUp);
    if (fromClient.length) up.write(fromClient);
    down.resume();
    up.pipe(down);
    down.pipe(up);
    const b = this.backend!;
    this.finish(false);
    // an open tunnel counts as load on its backend until it closes
    b.inflight++;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      b.inflight--;
      up.destroy();
      down.destroy();
    };
    up.on("close", close);
    down.on("close", close);
    up.on("error", close);
  }

  // --- bookkeeping --------------------------------------------------------------

  private clearResponseTimer() {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    this.responseTimer = null;
  }

  /** this attempt's hold on its backend ends */
  private release() {
    this.clearResponseTimer();
    if (this.backend) this.backend.inflight--;
    this.backend = null;
  }

  private backendFailed(b: Backend) {
    b.failures++;
    b.consecutiveFailures++;
    this.proxy.metrics.backendFailure(b);
    this.group.outlier?.failed(b);
  }

  private backendSucceeded() {
    const b = this.backend!;
    b.consecutiveFailures = 0;
    b.observe(Number(process.hrtime.bigint() - this.started));
    this.group.outlier?.succeeded(b);
  }

  private finish(log = true) {
    if (this.done) return;
    this.done = true;
    const backend = this.backend;
    this.release();
    const ms = Number(process.hrtime.bigint() - this.started) / 1e6;
    if (!log) return;
    this.proxy.metrics.request(this.group.name, backend?.id ?? "-", this.status, ms / 1000);
    this.proxy.opts.onLog?.({
      time: new Date().toISOString(),
      client: this.client.ip,
      method: this.head.method,
      target: this.head.target,
      status: this.status,
      group: this.group.name,
      backend: backend?.id ?? "-",
      attempts: this.attempts,
      ms: Math.round(ms * 10) / 10,
    });
  }

  private fail(status: number) {
    this.status = status;
    this.finish();
    this.client.reply(status, [], false);
  }

  private abortClient() {
    this.finish();
    this.client.socket.destroy();
  }

  /** the client went away */
  abort() {
    if (this.done) return;
    this.status = 499;
    this.conn?.destroy();
    this.finish();
  }
}
