import { describe, expect, it } from "vitest";
import { LruMap } from "../../engine/utils/lru";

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
