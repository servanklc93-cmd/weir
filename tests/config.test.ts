import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

const base = { listen: 8080, groups: { app: { backends: ["127.0.0.1:3000"] } } };

describe("config", () => {
  it("fills in defaults", () => {
    const c = parseConfig(base);
    expect(c.listen).toEqual({ host: "0.0.0.0", port: 8080 });
    expect(c.groups[0]).toMatchObject({ name: "app", algorithm: "round-robin", backends: [{ host: "127.0.0.1", port: 3000, weight: 1 }] });
    expect(c.routes).toEqual([{ group: "app" }]);
    expect(c.admin).toBeNull();
  });

  it("reads every backend form", () => {
    const c = parseConfig({ ...base, groups: { app: { backends: ["a.internal:80*3", "[::1]:8080", { host: "b", port: 81, weight: 0 }] } } });
    expect(c.groups[0].backends).toEqual([
      { host: "a.internal", port: 80, weight: 3 },
      { host: "::1", port: 8080, weight: 1 },
      { host: "b", port: 81, weight: 0 },
    ]);
  });

  it("reads the full set", () => {
    const c = parseConfig({
      listen: "127.0.0.1:80",
      admin: 9901,
      tls: { listen: 8443, cert: "c.pem", key: "k.pem" },
      groups: {
        api: { algorithm: "maglev", hash: "header:X-User", backends: ["10.0.0.1:80"], health: { path: "/up", interval: 1000 }, outlier: { failures: 2 }, retries: 0 },
        web: { backends: ["10.0.0.2:80"], outlier: false },
      },
      routes: [{ host: "api.example.com", path: "/v1", strip: true, group: "api" }, { group: "web" }],
      timeouts: { response: 5000 },
      rateLimit: { rate: 50, burst: 100 },
      trustForwarded: true,
      accessLog: true,
    });
    expect(c.admin).toEqual({ host: "127.0.0.1", port: 9901 });
    expect(c.tls).toMatchObject({ port: 8443, cert: "c.pem" });
    expect(c.groups[0]).toMatchObject({ algorithm: "maglev", hash: "header:X-User", health: { path: "/up", interval: 1000 }, outlier: { failures: 2 }, retries: 0 });
    expect(c.groups[1].outlier).toBe(false);
    expect(c.options.timeouts!.response).toBe(5000);
    expect(c.options.timeouts!.connect).toBe(3000);
    expect(c.options.rateLimit).toEqual({ rate: 50, burst: 100 });
  });

  it.each([
    [{ groups: base.groups }, "listen: is required"],
    [{ ...base, listen: 70000 }, "listen: should be at most 65535"],
    [{ ...base, lisen: 1 }, "lisen: unknown setting"],
    [{ ...base, groups: {} }, "groups: needs at least one group"],
    [{ ...base, groups: { app: { backends: [] } } }, "groups.app.backends: should be a non-empty list"],
    [{ ...base, groups: { app: { backends: ["nope"] } } }, 'groups.app.backends[0]: "nope" should look like host:port'],
    [{ ...base, groups: { app: { backends: ["a:1", "a:1"] } } }, "a:1 is listed twice"],
    [{ ...base, groups: { app: { backends: ["a:1"], algorithm: "random" } } }, 'groups.app.algorithm: "random" isn\'t one of'],
    [{ ...base, groups: { app: { backends: ["a:1"], hash: "header:bad name" } } }, "groups.app.hash"],
    [{ ...base, groups: { app: { backends: ["a:1"], health: { path: "no-slash" } } } }, "groups.app.health.path: should start with /"],
    [{ ...base, routes: [{ group: "nope" }] }, 'routes[0].group: there is no group "nope"'],
    [{ ...base, routes: [{ group: "app", path: "x" }] }, "routes[0].path: should start with /"],
    [{ listen: 1, groups: { a: { backends: ["x:1"] }, b: { backends: ["y:1"] } } }, "routes: are required"],
    [{ ...base, timeouts: { respons: 1 } }, "timeouts.respons: unknown setting"],
    [{ ...base, rateLimit: { rate: 0 } }, "rateLimit.rate: should be at least"],
  ])("explains what's wrong: %j", (input, message) => {
    expect(() => parseConfig(input)).toThrow(message);
  });
});
