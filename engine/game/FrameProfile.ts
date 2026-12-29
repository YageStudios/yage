/**
 * Where a scene's frames go, kept cheaply enough to leave on: every step and draw system's time
 * (its runAll wrapped), each frame's own time and the interval between frames, long tasks the
 * browser reports (GC, layout, work outside the systems), the worst frames with what each system
 * spent in them, and a timeline of windows, so a slowdown over a long session shows when it began
 * and which systems grew with it.
 *
 *   const profile = profileFrames(world, { gauges: () => ({ entities: n }) });
 *   ticker: profile.begin(); model.run(dt); profile.end({ tick });
 *   profile.report() -> FrameReport (plain data, JSON-safe)
 *
 * Import as `yage/game/FrameProfile`. A system added later is wrapped on the next begin().
 */
import type { SystemImpl, World } from "minecs";
import { empty } from "yage/utils/empty";

export interface FrameProfileOptions {
  /** How many worst frames to keep, each with its breakdown. Default 24. */
  worst?: number;
  /** Systems kept per worst frame and per window. Default 10. */
  top?: number;
  /** A timeline window's length, wall ms. Default 5000. */
  windowMs?: number;
  /** Windows kept (oldest dropped). Default 1440: two hours of 5 s windows. */
  windows?: number;
  /** Numbers sampled at each window's close (entity counts, heap, the app's own tallies). */
  gauges?: () => Record<string, number>;
  now?: () => number;
}

/** A frame's notes. A caller passing the same object every frame (it allocates none) marks an entry absent with NaN: what is kept is copied, NaN entries left out. */
export type FrameMeta = Record<string, number | string>;

const metaOf = (meta: FrameMeta): FrameMeta => {
  const out: FrameMeta = {};
  for (const key in meta) {
    const value = meta[key];
    if (value === value) out[key] = value;
  }
  return out;
};

export interface SystemReport {
  name: string;
  kind: "step" | "draw";
  /** Frames it ran in. */
  calls: number;
  /** Total ms, and its share of all system time. */
  total: number;
  share: number;
  /** ms per frame it ran in: mean, p95 over its recent runs, max ever. */
  mean: number;
  p95: number;
  max: number;
}

export interface WorstFrame {
  /** Wall ms since the profile began. */
  at: number;
  ms: number;
  meta: FrameMeta;
  systems: [name: string, ms: number][];
}

export interface FrameWindow {
  /** Wall ms since the profile began, at the window's close. */
  at: number;
  frames: number;
  fps: number;
  /** Frame time (inside begin/end) mean and max, ms. */
  mean: number;
  max: number;
  /** Long tasks the browser reported in the window: how many, and their ms. */
  longTasks: number;
  longTaskMs: number;
  meta: FrameMeta;
  gauges: Record<string, number>;
  /** The window's costliest systems: name, total ms, max ms. */
  systems: [name: string, total: number, max: number][];
}

export interface Spread { mean: number; p50: number; p95: number; p99: number; max: number }

export interface FrameReport {
  /** Wall ms the profile has run. */
  elapsed: number;
  frames: number;
  /** Frame time inside begin/end, and the interval between begins, over the recent frames. */
  frame: Spread;
  interval: Spread;
  systems: SystemReport[];
  worst: WorstFrame[];
  windows: FrameWindow[];
}

export interface FrameProfile {
  begin(): void;
  end(meta?: FrameMeta): void;
  report(): FrameReport;
  /** The timing and worst-frame rows shown in the live HUD. */
  timing(): Pick<FrameReport, "frame" | "interval" | "worst">;
  /** The window being filled: its systems so far, for a live readout. */
  live(): FrameWindow;
  /** Forgets everything measured (the wrapping stays). */
  reset(): void;
  /** Unwraps the systems and stops observing long tasks; later frames are not counted. */
  stop(): void;
}

const RECENT = 600;
const TOTAL = 0, MAX = 1, WINDOW_TOTAL = 2, WINDOW_MAX = 3, FRAME = 4;
// The open window's numbers (see Stat.ms).
const W_START = 0, W_FRAMES = 1, W_TOTAL = 2, W_MAX = 3, W_LONG = 4, W_LONG_MS = 5;
const FRAMES = 3600;

type Stat = {
  name: string;
  kind: "step" | "draw";
  calls: number;
  recent: Float32Array;
  cursor: number;
  /** TOTAL, MAX, WINDOW_TOTAL, WINDOW_MAX and FRAME ms: a double in an object field is a fresh heap number on every write. */
  ms: Float64Array;
  /** Already in this frame's `ran`. */
  seen: boolean;
};

