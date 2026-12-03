import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { backend, proxyFor, spec } from "./helpers.js";

it("terminates TLS and tells the backend", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "weir-tls-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const b = await backend("a");
  const { proxy } = await proxyFor([{ name: "g", backends: [spec(b)] }]);
  const port = await proxy.listenTls(0, "127.0.0.1", { cert: fs.readFileSync(cert), key: fs.readFileSync(key) });
  const body = await new Promise<string>((resolve, reject) => {
    https
      .get({ host: "127.0.0.1", port, path: "/secure", rejectUnauthorized: false }, (res) => {
        let s = "";
        res.on("data", (d) => (s += d));
        res.on("end", () => resolve(s));
      })
      .on("error", reject);
  });
  const seen = JSON.parse(body);
  expect(seen.url).toBe("/secure");
  expect(seen.headers["x-forwarded-proto"]).toBe("https");
  await proxy.close(100);
  await b.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
