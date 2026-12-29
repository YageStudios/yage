import { U32Index } from "../utils/u32-index";
/**
 * Which way each streamed entity faces (LOOK in layer.ts: 0 at the viewer, 1 right, 2 away, 3 left),
 * kept between frames by gid: it turns the way it went once it has gone `step` world units from where it
 * last turned, and holds that while it stands (or shuffles less than a step), so a pause never snaps it
 * back to the viewer. Shared by every layer of a kind, so it keeps facing across a chunk hand-off.
 */
export class Facings {
  /** Rows by gid (typed: a gid past the small-integer range looked up in a Map was a new heap number). */
  private readonly index = new U32Index(256);
  private look_ = new Uint8Array(256);
  private x = new Float64Array(256);
  private y = new Float64Array(256);
  private seen = new Int32Array(256);
  private held = new Uint8Array(256);
  private writes = 0;

  constructor(readonly step: number) {}

  /** Entity `gid` is at world (x, y): its look, turned if it has gone a step since it last turned. */
  move(gid: number, x: number, y: number) {
    this.xy[0] = x;
    this.xy[1] = y;
    return this.moveTo(gid);
  }

  /** The point `move` takes, for `moveTo` (numbers passed in it: an optimised caller boxes none). */
  readonly xy = new Float64Array(2);

  /** `move` to the point in `xy`. */
  moveTo(gid: number) {
    const x = this.xy[0], y = this.xy[1];
    const row = this.index.add(gid);
    if (this.index.added) {
      if (row >= this.look_.length) this.grow();
      this.look_[row] = 0;
      this.x[row] = x;
      this.y[row] = y;
      this.seen[row] = this.writes;
      this.held[row] = 0;
      return 0;
    }
    this.seen[row] = this.writes;
    const dx = x - this.x[row];
    const dy = y - this.y[row];
    const d = dx * dx + dy * dy;
    if (d < this.step * this.step) return this.look_[row];
    // A jump (moved by the run, a teleport) turns it nowhere: it starts over from there. Held (`face`), it walks on as it faces.
    if (d < (this.step * JUMP) ** 2 && !this.held[row]) this.look_[row] = lookFrom(dx, dy, this.look_[row]);
    this.x[row] = x;
    this.y[row] = y;
    return this.look_[row];
  }

  /**
   * Entity `gid` turned to `look` and held so whichever way it walks (someone shooting faces their aim);
   * -1 lets it go, to turn the way it walks again. Nothing for an entity never seen.
   */
  face(gid: number, look: number) {
    const row = this.index.get(gid);
    if (row < 0) return;
    this.held[row] = look >= 0 ? 1 : 0;
    if (look >= 0) this.look_[row] = look;
  }

  /** Entity `gid`'s look (0 if it was never seen). */
  look(gid: number) {
    const row = this.index.get(gid);
    return row < 0 ? 0 : this.look_[row];
  }

  /** A snapshot written: now and then forget the entities long unseen. */
  wrote() {
    if (++this.writes % FORGET_EVERY) return;
    // Compact the rows still seen, in order, and index them again.
    const index = this.index, keys = index.keys, n = index.count, writes = this.writes;
    let kept = 0;
    for (let row = 0; row < n; row++) {
      if (writes - this.seen[row] > FORGET_AFTER) continue;
      if (kept !== row) {
        keys[kept] = keys[row];
        this.look_[kept] = this.look_[row];
        this.x[kept] = this.x[row];
        this.y[kept] = this.y[row];
        this.seen[kept] = this.seen[row];
        this.held[kept] = this.held[row];
      }
      kept++;
    }
    if (kept !== n) index.reindex(kept);
  }

  private grow() {
    const size = this.look_.length * 2;
    const look = new Uint8Array(size), x = new Float64Array(size), y = new Float64Array(size), seen = new Int32Array(size), held = new Uint8Array(size);
    look.set(this.look_), x.set(this.x), y.set(this.y), seen.set(this.seen), held.set(this.held);
    this.look_ = look, this.x = x, this.y = y, this.seen = seen, this.held = held;
  }
}

/** Past this many steps in one go it jumped rather than walked. */
const JUMP = 24;
/** How often (writes) to forget, and after how many unseen. */
const FORGET_EVERY = 256;
const FORGET_AFTER = 1024;

/**
 * The look for a step (dx, dy) on screen (y down): side on across the screen, away up it, at the viewer
 * down it. Near a diagonal it keeps the way it was (`was`), so a walk along one doesn't flicker.
 */
export const lookFrom = (dx: number, dy: number, was: number) => {
  const across = Math.abs(dx);
  const along = Math.abs(dy);
  const sideways = was === 1 || was === 3 ? across > 0.45 * along : across > 0.8 * along;
  if (sideways) return dx > 0 ? 1 : 3;
  return dy < 0 ? 2 : 0;
};
