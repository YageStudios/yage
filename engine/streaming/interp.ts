/**
 * A chunk's snapshots, played out on a steady clock so a renderer can draw between them.
 *
 * Snapshots arrive in bursts (a worker posts several in one task, a frame stalls), so drawing
 * from "the last one that arrived" makes entities stall and jump and lets what happens on one
 * tick (a death) show a frame early or never. Instead arrivals queue, and the drawn tick runs at
 * the sim's rate a little behind the newest arrival: far enough to cover the gap to the next
 * snapshot plus the arrivals' jitter. `advance` releases the queued snapshots the drawn tick has
 * reached; `current` is the first at or past it and `alpha` how far the drawn tick is from the one
 * before. A stale or repeated tick (the stream restarting, a frame-made snapshot) applies at once.
 *
 * Snapshot arrays are indexed by entity slot. When a slot holds a different entity than in the
 * previous snapshot (a removed id was reused), its previous position is replaced by the new one,
 * so the new entity appears in place instead of sliding across the chunk.
 */
import { copySnapshot, EMPTY_SLOT, type Snapshot } from "./protocol";

/** Ticks behind the newest arrival kept besides the gap and the measured jitter. */
const MARGIN = 0.5;
/** How much faster than real time the drawn tick may run to catch up with the clock's estimate. */
const CATCH_UP = 1.25;
/** A lag (or a gap between draws) longer than this is skipped at once instead of caught up (ms). */
const SNAP_MS = 1000;

/** Snapshots kept waiting for the drawn tick before the oldest are applied regardless. */
const QUEUE_LIMIT = 32;

/** The queue's ring: one past the bound, which a push reaches before applying the oldest. */
const RING = QUEUE_LIMIT + 1;

/** Spent snapshots a pair keeps to copy the next arrivals into. */
const SPARE_LIMIT = 8;

// SnapshotPair.clock slots: a double in an object field is a fresh heap number on every write
// (V8 here keeps no unboxed double fields), and these are written per chunk per frame.
const RECEIVED_AT = 0, INTERVAL = 1, NEWEST = 2, GAP = 3, ORIGIN = 4, JITTER = 5, DRAWN = 6, REACHED = 7;
/** When `DRAWN` was last moved (`advance`'s `now`). */
const DRAWN_AT = 9;
/** `clock[PAIR_ALPHA]` is `alphaNow`, read without a getter call. */
export const PAIR_ALPHA = 8;

export class SnapshotPair {
  /** The pair's fractional numbers (slots above); read `alphaNow` as `clock[PAIR_ALPHA]` in hot code. */
  readonly clock = new Float64Array(10);
  current: Snapshot | null = null;
  /** Previous positions, aligned to `current` (length ≥ current.count). */
  prevX = new Int16Array(0);
  prevY = new Int16Array(0);
  /** The tick of the snapshot before `current` (its own tick when there is none). */
  prevTick = 0;
  /** When the newest snapshot arrived, and the smoothed interval between arrivals (ms). */
  get receivedAt() {
    return this.clock[RECEIVED_AT];
  }
  get interval() {
    return this.clock[INTERVAL];
  }
  /** Arrived and not yet reached by the drawn tick, oldest first (a new array: inspection only). */
  get queue(): readonly Snapshot[] {
    const out: Snapshot[] = [];
    for (let i = 0; i < this.queued; i++) out.push(this.ring[(this.head + i) % RING]!);
    return out;
  }
  /** How many have arrived and not been reached; the newest of them (null when none). */
  get queuedCount() {
    return this.queued;
  }
  get newestQueued(): Snapshot | null {
    return this.queued ? this.ring[(this.head + this.queued - 1) % RING] : null;
  }
  /** The queue, a ring (never grows or trims an array): `queued` from `head`. */
  private readonly ring: (Snapshot | null)[] = new Array<Snapshot | null>(RING).fill(null);
  private head = 0;
  private queued = 0;
  /** Bumped whenever `current` changes. */
  version = 0;
  /** Milliseconds per sim tick. */
  private readonly tickMs: number;
  // clock: NEWEST, GAP; ORIGIN (sim tick at time 0 by the earliest arrivals) and JITTER (how late arrivals run past it, ticks); DRAWN.

  constructor(expectedInterval = 50, tickInterval = expectedInterval) {
    const c = this.clock;
    c[INTERVAL] = expectedInterval;
    c[GAP] = 1;
    c[REACHED] = NaN;
    c[DRAWN_AT] = NaN;
    c[PAIR_ALPHA] = 0.5;
    this.tickMs = Math.max(1e-3, tickInterval);
  }

  /**
   * Takes a copy of `next` (the pair's own: a stream reuses its snapshot for the chunk's next one).
   * `current` and the queue hold copies, recycled once they are spent.
   */
  push(next: Snapshot, now: number) {
    const c = this.clock;
    if (this.current) {
      const elapsed = now - c[RECEIVED_AT];
      if (elapsed > 0 && elapsed < 2000) c[INTERVAL] += (elapsed - c[INTERVAL]) * 0.2;
    }
    c[RECEIVED_AT] = now;
    const sample = next.tick - now / this.tickMs;
    if (!this.current || next.tick <= c[NEWEST]) {
      // First, repeated or stale: show it now and start the clock again from it.
      while (this.queued) this.recycle(this.dequeue());
      this.apply(this.own(next));
      c[NEWEST] = c[DRAWN] = next.tick;
      c[DRAWN_AT] = now;
      c[ORIGIN] = sample;
      c[JITTER] = 0;
      return;
    }
    c[GAP] = next.tick - c[NEWEST];
    c[NEWEST] = next.tick;
    this.ring[(this.head + this.queued) % RING] = this.own(next);
    this.queued++;
    // A render stall must not grow a long stale tail: past the bound, the oldest are reached at once.
    while (this.queued > QUEUE_LIMIT) this.apply(this.dequeue());
    const late = c[ORIGIN] - sample;
    // Earlier than ever (or long late: a pause, a stall): the clock follows at once (`reach` eases the
    // drawn tick there).
    if (late < 0 || late > c[GAP] + 250 / this.tickMs) {
      c[ORIGIN] = sample;
      c[JITTER] = 0;
    } else {
      c[ORIGIN] -= late * 0.02;
      c[JITTER] += (late - c[JITTER]) * 0.1;
    }
  }

