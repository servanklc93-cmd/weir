// An incremental HTTP/1.1 parser for both directions.
//
// It is strict on purpose. A proxy and the server behind it must agree on
// where every message ends, or one request can hide inside another
// (request smuggling). So anything with two possible readings is refused:
// Content-Length together with Transfer-Encoding, repeated lengths, bare
// LF line endings, obs-fold, whitespace before the colon, odd chunk sizes.

import { FIELD_VCHAR, HEX, TARGET_CHAR, TCHAR } from "./chars.js";

export type Header = [name: string, value: string];

export type Framing =
  | { kind: "none" }
  | { kind: "length"; length: number }
  | { kind: "chunked" }
  | { kind: "close" };

export interface RequestHead {
  method: string;
  target: string;
  minor: 0 | 1;
  headers: Header[];
  framing: Framing;
  keepAlive: boolean;
  upgrade: boolean;
  expectContinue: boolean;
}

export interface ResponseHead {
  status: number;
  reason: string;
  minor: 0 | 1;
  headers: Header[];
  framing: Framing;
  keepAlive: boolean;
}

export class ParseError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Limits {
  maxStartLine: number;
  maxHeaderBytes: number;
  maxHeaders: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxStartLine: 8 * 1024,
  maxHeaderBytes: 32 * 1024,
  maxHeaders: 100,
};

export interface Handler<H> {
  onHead(head: H): void;
  onData(chunk: Buffer): void;
  onEnd(trailers: Header[]): void;
  onError(err: ParseError): void;
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const FRAMING_FIELDS = new Set(["content-length", "transfer-encoding"]);

type State =
  | "start"
  | "headers"
  | "length"
  | "chunk-size"
  | "chunk-data"
  | "chunk-crlf"
  | "trailers"
  | "close"
  | "paused"
  | "upgraded"
  | "error";

abstract class Parser<H> {
  protected state: State = "start";
  private pending: Buffer | null = null;
  private headerBytes = 0;
  protected headers: Header[] = [];
  private remaining = 0;
  private trailers: Header[] = [];

  // the status for a malformed message: 400 from a client, 502 from upstream
  protected abstract readonly bad: number;

  constructor(
    protected readonly handler: Handler<H>,
    protected readonly limits: Limits = DEFAULT_LIMITS,
  ) {}

  /** Feed bytes. Parsing stops after each complete message until resume(). */
  execute(data: Buffer): void {
    if (this.state === "error") return;
    this.pending = this.pending && this.pending.length ? Buffer.concat([this.pending, data]) : data;
    this.run();
  }

  /** Continue after a message (or after onHead for an upgrade response). */
  resume(): void {
    if (this.state !== "paused") return;
    this.state = "start";
    this.run();
  }

  get paused(): boolean {
    return this.state === "paused";
  }

  get idle(): boolean {
    return (this.state === "start" && this.headerBytes === 0 && !this.pending?.length) || this.state === "paused";
  }

  /** Bytes received but not yet parsed (after an upgrade, the tunnel's first bytes). */
  takePending(): Buffer {
    const p = this.pending ?? Buffer.alloc(0);
    this.pending = null;
    return p;
  }

  /** The peer closed its side. */
  eof(): void {
    if (this.state === "close") {
      this.state = "paused";
      this.handler.onEnd([]);
      return;
    }
    if (this.state === "start" && this.headerBytes === 0) return;
    if (this.state === "paused" || this.state === "error" || this.state === "upgraded") return;
    this.fail(new ParseError(this.bad, "connection closed in the middle of a message"));
  }

  protected abstract startLine(line: Buffer): void;
  protected abstract finishHead(): void;

  protected fail(err: ParseError) {
    this.state = "error";
    this.pending = null;
    this.handler.onError(err);
  }

  private run() {
    try {
      this.loop();
    } catch (e) {
      if (e instanceof ParseError) this.fail(e);
      else throw e;
    }
  }

