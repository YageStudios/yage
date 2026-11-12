/**
 * ChunkStreamer decides each chunk's tier from the camera:
 *
 * - hot: in view plus `ring` chunks. Stepped every tick and snapshotted for drawing.
 * - warm: loaded and stepped on a stagger, with stats only. Chunks the game keeps warm
 *   (`keepWarm`) never go further; others stay warm while within `warmRing` of the view. Chunks
 *   the run owns (`owned`: in lockstep, whoever owns the run loads and unloads them on its steps)
 *   the streamer never generates, loads or unloads: it only heats them for this view once loaded.
 * - cold: unloaded to bytes kept in `cold` (the streamer's own map, or the `cold` store its owner
 *   gives it, which outlives the streamer), or never generated (generation is a pure function of
 *   the seed, so a chunk that was never touched needs no bytes).
 *
 * A chunk leaves a tier only once the view has moved `hysteresis` chunks past where it entered,
 * so a camera resting on a border doesn't thrash. At most `budget` chunks are generated or loaded
 * per update, nearest the view centre first.
 *
 * A streamer watches one space (`space`, default 0). Games with several spaces use one streamer
 * per watched space; switching the viewed space never touches chunks of the others.
 */
import { chunkX, chunkY, keySpace, spaceChunkKey } from "./coord";
import { ChunkSet } from "./chunk-map";
import { Tier } from "./protocol";
import type { ChunkPool } from "./pool";
import { empty } from "../utils/empty";

/** A pool without `revision` is rescanned every update. */
export type StreamerPool = Pick<ChunkPool, "chunks" | "generate" | "load" | "unload" | "setTier"> & { readonly revision?: number };

export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export type ChunkStreamerOptions = {
  chunkSize: number;
  /** Seed passed to `generate` for chunks that have never existed. */
  seed: number;
  /** The space this streamer loads and heats. Default 0. */
  space?: number;
  /** Chunks around the view that are hot too. Default 1. */
  ring?: number;
  /** Chunks around the view that stay loaded (warm) for chunks that aren't kept warm. Default 3. */
  warmRing?: number;
  /** In chunks. Default 0.5. */
  hysteresis?: number;
  /** Chunks generated or loaded per update. Default 8. */
  budget?: number;
  /** Snapshot every this many ticks while hot (e.g. higher for remote hosts). Default 1. */
  snapshotEvery?: number;
  /** Whether a chunk exists at all (a bounded world returns false outside). Default: all do. */
  exists?: (cx: number, cy: number) => boolean;
  /** Chunks that stay loaded and warm wherever the camera is. Default: none. */
  keepWarm?: (cx: number, cy: number) => boolean;
  /** Chunks the run loads and unloads itself: never generated, loaded or unloaded here. Default: none. */
  owned?: (cx: number, cy: number) => boolean;
  /** Called when a chunk turns hot, and when it stops being hot. */
  onHot?: (cx: number, cy: number) => void;
  onCool?: (cx: number, cy: number) => void;
  /** Where cold chunks' bytes are kept: a store that outlives this streamer (the world's, not a viewer's). Default: the streamer's own. */
  cold?: Map<number, Uint8Array>;
};

type Rect = { x0: number; y0: number; x1: number; y1: number };
const rectAround = (bounds: Bounds, size: number, ring: number, into: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 }) => {
  into.x0 = Math.floor(bounds.minX / size - ring);
  into.y0 = Math.floor(bounds.minY / size - ring);
  into.x1 = Math.floor(bounds.maxX / size + ring);
  into.y1 = Math.floor(bounds.maxY / size + ring);
  return into;
};
const inside = (rect: Rect, cx: number, cy: number) => cx >= rect.x0 && cx <= rect.x1 && cy >= rect.y0 && cy <= rect.y1;

const sameKey = (a: Float64Array, b: Float64Array) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(a[i] !== a[i] && b[i] !== b[i])) return false;
  return true;
};