  /** The tick drawn at `now`: steady, never past the newest arrival, never back. */
  tickAt(now: number) {
    this.reach(now);
    return this.clock[REACHED];
  }
  /**
   * Sets `reached` to the drawn tick at `now` (a field: a fractional tick returned from a call is a new heap number).
   * When the clock's estimate moves ahead (a prompt arrival after late ones), the drawn tick catches up at
   * CATCH_UP times real speed instead of skipping there, so people never visibly jump; a lag past SNAP_MS
   * (a pause, a hidden tab) is skipped at once.
   */
  private reach(now: number) {
    const c = this.clock;
    if (!Number.isFinite(now)) {
      c[REACHED] = c[NEWEST];
      return;
    }
    let target = Math.min(c[NEWEST], Math.max(c[DRAWN], now / this.tickMs + c[ORIGIN] - c[GAP] - 2 * c[JITTER] - MARGIN));
    const since = now - c[DRAWN_AT];
    if (since >= 0 && since < SNAP_MS && (target - c[DRAWN]) * this.tickMs < SNAP_MS) {
      // Queue overflow discards positions before prevTick. Slewing through those ticks would
      // pin alpha at zero until the clock catches up to the oldest position we can draw.
      const limit = c[DRAWN] + (since / this.tickMs) * CATCH_UP;
      const oldest = this.current ? Math.min(this.prevTick, this.current.tick) : c[DRAWN];
      target = Math.min(target, Math.max(oldest, limit));
    }
    c[REACHED] = target;
  }

  /** Moves the drawn tick to `now`, releasing the snapshots it reached; true if `current` changed. */
  advance(now: number) {
    const before = this.version;
    this.reach(now);
    const c = this.clock;
    c[DRAWN] = c[REACHED];
    if (Number.isFinite(now)) c[DRAWN_AT] = now;
    while (this.queued && this.current!.tick < c[DRAWN]) this.apply(this.dequeue());
    return this.version !== before;
  }

  /** 0 at the previous snapshot's tick, 1 at the current one's, by the drawn tick at `now`. */
  alpha(now: number) {
    this.alphaAt(now);
    return this.clock[PAIR_ALPHA];
  }
  /** `alpha(now)` into `alphaNow` (a fraction returned from a call is a new heap number). */
  alphaAt(now: number) {
    const c = this.clock;
    if (!this.current) {
      c[PAIR_ALPHA] = 1;
      return;
    }
    const span = this.current.tick - this.prevTick;
    if (span <= 0) {
      c[PAIR_ALPHA] = 1;
      return;
    }
    this.reach(now);
    c[PAIR_ALPHA] = Math.min(1, Math.max(0, (c[REACHED] - this.prevTick) / span));
  }
  /** Set by `alphaAt`. */
  get alphaNow() {
    return this.clock[PAIR_ALPHA];
  }

  private apply(next: Snapshot) {
    const count = next.count;
    if (this.prevX.length < count) {
      const capacity = Math.max(count, Math.ceil(this.prevX.length * 1.5));
      this.prevX = new Int16Array(capacity);
      this.prevY = new Int16Array(capacity);
    }
    const prev = this.current;
    if (!prev) {
      this.prevX.set(next.x);
      this.prevY.set(next.y);
    } else {
      const shared = Math.min(prev.count, count);
      const { gid, x, y, tint } = next;
      for (let i = 0; i < shared; i++) {
        const same = prev.gid[i] === gid[i] && prev.tint[i] !== EMPTY_SLOT && tint[i] !== EMPTY_SLOT;
        this.prevX[i] = same ? prev.x[i] : x[i];
        this.prevY[i] = same ? prev.y[i] : y[i];
      }
      for (let i = shared; i < count; i++) {
        this.prevX[i] = x[i];
        this.prevY[i] = y[i];
      }
    }
    this.prevTick = prev ? prev.tick : next.tick;
    this.current = next;
    this.version++;
    if (prev) this.recycle(prev);
  }

  private dequeue() {
    const first = this.ring[this.head]!;
    this.ring[this.head] = null;
    this.head = (this.head + 1) % RING;
    this.queued--;
    return first;
  }

  /** Spent copies, to copy arrivals into: the first `spares` (a fixed array, never grown or trimmed). */
  private readonly spare: (Snapshot | null)[] = new Array<Snapshot | null>(SPARE_LIMIT).fill(null);
  private spares = 0;

  /** A copy of `from`, into a spare of its slot count when there is one. */
  private own(from: Snapshot) {
    const spare = this.spare;
    for (let i = this.spares - 1; i >= 0; i--) {
      const into = spare[i]!;
      if (into.count !== from.count) continue;
      spare[i] = spare[--this.spares];
      spare[this.spares] = null;
      return copySnapshot(from, into);
    }
    // None of its count: one spare of another goes (a chunk's count changed), so spares never go stale.
    if (this.spares) spare[--this.spares] = null;
    return copySnapshot(from, null);
  }

  private recycle(spent: Snapshot) {
    if (this.spares < SPARE_LIMIT) this.spare[this.spares++] = spent;
  }
}