  // Returns the next CRLF-terminated line without its CRLF, or null if
  // it hasn't all arrived. Bare LF is an error.
  private line(limit: number, what: string, tooLong: number): Buffer | null {
    const buf = this.pending!;
    const nl = buf.indexOf(0x0a);
    if (nl === -1) {
      if (buf.length > limit) throw new ParseError(this.bad === 400 ? tooLong : this.bad, `${what} too long`);
      return null;
    }
    if (nl > limit) throw new ParseError(this.bad === 400 ? tooLong : this.bad, `${what} too long`);
    if (nl === 0 || buf[nl - 1] !== 0x0d) throw new ParseError(this.bad, "line ends in a bare LF");
    const line = buf.subarray(0, nl - 1);
    this.pending = buf.subarray(nl + 1);
    return line;
  }

  private loop() {
    while (this.pending && this.pending.length > 0) {
      switch (this.state) {
        case "start": {
          const line = this.line(this.limits.maxStartLine, "start line", 414);
          if (!line) return;
          this.headerBytes += line.length + 2;
          if (line.length === 0) {
            // stray CRLFs between messages are allowed (RFC 9112 2.2)
            if (this.headerBytes > 64) throw new ParseError(this.bad, "too many empty lines");
            continue;
          }
          this.headers = [];
          this.startLine(line);
          this.state = "headers";
          break;
        }
        case "headers":
        case "trailers": {
          const left = this.limits.maxHeaderBytes - this.headerBytes;
          const line = this.line(Math.max(left, 0), this.state === "headers" ? "header section" : "trailer section", 431);
          if (!line) return;
          this.headerBytes += line.length + 2;
          if (this.headerBytes > this.limits.maxHeaderBytes) throw new ParseError(this.bad === 400 ? 431 : this.bad, "header section too long");
          if (line.length === 0) {
            if (this.state === "headers") {
              this.finishHead();
            } else {
              this.complete(this.trailers);
            }
            continue;
          }
          const into = this.state === "headers" ? this.headers : this.trailers;
          if (into.length >= this.limits.maxHeaders) throw new ParseError(this.bad === 400 ? 431 : this.bad, "too many header fields");
          const field = parseField(line, this.bad);
          if (into === this.trailers && FRAMING_FIELDS.has(field[0].toLowerCase())) {
            // a length in the trailers is what a smuggler would put there
            throw new ParseError(this.bad, `${field[0]} in trailers`);
          }
          into.push(field);
          break;
        }
        case "length": {
          const buf = this.pending;
          const n = Math.min(buf.length, this.remaining);
          this.remaining -= n;
          this.pending = buf.subarray(n);
          if (n > 0) this.handler.onData(buf.subarray(0, n));
          if (this.remaining === 0) this.complete([]);
          break;
        }
        case "chunk-size": {
          const line = this.line(4096, "chunk size line", 400);
          if (!line) return;
          const size = parseChunkSize(line, this.bad);
          if (size === 0) {
            this.trailers = [];
            this.headerBytes = 0;
            this.state = "trailers";
          } else {
            this.remaining = size;
            this.state = "chunk-data";
          }
          break;
        }
        case "chunk-data": {
          const buf = this.pending;
          if (buf.length === 0) return;
          const n = Math.min(buf.length, this.remaining);
          this.remaining -= n;
          this.pending = buf.subarray(n);
          this.handler.onData(buf.subarray(0, n));
          if (this.remaining === 0) this.state = "chunk-crlf";
          break;
        }
        case "chunk-crlf": {
          const buf = this.pending;
          if (buf.length < 2) {
            if (buf[0] !== 0x0d) throw new ParseError(this.bad, "chunk data longer than its size");
            return;
          }
          if (buf[0] !== 0x0d || buf[1] !== 0x0a) throw new ParseError(this.bad, "chunk data longer than its size");
          this.pending = buf.subarray(2);
          this.state = "chunk-size";
          break;
        }
        case "close": {
          const buf = this.pending;
          this.pending = null;
          this.handler.onData(buf);
          return;
        }
        case "paused":
        case "upgraded":
        case "error":
          return;
      }
    }
  }

