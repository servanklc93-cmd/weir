import { describe, expect, it } from "vitest";
import { Header, ParseError, RequestHead, RequestParser, ResponseHead, ResponseParser } from "../src/http/parser.js";

interface Msg<H> {
  head: H;
  body: string;
  trailers: Header[];
}

function parseRequests(raw: string | Buffer, split = 0) {
  const out: Msg<RequestHead>[] = [];
  let cur: Msg<RequestHead> | null = null;
  let error: ParseError | null = null;
  const p = new RequestParser({
    onHead: (head) => (cur = { head, body: "", trailers: [] }),
    onData: (b) => (cur!.body += b.toString("latin1")),
    onEnd: (t) => {
      cur!.trailers = t;
      out.push(cur!);
      queueResume = true;
    },
    onError: (e) => (error = e),
  });
  let queueResume = false;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "latin1");
  const pieces = split ? chunks(buf, split) : [buf];
  for (const piece of pieces) {
    p.execute(piece);
    while (queueResume) {
      queueResume = false;
      p.resume();
    }
  }
  return { out, error: error as ParseError | null };
}

function chunks(b: Buffer, n: number): Buffer[] {
  const out = [];
  for (let i = 0; i < b.length; i += n) out.push(b.subarray(i, i + n));
  return out;
}

const ok = (raw: string) => {
  const r = parseRequests(raw);
  expect(r.error).toBeNull();
  return r.out;
};
const bad = (raw: string, status = 400) => {
  const r = parseRequests(raw);
  expect(r.error, JSON.stringify(raw)).not.toBeNull();
  expect(r.error!.status).toBe(status);
  return r.error!;
};

