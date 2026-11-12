/**
 * A small direct-mapped memo keyed by up to three int32s (chunk coordinates, and an index within the
 * chunk), kept in front of a cache keyed by a packed chunk key. A packed key (coord.ts chunkKey) is past
 * the small-integer range, so every Map lookup with it is a fresh heap number; the memo's lookup reads
 * typed arrays and makes nothing. Each slot holds the last value set there, so the memo answers only
 * what its cache would (the caller sets both), and it never holds more than its `size` values.
 */
export class ChunkMemo<V> {
  private readonly xs: Int32Array;
  private readonly ys: Int32Array;
  private readonly ks: Int32Array;
  private readonly held: Uint8Array;
  private readonly values: (V | undefined)[];
  private readonly mask: number;

  /** `size` is rounded up to a power of two. */
  constructor(size = 256) {
    let n = 1;
    while (n < size) n *= 2;
    this.mask = n - 1;
    this.xs = new Int32Array(n);
    this.ys = new Int32Array(n);
    this.ks = new Int32Array(n);
    this.held = new Uint8Array(n);
    this.values = new Array<V | undefined>(n).fill(undefined);
  }

  private slot(x: number, y: number, k: number) {
    let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(k, 0xc2b2ae35);
    h ^= h >>> 15;
    return h & this.mask;
  }

  /** Whether (x, y, k) is held (its value may be undefined). */
  has(x: number, y: number, k = 0) {
    const i = this.slot(x, y, k);
    return this.held[i] === 1 && this.xs[i] === x && this.ys[i] === y && this.ks[i] === k;
  }

  /** The value held for (x, y, k), or undefined. */
  get(x: number, y: number, k = 0): V | undefined {
    const i = this.slot(x, y, k);
    return this.held[i] === 1 && this.xs[i] === x && this.ys[i] === y && this.ks[i] === k ? this.values[i] : undefined;
  }

  /** Holds `value` for (x, y, k), in place of whatever shared its slot. */
  set(x: number, y: number, k: number, value: V) {
    const i = this.slot(x, y, k);
    this.xs[i] = x;
    this.ys[i] = y;
    this.ks[i] = k;
    this.held[i] = 1;
    this.values[i] = value;
  }

  /** Drops (x, y, k) if held. */
  delete(x: number, y: number, k = 0) {
    const i = this.slot(x, y, k);
    if (this.held[i] === 1 && this.xs[i] === x && this.ys[i] === y && this.ks[i] === k) {
      this.held[i] = 0;
      this.values[i] = undefined;
    }
  }

  /** Drops everything. */
  clear() {
    this.held.fill(0);
    this.values.fill(undefined);
  }
}
