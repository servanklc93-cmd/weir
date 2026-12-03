// Throughput and latency through weir, a node:http proxy, and no proxy at
// all, measured with ApacheBench (ab) using keep-alive.
//
//   npm run build && node bench/bench.mjs [requests] [concurrency]

import { execFileSync, fork, spawn } from "node:child_process";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const N = Number(process.argv[2] ?? 200_000);
const C = Number(process.argv[3] ?? 64);
const children = [];

function start(script, args) {
  return new Promise((resolve, reject) => {
    const c = fork(path.join(here, script), args, { stdio: "ignore" });
    children.push(c);
    c.on("message", (m) => m === "ready" && resolve(c));
    c.on("error", reject);
  });
}

function startWeir(port, backends) {
  return new Promise((resolve) => {
    const args = [path.join(here, "../dist/cli.js"), "-l", `127.0.0.1:${port}`, ...backends.flatMap((b) => ["-b", `127.0.0.1:${b}`])];
    const c = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    children.push(c);
    c.stderr.on("data", (d) => /listening/.test(d) && resolve(c));
  });
}

function ab(port, size) {
  // warm up, then measure
  execFileSync("ab", ["-k", "-q", "-c", String(C), "-n", "20000", `http://127.0.0.1:${port}/`], { stdio: "ignore" });
  const out = execFileSync("ab", ["-k", "-q", "-c", String(C), "-n", String(N), `http://127.0.0.1:${port}/`]).toString();
  const rps = Number(/Requests per second:\s+([\d.]+)/.exec(out)[1]);
  const pct = (p) => Number(new RegExp(`\\s${p}%\\s+(\\d+)`).exec(out)[1]);
  const failed = Number(/Failed requests:\s+(\d+)/.exec(out)[1]);
  const len = Number(/Document Length:\s+(\d+)/.exec(out)[1]);
  if (failed || len !== size) throw new Error(`bad run on ${port}: ${failed} failed, length ${len}`);
  return { rps, p50: pct(50), p99: pct(99) };
}

async function main() {
  const rows = [];
  for (const size of [13, 16 * 1024]) {
    const b1 = 19101, b2 = 19102;
    await start("backend.mjs", [String(b1), String(size)]);
    await start("backend.mjs", [String(b2), String(size)]);
    await startWeir(19200, [b1, b2]);
    await start("node-proxy.mjs", ["19300", String(b1), String(b2)]);
    const label = size < 1024 ? `${size} B` : `${size / 1024} KB`;
    rows.push([label, "no proxy (one backend)", ab(b1, size)]);
    rows.push([label, "weir, 2 backends", ab(19200, size)]);
    rows.push([label, "node:http proxy, 2 backends", ab(19300, size)]);
    for (const c of children.splice(0)) c.kill();
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log(`${N.toLocaleString("en")} requests, ${C} keep-alive connections, ab on the same machine\n`);
  console.log("| response | path | requests/s | p50 | p99 |");
  console.log("|---|---|---:|---:|---:|");
  for (const [size, name, r] of rows) console.log(`| ${size} | ${name} | ${Math.round(r.rps).toLocaleString("en")} | ${r.p50} ms | ${r.p99} ms |`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const c of children) c.kill();
  });
