/**
 * A Map that holds at most `capacity` entries, least recently used out first: `get` and `set`
 * make an entry the most recent (`has` and iteration only look), and setting one past capacity
 * drops the oldest, handing it to `onEvict` (to free what it owns). Iteration runs oldest first.
 *
 * The standard cache: bounded, so memory stays flat however long the game runs, and never cleared
 * wholesale when full, so the working set stays warm instead of every entry being rebuilt at once.
 */
export declare class LruMap<K, V> extends Map<K, V> {
    readonly capacity: number;
    private readonly onEvict?;
    constructor(capacity: number, onEvict?: ((key: K, value: V) => void) | undefined);
    get(key: K): V | undefined;
    set(key: K, value: V): this;
}
/**
 * LruMap's policy (get and set make an entry the most recent; past capacity the oldest goes, to
 * `onEvict`) for a hot cache that is only looked up: a hit moves the entry in a linked list of
 * slots instead of deleting and re-adding its key, so the key map changes only on a miss (Map
 * deletes leave holes that rebuild its table). Not a Map: nothing iterates or serializes it.
 */
export declare class LruCache<K, V> {
    readonly capacity: number;
    private readonly onEvict?;
    private readonly slots;
    private readonly keys;
    private readonly values;
    /** Slot links, toward the newest (`newer`) and the oldest (`older`); -1 at the ends. */
    private readonly newer;
    private readonly older;
    private newest;
    private oldest;
    constructor(capacity: number, onEvict?: ((key: K, value: V) => void) | undefined);
    get size(): number;
    has(key: K): boolean;
    get(key: K): V | undefined;
    set(key: K, value: V): this;
    /** Forgets every entry (not handed to `onEvict`). */
    clear(): void;
    /** Makes a slot the newest. */
    private touch;
    private unlink;
    private link;
}
