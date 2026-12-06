type TimerExtension = { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number };
type Pending = { query: WebGLQuery; at: number; name: string };

export type GpuTimerSample = { at: number; name: string; ms: number };
export type GpuSectionStats = { name: string; count: number; mean: number; p95: number; max: number };
export type GpuTimerReport = {
  /** False when the driver lacks EXT_disjoint_timer_query_webgl2. */
  supported: boolean;
  inFlight: number;
  disjoint: number;
  count: number;
  lastCpuSubmitMs: number;
  cpu: { mean: number; max: number };
  /** Recent sections, costliest mean first. */
  sections: GpuSectionStats[];
};

const WINDOW_MS = 5_000;
const IN_FLIGHT_CAP = 64;
const SAMPLES_PER_NAME = 240;

/** GPU frame-section timings for a WebGL2 context: begin(name)/end() around each draw pass.
 * Sections are flat, never nested (a GL target runs one query at a time); results drain
 * without waiting, so a stalled GPU never blocks the frame. */
export class GpuTimer {
  private gl?: WebGL2RenderingContext;
  private extension?: TimerExtension;
  private open: Pending[] = [];
  private inFlight: Pending[] = [];
  private samples: GpuTimerSample[] = [];
  private cpu: { at: number; ms: number }[] = [];
  private lastCpuSubmitMs = 0;
  private disjoint = 0;
  private closed = false;

  constructor(context?: WebGLRenderingContext | WebGL2RenderingContext) {
    if (!context || !("createQuery" in context)) return;
    const extension = context.getExtension("EXT_disjoint_timer_query_webgl2") as TimerExtension | null;
    if (extension) {
      this.gl = context as WebGL2RenderingContext;
      this.extension = extension;
    }
  }

  begin(name: string) {
    const gl = this.gl, extension = this.extension;
    // A GL target runs one query at a time: sections are flat, never nested.
    if (!gl || !extension || this.closed || this.open.length) return false;
    if (gl.isContextLost()) {
      this.discard();
      return false;
    }
    if (gl.getParameter(extension.GPU_DISJOINT_EXT)) {
      this.discard();
      this.disjoint++;
      return false;
    }
    while (this.inFlight.length && gl.getQueryParameter(this.inFlight[0].query, gl.QUERY_RESULT_AVAILABLE)) {
      const held = this.inFlight.shift()!, ms = gl.getQueryParameter(held.query, gl.QUERY_RESULT) / 1e6;
      gl.deleteQuery(held.query);
      this.record({ at: held.at, name: held.name, ms });
    }
    if (this.inFlight.length >= IN_FLIGHT_CAP) return false;
    const query = gl.createQuery();
    if (!query) return false;
    const pending = { query, at: performance.now(), name };
    gl.beginQuery(extension.TIME_ELAPSED_EXT, query);
    this.open.push(pending);
    return true;
  }

  end() {
    const gl = this.gl, extension = this.extension, held = this.open.pop();
    if (!gl || !extension || !held) return;
    gl.endQuery(extension.TIME_ELAPSED_EXT);
    this.inFlight.push(held);
  }

  /** Renderer CPU submit time for the pass just finished (the GPU query measures execution). */
  cpuSample(ms: number) {
    const at = performance.now();
    this.lastCpuSubmitMs = ms;
    this.cpu.push({ at, ms });
    while (this.cpu.length && this.cpu[0].at < at - WINDOW_MS) this.cpu.shift();
  }

  snapshot(): GpuTimerReport {
    const gl = this.gl, extension = this.extension;
    // Freshen results non-blockingly so a report never lags a full frame behind.
    if (gl && extension && !this.closed)
      while (this.inFlight.length && gl.getQueryParameter(this.inFlight[0].query, gl.QUERY_RESULT_AVAILABLE)) {
        const held = this.inFlight.shift()!, ms = gl.getQueryParameter(held.query, gl.QUERY_RESULT) / 1e6;
        gl.deleteQuery(held.query);
        this.record({ at: held.at, name: held.name, ms });
      }
    const now = performance.now();
    const recent = this.samples.filter((s) => now - s.at <= WINDOW_MS);
    const byName = new Map<string, number[]>();
    for (const s of recent) {
      const list = byName.get(s.name);
      if (list) list.push(s.ms);
      else byName.set(s.name, [s.ms]);
    }
    const sections = [...byName]
      .map(([name, list]) => ({ name, count: list.length, mean: avg(list), p95: percentile(list, .95), max: Math.max(...list) }))
      .sort((a, b) => b.mean - a.mean);
    const cpuMs = this.cpu.map((c) => c.ms);
    return {
      supported: !!this.gl,
      inFlight: this.inFlight.length,
      disjoint: this.disjoint,
      count: recent.length,
      lastCpuSubmitMs: this.lastCpuSubmitMs,
      cpu: { mean: avg(cpuMs), max: cpuMs.length ? Math.max(...cpuMs) : 0 },
      sections,
    };
  }

  private record(sample: GpuTimerSample) {
    this.samples.push(sample);
    while (this.samples.length && this.samples[0].at < sample.at - WINDOW_MS * 2) this.samples.shift();
    let seen = 0;
    for (let i = 0; i < this.samples.length; i++)
      if (this.samples[i].name === sample.name && ++seen > SAMPLES_PER_NAME) this.samples.splice(i--, 1);
  }

  private discard() {
    const gl = this.gl;
    if (gl) for (const held of this.inFlight) gl.deleteQuery(held.query);
    this.inFlight.length = 0;
    this.open.length = 0;
  }

  close() {
    while (this.open.length) this.end();
    this.discard();
    this.closed = true;
  }
}

const avg = (list: number[]) => (list.length ? list.reduce((sum, n) => sum + n, 0) / list.length : 0);
const percentile = (list: number[], p: number) => {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};
