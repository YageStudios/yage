/**
 * Where a chunk host's ticks go, in windows of wall time: its tick phases, every chunk system's
 * runAll and the costliest chunks. ChunkHost sends each closed window to its clients (Op.Profile),
 * so a page can see what its workers spend time on, as FrameProfile shows its own frames.
 */
import type { SystemImpl, World } from "minecs";
import { empty } from "yage/utils/empty";
import { ByteReader, ByteWriter, Op } from "./protocol";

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

/** A system's time and calls this window; its name's UTF-8 is kept for the wire. */
type Stat = { name: string; utf8: Uint8Array; ms: number; calls: number };
/** A phase's time in the window it was last charged in (`window`); kept across windows, so charging one allocates nothing. */
type Phase = { name: string; utf8: Uint8Array; ms: number; window: number };
/** A chunk's steps in the window it was last charged in (`window`): kept, so charging one allocates nothing. */
type ChunkStat = { space: number; cx: number; cy: number; ms: number; steps: number; window: number };
const ORIGINAL = Symbol("HostProfiler.runAll");
type Wrapped = SystemImpl & { [ORIGINAL]?: SystemImpl["runAll"] };
const UTF8 = new TextEncoder();
/** A chunk not stepped for this many windows is forgotten. */
const CHUNK_STALE = 8;
const round = (x: number) => Math.round(x * 100) / 100;

/**
 * Writes a closed window as Op.Profile's body (after the op byte): totals, then the phases
 * ([u16 utf8 length, name, f64 ms]), systems ([name, f64 ms, u32 calls]) and chunks ([u32 space,
 * i32 cx, i32 cy, f64 ms, u32 steps]), each list after its u16 count.
 */
const writeTotals = (writer: ByteWriter, ms: number, ticks: number, busy: number, maxTick: number, hot: number, warm: number) =>
  writer.f64(round(ms)).u32(ticks).f64(round(busy)).f64(round(maxTick)).u32(hot).u32(warm);
const writeName = (writer: ByteWriter, utf8: Uint8Array) => writer.u16(utf8.byteLength).raw(utf8);

/** Op.Profile's body (see writeTotals), read back as a HostProfile. */
export const readHostProfile = (reader: ByteReader): HostProfile => {
  const ms = reader.f64(), ticks = reader.u32(), busy = reader.f64(), maxTick = reader.f64(), hot = reader.u32(), warm = reader.u32();
  const name = () => UTF8_DECODE.decode(reader.raw(reader.u16()));
  const phases: Record<string, number> = {};
  for (let i = 0, n = reader.u16(); i < n; i++) {
    const key = name();
    phases[key] = reader.f64();
  }
  const systems: [string, number, number][] = [];
  for (let i = 0, n = reader.u16(); i < n; i++) systems.push([name(), reader.f64(), reader.u32()]);
  const chunks: [number, number, number, number, number][] = [];
  for (let i = 0, n = reader.u16(); i < n; i++) chunks.push([reader.u32(), reader.i32(), reader.i32(), reader.f64(), reader.u32()]);
  return { ms, ticks, busy, maxTick, hot, warm, phases, systems, chunks };
};
const UTF8_DECODE = new TextDecoder();

/** A HostProfile as Op.Profile's body (the encoder for one already taken; HostProfiler.takeInto writes its own). */
export const writeHostProfile = (writer: ByteWriter, profile: HostProfile) => {
  writeTotals(writer, profile.ms, profile.ticks, profile.busy, profile.maxTick, profile.hot, profile.warm);
  const phases = Object.entries(profile.phases);
  writer.u16(phases.length);
  for (const [name, ms] of phases) writeName(writer, UTF8.encode(name)).f64(ms);
  writer.u16(profile.systems.length);
  for (const [name, ms, calls] of profile.systems) writeName(writer, UTF8.encode(name)).f64(ms).u32(calls);
  writer.u16(profile.chunks.length);
  for (const [space, cx, cy, ms, steps] of profile.chunks) writer.u32(space).i32(cx).i32(cy).f64(ms).u32(steps);
  return writer;
};

