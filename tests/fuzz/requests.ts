// Random HTTP requests, mostly valid, with the kinds of damage that have
// been used for request smuggling: odd Transfer-Encoding spellings,
// duplicated lengths, stray whitespace and line endings, chunk sizes with
// prefixes or extensions, folded lines, control bytes.

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

export function generator(seed: number) {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  const chance = (p: number) => r() < p;

  const eol = () => (chance(0.97) ? "\r\n" : pick(["\n", "\r", "\r\r\n", "\n\r"]));
  const methods = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
  const odd = ["G\x00T", "get", "GE T", "POST ", "PRI", "FOO", "M-SEARCH"];

  function body(): { headers: string[]; data: string } {
    const payload = "x".repeat(int(20)) + (chance(0.2) ? "\r\n0\r\n\r\n" : "");
    const kind = int(6);
    const te = () => {
      const name = chance(0.9) ? "Transfer-Encoding" : pick(["transfer-encoding", "TRANSFER-ENCODING", "Transfer-Encoding ", " Transfer-Encoding", "Transfer_Encoding", "Transfer-Encoding\t"]);
      const value = chance(0.8)
        ? "chunked"
        : pick(["Chunked", " chunked", "chunked ", "\tchunked", "xchunked", "chunked, identity", "identity, chunked", "chunk", "chunked,", ",chunked", "gzip, chunked", "\x0bchunked", "chunked\x00", '"chunked"']);
      return `${name}:${chance(0.9) ? " " : ""}${value}`;
    };
    const cl = (n: number) => {
      const name = chance(0.9) ? "Content-Length" : pick(["content-length", "Content-Length ", "Content-Length\t", "Content_Length"]);
      const value = chance(0.85) ? String(n) : pick([`+${n}`, `0${n}`, `${n} `, ` ${n}`, `${n}, ${n}`, `${n},${n + 1}`, `0x${n.toString(16)}`, `${n}.0`, `-${n}`, "", `${n}\x00`, "99999999999999999999"]);
      return `${name}:${chance(0.9) ? " " : ""}${value}`;
    };
    const chunked = () => {
      let out = "";
      for (let i = int(3); i >= 0; i--) {
        const part = "y".repeat(1 + int(10));
        let size = part.length.toString(16);
        if (chance(0.1)) size = pick([`0${size}`, size.toUpperCase(), `0x${size}`, ` ${size}`, `${size} `, `+${size}`, `-${size}`, "0".repeat(20) + size]);
        let ext = "";
        if (chance(0.15)) ext = pick([";a=b", "; a = b", ";a", ';a="b;c"', ";", ";=b", ";a=", "; a\x00", ';a="b', "\tfoo"]);
        let data = part;
        if (chance(0.05)) data += pick(["X", ""]) ;
        if (chance(0.05)) data = data.slice(1);
        out += size + ext + eol() + data + eol();
      }
      out += pick(["0", "0", "0", "00", "0;x=y"]) + eol();
      if (chance(0.2)) out += pick(["X-Trailer: 1", "Content-Length: 5", "Bad Trailer: 1"]) + eol();
      out += eol();
      return out;
    };
    switch (kind) {
      case 0:
        return { headers: [], data: "" };
      case 1:
      case 2: {
        const n = payload.length;
        const hs = [cl(n)];
        if (chance(0.1)) hs.push(cl(chance(0.5) ? n : n + 1));
        return { headers: hs, data: payload.slice(0, chance(0.9) ? n : int(n + 1)) };
      }
      case 3:
      case 4: {
        const hs = [te()];
        if (chance(0.1)) hs.push(te());
        return { headers: hs, data: chunked() };
      }
      default: {
        // both, in either order
        const hs = chance(0.5) ? [te(), cl(payload.length)] : [cl(payload.length), te()];
        return { headers: hs, data: chance(0.5) ? chunked() : payload };
      }
    }
  }

  function request(): string {
    const method = chance(0.97) ? pick(methods) : pick(odd);
    const target = chance(0.95) ? pick(["/", "/a", "/a/b?c=d", "/%20", "*", "/?q=1&r=2"]) : pick(["/a b", "/\x7f", "/\xff", "", "/a\tb", "http://example.com/"]);
    const version = chance(0.95) ? "HTTP/1.1" : pick(["HTTP/1.0", "HTTP/1.2", "HTTP/2.0", "http/1.1", "HTTP/1.1 ", "HTTP/11", "HTTP/1"]);
    const sp = () => (chance(0.98) ? " " : pick(["  ", "\t", ""]));
    let s = (chance(0.03) ? "\r\n" : "") + method + sp() + target + sp() + version + eol();
    const hs: string[] = [];
    if (chance(0.96)) hs.push(chance(0.95) ? "Host: example.com" : pick(["host: example.com", "Host:example.com", "Host : example.com", "Host: a\r\nHost: b"]));
    if (chance(0.3)) hs.push(pick(["Accept: */*", "User-Agent: fuzz/1.0", "X-Long: " + "z".repeat(int(200))]));
    if (chance(0.1)) hs.push(pick(["Connection: close", "Connection: keep-alive"]));
    const b = body();
    hs.push(...b.headers);
    if (chance(0.05)) hs.push(pick(["X-Fold: a", "X-Ctl: a\x01b", "X-Del: a\x7fb", "X-Obs: caf\xe9", "X-Empty:", ": novalue", "X-Nul: \x00", "X-Space: a b ", "X-Tab:\tv\t"]));
    if (chance(0.03)) hs.push(" folded: line");
    for (let i = hs.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [hs[i], hs[j]] = [hs[j], hs[i]];
    }
    for (const h of hs) s += h + eol();
    s += eol();
    s += b.data;
    return s;
  }

  return function next(): string {
    let s = request();
    for (let i = int(3); i > 0; i--) s += request();
    return s;
  };
}