  protected beginBody(framing: Framing) {
    switch (framing.kind) {
      case "none":
        this.complete([]);
        break;
      case "length":
        this.remaining = framing.length;
        if (this.remaining === 0) this.complete([]);
        else this.state = "length";
        break;
      case "chunked":
        this.state = "chunk-size";
        break;
      case "close":
        this.state = "close";
        break;
    }
  }

  protected complete(trailers: Header[]) {
    this.state = "paused";
    this.headerBytes = 0;
    this.handler.onEnd(trailers);
  }

  protected resetHead() {
    this.headerBytes = 0;
    this.state = "start";
  }

  protected upgraded() {
    this.state = "upgraded";
  }
}

function parseField(line: Buffer, bad: number): Header {
  const first = line[0];
  if (first === 0x20 || first === 0x09) throw new ParseError(bad, "obsolete line folding");
  const colon = line.indexOf(0x3a);
  if (colon <= 0) throw new ParseError(bad, "header field without a name");
  for (let i = 0; i < colon; i++) {
    if (!TCHAR[line[i]]) throw new ParseError(bad, "invalid character in header name");
  }
  let s = colon + 1;
  let e = line.length;
  while (s < e && (line[s] === 0x20 || line[s] === 0x09)) s++;
  while (e > s && (line[e - 1] === 0x20 || line[e - 1] === 0x09)) e--;
  for (let i = s; i < e; i++) {
    if (!FIELD_VCHAR[line[i]]) throw new ParseError(bad, "invalid character in header value");
  }
  return [line.toString("latin1", 0, colon), line.toString("latin1", s, e)];
}

function parseChunkSize(line: Buffer, bad: number): number {
  let i = 0;
  let size = 0;
  while (i < line.length && HEX[line[i]]) {
    const c = line[i];
    const d = c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x61 + 10;
    size = size * 16 + d;
    if (size > MAX_SAFE) throw new ParseError(bad, "chunk size too large");
    i++;
  }
  if (i === 0) throw new ParseError(bad, "invalid chunk size");
  if (i < line.length) checkChunkExt(line, i, bad);
  return size;
}

// chunk-ext = *( ";" ext-name [ "=" ( token / quoted-string ) ] )
//
// RFC 9112 also allows "bad whitespace" around ";" and "=", which senders
// must not produce. llhttp refuses it, and so does weir: a server that
// reads a chunk-size line differently from the proxy is the start of a
// smuggling attack.
function checkChunkExt(line: Buffer, i: number, bad: number) {
  const n = line.length;
  const token = () => {
    const s = i;
    while (i < n && TCHAR[line[i]]) i++;
    if (i === s) throw new ParseError(bad, "invalid chunk extension");
  };
  while (i < n) {
    if (line[i] !== 0x3b) throw new ParseError(bad, "invalid chunk extension");
    i++;
    token();
    if (i < n && line[i] === 0x3d) {
      i++;
      if (line[i] === 0x22) {
        i++;
        for (;;) {
          if (i >= n) throw new ParseError(bad, "unterminated quoted string in chunk extension");
          const c = line[i];
          if (c === 0x22) {
            i++;
            break;
          }
          if (c === 0x5c) {
            i++;
            if (i >= n || !FIELD_VCHAR[line[i]]) throw new ParseError(bad, "invalid escape in chunk extension");
          } else if (!FIELD_VCHAR[c]) {
            throw new ParseError(bad, "invalid character in chunk extension");
          }
          i++;
        }
      } else {
        token();
      }
    }
  }
}

// --- what the headers say about the message ---------------------------------

interface Summary {
  te: string[] | null;
  cl: string[];
  connection: Set<string>;
  hosts: number;
  upgrade: boolean;
  expect: string | null;
}

function summarize(headers: Header[], bad: number): Summary {
  const s: Summary = { te: null, cl: [], connection: new Set(), hosts: 0, upgrade: false, expect: null };
  for (const [name, value] of headers) {
    switch (name.length) {
      case 4:
        if (name.toLowerCase() === "host") s.hosts++;
        break;
      case 6:
        if (name.toLowerCase() === "expect") s.expect = value.toLowerCase();
        break;
      case 7:
        if (name.toLowerCase() === "upgrade") s.upgrade = true;
        break;
      case 10:
        if (name.toLowerCase() === "connection") {
          for (const t of splitList(value)) s.connection.add(t);
        }
        break;
      case 14:
        if (name.toLowerCase() === "content-length") s.cl.push(value);
        break;
      case 17:
        if (name.toLowerCase() === "transfer-encoding") {
          s.te ??= [];
          s.te.push(...splitList(value, bad));
        }
        break;
    }
  }
  return s;
}

function splitList(value: string, strict = 0): string[] {
  const out: string[] = [];
  for (const part of value.split(",")) {
    const t = part.trim().toLowerCase();
    if (!t) {
      if (strict) throw new ParseError(strict, "empty element in Transfer-Encoding");
      continue;
    }
    out.push(t);
  }
  return out;
}

function contentLength(values: string[], status: number): number {
  if (values.length > 1) throw new ParseError(status, "more than one Content-Length");
  const v = values[0];
  if (!/^[0-9]{1,16}$/.test(v)) throw new ParseError(status, "invalid Content-Length");
  const n = Number(v);
  if (n > MAX_SAFE) throw new ParseError(status, "Content-Length too large");
  return n;
}

// --- requests ---------------------------------------------------------------

export class RequestParser extends Parser<RequestHead> {
  protected readonly bad = 400;
  private method = "";
  private target = "";
  private minor: 0 | 1 = 1;