/** Skipped updates before a settled streamer reruns anyway (keepWarm/owned/exists can change unseen). */
const SETTLED_REFRESH = 30;

export class ChunkStreamer {
  /** Hot chunks by key; `hot.hasAt(cx, cy)` looks one up without a (boxed) key, for a space-0 streamer. */
  readonly hot = new ChunkSet();
  /** Serialized worlds of chunks that went cold (the `cold` option's store, if given). */
  readonly cold: Map<number, Uint8Array>;
  /** Chunks being unloaded right now. */
  private readonly unloading = new Set<number>();
  /** The rectangles/pool revision of the last update that left nothing to do (`isSettled` says whether one did), and updates skipped since. */
  private readonly settled = new Float64Array(14);
  private readonly settling = new Float64Array(14);
  private isSettled = false;
  private quiet = 0;
  private readonly options: Required<Omit<ChunkStreamerOptions, "onHot" | "onCool" | "cold">> &
    Pick<ChunkStreamerOptions, "onHot" | "onCool">;

  constructor(
    readonly pool: StreamerPool,
    options: ChunkStreamerOptions
  ) {
    this.cold = options.cold ?? new Map();
    this.options = {
      space: 0,
      ring: 1,
      warmRing: 3,
      hysteresis: 0.5,
      budget: 8,
      snapshotEvery: 1,
      exists: () => true,
      keepWarm: () => false,
      owned: () => false,
      ...options,
    };
  }

  /** Changes the hot snapshot rate, applying it to every hot chunk. */
  setSnapshotEvery(every: number) {
    if (every === this.options.snapshotEvery) return;
    this.options.snapshotEvery = every;
    for (const key of this.hot) this.pool.setTier(chunkX(key), chunkY(key), Tier.Hot, every, this.options.space);
  }

  /** Whether a chunk is loaded or on its way. */
  private loaded(key: number) {
    return this.pool.chunks.has(key) && !this.unloading.has(key);
  }

  /** Makes a chunk loaded, within the budget. Returns false if the budget ran out. */
  private ensure(key: number, budget: { left: number }) {
    if (this.loaded(key)) return true;
    if (this.options.owned(chunkX(key), chunkY(key))) return false;
    if (this.unloading.has(key) || budget.left <= 0) return false;
    budget.left--;
    const cx = chunkX(key);
    const cy = chunkY(key);
    const bytes = this.cold.get(key);
    if (bytes) {
      this.cold.delete(key);
      this.pool.load(cx, cy, bytes, undefined, this.options.space);
    } else {
      this.pool.generate(cx, cy, this.options.seed, undefined, this.options.space);
    }
    return true;
  }

  /** update's rectangles, budget and wanted chunks (with their distances), kept: an update makes nothing on its steady path. */
  private readonly enter: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  private readonly stay: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  private readonly warm: Rect = { x0: 0, y0: 0, x1: 0, y1: 0 };
  private readonly budget = { left: 0 };
  private readonly wanted: number[] = [];
  private wantedFar = new Float64Array(64);
  /** Whether this update has found work left (the unload pass's callback sets it). */
  private unsettled = false;

