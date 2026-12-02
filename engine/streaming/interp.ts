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
/**
 * The ticks per ms the stream actually delivers (a worker that cannot keep its nominal rate runs slower),
 * measured from the arrivals since `SINCE`: a clock that assumed the nominal rate ran ahead of the stream,
 * fell back on it and caught up again, so everyone walked slow, then fast, every second or two.
 */
const RATE = 10, SINCE = 11;
// Exponentially weighted least squares of tick on arrival time (ms since SINCE): weight, Σt, Σk, Σtt, Σtk.
const SW = 12, ST = 13, SK = 14, STT = 15, STK = 16;
/** The largest recent lateness (ticks), decaying by HOLD_DECAY per second: bursts this deep play through without a slow-fast swing. */
const HOLD = 17, HOLD_AT = 18;
const HOLD_DECAY = 0.85;
/** Each arrival's weight relative to the one before it in the rate fit (~50 arrivals remembered). */
const FORGET = 0.98;
/** Arrivals the fit needs, and the span they must cover (ms), before it replaces the nominal rate. */
const RATE_ARRIVALS = 12, RATE_SPAN_MS = 500;
/** How far (as a share of nominal) the measured rate must stray before it replaces the nominal one. */
const RATE_DEADBAND = 0.03;
/** `clock[PAIR_ALPHA]` is `alphaNow`, read without a getter call. */
export const PAIR_ALPHA = 8;

export class SnapshotPair {
  /** The pair's fractional numbers (slots above); read `alphaNow` as `clock[PAIR_ALPHA]` in hot code. */
  readonly clock = new Float64Array(19);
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
    c[RATE] = 1 / this.tickMs;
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
    if (!this.current || next.tick <= c[NEWEST]) {
      // First, repeated or stale: show it now and start the clock again from it.
      while (this.queued) this.recycle(this.dequeue());
      this.apply(this.own(next));
      c[NEWEST] = c[DRAWN] = next.tick;
      c[DRAWN_AT] = now;
      this.restartRate(now);
      c[ORIGIN] = next.tick;
      c[JITTER] = 0;
      return;
    }
    const sample = next.tick - (now - c[SINCE]) * c[RATE];
    c[GAP] = next.tick - c[NEWEST];
    c[NEWEST] = next.tick;
    this.ring[(this.head + this.queued) % RING] = this.own(next);
    this.queued++;
    // A render stall must not grow a long stale tail: past the bound, the oldest are reached at once.
    while (this.queued > QUEUE_LIMIT) this.apply(this.dequeue());
    const late = c[ORIGIN] - sample;
    // Earlier than ever (or long late: a pause, a stall): the clock follows at once (`reach` eases the
    // drawn tick there).
    if (late > c[GAP] + 250 / this.tickMs) {
      // A pause or a stall breaks the stream's steady rate: measure it afresh from here.
      this.restartRate(now);
      c[ORIGIN] = next.tick;
      c[JITTER] = 0;
      return;
    }
    if (late < 0) {
      c[ORIGIN] = sample;
      c[JITTER] = 0;
    } else {
      c[ORIGIN] -= late * 0.02;
      c[JITTER] += (late - c[JITTER]) * 0.1;
      const held = c[HOLD] * Math.pow(HOLD_DECAY, Math.max(0, now - c[HOLD_AT]) / 1000);
      c[HOLD] = Math.max(held, late);
      c[HOLD_AT] = now;
    }
    this.fitRate(next.tick, now);
  }

  /** Starts the rate fit again at `now` (keeping the rate it had measured). */
  private restartRate(now: number) {
    const c = this.clock;
    c[HOLD] = 0;
    c[HOLD_AT] = now;
    c[SINCE] = now;
    c[SW] = c[ST] = c[SK] = c[STT] = c[STK] = 0;
  }
  /** Adds an arrival to the rate fit; once it spans enough, moves the rate there, keeping the clock where it is now. */
  private fitRate(tick: number, now: number) {
    const c = this.clock;
    const t = now - c[SINCE];
    c[SW] = c[SW] * FORGET + 1;
    c[ST] = c[ST] * FORGET + t;
    c[SK] = c[SK] * FORGET + tick;
    c[STT] = c[STT] * FORGET + t * t;
    c[STK] = c[STK] * FORGET + t * tick;
    if (c[SW] < RATE_ARRIVALS) return;
    const varT = c[STT] * c[SW] - c[ST] * c[ST];
    if (!(varT > c[SW] * c[SW] * RATE_SPAN_MS * RATE_SPAN_MS / 12)) return;
    const nominal = 1 / this.tickMs;
    let fit = Math.min(nominal * 1.5, Math.max(nominal * 0.5, (c[STK] * c[SW] - c[ST] * c[SK]) / varT));
    // A stream within a few percent of its nominal rate plays at exactly that rate (the fit's own noise is that big).
    if (Math.abs(fit - nominal) < nominal * RATE_DEADBAND) fit = nominal;
    // The clock's estimate at `now` is ORIGIN + t·RATE: unchanged by the new rate.
    c[ORIGIN] -= t * (fit - c[RATE]);
    c[RATE] = fit;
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
    let target = Math.min(c[NEWEST], Math.max(c[DRAWN], (now - c[SINCE]) * c[RATE] + c[ORIGIN] - c[GAP] - Math.max(2 * c[JITTER], c[HOLD] * Math.pow(HOLD_DECAY, Math.max(0, now - c[HOLD_AT]) / 1000)) - MARGIN));
    const since = now - c[DRAWN_AT];
    if (since >= 0 && since < SNAP_MS && (target - c[DRAWN]) * this.tickMs < SNAP_MS) {
      // Queue overflow discards positions before prevTick. Slewing through those ticks would
      // pin alpha at zero until the clock catches up to the oldest position we can draw.
      const limit = c[DRAWN] + since * c[RATE] * CATCH_UP;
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
