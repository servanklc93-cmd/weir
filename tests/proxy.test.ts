import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { backend, proxyFor, raw, request, sleep, spec, splitResponses, type Handler, type TestBackend } from "./helpers.js";
import type { Proxy } from "../src/proxy.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function setup(names = ["a", "b"], opts: Parameters<typeof proxyFor>[2] = {}, algorithm: any = "round-robin") {
  const bs: TestBackend[] = [];
  for (const n of names) {
    const b = await backend(n);
    bs.push(b);
    cleanup.push(() => b.close());
  }
  const { proxy, port } = await proxyFor([{ name: "app", algorithm, backends: bs.map((b) => spec(b)) }], undefined, opts);
  cleanup.push(() => proxy.close(100));
  return { bs, proxy, port };
}

describe("proxying", () => {
  it("forwards a request and its answer", async () => {
    const { port } = await setup(["a"]);
    const r = await request(port, { path: "/hello?x=1", headers: { "X-Custom": "yes" } });
    expect(r.status).toBe(200);
    const seen = r.json();
    expect(seen.url).toBe("/hello?x=1");
    expect(seen.headers["x-custom"]).toBe("yes");
    expect(seen.headers["x-forwarded-for"]).toBe("127.0.0.1");
    expect(seen.headers["x-forwarded-host"]).toBe(`127.0.0.1:${port}`);
  });

  it("takes turns between backends", async () => {
    const { port } = await setup(["a", "b", "c"]);
    const seen = [];
    for (let i = 0; i < 6; i++) seen.push((await request(port)).json().backend);
    expect(seen).toEqual(["a", "b", "c", "a", "b", "c"]);
  });

  it("passes bodies both ways, by length and chunked, with trailers", async () => {
    const { port } = await setup(["a"]);
    const r1 = await request(port, { method: "POST", body: "hello", headers: { "content-length": "5" } });
    expect(r1.json().body).toBe("hello");
    const out = await raw(
      port,
      "POST /c HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nTrailer: X-Sum\r\nConnection: close\r\n\r\n" +
        "3\r\nabc\r\n4;ext=1\r\ndefg\r\n0\r\nX-Sum: 7\r\n\r\n",
    );
    const body = JSON.parse(out.slice(out.indexOf("\r\n\r\n") + 4).replace(/^[0-9a-f]+\r\n/, "").replace(/\r\n0\r\n\r\n$/, ""));
    expect(body.body).toBe("abcdefg");
    expect(body.trailers).toEqual({ "x-sum": "7" });
    expect(body.headers["transfer-encoding"]).toBe("chunked");
  });

  it("strips hop-by-hop headers, but not ones a client tries to remove that way", async () => {
    const { port } = await setup(["a"]);
    const r = await request(port, {
      headers: { Connection: "keep-alive, X-Secret, X-Forwarded-For, Authorization", "X-Secret": "1", Authorization: "Bearer t", "Keep-Alive": "timeout=5", "X-Forwarded-For": "6.6.6.6" },
    });
    const h = r.json().headers;
    expect(h["x-secret"]).toBeUndefined();
    expect(h["keep-alive"]).toBeUndefined();
    expect(h["authorization"]).toBe("Bearer t");
    // a client's own X-Forwarded-For is not trusted by default
    expect(h["x-forwarded-for"]).toBe("127.0.0.1");
  });

  it("appends to X-Forwarded-For when told to trust it", async () => {
    const { port } = await setup(["a"], { trustForwarded: true });
    const r = await request(port, { headers: { "X-Forwarded-For": "10.1.1.1" } });
    expect(r.json().headers["x-forwarded-for"]).toBe("10.1.1.1, 127.0.0.1");
  });

  it("answers pipelined requests in order on one connection", async () => {
    const { port } = await setup(["a", "b"]);
    const reqs = [1, 2, 3, 4, 5].map((i) => `GET /${i} HTTP/1.1\r\nHost: x\r\n${i === 5 ? "Connection: close\r\n" : ""}\r\n`).join("");
    const out = splitResponses(await raw(port, reqs));
    expect(out.map((r) => JSON.parse(r.body).url)).toEqual(["/1", "/2", "/3", "/4", "/5"]);
    expect(out[4].head).toMatch(/connection: close/i);
  });

  it("keeps the client connection open across requests", async () => {
    const { port } = await setup(["a"]);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ports = new Set<number>();
    for (let i = 0; i < 5; i++) {
      const r = await new Promise<number>((resolve) => {
        const req = http.get({ port, host: "127.0.0.1", agent }, (res) => {
          ports.add(req.socket!.localPort!);
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
        });
      });
      expect(r).toBe(200);
    }
    expect(ports.size).toBe(1);
    agent.destroy();
  });

  it("reuses upstream connections", async () => {
    const { port, proxy } = await setup(["a"]);
    let conns = 0;
    // count connections the backend sees
    const b = (await import("./helpers.js")).backend;
    const tb = await b("x");
    cleanup.push(() => tb.close());
    tb.server.on("connection", () => conns++);
    proxy.groups.get("app")!.backends[0];
    const { port: p2 } = await proxyFor([{ name: "x", backends: [spec(tb)] }]);
    for (let i = 0; i < 10; i++) await request(p2);
    expect(conns).toBe(1);
    void port;
  });

  it("re-frames a body that ends at close as chunked for HTTP/1.1 clients", async () => {
    const b = await backend("close", (_req, res) => {
      // no length: Node would chunk, so write a raw HTTP/1.0 style answer
      res.socket!.end("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nstreamed until close");
    });
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    const out = await raw(port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n", { wait: 300 });
    expect(out).toMatch(/transfer-encoding: chunked/i);
    expect(out).toContain("14\r\nstreamed until close\r\n0\r\n\r\n");
    expect(out).not.toMatch(/connection: close/i);
    // an HTTP/1.0 client gets it close-delimited instead
    const out10 = await raw(port, "GET / HTTP/1.0\r\n\r\n");
    expect(out10).not.toMatch(/transfer-encoding/i);
    expect(out10.endsWith("\r\n\r\nstreamed until close")).toBe(true);
  });

  it("handles responses without bodies", async () => {
    const b = await backend("nb", (req, res) => {
      if (req.url === "/204") res.writeHead(204).end();
      else if (req.url === "/304") res.writeHead(304, { etag: '"x"' }).end();
      else res.writeHead(200, { "content-length": "100" }).end(req.method === "HEAD" ? undefined : "x".repeat(100));
    });
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    const out = splitResponses(
      await raw(port, "HEAD / HTTP/1.1\r\nHost: x\r\n\r\nGET /204 HTTP/1.1\r\nHost: x\r\n\r\nGET /304 HTTP/1.1\r\nHost: x\r\n\r\nGET /end HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
      [0],
    );
    expect(out.map((r) => r.status)).toEqual([200, 204, 304, 200]);
    // HEAD keeps the length of the body it didn't send
    expect(out[0].head).toMatch(/content-length: 100/i);
  });

  it("supports Expect: 100-continue", async () => {
    const { port } = await setup(["a"]);
    const r = await new Promise<string>((resolve) => {
      const req = http.request({ port, host: "127.0.0.1", method: "PUT", headers: { Expect: "100-continue", "Content-Length": "4" } }, (res) => {
        let b = "";
        res.on("data", (d) => (b += d));
        res.on("end", () => resolve(b));
      });
      req.on("continue", () => req.end("data"));
    });
    expect(JSON.parse(r).body).toBe("data");
  });

  it("streams large bodies both ways", async () => {
    const big = Buffer.alloc(8 * 1024 * 1024, 7);
    const b = await backend("big", (req, res, body) => {
      res.writeHead(200, { "content-length": String(body.length * 2) });
      res.write(body);
      res.end(body);
    });
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    const r = await request(port, { method: "POST", body: big });
    expect(r.body.length).toBe(big.length * 2);
  });
});

describe("failures", () => {
  it("retries another backend when one refuses connections", async () => {
    const { port, bs, proxy } = await setup(["a", "b"]);
    await bs[0].close();
    for (let i = 0; i < 4; i++) {
      const r = await request(port);
      expect(r.status).toBe(200);
      expect(r.json().backend).toBe("b");
    }
    expect(proxy.groups.get("app")!.backends[0].failures).toBeGreaterThan(0);
  });

  it("answers 502 when nothing can be reached, 503 when nothing is available", async () => {
    const { port, bs, proxy } = await setup(["a"]);
    await bs[0].close();
    expect((await request(port)).status).toBe(502);
    proxy.groups.get("app")!.backends[0].healthy = false;
    expect((await request(port)).status).toBe(503);
  });

  it("answers 504 when a backend is too slow", async () => {
    const b = await backend("slow", (_q, res) => setTimeout(() => res.end("late"), 500));
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)], retries: 0 }], undefined, { timeouts: { response: 100 } as any });
    cleanup.push(() => proxy.close(100));
    expect((await request(port)).status).toBe(504);
  });

  it("retries a GET when a pooled connection was closed by the backend", async () => {
    // the backend drops idle connections quickly; weir's pool still holds them
    const b = await backend("short", undefined, { keepAliveTimeout: 50 });
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    for (let i = 0; i < 5; i++) {
      expect((await request(port)).status).toBe(200);
      await sleep(80);
    }
  });

  it("does not resend a POST that may have reached the backend", async () => {
    let n = 0;
    const die: Handler = (req, res) => {
      n++;
      req.socket.destroy();
      void res;
    };
    const b1 = await backend("dies1", die);
    const b2 = await backend("dies2", die);
    cleanup.push(() => b1.close(), () => b2.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b1), spec(b2)] }]);
    cleanup.push(() => proxy.close(100));
    expect((await request(port, { method: "POST", body: "x" })).status).toBe(502);
    expect(n).toBe(1);
    n = 0;
    // a GET is safe to send again, to the other backend
    expect((await request(port, { method: "GET" })).status).toBe(502);
    expect(n).toBe(2);
  });

  it("closes the client connection when a backend dies mid-response", async () => {
    const b = await backend("half", (_q, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("only some");
      setTimeout(() => res.socket!.destroy(), 20);
    });
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    const out = await raw(port, "GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    expect(out).toMatch(/^HTTP\/1.1 200/);
    expect(out.endsWith("only some")).toBe(true);
  });

  it("refuses a smuggling attempt before any backend sees it", async () => {
    const { port, bs } = await setup(["a"]);
    const out = await raw(
      port,
      "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 6\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n",
    );
    expect(out).toMatch(/^HTTP\/1.1 400/);
    expect(splitResponses(out)).toHaveLength(1);
    expect(bs[0].hits).toBe(0);
  });

  it("answers 400, 404, 405, 408, 414, 431, 505 itself", async () => {
    const { port } = await proxyFor2();
    const status = async (s: string) => Number((await raw(port, s)).slice(9, 12));
    expect(await status("GET / HTTP/1.1\r\n\r\n")).toBe(400);
    expect(await status("CONNECT x:443 HTTP/1.1\r\nHost: x:443\r\n\r\n")).toBe(405);
    expect(await status("GET * HTTP/1.1\r\nHost: x\r\n\r\n")).toBe(400);
    expect(await status("GET /" + "a".repeat(9000) + " HTTP/1.1\r\n")).toBe(414);
    expect(await status("GET / HTTP/1.1\r\nHost: x\r\nX: " + "a".repeat(40_000))).toBe(431);
    expect(await status("GET / HTTP/3.0\r\nHost: x\r\n\r\n")).toBe(505);
    expect(await status("GET / HTTP/1.1\r\nHost: nowhere.test\r\n\r\n")).toBe(404);
    expect(await status("GET / HTTP/1.1\r\nHost: x\r\n")).toBe(408);
  });
});

