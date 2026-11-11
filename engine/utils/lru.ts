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
