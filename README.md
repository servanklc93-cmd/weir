# weir

[![tests](https://github.com/servanklc93-cmd/weir/actions/workflows/tests.yml/badge.svg)](https://github.com/servanklc93-cmd/weir/actions/workflows/tests.yml)

**A load balancer and reverse proxy for HTTP/1.1, written in TypeScript on raw
sockets, with a parser that doesn't let one request hide inside another.**

The request path doesn't touch `node:http`: weir reads HTTP off TCP sockets
with its own parser, picks a backend with one of six balancing algorithms,
keeps connections to backends alive and reuses them, and streams bodies both
ways without buffering them. No runtime dependencies, about 2,700 lines.

![demo: weir balances two backends, refuses a smuggling attempt, and keeps serving when one backend dies](docs/demo.gif)

```bash
npx github:servanklc93-cmd/weir -l 8080 -b 127.0.0.1:3001 -b 127.0.0.1:3002 --health /healthz
```

Or clone it, `npm install`, and run `node dist/cli.js`. Node 20 or newer.

## The parser, and why it's strict

A proxy and the server behind it each decide where a request ends. If
they decide differently, the leftover bytes become the start of a "second"
request that the proxy never checked. That's request smuggling, and it
usually comes from requests that can be read two ways:

```
POST / HTTP/1.1
Host: example.com
Content-Length: 6            <- the proxy reads a 6-byte body...
Transfer-Encoding: chunked   <- ...the server reads chunks: "0", end

0

GET /admin HTTP/1.1          <- to the server, this is a new request
```

weir refuses anything that has two readings, with a 400 and a closed
connection: both length headers at once, a repeated or comma-listed
Content-Length, `Transfer-Encoding: xchunked` or `chunked, identity`,
whitespace before a colon, folded header lines, bare LF or bare CR, a NUL
byte, chunk sizes with `0x` or a sign, whitespace inside chunk extensions,
lengths in the trailers. What it forwards it writes out fresh, with one
framing of its own, so the backend gets a message that can only be read one
way.

"Strict" is easy to claim, so it's tested against
[llhttp](https://github.com/nodejs/llhttp), the parser inside Node.js. A
generator makes random requests, mostly well-formed but often damaged in the
ways smuggling attacks use (odd Transfer-Encoding spellings, duplicated
lengths, stray whitespace and line endings, bad chunk sizes, control bytes),
often several pipelined on one connection. Each goes to weir's parser and to
a real Node HTTP server, byte by byte. The property: **every message weir
accepts, llhttp reads exactly the same way** (method, target, headers, body,
trailers, so the same boundaries). In 20,000 inputs:

| outcome | inputs |
|---|---:|
| both accept everything, with identical messages | 3,305 |
| both accept the same messages, then both refuse the same one | 15,803 |
| weir refuses a message llhttp accepts (weir is stricter) | 721 |
| the method isn't on llhttp's fixed list (HTTP allows any token; weir passes it on) | 171 |
| **weir accepts something llhttp refuses or reads differently** | **0** |

Writing this test is what found two places where weir was looser than llhttp
(whitespace around `;` and `=` in chunk extensions, and Content-Length in
the trailers); both are refused now. CI runs the full 20,000 on every push.

## Balancing

| algorithm | picks | good for |
|---|---|---|
| `round-robin` | the next backend in turn | identical backends, even requests |
| `weighted` | nginx's smooth weighted round robin: weights 5, 1, 1 give `a a b a c a a`, not `a a a a a b c` | backends of different sizes |
| `least-conn` | fewest requests in flight per unit of weight | requests of very different lengths |
| `p2c` | two at random, then the one with fewer in flight | large fleets; no herding onto a backend that just freed up |
| `peak-ewma` | `p2c` on latency × queue length, with a latency average that jumps up at once and decays slowly (as in Finagle and Linkerd) | backends that slow down: traffic moves away before they fail |
| `maglev` | Google's [Maglev](https://research.google/pubs/maglev-a-fast-and-reliable-software-network-load-balancer/) consistent hashing on the client IP, a header, a cookie or the path | sticky sessions, caches |

Maglev fills a 65,537-slot table by letting each backend claim slots in its
own pseudo-random order, taking turns. Each backend ends up within 1% of an
equal share, and when one goes away almost only its own keys move: the
tests remove one of ten backends and check that fewer than 3% of the other
keys change place.

## When backends fail

- **Retries.** A connection that can't be made is retried on another
  backend. A request that was sent and then lost is retried only if it's
  idempotent (GET, HEAD, PUT, DELETE, OPTIONS) and its body fit in the retry
  buffer (64 KB by default). A POST that may have reached the backend is
  never sent twice.
- **The keep-alive race.** A pooled connection can be closed by the backend
  just as weir sends on it. That isn't the backend failing, so it doesn't
  count against it, and the request goes again.
- **Active checks** (`health`): `GET <path>` every few seconds, using weir's
  own parser. Down after `fall` failures in a row, back after `rise`
  successes.
- **Outlier ejection** (on by default): five failed requests in a row eject a
  backend for 10 s, twice as long each time it happens again, up to 5
  minutes, and never more than half of a group at once.
- **Status codes.** 502 when the backend failed or sent something broken,
  503 when nothing is available, 504 when the answer took too long. A
  response that breaks off halfway closes the client connection, since it
  can't be finished honestly.

The chaos test runs 40 keep-alive clients for a few seconds against
backends that randomly drop connections, die halfway through a response,
answer slowly, close idle connections early, and get restarted every 150 ms.
Errors are allowed. Two things are not: a 200 whose body belongs to another
request (every response is checked against the request it answers), and an
in-flight counter that doesn't return to zero. A typical run:

| answered 200, checked against its request | 502 | 504 | connection cut mid-response | wrong response | leaked counters |
|---:|---:|---:|---:|---:|---:|
| 33,197 | 628 | 684 | 710 | **0** | **0** |

To check that the test can fail, it was run against a version of weir
that returns timed-out connections to the pool instead of closing them.
Clients started getting each other's responses and the test caught it.

## How it works

```
 client ──TCP/TLS──▶ ClientConn ── RequestParser (strict, incremental)
                        │              │ head, body chunks, trailers
                        │              ▼
                        │          Router: host + path prefix ──▶ Group
                        │                                          │ balancer.pick()
                        │          Exchange ◀──────────────────────┘
                        │           │  rewrites headers (hop-by-hop, X-Forwarded-*)
                        │           │  re-frames the body: length, or chunked
                        │           │  retries, timeouts, 101 → raw tunnel
                        │           ▼
                        │          Pool ── idle keep-alive connections per backend
                        │           │
                        ◀───────────┴──── ResponseParser ◀──TCP── backend
                                          (1xx, HEAD, 204/304, close-delimited)

 health.ts: active checks + outlier ejection       ratelimit.ts: GCRA per client
 metrics.ts + admin.ts: /metrics, /status          config.ts: JSON, reloaded live
```

Some details:

- Bodies stream in both directions with backpressure: when one side can't
  take more, weir stops reading from the other.
- A response that ends when the backend closes the connection is re-framed
  as chunked for HTTP/1.1 clients, so their connection stays open. An
  HTTP/1.0 client gets it close-delimited instead.
- Pipelined requests are answered one at a time, in order; weir stops
  reading from a client while its request is in flight.
- `Connection: X-Forwarded-For` (or `Authorization`, `Cookie`, `Host`,
  `Content-Length`) won't make weir drop that header, a trick that has been
  used to strip headers on the way to a backend. Clients' own
  `X-Forwarded-For` is replaced unless `trustForwarded` is set.
- Rate limiting uses GCRA: one timestamp per client, no timers.

## Configuration

```json
{
  "listen": 8080,
  "admin": "127.0.0.1:9901",
  "tls": { "listen": 8443, "cert": "cert.pem", "key": "key.pem" },
  "groups": {
    "api": {
      "algorithm": "peak-ewma",
      "backends": ["10.0.0.1:8080", "10.0.0.2:8080*2"],
      "health": { "path": "/healthz", "interval": 5000, "rise": 2, "fall": 3 },
      "retries": 2
    },
    "sessions": {
      "algorithm": "maglev",
      "hash": "cookie:session",
      "backends": ["10.0.1.1:3000", "10.0.1.2:3000", "10.0.1.3:3000"]
    }
  },
  "routes": [
    { "path": "/api", "strip": true, "group": "api" },
    { "host": "*.example.com", "group": "sessions" }
  ],
  "timeouts": { "connect": 3000, "response": 30000 },
  "rateLimit": { "rate": 100, "burst": 200 },
  "accessLog": true
}
```

`weir config.json` runs it. Edit the file (or send `SIGHUP`) and groups and
routes are swapped in without dropping a connection; backends that stay keep
their health and counters, removed ones finish what they're doing. A broken
edit is reported and the running config is kept. `weir --check config.json`
validates a file and points at the problem
(`groups.api.backends[1]: "10.0.0.2" should look like host:port`).
`SIGTERM` stops accepting, lets requests in flight finish, then exits.

With `admin`, `/metrics` serves Prometheus metrics (requests by status and
backend, a latency histogram, backend up/in-flight/failures) and `/status`
serves the same as JSON.

## Speed

On an Apple M3, ApacheBench with keep-alive, 64 connections, all on one
machine (`npm run build && node bench/bench.mjs`):

| response | path | requests/s | p50 | p99 |
|---|---|---:|---:|---:|
| 13 B | no proxy (one backend) | 124,423 | 1 ms | 1 ms |
| 13 B | **weir**, 2 backends | **58,391** | 1 ms | 2 ms |
| 13 B | node:http proxy, 2 backends | 38,369 | 2 ms | 2 ms |
| 16 KB | no proxy (one backend) | 108,402 | 1 ms | 1 ms |
| 16 KB | **weir**, 2 backends | **47,799** | 1 ms | 3 ms |
| 16 KB | node:http proxy, 2 backends | 34,720 | 2 ms | 3 ms |

weir handles about 1.5 times what the node:http proxy does. Any proxy
roughly halves what one fast backend can do on its own here, since every
request crosses two connections instead of one.

"node:http proxy" is the usual way to proxy in Node, `node:http` on both
sides with a keep-alive agent, which is what http-proxy and most middleware
do underneath. weir is one process on one core; run one per core behind
the kernel's load balancing if one isn't enough.

## Not there

- HTTP/2 and HTTP/3, on either side
- TLS to backends, and more than one certificate (SNI)
- caching, compression, header rewriting rules
- transfer codings other than chunked (refused with 501)
- `CONNECT` (it's a reverse proxy, not a forward one)

## Development

```bash
npm install
npm test                                     # ~90 tests, about 10 s
FUZZ_CASES=100000 npx vitest run tests/differential.test.ts
npm run build && node bench/bench.mjs
```

## License

MIT