async function proxyFor2(): Promise<{ port: number; proxy: Proxy }> {
  const b = await backend("a");
  cleanup.push(() => b.close());
  const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }], [{ host: "x", group: "g" }, { host: "127.0.0.1", group: "g" }], {
    timeouts: { clientHeader: 200 } as any,
  });
  cleanup.push(() => proxy.close(100));
  return { proxy, port };
}

describe("upgrades", () => {
  it("tunnels a WebSocket-style upgrade", async () => {
    const b = await backend("ws");
    cleanup.push(() => b.close());
    b.server.on("upgrade", (req, socket: net.Socket, head) => {
      cleanup.push(() => void socket.destroy());
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n");
      if (head.length) socket.write(head);
      socket.on("data", (d) => socket.write(d.toString().toUpperCase()));
      void req;
    });
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    cleanup.push(() => proxy.close(100));
    const sock = net.connect(port, "127.0.0.1");
    let got = "";
    sock.on("data", (d) => (got += d));
    sock.write("GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nearly");
    await sleep(100);
    sock.write(" and later");
    await sleep(100);
    sock.destroy();
    expect(got).toMatch(/^HTTP\/1.1 101/);
    expect(got).toMatch(/upgrade: echo/i);
    expect(got.endsWith("EARLY AND LATER")).toBe(true);
  });
});

