import { describe, expect, it } from "vitest";
import { LruCache } from "../../engine/utils/lru";
import { NumLru } from "../../engine/utils/num-lru";

describe("NumLru", () => {
  it("reads typed key columns and applies the same recency policy", () => {
    const c = new NumLru<string>(2), keys = new Float64Array([2 ** 40 + 1, 2 ** 40 + 2, 2 ** 40 + 3]);
    c.set(keys[0], "a").set(keys[1], "b");
    expect(c.getAt(keys, 2)).toBeUndefined();
    expect(c.getAt(keys, 0)).toBe("a");
    c.set(keys[2], "c");
    expect(c.getAt(keys, 1)).toBeUndefined();
    expect(c.getAt(keys, 2)).toBe("c");
    expect(c.getAt(keys, 0)).toBe("a");
  });
  it("deletes oldest, newest, middle and last entries without changing survivors' recency", () => {
    const c = new NumLru<string>(4);
    c.set(10, "a").set(20, "b").set(30, "c").set(40, "d");
    expect(c.delete(20)).toBe(true);
    expect(c.delete(20)).toBe(false);
    expect(c.size).toBe(3);
    c.set(50, "e");
    expect(c.victim()).toBe("a");
    expect(c.delete(10)).toBe(true);
    expect(c.delete(50)).toBe(true);
    expect(c.get(30)).toBe("c");
    expect(c.get(40)).toBe("d");
    expect(c.delete(30)).toBe(true);
    expect(c.delete(40)).toBe(true);
    expect(c.size).toBe(0);
    expect(c.victim()).toBeUndefined();
    c.set(60, "f");
    expect(c.get(60)).toBe("f");
  });

  it("matches an LRU model through collisions, deletion, refill and clear", () => {
    const c = new NumLru<number>(37), model = new Map<number, number>(), keys = new Float64Array(1);
    let seed = 91;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let step = 0; step < 20000; step++) {
      const key = 2 ** 40 + (next() % 97) * 4096, action = next() % 7;
      if (action < 3) {
        c.set(key, step);
        model.delete(key); model.set(key, step);
        if (model.size > 37) model.delete(model.keys().next().value!);
      } else if (action < 5) {
        expect(c.delete(key)).toBe(model.delete(key));
      } else {
        const expected = model.get(key);
        keys[0] = key;
        expect(step & 1 ? c.getAt(keys, 0) : c.get(key)).toBe(expected);
        if (model.has(key)) { model.delete(key); model.set(key, expected!); }
      }
      if (step % 501 === 0) { c.clear(); model.clear(); }
      expect(c.size).toBe(model.size);
      expect(c.victim()).toBe(model.size < 37 ? undefined : model.values().next().value);
      // Check every survivor, with one assertion per state instead of hundreds of thousands of assertion objects.
      let allPresent = true;
      for (const key of model.keys()) if (!c.has(key)) allPresent = false;
      expect(allPresent).toBe(true);
    }
  });
  it("evicts the least recently used past capacity", () => {
    const c = new NumLru<string>(2);
    c.set(1, "a").set(2, "b");
    expect(c.get(1)).toBe("a");
    c.set(3, "c");
    expect(c.has(2)).toBe(false);
    expect(c.get(1)).toBe("a");
    expect(c.get(3)).toBe("c");
    expect(c.size).toBe(2);
  });

  it("hands over the value a miss would evict", () => {
    const c = new NumLru<{ v: number }>(2);
    expect(c.victim()).toBeUndefined();
    const a = { v: 1 };
    c.set(10, a).set(20, { v: 2 });
    expect(c.victim()).toBe(a);
    c.get(10);
    expect(c.victim()?.v).toBe(2);
  });

  it("keeps keys past the small-integer range apart", () => {
    const c = new NumLru<number>(8);
    const big = 2 ** 40;
    c.set(big + 1, 1).set(big + 1 + 2 ** 32, 2).set(1, 3);
    expect(c.get(big + 1)).toBe(1);
    expect(c.get(big + 1 + 2 ** 32)).toBe(2);
    expect(c.get(1)).toBe(3);
  });

  it("matches LruCache over a long seeded run with colliding keys", () => {
    const a = new NumLru<number>(37);
    const b = new LruCache<number, number>(37);
    let s = 12345;
    const next = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0);
    for (let i = 0; i < 20000; i++) {
      const key = (next() % 97) * 4096 + (i % 3 === 0 ? 2 ** 35 : 0);
      if (next() & 1) {
        a.set(key, i);
        b.set(key, i);
      } else expect(a.get(key)).toBe(b.get(key));
      expect(a.size).toBe(b.size);
    }
    a.clear();
    expect(a.size).toBe(0);
    expect(a.get(4096)).toBeUndefined();
  });
});
