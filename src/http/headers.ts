// Rewriting headers on the way through.

import type { Header } from "./parser.js";

// RFC 9110 7.6.1: these describe one connection and are not forwarded
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

// A client can name any header in Connection to have proxies drop it,
// which has been used to strip X-Forwarded-For or auth headers on the way
// to the backend. Framing and routing headers are never dropped that way.
const PROTECTED = new Set(["host", "content-length", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "forwarded", "authorization", "cookie"]);

export function connectionTokens(headers: Header[]): Set<string> {
  const out = new Set<string>();
  for (const [name, value] of headers) {
    if (name.length === 10 && name.toLowerCase() === "connection") {
      for (const part of value.split(",")) {
        const t = part.trim().toLowerCase();
        if (t) out.add(t);
      }
    }
  }
  return out;
}

/** Headers minus hop-by-hop ones, and minus whatever Connection names. */
export function endToEnd(headers: Header[], keep: (lower: string) => boolean = () => false): Header[] {
  const named = connectionTokens(headers);
  const out: Header[] = [];
  for (const h of headers) {
    const lower = h[0].toLowerCase();
    if (keep(lower)) {
      out.push(h);
      continue;
    }
    if (HOP_BY_HOP.has(lower)) continue;
    if (named.has(lower) && !PROTECTED.has(lower)) continue;
    out.push(h);
  }
  return out;
}

export function get(headers: Header[], name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [n, v] of headers) if (n.length === lower.length && n.toLowerCase() === lower) return v;
  return undefined;
}

export function without(headers: Header[], names: string[]): Header[] {
  const drop = new Set(names.map((n) => n.toLowerCase()));
  return headers.filter(([n]) => !drop.has(n.toLowerCase()));
}

export function cookie(headers: Header[], name: string): string | undefined {
  for (const [n, v] of headers) {
    if (n.toLowerCase() !== "cookie") continue;
    for (const part of v.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

export function serializeHead(startLine: string, headers: Header[]): Buffer {
  let s = startLine + "\r\n";
  for (const [n, v] of headers) s += n + ": " + v + "\r\n";
  s += "\r\n";
  return Buffer.from(s, "latin1");
}
