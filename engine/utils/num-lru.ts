/**
 * LruCache's policy (get and set make an entry the most recent; past capacity the oldest goes) for
 * whole-number keys up to 2^53 (gids, chunk keys), in typed arrays. getAt keeps a typed key unboxed
 * through lookup; scalar get still accepts a number across a JavaScript call boundary.
 * A miss never grows or rebuilds a hash table
 * (a Map's deletes leave holes it later rebuilds). Open addressing with linear probing; a removed
 * key's run is shifted back, so there are no tombstones. `victim` hands a caller the value a miss is
 * about to evict, to refill in place instead of making a new one.
 *
 * Import as `yage/utils/num-lru`.
 */
export class NumLru<V> {
  /** Keys per slot of the table (`used` says which hold one). */
  private readonly tableKeys: Float64Array;
  /** Entry index (0..capacity-1) per slot of the table. */
  private readonly tableEntries: Int32Array;
  private readonly used: Uint8Array;
  private readonly mask: number;
  /** Per entry: its key, its value, and links toward the newest and the oldest (-1 at the ends). */
  private readonly keys: Float64Array;
  private readonly values: (V | undefined)[];
  private readonly newer: Int32Array;
  private readonly older: Int32Array;
  private newest = -1;
  private oldest = -1;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!(capacity >= 1) || !Number.isInteger(capacity)) throw new Error(`NumLru capacity must be a whole number at least 1, not ${capacity}`);
    let size = 16;
    while (size < capacity * 2) size *= 2;
    this.tableKeys = new Float64Array(size);
    this.tableEntries = new Int32Array(size);
    this.used = new Uint8Array(size);
    this.mask = size - 1;
    this.keys = new Float64Array(capacity);
    this.values = new Array<V | undefined>(capacity).fill(undefined);
    this.newer = new Int32Array(capacity);
    this.older = new Int32Array(capacity);
  }

  get size() {
    return this.count;
  }

  /** The table slot holding `key`, or the empty slot where it would go. */
  private slot(key: number) {
    const used = this.used, tableKeys = this.tableKeys, mask = this.mask;
    let i = hashOf(key) & mask;
    while (used[i] && tableKeys[i] !== key) i = (i + 1) & mask;
    return i;
  }

  /** Forwarding the double through slot()/hashOf() boxes it under the mid-tier JIT. */
  private slotAt(keys: Float64Array, at: number) {
    const key = keys[at], used = this.used, tableKeys = this.tableKeys, mask = this.mask;
    let i = Math.imul((key >>> 0) ^ Math.imul(Math.floor(key / 4294967296) | 0, 0x85ebca6b), 0x9e3779b1) & mask;
    while (used[i] && tableKeys[i] !== key) i = (i + 1) & mask;
    return i;
  }

  has(key: number) {
    return this.used[this.slot(key)] === 1;
  }

  /** `key`'s value (made the most recent), or undefined. */
  get(key: number): V | undefined {
    return this.take(this.slot(key));
  }

  /** Reads a key in typed storage without boxing it at the caller's argument boundary. */
  getAt(keys: Float64Array, at: number): V | undefined {
    return this.take(this.slotAt(keys, at));
  }

  private take(i: number): V | undefined {
    if (!this.used[i]) return undefined;
    const entry = this.tableEntries[i];
    this.touch(entry);
    return this.values[entry];
  }

  /** The value a `set` of a new key would evict now (the oldest, when full), else undefined. */
  victim(): V | undefined {
    return this.count < this.capacity ? undefined : this.values[this.oldest];
  }

  set(key: number, value: V): this {
    let i = this.slot(key);
    if (this.used[i]) {
      const entry = this.tableEntries[i];
      this.values[entry] = value;
      this.touch(entry);
      return this;
    }
    let entry: number;
    if (this.count < this.capacity) entry = this.count++;
    else {
      entry = this.oldest;
      this.unlink(entry);
      this.remove(this.keys[entry]);
      // The removal may have shifted the run `key` would have gone into.
      i = this.slot(key);
    }
    this.used[i] = 1;
    this.tableKeys[i] = key;
    this.tableEntries[i] = entry;
    this.keys[entry] = key;
    this.values[entry] = value;
    this.link(entry);
    return this;
  }

  /** Removes one entry, keeping the remaining entry indices dense for the next insertion. */
  delete(key: number): boolean {
    const slot = this.slot(key);
    if (!this.used[slot]) return false;
    const entry = this.tableEntries[slot];
    this.unlink(entry);
    this.remove(key);
    const last = --this.count;
    if (entry !== last) {
      const movedKey = this.keys[last];
      this.keys[entry] = movedKey;
      this.values[entry] = this.values[last];
      const newer = this.newer[last], older = this.older[last];
      this.newer[entry] = newer;
      this.older[entry] = older;
      if (newer >= 0) this.older[newer] = entry;
      else this.newest = entry;
      if (older >= 0) this.newer[older] = entry;
      else this.oldest = entry;
      this.tableEntries[this.slot(movedKey)] = entry;
    }
    this.values[last] = undefined;
    return true;
  }

  /** Forgets every entry. */
  clear() {
    if (!this.count) return;
    this.used.fill(0);
    this.values.fill(undefined);
    this.count = 0;
    this.newest = this.oldest = -1;
  }

  /** Takes `key` out of the table, shifting the rest of its probe run back over the gap. */
  private remove(key: number) {
    const used = this.used, tableKeys = this.tableKeys, tableEntries = this.tableEntries, mask = this.mask;
    let gap = this.slot(key);
    if (!used[gap]) return;
    let j = gap;
    for (;;) {
      j = (j + 1) & mask;
      if (!used[j]) break;
      const home = hashOf(tableKeys[j]) & mask;
      // Moved back only if its home is not cyclically within (gap, j].
      if (gap <= j ? home > gap && home <= j : home > gap || home <= j) continue;
      tableKeys[gap] = tableKeys[j];
      tableEntries[gap] = tableEntries[j];
      gap = j;
    }
    used[gap] = 0;
  }

  /** Makes an entry the newest. */
  private touch(entry: number) {
    if (entry === this.newest) return;
    this.unlink(entry);
    this.link(entry);
  }

  private unlink(entry: number) {
    const newer = this.newer[entry];
    const older = this.older[entry];
    if (newer >= 0) this.older[newer] = older;
    else this.newest = older;
    if (older >= 0) this.newer[older] = newer;
    else this.oldest = newer;
  }

  private link(entry: number) {
    this.newer[entry] = -1;
    this.older[entry] = this.newest;
    if (this.newest >= 0) this.newer[this.newest] = entry;
    else this.oldest = entry;
    this.newest = entry;
  }
}

/** A key's low and high 32 bits mixed (keys up to 2^53). */
const hashOf = (key: number) => Math.imul((key >>> 0) ^ Math.imul(Math.floor(key / 4294967296) | 0, 0x85ebca6b), 0x9e3779b1) >>> 0;
