// A backend that answers fast, so the proxy is what's measured.
import http from "node:http";

const port = Number(process.argv[2]);
const size = Number(process.argv[3] ?? 13);
const body = Buffer.alloc(size, "x");
http
  .createServer({ keepAliveTimeout: 60_000 }, (req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": body.length });
      res.end(body);
    });
  })
  .listen(port, "127.0.0.1", () => process.send?.("ready"));
