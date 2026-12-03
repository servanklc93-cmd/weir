// Node's own HTTP server (llhttp underneath) as a reference parser: send it
// raw bytes and record the requests it saw.

import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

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

export async function startReference() {
  const pending = new Map<number, { messages: Seen[]; error: boolean; done: () => void }>();
  const server = http.createServer({ keepAliveTimeout: 2000 }, (req, res) => {
    const rec = pending.get(req.socket.remotePort!);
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
    const rec = pending.get((socket as net.Socket).remotePort!);
    if (rec) rec.error = true;
    socket.destroy();
  });
  server.on("connection", (socket) => {
    socket.on("close", () => pending.get(socket.remotePort!)?.done());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  function parse(raw: Buffer): Promise<Outcome> {
    return new Promise((resolve) => {
      const client = net.connect(port, "127.0.0.1");
      client.on("error", () => {});
      client.resume();
      client.on("connect", () => {
        const key = client.localPort!;
        const rec = {
          messages: [] as Seen[],
          error: false,
          done: () => {
            pending.delete(key);
            client.destroy();
            resolve({ messages: rec.messages, error: rec.error });
          },
        };
        pending.set(key, rec);
        const timer = setTimeout(() => {
          pending.delete(key);
          client.destroy();
          resolve({ messages: rec.messages, error: true, hung: true });
        }, 250);
        const done = rec.done;
        rec.done = () => {
          clearTimeout(timer);
          done();
        };
        client.end(raw);
      });
    });
  }

  return { parse, close: () => new Promise<void>((r) => server.close(() => r())) };
}
