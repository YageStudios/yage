/**
 * A Map that holds at most `capacity` entries, least recently used out first: `get` and `set`
 * make an entry the most recent (`has` and iteration only look), and setting one past capacity
 * drops the oldest, handing it to `onEvict` (to free what it owns). Iteration runs oldest first.
 *
 * The standard cache: bounded, so memory stays flat however long the game runs, and never cleared
 * wholesale when full, so the working set stays warm instead of every entry being rebuilt at once.
 */
export class LruMap<K, V> extends Map<K, V> {
  constructor(
    readonly capacity: number,
    private readonly onEvict?: (key: K, value: V) => void,
  ) {
    super();
    if (!(capacity >= 1)) throw new Error(`LruMap capacity must be at least 1, not ${capacity}`);
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: K, value: V): this {
    // Map's constructor sets nothing here (no entries are passed), so capacity is always defined.
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.capacity) {
      const [oldest, dropped] = super.entries().next().value as [K, V];
      super.delete(oldest);
      this.onEvict?.(oldest, dropped);
    }
    return this;
  }
}

/**
 * LruMap's policy (get and set make an entry the most recent; past capacity the oldest goes, to
 * `onEvict`) for a hot cache that is only looked up: a hit moves the entry in a linked list of
 * slots instead of deleting and re-adding its key, so the key map changes only on a miss (Map
 * deletes leave holes that rebuild its table). Not a Map: nothing iterates or serializes it.
 */
export class LruCache<K, V> {
  private readonly slots = new Map<K, number>();
  private readonly keys: K[] = [];
  private readonly values: V[] = [];
  /** Slot links, toward the newest (`newer`) and the oldest (`older`); -1 at the ends. */
  private readonly newer: Int32Array;
  private readonly older: Int32Array;
  private newest = -1;
  private oldest = -1;

  constructor(
    readonly capacity: number,
    private readonly onEvict?: (key: K, value: V) => void,
  ) {
    if (!(capacity >= 1) || !Number.isInteger(capacity)) throw new Error(`LruCache capacity must be a whole number at least 1, not ${capacity}`);
    this.newer = new Int32Array(capacity);
    this.older = new Int32Array(capacity);
  }

  get size() {
    return this.slots.size;
  }

  has(key: K) {
    return this.slots.has(key);
  }

  get(key: K): V | undefined {
    const slot = this.slots.get(key);
    if (slot === undefined) return undefined;
    this.touch(slot);
    return this.values[slot];
  }

  set(key: K, value: V): this {
    let slot = this.slots.get(key);
    if (slot !== undefined) {
      this.values[slot] = value;
      this.touch(slot);
      return this;
    }
    if (this.slots.size < this.capacity) slot = this.slots.size;
    else {
      slot = this.oldest;
      this.unlink(slot);
      const key = this.keys[slot];
      const dropped = this.values[slot];
      this.slots.delete(key);
      this.onEvict?.(key, dropped);
    }
    this.keys[slot] = key;
    this.values[slot] = value;
    this.slots.set(key, slot);
    this.link(slot);
    return this;
  }

  /** Forgets every entry (not handed to `onEvict`). */
  clear() {
    this.slots.clear();
    this.keys.fill(undefined as K);
    this.values.fill(undefined as V);
    this.newest = this.oldest = -1;
  }

  /** Makes a slot the newest. */
  private touch(slot: number) {
    if (slot === this.newest) return;
    this.unlink(slot);
    this.link(slot);
  }

  private unlink(slot: number) {
    const newer = this.newer[slot];
    const older = this.older[slot];
    if (newer >= 0) this.older[newer] = older;
    else this.newest = older;
    if (older >= 0) this.newer[older] = newer;
    else this.oldest = newer;
  }

  private link(slot: number) {
    this.newer[slot] = -1;
    this.older[slot] = this.newest;
    if (this.newest >= 0) this.newer[this.newest] = slot;
    else this.oldest = slot;
    this.newest = slot;
  }
}
