import { empty } from "./empty";

/**
 * Sets and maps of small whole-number keys (slots, entity ids, tiles) that are emptied every frame.
 * A Map's or Set's clear rebuilds its table and refilling it grows it again, garbage every frame;
 * these mark each key with the epoch it was last added in, so clearing is one increment. They keep
 * an array slot per key up to the largest seen, so keys must stay small.
 *
 * Import as `yage/utils/stamped`.
 */

const grow = (a: Int32Array, key: number) => {
  const b = new Int32Array(Math.max(key + 1, a.length * 2));
  b.set(a);
  return b;
};
const checkKey = (key: number) => {
  if (!(key >= 0 && key === (key | 0))) throw new Error(`stamped: key ${key} is not a small whole number`);
};

/** A set of small whole numbers; `keys` lists them in the order first added since the last clear. */
export class StampedSet {
  private epoch = 1;
  private at: Int32Array;
  readonly keys: number[] = [];
  constructor(capacity = 64) {
    this.at = new Int32Array(capacity);
  }
  get size() {
    return this.keys.length;
  }
  clear() {
    this.epoch++;
    empty(this.keys);
  }
  has(key: number) {
    return key < this.at.length && this.at[key] === this.epoch;
  }
  add(key: number) {
    checkKey(key);
    if (key >= this.at.length) this.at = grow(this.at, key);
    if (this.at[key] !== this.epoch) {
      this.at[key] = this.epoch;
      this.keys.push(key);
    }
    return this;
  }
}

/** Small whole numbers to whole numbers (int32); `keys` lists them in the order first set since the last clear. */
export class StampedMap {
  private readonly set_: StampedSet;
  private values: Int32Array;
  constructor(capacity = 64) {
    this.set_ = new StampedSet(capacity);
    this.values = new Int32Array(capacity);
  }
  get keys(): readonly number[] {
    return this.set_.keys;
  }
  get size() {
    return this.set_.size;
  }
  clear() {
    this.set_.clear();
  }
  has(key: number) {
    return this.set_.has(key);
  }
  get(key: number) {
    return this.set_.has(key) ? this.values[key] : undefined;
  }
  set(key: number, value: number) {
    this.set_.add(key);
    if (key >= this.values.length) this.values = grow(this.values, key);
    this.values[key] = value;
    return this;
  }
}
