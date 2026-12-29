import { describe, expect, it } from "vitest";
import { ChunkMap, ChunkSet, chunkKey } from "yage/streaming";

describe("ChunkMap", () => {
  it("looks chunks up by key and by coordinates alike", () => {
    const m = new ChunkMap<string>([[chunkKey(3, -4), "a"]]);
    m.set(chunkKey(-262144, 262143), "corner");
    m.setAt(0, 0, "origin");
    expect(m.get(chunkKey(3, -4))).toBe("a");
    expect(m.getAt(3, -4)).toBe("a");
    expect(m.getAt(-262144, 262143)).toBe("corner");
    expect(m.get(chunkKey(0, 0))).toBe("origin");
    expect(m.hasAt(-4, 3)).toBe(false);
    expect(m.size).toBe(3);
    m.set(chunkKey(3, -4), "b");
    expect(m.getAt(3, -4)).toBe("b");
    expect(m.delete(chunkKey(3, -4))).toBe(true);
    expect(m.hasAt(3, -4)).toBe(false);
    expect(m.deleteAt(0, 0)).toBe(true);
    expect(m.deleteAt(0, 0)).toBe(false);
    expect([...m.keys()]).toEqual([chunkKey(-262144, 262143)]);
    m.clear();
    expect(m.size).toBe(0);
    expect(m.getAt(-262144, 262143)).toBeUndefined();
  });
});

describe("ChunkSet", () => {
  it("holds chunks by key and answers by coordinates", () => {
    const s = new ChunkSet([chunkKey(1, 2)]);
    s.addAt(-7, 9);
    expect(s.has(chunkKey(-7, 9))).toBe(true);
    expect(s.hasAt(1, 2)).toBe(true);
    expect(s.hasAt(2, 1)).toBe(false);
    s.delete(chunkKey(1, 2));
    expect(s.hasAt(1, 2)).toBe(false);
    expect(s.deleteAt(-7, 9)).toBe(true);
    expect(s.size).toBe(0);
    s.addAt(5, 5);
    s.clear();
    expect(s.hasAt(5, 5)).toBe(false);
  });
});