describe("routing", () => {
  it("routes by host and path, and can strip the prefix", async () => {
    const a = await backend("api");
    const w = await backend("web");
    const s = await backend("sub");
    cleanup.push(() => a.close(), () => w.close(), () => s.close());
    const { proxy, port } = await proxyFor(
      [
        { name: "api", backends: [spec(a)] },
        { name: "web", backends: [spec(w)] },
        { name: "sub", backends: [spec(s)] },
      ],
      [
        { host: "*.example.com", group: "sub" },
        { path: "/api", strip: true, group: "api" },
        { group: "web" },
      ],
    );
    cleanup.push(() => proxy.close(100));
    const r1 = (await request(port, { path: "/api/users?id=1" })).json();
    expect([r1.backend, r1.url]).toEqual(["api", "/users?id=1"]);
    expect((await request(port, { path: "/apiary" })).json().backend).toBe("web");
    expect((await request(port, { path: "/x", headers: { host: "a.example.com" } })).json().backend).toBe("sub");
    expect((await request(port, { path: "/x", headers: { host: "example.com" } })).json().backend).toBe("web");
    // absolute-form targets set the host
    const out = await raw(port, "GET http://b.example.com/p HTTP/1.1\r\nHost: ignored\r\nConnection: close\r\n\r\n");
    expect(JSON.parse(out.slice(out.indexOf("\r\n\r\n") + 4))).toMatchObject({ backend: "sub", url: "/p" });
  });

  it("sends a client to the same backend with maglev", async () => {
    const { port } = await setup(["a", "b", "c", "d"], {}, "maglev");
    const first = (await request(port)).json().backend;
    for (let i = 0; i < 10; i++) expect((await request(port)).json().backend).toBe(first);
  });
});

describe("shutdown", () => {
  it("lets running requests finish and refuses new ones", async () => {
    const b = await backend("slow", (_q, res) => setTimeout(() => res.end("done"), 200));
    cleanup.push(() => b.close());
    const { proxy, port } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
    const pending = request(port);
    await sleep(50);
    const closed = proxy.close(2000);
    const r = await pending;
    expect(r.body).toBe("done");
    expect(r.headers.connection).toBe("close");
    await closed;
    await expect(request(port)).rejects.toThrow();
  });
});
