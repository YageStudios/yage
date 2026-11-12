/**
 * Where a chunk host's ticks go, in windows of wall time: its tick phases, every chunk system's
 * runAll and the costliest chunks. ChunkHost sends each closed window to its clients (Op.Profile),
 * so a page can see what its workers spend time on, as FrameProfile shows its own frames.
 */
import type { SystemImpl, World } from "minecs";
import { empty } from "yage/utils/empty";

export type HostProfile = {
  /** Wall ms the window covered, ticks run in it, ms they took (sum and worst). */
  ms: number;
  ticks: number;
  busy: number;
  maxTick: number;
  /** Chunk steps run hot and warm. */
  hot: number;
  warm: number;
  /** Ms per tick phase (inputs, step, depart, post, handOff, stats, snapshots, locations…). */
  phases: Record<string, number>;
  /** [system, ms, calls], costliest first. */
  systems: [string, number, number][];
  /** [space, cx, cy, ms, steps], costliest first. */
  chunks: [number, number, number, number, number][];
};

type Stat = { ms: number; calls: number };
/** A phase's time in the window it was last charged in (`window`); kept across windows, so charging one allocates nothing. */
type Phase = { name: string; ms: number; window: number };
const ORIGINAL = Symbol("HostProfiler.runAll");
type Wrapped = SystemImpl & { [ORIGINAL]?: SystemImpl["runAll"] };

export class HostProfiler {
  private readonly wrapped = new WeakSet<World>();
  private readonly systems = new Map<string, Stat>();
  private readonly chunks = new Map<number, [number, number, number, number, number]>();
  private readonly phaseOf = new Map<string, Phase>();
  /** The phases charged this window, in the order first charged. */
  private readonly phases: Phase[] = [];
  private window = 1;
  private start: number;
  private ticks = 0;
  private busy = 0;
  private maxTick = 0;
  private hot = 0;
  private warm = 0;

  /** No clock was given: performance.now() is read in place (a clock function's double comes back boxed). */
  private readonly real: boolean;
  private readonly now: () => number;

  constructor(
    public windowMs = 2000,
    readonly topChunks = 12,
    now?: () => number,
  ) {
    this.real = !now;
    this.now = now ?? (() => performance.now());
    this.start = this.now();
  }

  /** ChunkHost.tick's lap clock: when the last lap ended, and what the stepping chunk's laps took. */
  private lapAt = 0;
  private chunkMs = 0;
  /** A tick's busy ms, written here for `ticked` (a double argument would be boxed). */
  readonly busyMs = new Float64Array(1);

  /** Starts a tick's laps. */
  beginLaps() {
    this.lapAt = this.real ? performance.now() : this.now();
    this.chunkMs = 0;
  }

  /** Charges the time since the last lap to `name`, and with `chunk` to the chunk stepping (chunkDone). */
  lap(name: string, chunk: boolean) {
    const now = this.real ? performance.now() : this.now();
    const ms = now - this.lapAt;
    this.lapAt = now;
    this.phaseOfWindow(name).ms += ms;
    if (chunk) this.chunkMs += ms;
  }

  /** The chunk that just stepped, charged what its laps since the last chunkDone took. */
  chunkDone(key: number, space: number, cx: number, cy: number, hot: boolean) {
    const ms = this.chunkMs;
    this.chunkMs = 0;
    if (hot) this.hot++;
    else this.warm++;
    const entry = this.chunks.get(key);
    if (entry) {
      entry[3] += ms;
      entry[4]++;
    } else this.chunks.set(key, [space, cx, cy, ms, 1]);
  }

  /** `tick` of busyMs[0]. */
  ticked() {
    const ms = this.busyMs[0];
    this.ticks++;
    this.busy += ms;
    this.maxTick = Math.max(this.maxTick, ms);
  }

  /** Times every runAll of the world's systems from now on (once per world). */
  watch(world: World) {
    if (this.wrapped.has(world)) return;
    this.wrapped.add(world);
    for (const system of world.systems as Wrapped[]) {
      if (system[ORIGINAL]) continue;
      const name = system.constructor.name;
      const stat = this.systems.get(name) ?? { ms: 0, calls: 0 };
      this.systems.set(name, stat);
      const runAll = (system[ORIGINAL] = system.runAll);
      system.runAll = (w: World) => {
        const t = this.real ? performance.now() : this.now();
        try {
          return runAll.call(system, w);
        } finally {
          stat.ms += (this.real ? performance.now() : this.now()) - t;
          stat.calls++;
        }
      };
    }
  }

  phase(name: string, ms: number) {
    this.phaseOfWindow(name).ms += ms;
  }

  /** `name`'s phase, charged from zero in this window. */
  private phaseOfWindow(name: string) {
    let phase = this.phaseOf.get(name);
    if (!phase) this.phaseOf.set(name, (phase = { name, ms: 0, window: 0 }));
    if (phase.window !== this.window) {
      phase.window = this.window;
      phase.ms = 0;
      this.phases.push(phase);
    }
    return phase;
  }

  /** A chunk's step, all its phases together. */
  chunk(key: number, space: number, cx: number, cy: number, ms: number, hot: boolean) {
    if (hot) this.hot++;
    else this.warm++;
    const entry = this.chunks.get(key);
    if (entry) {
      entry[3] += ms;
      entry[4]++;
    } else this.chunks.set(key, [space, cx, cy, ms, 1]);
  }

  tick(ms: number) {
    this.ticks++;
    this.busy += ms;
    this.maxTick = Math.max(this.maxTick, ms);
  }

  /** The window once windowMs has passed since it opened (opening the next), else null. */
  take(): HostProfile | null {
    const now = this.now();
    if (now - this.start < this.windowMs) return null;
    const round = (x: number) => Math.round(x * 100) / 100;
    const profile: HostProfile = {
      ms: round(now - this.start),
      ticks: this.ticks,
      busy: round(this.busy),
      maxTick: round(this.maxTick),
      hot: this.hot,
      warm: this.warm,
      phases: Object.fromEntries(this.phases.map((p) => [p.name, round(p.ms)])),
      systems: [...this.systems]
        .filter(([, s]) => s.calls)
        .map(([name, s]): [string, number, number] => [name, round(s.ms), s.calls])
        .sort((a, b) => b[1] - a[1]),
      chunks: [...this.chunks.values()]
        .sort((a, b) => b[3] - a[3])
        .slice(0, this.topChunks)
        .map(([space, cx, cy, ms, steps]) => [space, cx, cy, round(ms), steps]),
    };
    for (const stat of this.systems.values()) stat.ms = stat.calls = 0;
    this.chunks.clear();
    empty(this.phases);
    this.window++;
    this.start = now;
    this.ticks = this.busy = this.maxTick = this.hot = this.warm = 0;
    return profile;
  }
}
