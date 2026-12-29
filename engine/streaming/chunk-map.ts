import { chunkKey, chunkX, chunkY } from "./coord";

/**
 * Maps and sets of chunks that also look chunks up by their coordinates. A packed chunk key
 * (`chunkKey`) is past 2^30, so it is not a small integer: a key computed (or read from a number
 * array) and handed to a Map lookup is boxed in a new HeapNumber on every call, garbage on every
 * per-frame lookup. These keep the plain Map/Set API keyed by chunk key (drop-in replacements) and
 * also an index by row then column, both small integers, for `getAt`/`hasAt`(cx, cy) lookups that
 * allocate nothing. Rows are dropped once empty. Coordinate lookups are for space-0 keys (`chunkKey`).
 *
 * Import from "yage/streaming".
 */
export class ChunkMap<V> extends Map<number, V> {
  private rows_?: Map<number, Map<number, V>>;
  constructor(entries?: Iterable<readonly [number, V]> | null) {
    super();
    if (entries) for (const [k, v] of entries) this.set(k, v);
  }
  private get rows() {
    return (this.rows_ ??= new Map());
  }
  override set(key: number, value: V) {
    super.set(key, value);
    const cy = chunkY(key);
    let row = this.rows.get(cy);
    if (!row) this.rows.set(cy, (row = new Map()));
    row.set(chunkX(key), value);
    return this;
  }
  override delete(key: number) {
    if (!super.delete(key)) return false;
    const cy = chunkY(key);
    const row = this.rows.get(cy);
    if (row) {
      row.delete(chunkX(key));
      if (!row.size) this.rows.delete(cy);
    }
    return true;
  }
  override clear() {
    if (!this.size) return;
    super.clear();
    this.rows.clear();
  }
  /** `get(chunkKey(cx, cy))`, without the key. */
  getAt(cx: number, cy: number) {
    return this.rows_?.get(cy)?.get(cx);
  }
  /** `has(chunkKey(cx, cy))`, without the key. */
  hasAt(cx: number, cy: number) {
    return this.rows_?.get(cy)?.has(cx) ?? false;
  }
  setAt(cx: number, cy: number, value: V) {
    return this.set(chunkKey(cx, cy), value);
  }
  deleteAt(cx: number, cy: number) {
    return this.hasAt(cx, cy) && this.delete(chunkKey(cx, cy));
  }
}

/** A set of chunks (keys), also looked up by coordinates; see ChunkMap. */
export class ChunkSet extends Set<number> {
  private rows_?: Map<number, Set<number>>;
  constructor(keys?: Iterable<number> | null) {
    super();
    if (keys) for (const k of keys) this.add(k);
  }
  private get rows() {
    return (this.rows_ ??= new Map());
  }
  override add(key: number) {
    super.add(key);
    const cy = chunkY(key);
    let row = this.rows.get(cy);
    if (!row) this.rows.set(cy, (row = new Set()));
    row.add(chunkX(key));
    return this;
  }
  override delete(key: number) {
    if (!super.delete(key)) return false;
    const cy = chunkY(key);
    const row = this.rows.get(cy);
    if (row) {
      row.delete(chunkX(key));
      if (!row.size) this.rows.delete(cy);
    }
    return true;
  }
  override clear() {
    if (!this.size) return;
    super.clear();
    this.rows.clear();
  }
  /** `has(chunkKey(cx, cy))`, without the key. */
  hasAt(cx: number, cy: number) {
    return this.rows_?.get(cy)?.has(cx) ?? false;
  }
  addAt(cx: number, cy: number) {
    return this.add(chunkKey(cx, cy));
  }
  deleteAt(cx: number, cy: number) {
    return this.hasAt(cx, cy) && this.delete(chunkKey(cx, cy));
  }
}
