/**
 * Whole-number keys up to 2^53 (chunk keys, which pass 2^38: past the small-integer range a Map
 * boxes each one it is asked for) to dense rows 0..count-1, in typed arrays. The same shape as
 * U32Index (yage/utils/u32-index): rows handed out in order (`add`), per-row data in the caller's
 * own typed arrays, emptied with one increment, and compacted by the caller then `reindex`.
 *
 * Import as `yage/utils/key-index`.
 */
export class KeyIndex {
  /** The key of each row, `count` of them. */
  keys: Float64Array;
  count = 0;
  /** Whether the last `add` made a new row. */
  added = false;
  private epoch = 1;
  private stamps: Int32Array;
  private slotKeys: Float64Array;
  private rows: Int32Array;
  private mask: number;

  constructor(capacity = 64) {
    let size = 16;
    while (size < capacity * 2) size *= 2;
    this.stamps = new Int32Array(size);
    this.slotKeys = new Float64Array(size);
    this.rows = new Int32Array(size);
    this.mask = size - 1;
    this.keys = new Float64Array(Math.max(8, capacity));
  }

  private slot(key: number) {
    const stamps = this.stamps, slotKeys = this.slotKeys, epoch = this.epoch, mask = this.mask;
    // The low and high 32 bits mixed (a key's low bits alone repeat across rows of chunks).
    let h = Math.imul((key >>> 0) ^ Math.imul(Math.floor(key / 4294967296) | 0, 0x85ebca6b), 0x9e3779b1) >>> 0;
    for (;;) {
      const i = h & mask;
      if (stamps[i] !== epoch || slotKeys[i] === key) return i;
      h = i + 1;
    }
  }

  /** `key`'s row, or -1. */
  get(key: number): number {
    const i = this.slot(key);
    return this.stamps[i] === this.epoch ? this.rows[i] : -1;
  }

  /** Whether `key` has a row. */
  has(key: number): boolean {
    return this.stamps[this.slot(key)] === this.epoch;
  }

  /** `key`'s row, added as the next row when it has none (then `added` is true until the next call). */
  add(key: number): number {
    let i = this.slot(key);
    this.added = false;
    if (this.stamps[i] === this.epoch) return this.rows[i];
    if ((this.count + 1) * 2 > this.stamps.length) {
      this.grow();
      i = this.slot(key);
    }
    const row = this.count++;
    if (row >= this.keys.length) {
      const keys = new Float64Array(this.keys.length * 2);
      keys.set(this.keys);
      this.keys = keys;
    }
    this.keys[row] = key;
    this.stamps[i] = this.epoch;
    this.slotKeys[i] = key;
    this.rows[i] = row;
    this.added = true;
    return row;
  }

  /** Forgets every key. */
  clear() {
    this.count = 0;
    if (++this.epoch === 0x7fffffff) {
      this.stamps.fill(0);
      this.epoch = 1;
    }
  }

  /** After the caller compacted its rows: the first `count` of `keys` (rows in order) are the keys now. */
  reindex(count: number) {
    this.clear();
    const keys = this.keys;
    for (let row = 0; row < count; row++) {
      const key = keys[row];
      const i = this.slot(key);
      this.stamps[i] = this.epoch;
      this.slotKeys[i] = key;
      this.rows[i] = row;
    }
    this.count = count;
  }

  private grow() {
    const size = this.stamps.length * 2;
    this.stamps = new Int32Array(size);
    this.slotKeys = new Float64Array(size);
    this.rows = new Int32Array(size);
    this.mask = size - 1;
    this.epoch = 1;
    const count = this.count;
    for (let row = 0; row < count; row++) {
      const key = this.keys[row];
      const i = this.slot(key);
      this.stamps[i] = 1;
      this.slotKeys[i] = key;
      this.rows[i] = row;
    }
  }
}