  update(bounds: Bounds) {
    const { chunkSize, ring, warmRing, hysteresis, exists, owned, space } = this.options;
    const enter = rectAround(bounds, chunkSize, ring, this.enter);
    const stay = rectAround(bounds, chunkSize, ring + hysteresis, this.stay);
    const warm = rectAround(bounds, chunkSize, warmRing + hysteresis, this.warm);
    // A settled update (everything wanted heated, nothing to unload) need not rerun while its chunk
    // rectangles and the pool stay the same; a periodic full pass still catches keepWarm/owned changes.
    const key = this.settling;
    (key[0] = enter.x0), (key[1] = enter.y0), (key[2] = enter.x1), (key[3] = enter.y1);
    (key[4] = stay.x0), (key[5] = stay.y0), (key[6] = stay.x1), (key[7] = stay.y1);
    (key[8] = warm.x0), (key[9] = warm.y0), (key[10] = warm.x1), (key[11] = warm.y1);
    (key[12] = this.pool.revision ?? NaN), (key[13] = this.cold.size);
    if (this.pool.revision !== undefined && this.isSettled && sameKey(key, this.settled) && ++this.quiet < SETTLED_REFRESH) return;
    this.quiet = 0;
    this.isSettled = false;
    this.unsettled = false;
    const centreX = (bounds.minX + bounds.maxX) / 2 / chunkSize - 0.5;
    const centreY = (bounds.minY + bounds.maxY) / 2 / chunkSize - 0.5;
    const budget = this.budget;
    budget.left = this.options.budget;

    // Cool hot chunks the view has clearly left, and owned ones the run unloaded (heated again once back).
    this.hot.forEach(this.coolLeft);

    // Heat chunks in view, nearest first (an insertion sort: Array.prototype.sort allocates), loading what's missing within the budget.
    const wanted = this.wanted;
    empty(wanted);
    for (let cy = enter.y0; cy <= enter.y1; cy++) {
      for (let cx = enter.x0; cx <= enter.x1; cx++) {
        const key = spaceChunkKey(space, cx, cy);
        if (this.hot.has(key) || !exists(cx, cy)) continue;
        if (wanted.length >= this.wantedFar.length) {
          const far = new Float64Array(this.wantedFar.length * 2);
          far.set(this.wantedFar);
          this.wantedFar = far;
        }
        const far = this.wantedFar, d = (cx - centreX) ** 2 + (cy - centreY) ** 2;
        let j = wanted.length;
        wanted.push(key);
        while (j > 0 && far[j - 1] > d) (far[j] = far[j - 1]), (wanted[j] = wanted[j - 1]), j--;
        far[j] = d;
        wanted[j] = key;
      }
    }
    let settled = true;
    for (let i = 0; i < wanted.length; i++) {
      const key = wanted[i];
      if (!this.ensure(key, budget)) {
        // Owned chunks wait for the run to load them, which changes the pool revision.
        if (!owned(chunkX(key), chunkY(key))) settled = false;
        continue;
      }
      this.hot.add(key);
      this.pool.setTier(chunkX(key), chunkY(key), Tier.Hot, this.options.snapshotEvery, space);
      this.options.onHot?.(chunkX(key), chunkY(key));
    }

    empty(wanted);

    // Unload chunks that are neither kept warm nor near the view.
    (this.pool.chunks as Map<number, { cx: number; cy: number; ready: boolean }>).forEach(this.unloadFar);
    if (settled && !this.unsettled && !this.unloading.size) {
      this.settled.set(key);
      this.isSettled = true;
    }
  }

  /** update's passes over the hot set and the pool (bound once: a for-of made an iterator an update). */
  private readonly coolLeft = (key: number) => {
    const cx = chunkX(key), cy = chunkY(key);
    if (inside(this.stay, cx, cy) && this.pool.chunks.has(key)) return;
    this.hot.delete(key);
    if (this.pool.chunks.has(key)) this.pool.setTier(cx, cy, Tier.Warm, 0, this.options.space);
    this.options.onCool?.(cx, cy);
  };

  private readonly unloadFar = (state: { cx: number; cy: number; ready: boolean }, key: number) => {
    const { space, keepWarm, owned } = this.options;
    if (keySpace(key) !== space || this.hot.has(key) || this.unloading.has(key)) return;
    if (!state.ready) {
      this.unsettled = true;
      return;
    }
    if (keepWarm(state.cx, state.cy) || owned(state.cx, state.cy) || inside(this.warm, state.cx, state.cy)) return;
    this.unsettled = true;
    this.unloading.add(key);
    this.pool.unload(state.cx, state.cy, space).then(
      (bytes) => {
        this.unloading.delete(key);
        this.cold.set(key, bytes);
      },
      () => this.unloading.delete(key)
    );
  };
}
