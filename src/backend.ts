// One upstream server and what the balancers know about it.

export interface BackendSpec {
  host: string;
  port: number;
  weight?: number;
}

const DECAY_NS = 10e9; // peak EWMA forgets over ~10 s, as in Finagle

export class Backend {
  readonly id: string;
  readonly host: string;
  readonly port: number;
  weight: number;

  /** set by active health checks */
  healthy = true;
  /** set by passive outlier detection: ejected until this time (ms) */
  ejectedUntil = 0;
  ejections = 0;
  /** being removed by a config reload: finish what's running, take nothing new */
  draining = false;

  inflight = 0;
  requests = 0;
  failures = 0;
  consecutiveFailures = 0;

  // peak EWMA of response latency, in nanoseconds
  private cost = 0;
  private stamp = process.hrtime.bigint();

  constructor(spec: BackendSpec) {
    this.host = spec.host;
    this.port = spec.port;
    this.weight = spec.weight ?? 1;
    this.id = `${spec.host}:${spec.port}`;
  }

  available(now = Date.now()): boolean {
    return this.healthy && !this.draining && now >= this.ejectedUntil && this.weight > 0;
  }

  /** Record a response time. A slower sample replaces the average at once
   * (the "peak"), a faster one only pulls it down gradually. */
  observe(latencyNs: number) {
    const now = process.hrtime.bigint();
    const elapsed = Number(now - this.stamp);
    this.stamp = now;
    if (latencyNs > this.cost) {
      this.cost = latencyNs;
    } else {
      const w = Math.exp(-elapsed / DECAY_NS);
      this.cost = this.cost * w + latencyNs * (1 - w);
    }
  }

  /** Expected wait for a new request: latency times the queue it joins. */
  load(): number {
    const now = process.hrtime.bigint();
    const elapsed = Number(now - this.stamp);
    // with no recent samples the old peak fades, so a backend that was
    // slow once gets tried again
    const cost = this.cost * Math.exp(-elapsed / DECAY_NS);
    return (cost + 1) * (this.inflight + 1);
  }
}
