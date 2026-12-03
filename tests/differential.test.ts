// weir's request parser against llhttp (via Node's HTTP server) on random,
// often malformed input. The property that matters for smuggling: every
// message weir accepts, llhttp reads the same way (same method, target,
// headers and body, so the same boundaries). weir may refuse more.

import { METHODS } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { RequestParser, type RequestHead } from "../src/http/parser.js";
import { generator } from "./fuzz/requests.js";
import { startReference, type Seen } from "./fuzz/llhttp.js";

const CASES = Number(process.env.FUZZ_CASES ?? 3000);

let ref: Awaited<ReturnType<typeof startReference>>;
beforeAll(async () => {
  ref = await startReference();
});
afterAll(() => ref.close());

function weir(raw: Buffer) {
  const messages: Seen[] = [];
  let head: RequestHead | null = null;
  let body = "";
  let error = false;
  let ended = false;
  const p = new RequestParser({
    onHead: (h) => {
      head = h;
      body = "";
    },
    onData: (b) => (body += b.toString("latin1")),
    onEnd: (trailers) => {
      messages.push({ method: head!.method, target: head!.target, headers: head!.headers, body, trailers });
      ended = true;
    },
    onError: () => (error = true),
  });
  p.execute(raw);
  for (;;) {
    if (!ended) break;
    ended = false;
    // a server stops reading after a request that closes the connection
    if (!head!.keepAlive) return { messages, error, closed: true };
    p.resume();
  }
  if (!error) p.eof();
  return { messages, error, closed: false };
}

it(`agrees with llhttp on every message it accepts (${CASES} random inputs)`, async () => {
  const next = generator(20261203);
  const tally = { same: 0, bothRefused: 0, weirStricter: 0, llhttpStricter: 0, unknownMethod: 0 };
  const disagreements: string[] = [];
  const hung: string[] = [];
  for (let i = 0; i < CASES; i++) {
    const raw = Buffer.from(next(), "latin1");
    const ours = weir(raw);
    const theirs = await ref.parse(raw);
    if (theirs.hung) hung.push(JSON.stringify(raw.toString("latin1")));
    const n = Math.min(ours.messages.length, theirs.messages.length);
    for (let k = 0; k < n; k++) {
      if (JSON.stringify(ours.messages[k]) !== JSON.stringify(theirs.messages[k])) {
        disagreements.push(JSON.stringify(raw.toString("latin1")));
        break;
      }
    }
    if (ours.messages.length > theirs.messages.length && !METHODS.includes(ours.messages[theirs.messages.length].method)) {
      // llhttp only knows a fixed list of methods; any token is a valid
      // method in HTTP, and weir passes them on
      tally.unknownMethod++;
      continue;
    }
    if (ours.messages.length > theirs.messages.length) tally.llhttpStricter++;
    else if (ours.messages.length < theirs.messages.length) tally.weirStricter++;
    else if (ours.error || theirs.error) tally.bothRefused++;
    else tally.same++;
    if (ours.messages.length > theirs.messages.length) disagreements.push("llhttp refused: " + JSON.stringify(raw.toString("latin1")));
  }
  process.stderr.write(`differential: ${JSON.stringify(tally)} hung: ${hung.length}\n`);
  expect(disagreements.slice(0, 10)).toEqual([]);
  // the generator has to actually reach both sides
  expect(tally.same).toBeGreaterThan(CASES / 10);
  expect(tally.weirStricter + tally.bothRefused).toBeGreaterThan(CASES / 10);
}, 60_000 + CASES * 30);