describe("requests", () => {
  it("parses a simple GET", () => {
    const [m] = ok("GET /a?b=c HTTP/1.1\r\nHost: x\r\nAccept: */*\r\n\r\n");
    expect(m.head.method).toBe("GET");
    expect(m.head.target).toBe("/a?b=c");
    expect(m.head.headers).toEqual([
      ["Host", "x"],
      ["Accept", "*/*"],
    ]);
    expect(m.head.keepAlive).toBe(true);
  });

  it("handles a body with Content-Length, in any split", () => {
    const raw = "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 11\r\n\r\nhello world";
    for (const n of [1, 2, 3, 7, 100]) {
      const r = parseRequests(raw, n);
      expect(r.error).toBeNull();
      expect(r.out[0].body).toBe("hello world");
    }
  });

  it("decodes chunked bodies with extensions and trailers", () => {
    const raw =
      "POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n" +
      "5;a=b;c=\"d;e\"\r\nhello\r\n6;x\r\n world\r\n0\r\nX-Sum: 1\r\n\r\n";
    for (const n of [0, 1, 4]) {
      const r = parseRequests(raw, n);
      expect(r.error).toBeNull();
      expect(r.out[0].body).toBe("hello world");
      expect(r.out[0].trailers).toEqual([["X-Sum", "1"]]);
    }
  });

  it("keeps pipelined requests apart", () => {
    const out = ok(
      "GET /1 HTTP/1.1\r\nHost: x\r\n\r\n" +
        "POST /2 HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc" +
        "GET /3 HTTP/1.1\r\nHost: x\r\n\r\n",
    );
    expect(out.map((m) => m.head.target)).toEqual(["/1", "/2", "/3"]);
    expect(out[1].body).toBe("abc");
  });

  it("works out keep-alive", () => {
    expect(ok("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")[0].head.keepAlive).toBe(false);
    expect(ok("GET / HTTP/1.0\r\n\r\n")[0].head.keepAlive).toBe(false);
    expect(ok("GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n")[0].head.keepAlive).toBe(true);
    expect(ok("GET / HTTP/1.1\r\nHost: x\r\nConnection: foo, Close\r\n\r\n")[0].head.keepAlive).toBe(false);
  });

  it("recognises upgrades and 100-continue", () => {
    const [m] = ok("GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    expect(m.head.upgrade).toBe(true);
    expect(ok("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n")[0].head.upgrade).toBe(false);
    const [c] = ok("PUT / HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 1\r\n\r\nx");
    expect(c.head.expectContinue).toBe(true);
  });

  it("allows empty lines before a request", () => {
    expect(ok("\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\n\r\n")).toHaveLength(1);
  });

  it("keeps header bytes as they were sent", () => {
    const [m] = ok("GET / HTTP/1.1\r\nHost: x\r\nX-Name: caf\xe9 \t\r\n\r\n");
    expect(m.head.headers[1]).toEqual(["X-Name", "caf\xe9"]);
  });
});

describe("requests that could be read two ways are refused", () => {
  it("Content-Length with Transfer-Encoding (CL.TE / TE.CL)", () => {
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n0\r\n\r\n");
  });

  it("disguised Transfer-Encoding (TE.TE)", () => {
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding : chunked\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: xchunked\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked, identity\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding:\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked,\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip, chunked\r\n\r\n", 501);
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: chunked\r\n\r\n", 501);
    bad("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding:\x0bchunked\r\n\r\n");
    bad("POST / HTTP/1.1\r\nHost: x\r\nX: y\r\n Transfer-Encoding: chunked\r\n\r\n");
    bad("POST / HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n");
  });

  it("ambiguous Content-Length", () => {
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\na");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1, 1\r\n\r\na");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: +1\r\n\r\na");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 0x1\r\n\r\na");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1 2\r\n\r\na");
    bad("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 99999999999999999\r\n\r\n");
  });

  it("bad line endings and folding", () => {
    bad("GET / HTTP/1.1\nHost: x\n\n");
    bad("GET / HTTP/1.1\r\nHost: x\nX: y\r\n\r\n");
    bad("GET / HTTP/1.1\r\nHost: x\r\nX: a\rb\r\n\r\n");
    bad("GET / HTTP/1.1\r\nHost: x\r\nX: a\r\n b\r\n\r\n");
    bad("GET / HTTP/1.1\r\nHost: x\r\nX: a\0b\r\n\r\n");
  });

  it("bad chunks", () => {
    const pre = "POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n";
    bad(pre + "-1\r\n");
    bad(pre + "0x5\r\nhello\r\n0\r\n\r\n");
    bad(pre + " 5\r\nhello\r\n0\r\n\r\n");
    bad(pre + "5\r\nhelloXX\r\n0\r\n\r\n");
    bad(pre + "5\nhello\r\n0\r\n\r\n");
    bad(pre + "fffffffffffffffffff\r\n");
    bad(pre + "5;\r\nhello\r\n0\r\n\r\n");
    bad(pre + "5;a=\"x\r\n");
    bad(pre + "5 a\r\n");
    bad(pre + "5 ;a\r\nhello\r\n0\r\n\r\n");
    bad(pre + "5;a = b\r\nhello\r\n0\r\n\r\n");
    bad(pre + "5\r\nhello\r\n0\r\nContent-Length: 10\r\n\r\n");
    bad(pre + "5\r\nhello\r\n0\r\nTransfer-Encoding: chunked\r\n\r\n");
  });

  it("malformed request lines", () => {
    bad("GET  / HTTP/1.1\r\nHost: x\r\n\r\n");
    bad("GET / HTTP/1.1 \r\nHost: x\r\n\r\n");
    bad("GET /a b HTTP/1.1\r\nHost: x\r\n\r\n");
    bad("G(T / HTTP/1.1\r\nHost: x\r\n\r\n");
    bad("GET / HTTP/2.0\r\nHost: x\r\n\r\n", 505);
    bad("GET / http/1.1\r\nHost: x\r\n\r\n");
    bad("GET /\xff HTTP/1.1\r\nHost: x\r\n\r\n");
  });

  it("Host rules", () => {
    bad("GET / HTTP/1.1\r\n\r\n");
    bad("GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n");
    ok("GET / HTTP/1.0\r\n\r\n");
  });

  it("limits", () => {
    bad("GET /" + "a".repeat(9000) + " HTTP/1.1\r\nHost: x\r\n\r\n", 414);
    bad("GET / HTTP/1.1\r\nHost: x\r\nX: " + "a".repeat(40000) + "\r\n\r\n", 431);
    let many = "GET / HTTP/1.1\r\nHost: x\r\n";
    for (let i = 0; i < 150; i++) many += `X-${i}: y\r\n`;
    bad(many + "\r\n", 431);
    // the limit holds even when the header never finishes
    const r = parseRequests("GET / HTTP/1.1\r\nHost: x\r\nX: " + "a".repeat(40000));
    expect(r.error?.status).toBe(431);
  });

  it("stops at the first error and ignores the rest", () => {
    const r = parseRequests("GET / HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(r.out).toHaveLength(1);
    expect(r.error).not.toBeNull();
  });
});

