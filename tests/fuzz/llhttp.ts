// Node's own HTTP server (llhttp underneath) as a reference parser: hand it
// raw bytes and record the requests it saw. Connections are in-memory
// streams, so a long run doesn't use up the machine's ports.

import http from "node:http";
import { Duplex } from "node:stream";

export interface Seen {
  method: string;
  target: string;
  headers: [string, string][];
  body: string;
  trailers: [string, string][];
}

export interface Outcome {
  messages: Seen[];
  error: boolean;
  hung?: boolean;
}

function pairs(raw: string[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < raw.length; i += 2) out.push([raw[i], raw[i + 1]]);
  return out;
}

interface Record {
  messages: Seen[];
  error: boolean;
}

export async function startReference() {
  const records = new WeakMap<object, Record>();
  const server = http.createServer((req, res) => {
    const rec = records.get(req.socket);
    let body = "";
    req.setEncoding("latin1");
    req.on("data", (d: string) => (body += d));
    req.on("end", () => {
      rec?.messages.push({
        method: req.method!,
        target: req.url!,
        headers: pairs(req.rawHeaders),
        body,
        trailers: pairs(req.rawTrailers),
      });
      res.end();
    });
    req.on("error", () => {
      if (rec) rec.error = true;
    });
  });
  server.on("clientError", (_err, socket) => {
    const rec = records.get(socket);
    if (rec) rec.error = true;
    socket.destroy();
  });

  function parse(raw: Buffer): Promise<Outcome> {
    return new Promise((resolve) => {
      const rec: Record = { messages: [], error: false };
      let settled = false;
      const conn = new Duplex({
        read() {},
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      const finish = (hung = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        conn.destroy();
        resolve({ messages: rec.messages, error: rec.error || hung, hung });
      };
      const timer = setTimeout(() => finish(true), 250);
      // the server is done with the connection once it closes it; give
      // requests that already arrived a moment to deliver their 'end'
      const later = () => setTimeout(() => finish(), 2);
      conn.on("finish", later);
      conn.on("close", later);
      conn.on("error", later);
      records.set(conn, rec);
      server.emit("connection", conn);
      // drip the bytes in, so a request that completes gets its 'end'
      // before an error further on tears the connection down
      let at = 0;
      const drip = () => {
        if (settled) return;
        if (at >= raw.length) {
          conn.push(null);
          return;
        }
        conn.push(raw.subarray(at, at + 1));
        at += 1;
        setImmediate(drip);
      };
      drip();
    });
  }

  return { parse, close: async () => void server.close() };
}
