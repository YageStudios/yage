import { describe, expect, it } from "vitest";
import { StampedMap, StampedSet } from "../../engine/utils/stamped";

describe("StampedSet", () => {
  it("adds, lists in first-added order and clears", () => {
    const s = new StampedSet(2);
    s.add(5).add(1).add(5).add(300);
    expect(s.keys).toEqual([5, 1, 300]);
    expect(s.has(300) && s.has(1) && !s.has(2) && !s.has(9999)).toBe(true);
    s.clear();
    expect(s.size).toBe(0);
    expect(s.has(5)).toBe(false);
    s.add(1);
    expect(s.keys).toEqual([1]);
  });
  it("refuses keys that are not small whole numbers", () => {
    expect(() => new StampedSet().add(-1)).toThrow();
    expect(() => new StampedSet().add(1.5)).toThrow();
  });
});

describe("StampedMap", () => {
  it("behaves as a Map of whole numbers across clears", () => {
    const m = new StampedMap(1);
    const ref = new Map<number, number>();
    for (let round = 0; round < 5; round++) {
      m.clear();
      ref.clear();
      for (let i = 0; i < 40; i++) {
        const k = (i * 37 + round * 11) % 97;
        m.set(k, i - round);
        ref.set(k, i - round);
      }
      expect([...m.keys]).toEqual([...ref.keys()]);
      for (let k = 0; k < 120; k++) expect(m.get(k)).toBe(ref.get(k));
    }
  });
});
