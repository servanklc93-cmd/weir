// Counters and latency histograms in Prometheus' text format.

import type { Backend } from "./backend.js";

const BUCKETS = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

class Histogram {
  counts = new Array(BUCKETS.length).fill(0);
  sum = 0;
  n = 0;
  observe(v: number) {
    this.sum += v;
    this.n++;
    for (let i = 0; i < BUCKETS.length; i++) if (v <= BUCKETS[i]) this.counts[i]++;
  }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

export class Metrics {
  private requests = new Map<string, number>();
  private latency = new Map<string, Histogram>();
  private failures = new Map<string, number>();
  private localReplies = new Map<number, number>();

  request(group: string, backend: string, status: number, seconds: number) {
    const k = `group="${esc(group)}",backend="${esc(backend)}",code="${status}"`;
    this.requests.set(k, (this.requests.get(k) ?? 0) + 1);
    const hk = `group="${esc(group)}"`;
    let h = this.latency.get(hk);
    if (!h) this.latency.set(hk, (h = new Histogram()));
    h.observe(seconds);
  }

  backendFailure(b: Backend) {
    this.failures.set(b.id, (this.failures.get(b.id) ?? 0) + 1);
  }

  local(status: number) {
    this.localReplies.set(status, (this.localReplies.get(status) ?? 0) + 1);
  }

  render(backends: Iterable<{ group: string; backend: Backend }>): string {
    const out: string[] = [];
    out.push("# HELP weir_requests_total Requests proxied, by group, backend and status.");
    out.push("# TYPE weir_requests_total counter");
    for (const [k, v] of this.requests) out.push(`weir_requests_total{${k}} ${v}`);
    out.push("# HELP weir_request_duration_seconds Time from request to the end of the response.");
    out.push("# TYPE weir_request_duration_seconds histogram");
    for (const [k, h] of this.latency) {
      BUCKETS.forEach((b, i) => out.push(`weir_request_duration_seconds_bucket{${k},le="${b}"} ${h.counts[i]}`));
      out.push(`weir_request_duration_seconds_bucket{${k},le="+Inf"} ${h.n}`);
      out.push(`weir_request_duration_seconds_sum{${k}} ${h.sum}`);
      out.push(`weir_request_duration_seconds_count{${k}} ${h.n}`);
    }
    out.push("# HELP weir_local_replies_total Errors answered by weir itself (bad requests, no route, rate limits).");
    out.push("# TYPE weir_local_replies_total counter");
    for (const [code, v] of this.localReplies) out.push(`weir_local_replies_total{code="${code}"} ${v}`);
    out.push("# HELP weir_backend_failures_total Failed attempts against a backend.");
    out.push("# TYPE weir_backend_failures_total counter");
    for (const [id, v] of this.failures) out.push(`weir_backend_failures_total{backend="${esc(id)}"} ${v}`);
    out.push("# HELP weir_backend_up Whether the backend is taking requests.");
    out.push("# TYPE weir_backend_up gauge");
    const rows = [...backends];
    for (const { group, backend: b } of rows) out.push(`weir_backend_up{group="${esc(group)}",backend="${esc(b.id)}"} ${b.available() ? 1 : 0}`);
    out.push("# HELP weir_backend_inflight Requests in progress on the backend.");
    out.push("# TYPE weir_backend_inflight gauge");
    for (const { group, backend: b } of rows) out.push(`weir_backend_inflight{group="${esc(group)}",backend="${esc(b.id)}"} ${b.inflight}`);
    return out.join("\n") + "\n";
  }
}