describe("responses", () => {
  function parseResponses(raw: string, methods: string[], end = false) {
    const out: Msg<ResponseHead>[] = [];
    const interim: number[] = [];
    let cur: Msg<ResponseHead> | null = null;
    let error: ParseError | null = null;
    let done = false;
    const p = new ResponseParser({
      onHead: (head) => {
        if (head.status < 200) interim.push(head.status);
        else cur = { head, body: "", trailers: [] };
      },
      onData: (b) => (cur!.body += b.toString("latin1")),
      onEnd: (t) => {
        cur!.trailers = t;
        out.push(cur!);
        done = true;
      },
      onError: (e) => (error = e),
    });
    let i = 0;
    p.expect(methods[i++]);
    p.execute(Buffer.from(raw, "latin1"));
    while (done && i < methods.length) {
      done = false;
      p.expect(methods[i++]);
      p.resume();
    }
    if (end) p.eof();
    return { out, interim, error: error as ParseError | null, parser: p };
  }

  it("knows which responses have no body", () => {
    const r = parseResponses(
      "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n" +
        "HTTP/1.1 204 No Content\r\n\r\n" +
        "HTTP/1.1 304 Not Modified\r\nContent-Length: 50\r\n\r\n" +
        "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc",
      ["HEAD", "GET", "GET", "GET"],
    );
    expect(r.error).toBeNull();
    expect(r.out.map((m) => [m.head.status, m.body])).toEqual([
      [200, ""],
      [204, ""],
      [304, ""],
      [200, "abc"],
    ]);
  });

  it("passes over 100 Continue and 103 Early Hints", () => {
    const r = parseResponses(
      "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi",
      ["POST"],
    );
    expect(r.interim).toEqual([100, 103]);
    expect(r.out[0].body).toBe("hi");
  });

  it("reads until close when there is no length", () => {
    const r = parseResponses("HTTP/1.0 200 OK\r\n\r\nsome body", ["GET"], true);
    expect(r.out[0].body).toBe("some body");
    expect(r.out[0].head.keepAlive).toBe(false);
  });

  it("stops at 101 and leaves the rest for the tunnel", () => {
    const r = parseResponses("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n\x81\x02hi", ["GET"]);
    expect(r.interim).toEqual([101]);
    expect(r.parser.takePending().toString("latin1")).toBe("\x81\x02hi");
  });

  it("accepts a missing reason phrase", () => {
    expect(parseResponses("HTTP/1.1 200\r\nContent-Length: 0\r\n\r\n", ["GET"]).out[0].head.reason).toBe("");
    expect(parseResponses("HTTP/1.1 200 \r\nContent-Length: 0\r\n\r\n", ["GET"]).out[0].head.reason).toBe("");
  });

  it("refuses responses that could be read two ways", () => {
    for (const raw of [
      "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
      "HTTP/1.1 200 OK\nContent-Length: 1\r\n\r\n",
      "HTTP/1.1 2000 OK\r\n\r\n",
      "HTTP/2 200 OK\r\n\r\n",
    ]) {
      expect(parseResponses(raw, ["GET"]).error?.status, raw).toBe(502);
    }
  });

  it("reports a response cut short", () => {
    const r = parseResponses("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", ["GET"], true);
    expect(r.error).not.toBeNull();
  });
});
