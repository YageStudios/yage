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

/**
 * Any finite numbers (packed chunk keys and the like, too large for an array slot each) to numbers,
 * emptied by one increment: an open-addressed table of typed arrays whose slots carry the epoch they
 * were written in. It grows (doubling) to keep at most half full, and never shrinks, so a steady load
 * sets nothing new. NaN is a value like any other (callers use it for "none").
 */
export class StampedNumberMap {
  private epoch = 1;
  private count = 0;
  private stamps: Int32Array;
  private keys_: Float64Array;
  private values: Float64Array;
  constructor(capacity = 64) {
    let c = 16;
    while (c < capacity * 2) c *= 2;
    this.stamps = new Int32Array(c);
    this.keys_ = new Float64Array(c);
    this.values = new Float64Array(c);
  }
  get size() {
    return this.count;
  }
  clear() {
    this.epoch++;
    this.count = 0;
  }
  private slot(key: number) {
    const mask = this.stamps.length - 1;
    // Mixes the key's integer and fraction parts; probing is linear.
    let h = (Math.imul(key | 0, 0x9e3779b1) ^ Math.imul((key / 4294967296) | 0, 0x85ebca6b) ^ Math.imul(((key % 1) * 4294967296) | 0, 0xc2b2ae35)) >>> 0;
    for (;;) {
      const i = h & mask;
      if (this.stamps[i] !== this.epoch || this.keys_[i] === key) return i;
      h = i + 1;
    }
  }
  has(key: number) {
    return this.stamps[this.slot(key)] === this.epoch;
  }
  get(key: number) {
    const i = this.slot(key);
    return this.stamps[i] === this.epoch ? this.values[i] : undefined;
  }
  set(key: number, value: number) {
    let i = this.slot(key);
    if (this.stamps[i] !== this.epoch) {
      if ((this.count + 1) * 2 > this.stamps.length) {
        this.grow();
        i = this.slot(key);
      }
      this.stamps[i] = this.epoch;
      this.keys_[i] = key;
      this.count++;
    }
    this.values[i] = value;
    return this;
  }
  private grow() {
    const stamps = this.stamps, keys = this.keys_, values = this.values, epoch = this.epoch;
    const c = stamps.length * 2;
    this.stamps = new Int32Array(c);
    this.keys_ = new Float64Array(c);
    this.values = new Float64Array(c);
    for (let i = 0; i < stamps.length; i++) {
      if (stamps[i] !== epoch) continue;
      const j = this.slot(keys[i]);
      this.stamps[j] = epoch;
      this.keys_[j] = keys[i];
      this.values[j] = values[i];
    }
  }
}
