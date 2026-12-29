/**
 * What a buffer was drawn from (ShadowPass's, LightPass's): the camera and every contributor's
 * state that drawing reads, a frame's worth in order, against the last frame's. Unchanged, the
 * buffer holds what drawing it again would: it's kept.
 */
export class FramePrint {
  // Kept across frames, never truncated: a frame's print writes over the last one's in place, so a print the same
  // length as the last allocates nothing (an array cut to length and grown again each frame reallocated its store).
  private values = new Float64Array(256);
  private refs: unknown[] = [];
  /** How many the last frame printed. */
  private lastN = 0;
  private lastR = 0;
  private n = 0;
  private r = 0;
  private same = false;
  private valid = false;
  /** The frame this is printing, and each object printed in it the frame it was last seen (`firstSight`). */
  private frame = 0;
  private readonly sighted = new WeakMap<object, number>();
  /**
   * Numbers to print, written here and printed with `nums`: a double (a matrix's, an alpha) handed to
   * a call is boxed into a new heap number, one written into this array is not.
   */
  readonly at = new Float64Array(16);
  begin() {
    this.n = 0;
    this.r = 0;
    this.frame++;
    this.same = this.valid;
    this.valid = true;
  }
  /**
   * Whether this frame hasn't printed `value` yet (arrays and textures shared by many, a layer's
   * uniform group, are printed once); it has now. Anything not an object is never seen.
   */
  firstSight(value: unknown) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return true;
    if (this.sighted.get(value) === this.frame) return false;
    this.sighted.set(value, this.frame);
    return true;
  }
  num(number: number) {
    // As stored (an absent field reads undefined: kept as NaN, and compared as kept).
    this.at[0] = number;
    this.nums(1);
  }
  /** Prints `at`'s first `count` numbers, in order. */
  nums(count: number) {
    const at = this.at;
    if (this.n + count > this.values.length) {
      const grown = new Float64Array(Math.max(this.values.length * 2, this.n + count));
      grown.set(this.values);
      this.values = grown;
    }
    const values = this.values;
    for (let k = 0; k < count; k++) {
      const value = at[k], n = this.n++;
      // Object.is: NaN is NaN, 0 is not -0.
      if (this.same) {
        const old = values[n];
        if (n >= this.lastN || (old === value ? old === 0 && 1 / old !== 1 / value : old === old || value === value)) this.same = false;
      }
      values[n] = value;
    }
  }
  ref(value: unknown) {
    if (this.same && (this.r >= this.lastR || this.refs[this.r] !== value)) this.same = false;
    this.refs[this.r++] = value;
  }
  /** Something this can't see into: drawn afresh this frame and the next. */
  poison() {
    this.same = false;
    this.valid = false;
  }
  /** Whether this frame's print is the last one's. */
  end() {
    const same = this.same && this.n === this.lastN && this.r === this.lastR;
    // Refs past this frame's are let go (not cut off: the array keeps its store).
    for (let i = this.r; i < this.lastR; i++) this.refs[i] = undefined;
    this.lastN = this.n;
    this.lastR = this.r;
    return same;
  }
  /** Draw afresh next frame. */
  reset() {
    this.valid = false;
  }
}