export class HostProfiler {
  private readonly wrapped = new WeakSet<World>();
  /** Systems by name, and in the order first watched. */
  private readonly systemOf = new Map<string, Stat>();
  private readonly systems: Stat[] = [];
  private readonly chunks = new Map<number, ChunkStat>();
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
    this.top = new Array<ChunkStat | null>(topChunks).fill(null);
  }

  /** ChunkHost.tick's lap clock: when the last lap ended, and what the stepping chunk's laps took. */
  private lapAt = 0;
  private chunkMs = 0;
  /** A tick's busy ms, written here for `ticked` (a double argument would be boxed). */
  readonly busyMs = new Float64Array(1);
  /** watch's wrappers: when each runAll in progress began (nested ones deeper), so no double is boxed. */
  private readonly began = new Float64Array(64);
  private depth = 0;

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
    if (hot) this.hot++;
    else this.warm++;
    let entry = this.chunks.get(key);
    if (!entry) this.chunks.set(key, (entry = { space, cx, cy, ms: 0, steps: 0, window: this.window }));
    if (entry.window !== this.window) {
      entry.window = this.window;
      entry.ms = 0;
      entry.steps = 0;
    }
    entry.ms += this.chunkMs;
    entry.steps++;
    this.chunkMs = 0;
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
    this.wrap(world);
  }

  private wrap(world: World) {
    this.wrapped.add(world);
    for (const system of world.systems as Wrapped[]) {
      if (system[ORIGINAL]) continue;
      const name = system.constructor.name;
      let stat = this.systemOf.get(name);
      if (!stat) {
        this.systemOf.set(name, (stat = { name, utf8: UTF8.encode(name), ms: 0, calls: 0 }));
        this.systems.push(stat);
      }
      const runAll = (system[ORIGINAL] = system.runAll);
      const charged = stat;
      system.runAll = (w: World) => {
        const at = this.depth++;
        this.began[at] = this.real ? performance.now() : this.now();
        try {
          return runAll.call(system, w);
        } finally {
          this.depth = at;
          charged.ms += (this.real ? performance.now() : this.now()) - this.began[at];
          charged.calls++;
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
    if (!phase) this.phaseOf.set(name, (phase = { name, utf8: UTF8.encode(name), ms: 0, window: 0 }));
    if (phase.window !== this.window) {
      phase.window = this.window;
      phase.ms = 0;
      this.phases.push(phase);
    }
    return phase;
  }

  /** A chunk's step, all its phases together. */
  chunk(key: number, space: number, cx: number, cy: number, ms: number, hot: boolean) {
    this.chunkMs = ms;
    this.chunkDone(key, space, cx, cy, hot);
  }

  tick(ms: number) {
    this.ticks++;
    this.busy += ms;
    this.maxTick = Math.max(this.maxTick, ms);
  }

  /** takeInto's scratch: the costliest chunks (`topCount` of them, costliest first) and systems' order. */
  private readonly top: (ChunkStat | null)[];
  private topCount = 0;
  private order = new Int32Array(64);
  private readonly rankChunk = (entry: ChunkStat, key: number) => {
    if (entry.window !== this.window) {
      if (this.window - entry.window > CHUNK_STALE) this.chunks.delete(key);
      return;
    }
    const top = this.top;
    const limit = top.length;
    // Strictly costlier only, so equal chunks keep the order they were first seen in (as a stable sort).
    let i = this.topCount;
    if (i === limit) {
      if (!(entry.ms > top[limit - 1]!.ms)) return;
      i--;
    } else this.topCount++;
    while (i > 0 && entry.ms > top[i - 1]!.ms) {
      top[i] = top[i - 1];
      i--;
    }
    top[i] = entry;
  };

  /**
   * Once windowMs has passed since the window opened, writes it to `writer` as an Op.Profile message
   * (opening the next) and returns true; else writes nothing and returns false. Allocates nothing.
   */
  takeInto(writer: ByteWriter): boolean {
    const now = this.real ? performance.now() : this.now();
    if (now - this.start < this.windowMs) return false;
    writer.u8(Op.Profile);
    writeTotals(writer, now - this.start, this.ticks, this.busy, this.maxTick, this.hot, this.warm);
    writer.u16(this.phases.length);
    for (let i = 0; i < this.phases.length; i++) writeName(writer, this.phases[i].utf8).f64(round(this.phases[i].ms));
    // Systems run this window, costliest first (insertion sort on rounded ms: stable, as Array sort was).
    const systems = this.systems;
    if (this.order.length < systems.length) this.order = new Int32Array(systems.length * 2);
    const order = this.order;
    let count = 0;
    for (let s = 0; s < systems.length; s++) {
      if (!systems[s].calls) continue;
      const ms = round(systems[s].ms);
      let i = count++;
      while (i > 0 && round(systems[order[i - 1]].ms) < ms) {
        order[i] = order[i - 1];
        i--;
      }
      order[i] = s;
    }
    writer.u16(count);
    for (let i = 0; i < count; i++) {
      const stat = systems[order[i]];
      writeName(writer, stat.utf8).f64(round(stat.ms)).u32(stat.calls);
    }
    this.topCount = 0;
    if (this.top.length) this.chunks.forEach(this.rankChunk);
    writer.u16(this.topCount);
    for (let i = 0; i < this.topCount; i++) {
      const entry = this.top[i]!;
      writer.u32(entry.space).i32(entry.cx).i32(entry.cy).f64(round(entry.ms)).u32(entry.steps);
      this.top[i] = null;
    }
    for (let s = 0; s < systems.length; s++) systems[s].ms = systems[s].calls = 0;
    empty(this.phases);
    this.window++;
    this.start = now;
    this.ticks = this.busy = this.maxTick = this.hot = this.warm = 0;
    return true;
  }

  /** The window once windowMs has passed since it opened (opening the next), else null: takeInto, read back. */
  take(): HostProfile | null {
    const writer = new ByteWriter(256);
    if (!this.takeInto(writer)) return null;
    const reader = new ByteReader(writer.finish());
    reader.u8();
    return readHostProfile(reader);
  }
}
