// The built command, run as a user would: a config file, edited while it runs.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { backend, request, sleep, type TestBackend } from "./helpers.js";

const root = path.resolve(import.meta.dirname, "..");
let dir: string;
let a: TestBackend;
let b: TestBackend;
let child: ChildProcess | null = null;

beforeAll(async () => {
  execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], { cwd: root });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "weir-"));
  a = await backend("a", (_q, res) => res.end("a"));
  b = await backend("b", (_q, res) => res.end("b"));
}, 60_000);

afterAll(async () => {
  child?.kill("SIGKILL");
  await a.close();
  await b.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: string[], needAdmin = false): Promise<{ child: ChildProcess; port: number; admin?: number; stderr: () => string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(root, "dist/cli.js"), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    child = c;
    let err = "";
    c.stderr!.on("data", (d) => {
      err += d;
      const m = /listening on \S+?:(\d+)\n/.exec(err);
      const adm = /admin on http:\/\/[^:]+:(\d+)/.exec(err);
      if (m && (adm || !needAdmin)) {
        resolve({ child: c, port: Number(m[1]), admin: adm ? Number(adm[1]) : undefined, stderr: () => err });
      }
    });
    c.on("exit", (code) => reject(new Error(`exited ${code}: ${err}`)));
  });
}

it("checks a config file", () => {
  const f = path.join(dir, "bad.json");
  fs.writeFileSync(f, JSON.stringify({ listen: 0, groups: { app: { backends: ["127.0.0.1:1"], algorithm: "lol" } } }));
  let out = "";
  try {
    execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "--check", f], { stdio: "pipe" });
  } catch (e) {
    out = String((e as { stderr: Buffer }).stderr);
  }
  expect(out).toContain('groups.app.algorithm: "lol"');
});

it("reloads a changed config without dropping the listener", async () => {
  const f = path.join(dir, "weir.json");
  const write = (backends: number[], extra = {}) =>
    fs.writeFileSync(f, JSON.stringify({ listen: { host: "127.0.0.1", port: 0 }, admin: 0, groups: { app: { backends: backends.map((p) => `127.0.0.1:${p}`) } }, ...extra }));
  write([a.port]);
  const w = await run([f], true);
  expect((await request(w.port)).body).toBe("a");

  write([b.port]);
  await sleep(600);
  expect((await request(w.port)).body).toBe("b");
  expect(w.stderr()).toContain("reloaded");

  // a broken edit leaves the running config alone
  fs.writeFileSync(f, "{ not json");
  await sleep(600);
  expect((await request(w.port)).body).toBe("b");
  expect(w.stderr()).toContain("kept the running config");

  const status = JSON.parse((await request(w.admin!, { path: "/status" })).body);
  expect(status.groups[0].backends[0].id).toBe(`127.0.0.1:${b.port}`);

  w.child.kill("SIGTERM");
  const code = await new Promise((r) => w.child.on("exit", r));
  expect(code).toBe(0);
}, 20_000);
