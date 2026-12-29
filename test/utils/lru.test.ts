import { describe, expect, it } from "vitest";
import { LruCache, LruMap } from "../../engine/utils/lru";

describe("LruMap", () => {
  it("drops the least recently used past capacity, a get counting as use", () => {
    const dropped: string[] = [];
    const lru = new LruMap<string, number>(2, (key) => dropped.push(key));
    lru.set("a", 1).set("b", 2);
    expect(lru.get("a")).toBe(1);
    lru.set("c", 3);
    expect([...lru.keys()]).toEqual(["a", "c"]);
    expect(dropped).toEqual(["b"]);
  });

  it("has and iteration only look; setting again refreshes", () => {
    const lru = new LruMap<string, number>(2);
    lru.set("a", 1).set("b", 2);
    expect(lru.has("a")).toBe(true);
    lru.set("c", 3);
    expect(lru.has("a")).toBe(false);
    lru.set("b", 20).set("d", 4);
    expect([...lru]).toEqual([["b", 20], ["d", 4]]);
    expect(lru.get("x")).toBeUndefined();
  });

  it("refuses a capacity below one", () => {
    expect(() => new LruMap(0)).toThrow();
  });
});

describe("LruCache", () => {
  it("evicts as LruMap does, a get counting as use", () => {
    const dropped: string[] = [];
    const cache = new LruCache<string, number>(2, (key) => dropped.push(key));
    const map = new LruMap<string, number>(2);
    const ops: [string, number?][] = [["a", 1], ["b", 2], ["a"], ["c", 3], ["b"], ["d", 4], ["c"], ["e", 5], ["e", 6], ["f", 7], ["e"]];
    for (const [key, value] of ops) {
      if (value === undefined) expect(cache.get(key)).toBe(map.get(key));
      else {
        cache.set(key, value);
        map.set(key, value);
      }
      for (const k of "abcdef") expect(cache.has(k)).toBe(map.has(k));
    }
    expect(dropped).toEqual(["b", "a", "d", "c"]);
    expect(cache.size).toBe(2);
  });

  it("refuses a capacity below one", () => {
    expect(() => new LruCache(0)).toThrow();
  });
});