  protected startLine(line: Buffer) {
    const sp1 = line.indexOf(0x20);
    if (sp1 <= 0) throw new ParseError(400, "malformed request line");
    const sp2 = line.indexOf(0x20, sp1 + 1);
    if (sp2 === -1 || sp2 === sp1 + 1) throw new ParseError(400, "malformed request line");
    for (let i = 0; i < sp1; i++) if (!TCHAR[line[i]]) throw new ParseError(400, "invalid method");
    for (let i = sp1 + 1; i < sp2; i++) if (!TARGET_CHAR[line[i]]) throw new ParseError(400, "invalid request target");
    const version = line.toString("latin1", sp2 + 1);
    if (version === "HTTP/1.1") this.minor = 1;
    else if (version === "HTTP/1.0") this.minor = 0;
    else if (/^HTTP\/[0-9]\.[0-9]$/.test(version)) throw new ParseError(505, "HTTP version not supported");
    else throw new ParseError(400, "malformed request line");
    this.method = line.toString("latin1", 0, sp1);
    this.target = line.toString("latin1", sp1 + 1, sp2);
  }

  protected finishHead() {
    const s = summarize(this.headers, this.bad);
    if (this.minor === 1 && s.hosts !== 1) throw new ParseError(400, s.hosts ? "more than one Host" : "missing Host");
    if (s.hosts > 1) throw new ParseError(400, "more than one Host");
    let framing: Framing;
    if (s.te) {
      if (this.minor === 0) throw new ParseError(400, "Transfer-Encoding in an HTTP/1.0 request");
      if (s.cl.length) throw new ParseError(400, "both Content-Length and Transfer-Encoding");
      if (s.te.length !== 1 || s.te[0] !== "chunked") {
        if (s.te[s.te.length - 1] !== "chunked") throw new ParseError(400, "request body length is unknown");
        throw new ParseError(501, "unsupported transfer coding");
      }
      framing = { kind: "chunked" };
    } else if (s.cl.length) {
      const n = contentLength(s.cl, 400);
      framing = n === 0 ? { kind: "none" } : { kind: "length", length: n };
    } else {
      framing = { kind: "none" };
    }
    const keepAlive = this.minor === 1 ? !s.connection.has("close") : s.connection.has("keep-alive") && !s.connection.has("close");
    const head: RequestHead = {
      method: this.method,
      target: this.target,
      minor: this.minor,
      headers: this.headers,
      framing,
      keepAlive,
      upgrade: s.upgrade && s.connection.has("upgrade"),
      expectContinue: this.minor === 1 && s.expect === "100-continue",
    };
    this.handler.onHead(head);
    if (this.state === "error") return;
    this.beginBody(framing);
  }
}

// --- responses --------------------------------------------------------------

export class ResponseParser extends Parser<ResponseHead> {
  protected readonly bad = 502;
  private status = 0;
  private reason = "";
  private minor: 0 | 1 = 1;
  private requestMethod = "GET";

