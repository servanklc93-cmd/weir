// The usual way to proxy in Node: node:http on both sides with a keep-alive
// agent (what http-proxy and most middleware do underneath).
import http from "node:http";

const [port, ...targets] = process.argv.slice(2).map(Number);
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
let i = 0;
http
  .createServer((req, res) => {
    const target = targets[i++ % targets.length];
    const up = http.request({ host: "127.0.0.1", port: target, method: req.method, path: req.url, headers: req.headers, agent }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(up);
  })
  .listen(port, "127.0.0.1", () => process.send?.("ready"));
