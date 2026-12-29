/**
 * Whole-number keys up to 2^32 (entity gids) to dense rows 0..count-1, in typed arrays: no Map, so
 * a key above the small-integer range is never boxed to look it up, and emptying is one increment.
 * Rows are handed out in order (`add`); the caller keeps its per-row data in its own typed arrays
 * indexed by row, and to drop rows compacts them itself and calls `reindex` with the keys left.
 *
 * Import as `yage/utils/u32-index`.
 */
export class U32Index {
  /** The key of each row, `count` of them. */
  keys: Uint32Array;
  count = 0;
  private epoch = 1;
  private stamps: Int32Array;
  private slotKeys: Uint32Array;
  private rows: Int32Array;
  private mask: number;

  constructor(capacity = 64) {
    let size = 16;
    while (size < capacity * 2) size *= 2;
    this.stamps = new Int32Array(size);
    this.slotKeys = new Uint32Array(size);
    this.rows = new Int32Array(size);
    this.mask = size - 1;
    this.keys = new Uint32Array(Math.max(8, capacity));
  }

  private slot(key: number) {
    const stamps = this.stamps, slotKeys = this.slotKeys, epoch = this.epoch, mask = this.mask;
    let h = Math.imul(key | 0, 0x9e3779b1) >>> 0;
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
      const keys = new Uint32Array(this.keys.length * 2);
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
  added = false;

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
    this.slotKeys = new Uint32Array(size);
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
