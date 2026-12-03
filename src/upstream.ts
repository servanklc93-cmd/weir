// Connections to backends, kept alive and reused.

import net from "node:net";
import type { Backend } from "./backend.js";
import { ParseError, ResponseParser, type Handler, type Header, type ResponseHead } from "./http/parser.js";

export interface PoolOptions {
  connectTimeout: number;
  /** close a pooled connection after this long unused; keep it below the backend's own keep-alive timeout */
  idleTimeout: number;
  maxIdlePerBackend: number;
}

export interface ResponseListener extends Handler<ResponseHead> {
  /** the backend closed the connection or it failed; bytesSeen tells whether any of a response came back */
  onClose(err: Error | null, bytesSeen: number): void;
}

export class UpstreamConn {
  readonly parser: ResponseParser;
  listener: ResponseListener | null = null;
  /** where responses go; its writes are batched per read from the backend */
  peer: net.Socket | null = null;
  /** requests this connection has carried */
  uses = 0;
  bytesSeen = 0;
  closed = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly backend: Backend,
    readonly socket: net.Socket,
    private readonly pool: Pool,
  ) {
    this.parser = new ResponseParser({
      onHead: (h) => this.listener?.onHead(h),
      onData: (b) => this.listener?.onData(b),
      onEnd: (t: Header[]) => this.listener?.onEnd(t),
      onError: (e: ParseError) => this.listener?.onError(e),
    });
    socket.setNoDelay(true);
    socket.on("data", (d: Buffer) => {
      this.bytesSeen += d.length;
      if (!this.listener) {
        // a pooled connection that talks out of turn can't be trusted
        this.destroy();
        return;
      }
      const peer = this.peer;
      peer?.cork();
      this.parser.execute(d);
      peer?.uncork();
    });
    socket.on("end", () => {
      this.parser.eof();
      this.onGone(null);
    });
    socket.on("error", (e) => this.onGone(e));
    socket.on("close", () => this.onGone(null));
  }

  private onGone(err: Error | null) {
    if (this.closed) return;
    this.closed = true;
    this.clearIdle();
    this.pool.forget(this);
    const l = this.listener;
    this.listener = null;
    l?.onClose(err, this.bytesSeen);
    this.socket.destroy();
  }

  /** start an exchange on this connection */
  attach(listener: ResponseListener, method: string) {
    this.clearIdle();
    this.listener = listener;
    this.bytesSeen = 0;
    this.uses++;
    this.parser.expect(method);
    this.parser.resume();
  }

  idle(timeout: number) {
    this.listener = null;
    this.peer = null;
    this.clearIdle();
    this.idleTimer = setTimeout(() => this.destroy(), timeout);
    this.idleTimer.unref();
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  destroy() {
    this.listener = null;
    this.onGone(null);
  }
}

export class Pool {
  private idle = new Map<Backend, UpstreamConn[]>();
  /** every open connection, busy or not */
  private open = new Set<UpstreamConn>();

  constructor(private readonly opts: PoolOptions) {}

  get size() {
    return this.open.size;
  }

  idleCount(backend?: Backend): number {
    if (backend) return this.idle.get(backend)?.length ?? 0;
    let n = 0;
    for (const list of this.idle.values()) n += list.length;
    return n;
  }

  /** A connection to the backend: a pooled one if there is one, else a new one. */
  acquire(backend: Backend): Promise<UpstreamConn> {
    const list = this.idle.get(backend);
    while (list && list.length) {
      // most recently used first: the least likely to have been closed by the backend
      const conn = list.pop()!;
      if (!conn.closed && !conn.socket.destroyed) return Promise.resolve(conn);
    }
    return this.connect(backend);
  }

  private connect(backend: Backend): Promise<UpstreamConn> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: backend.host, port: backend.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`connect to ${backend.id} timed out`));
      }, this.opts.connectTimeout);
      const fail = (e: Error) => {
        clearTimeout(timer);
        reject(e);
      };
      socket.once("error", fail);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        const conn = new UpstreamConn(backend, socket, this);
        this.open.add(conn);
        resolve(conn);
      });
    });
  }

  release(conn: UpstreamConn) {
    if (conn.closed) return;
    let list = this.idle.get(conn.backend);
    if (!list) this.idle.set(conn.backend, (list = []));
    if (list.length >= this.opts.maxIdlePerBackend || conn.backend.draining) {
      conn.destroy();
      return;
    }
    conn.idle(this.opts.idleTimeout);
    list.push(conn);
  }

  forget(conn: UpstreamConn) {
    this.open.delete(conn);
    const list = this.idle.get(conn.backend);
    if (list) {
      const i = list.indexOf(conn);
      if (i >= 0) list.splice(i, 1);
    }
  }

  /** close idle connections to a backend (it's being removed) */
  drop(backend: Backend) {
    for (const c of [...(this.idle.get(backend) ?? [])]) c.destroy();
    this.idle.delete(backend);
  }

  closeAll() {
    for (const c of [...this.open]) c.destroy();
    this.idle.clear();
  }
}