const spread = (ring: Float32Array, count: number): Spread => {
  const n = Math.min(count, ring.length);
  if (!n) return { mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(n - 1, Math.floor(q * n))];
  return { mean: sorted.reduce((s, v) => s + v, 0) / n, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[n - 1] };
};

const ORIGINAL = Symbol("frameProfileRunAll");

export const profileFrames = (world: World, options: FrameProfileOptions = {}): FrameProfile => {
  const now = options.now ?? (() => performance.now());
  const worstKeep = options.worst ?? 24;
  const top = options.top ?? 10;
  const windowMs = options.windowMs ?? 5000;
  const windowsKeep = options.windows ?? 1440;
  const stats = new Map<string, Stat>();
  const wrapped = new Set<SystemImpl<any>>();
  /** The systems that ran this frame, in order (a system may run in it once per stack); refilled every frame. */
  const ran: Stat[] = [];
  let started = now();
  // Frame start and last begin: a double in a closure's variable is boxed on every write.
  const clock = new Float64Array([0, -1]);
  let frames = 0;

  const frameRing = new Float32Array(FRAMES);
  const intervalRing = new Float32Array(FRAMES);
  let intervals = 0;
  let stopped = false;
  let worst: WorstFrame[] = [];
  let windows: FrameWindow[] = [];
  const win = new Float64Array(6);
  win[W_START] = started;
  let winMeta: FrameMeta = {};
  /** topSystems' scratch, refilled per window. */
  const ranked: Stat[] = [];

  const statOf = (system: SystemImpl<any>, kind: "step" | "draw") => {
    const name = system.constructor.name;
    let stat = stats.get(name);
    if (!stat) {
      stat = { name, kind, calls: 0, ms: new Float64Array(5), recent: new Float32Array(RECENT), cursor: 0, seen: false };
      stats.set(name, stat);
    }
    return stat;
  };

  const wrap = (system: SystemImpl<any>, kind: "step" | "draw") => {
    if (wrapped.has(system)) return;
    wrapped.add(system);
    const stat = statOf(system, kind);
    const original = system.runAll;
    (system as any)[ORIGINAL] = original;
    system.runAll = function (this: SystemImpl<any>, w: World) {
      const t = now();
      try {
        return original.call(this, w);
      } finally {
        if (!stat.seen) {
          stat.seen = true;
          ran.push(stat);
        }
        stat.ms[FRAME] += now() - t;
      }
    } as typeof system.runAll;
  };

  /** Wraps the systems not seen in `list` (`seen` the list last wrapped: an unchanged one wraps nothing and allocates nothing). */
  const wrapNew = (list: SystemImpl<any>[] | undefined, seen: SystemImpl<any>[], kind: "step" | "draw") => {
    if (!list) return;
    let same = list.length === seen.length;
    for (let i = 0; same && i < list.length; i++) same = list[i] === seen[i];
    if (same) return;
    empty(seen);
    for (let i = 0; i < list.length; i++) wrap(list[i], kind), seen.push(list[i]);
  };
  const steps: SystemImpl<any>[] = [];
  const draws: SystemImpl<any>[] = [];
  const wrapAll = () => {
    wrapNew((world as any).systems, steps, "step");
    wrapNew((world as any).drawSystems, draws, "draw");
  };

  let observer: PerformanceObserver | undefined;
  try {
    if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          win[W_LONG]++;
          win[W_LONG_MS] += entry.duration;
        }
      });
      observer.observe({ type: "longtask" });
    }
  } catch {
    observer = undefined;
  }

  /** The window's costliest systems (by window total, ties in first-seen order), without sorting copies. */
  const topSystems = () => {
    empty(ranked);
    for (const s of stats.values()) {
      const total = s.ms[WINDOW_TOTAL];
      if (!(total > 0)) continue;
      let i = ranked.length;
      while (i > 0 && ranked[i - 1].ms[WINDOW_TOTAL] < total) i--;
      if (i >= top) continue;
      // Shift the tail down by hand: splice returns an array.
      if (ranked.length < top) ranked.push(s);
      for (let j = ranked.length - 1; j > i; j--) ranked[j] = ranked[j - 1];
      ranked[i] = s;
    }
    const out: [string, number, number][] = [];
    for (let i = 0; i < ranked.length; i++) out.push([ranked[i].name, ranked[i].ms[WINDOW_TOTAL], ranked[i].ms[WINDOW_MAX]]);
    empty(ranked);
    return out;
  };

  const windowOf = (at: number): FrameWindow => {
    const seconds = Math.max(1e-3, (at - win[W_START]) / 1000);
    let gauges: Record<string, number> = {};
    try {
      gauges = options.gauges?.() ?? {};
    } catch {
      gauges = {};
    }
    return {
      at: at - started,
      frames: win[W_FRAMES],
      fps: win[W_FRAMES] / seconds,
      mean: win[W_FRAMES] ? win[W_TOTAL] / win[W_FRAMES] : 0,
      max: win[W_MAX],
      longTasks: win[W_LONG],
      longTaskMs: win[W_LONG_MS],
      meta: metaOf(winMeta),
      gauges,
      systems: topSystems(),
    };
  };

  const closeWindow = (at: number) => {
    windows.push(windowOf(at));
    if (windows.length > windowsKeep) windows.shift();
    for (const s of stats.values()) s.ms[WINDOW_TOTAL] = s.ms[WINDOW_MAX] = 0;
    win.fill(0);
    win[W_START] = at;
  };

  wrapAll();

  return {
    begin() {
      if (stopped) return;
      wrapAll();
      clock[0] = now();
      if (clock[1] >= 0) intervalRing[intervals++ % FRAMES] = clock[0] - clock[1];
      clock[1] = clock[0];
    },
    end(meta) {
      if (stopped) return;
      const t = now();
      const ms = t - clock[0];
      frameRing[frames++ % FRAMES] = ms;
      win[W_FRAMES]++;
      win[W_TOTAL] += ms;
      if (ms > win[W_MAX]) win[W_MAX] = ms;
      if (meta) winMeta = meta;
      for (let i = 0; i < ran.length; i++) {
        const s = ran[i], n = s.ms, f = n[FRAME];
        s.calls++;
        n[TOTAL] += f;
        if (f > n[MAX]) n[MAX] = f;
        s.recent[s.cursor++ % RECENT] = f;
        n[WINDOW_TOTAL] += f;
        if (f > n[WINDOW_MAX]) n[WINDOW_MAX] = f;
      }
      if (worst.length < worstKeep || ms > worst[worst.length - 1].ms) {
        const systems = ran.slice().sort((a, b) => b.ms[FRAME] - a.ms[FRAME]).slice(0, top).map((s) => [s.name, s.ms[FRAME]] as [string, number]);
        worst.push({ at: clock[0] - started, ms, meta: meta ? metaOf(meta) : {}, systems });
        worst.sort((a, b) => b.ms - a.ms);
        if (worst.length > worstKeep) worst.length = worstKeep;
      }
      for (let i = 0; i < ran.length; i++) {
        ran[i].ms[FRAME] = 0;
        ran[i].seen = false;
      }
      empty(ran);
      if (t - win[W_START] >= windowMs) closeWindow(t);
    },
    report() {
      const all = [...stats.values()].filter((s) => s.calls > 0);
      const sum = all.reduce((n, s) => n + s.ms[TOTAL], 0) || 1;
      return {
        elapsed: now() - started,
        frames,
        frame: spread(frameRing, frames),
        interval: spread(intervalRing, intervals),
        systems: all
          .sort((a, b) => b.ms[TOTAL] - a.ms[TOTAL])
          .map((s) => {
            const recent = spread(s.recent, s.cursor);
            const total = s.ms[TOTAL];
            return { name: s.name, kind: s.kind, calls: s.calls, total, share: total / sum, mean: total / s.calls, p95: recent.p95, max: s.ms[MAX] };
          }),
        worst: worst.map((w) => ({ ...w, systems: w.systems.map((s) => [...s] as [string, number]) })),
        windows: windows.slice(),
      };
    },
    timing() {
      return { frame: spread(frameRing, frames), interval: spread(intervalRing, intervals), worst: worst.slice(0, 1) };
    },
    live() {
      return windowOf(now());
    },
    reset() {
      started = now();
      frames = intervals = 0;
      clock[1] = -1;
      worst = [];
      windows = [];
      win.fill(0);
      win[W_START] = started;
      winMeta = {};
      for (const s of stats.values()) {
        s.calls = s.cursor = 0;
        s.ms.fill(0);
        s.seen = false;
        s.recent.fill(0);
      }
    },
    stop() {
      stopped = true;
      observer?.disconnect();
      for (const system of wrapped) {
        const original = (system as any)[ORIGINAL];
        if (original) system.runAll = original;
        delete (system as any)[ORIGINAL];
      }
      wrapped.clear();
      empty(steps), empty(draws);
    },
  };
};