  /** Tell the parser which request the next response answers. */
  expect(method: string) {
    this.requestMethod = method;
  }

  protected startLine(line: Buffer) {
    // HTTP-version SP 3DIGIT SP reason-phrase (the reason may be empty, and
    // some servers drop the second space too)
    if (line.length < 12 || line[8] !== 0x20) throw new ParseError(502, "malformed status line");
    const version = line.toString("latin1", 0, 8);
    if (version === "HTTP/1.1") this.minor = 1;
    else if (version === "HTTP/1.0") this.minor = 0;
    else throw new ParseError(502, "unsupported HTTP version from upstream");
    const code = line.toString("latin1", 9, 12);
    if (!/^[1-9][0-9]{2}$/.test(code)) throw new ParseError(502, "malformed status code");
    if (line.length > 12) {
      if (line[12] !== 0x20) throw new ParseError(502, "malformed status line");
      for (let i = 13; i < line.length; i++) {
        if (!FIELD_VCHAR[line[i]]) throw new ParseError(502, "invalid character in reason phrase");
      }
    }
    this.status = Number(code);
    this.reason = line.length > 13 ? line.toString("latin1", 13) : "";
  }

  protected finishHead() {
    const s = summarize(this.headers, this.bad);
    const status = this.status;
    let framing: Framing;
    const interim = status < 200;
    if (interim || status === 204 || status === 304 || this.requestMethod === "HEAD") {
      // these never have a body, whatever the headers say; the lengths
      // must still be well-formed, so a broken upstream is noticed
      if (s.te && s.cl.length) throw new ParseError(502, "both Content-Length and Transfer-Encoding");
      if (s.cl.length) contentLength(s.cl, 502);
      framing = { kind: "none" };
    } else if (s.te) {
      if (s.cl.length) throw new ParseError(502, "both Content-Length and Transfer-Encoding");
      if (s.te[s.te.length - 1] === "chunked") {
        if (s.te.length !== 1) throw new ParseError(502, "unsupported transfer coding from upstream");
        framing = { kind: "chunked" };
      } else {
        framing = { kind: "close" };
      }
    } else if (s.cl.length) {
      framing = { kind: "length", length: contentLength(s.cl, 502) };
    } else {
      framing = { kind: "close" };
    }
    let keepAlive = this.minor === 1 ? !s.connection.has("close") : s.connection.has("keep-alive") && !s.connection.has("close");
    if (framing.kind === "close") keepAlive = false;
    const head: ResponseHead = { status, reason: this.reason, minor: this.minor, headers: this.headers, framing, keepAlive };
    this.handler.onHead(head);
    if (this.state === "error") return;
    if (status === 101) {
      this.upgraded();
      return;
    }
    if (interim) {
      this.resetHead();
      return;
    }
    this.beginBody(framing);
  }
}
