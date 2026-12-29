import RAPIER from "@dimforge/rapier2d-deterministic-compat";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { addFixedBox, addFixedShape, createLeanProbe, liveLeanPhysicsWorlds, loadRapier } from "yage/physics/lean";

beforeAll(async () => {
  // test/setup.ts's fake window traps Rapier's wasm mid-step; workers and node have the real globals.
  vi.stubGlobal("window", globalThis);
  await loadRapier();
});

describe("lean probe", () => {
  test("a circular fixture leaves its bounding corners clear", () => {
    const probe = createLeanProbe(state => {
      addFixedShape(state, 0, 0, 10, 10, 0, true);
      expect(state.world!.colliders.len()).toBe(1);
      expect(state.world!.bodies.len()).toBe(0);
    })!;
    try {
      expect(probe.clear(9, 9, 1)).toBe(true);
      expect(probe.clear(8, 0, 1)).toBe(false);
    } finally { probe.free(); }
  });

  test("a ball walked into a wall stops at it, and one walked along it is not slowed", () => {
    // A wall along y = 20 (its top face), the ball above it.
    const probe = createLeanProbe((state) => addFixedBox(state, 0, 30, 100, 10))!;
    const into = probe.slide(0, 10, 3, 0, 20);
    expect(into.y).toBeLessThan(7.1);
    expect(into.y).toBeGreaterThan(6.5);
    expect(Math.abs(into.x)).toBeLessThan(0.01);
    const along = probe.slide(0, 16.5, 3, 10, 0);
    expect(along.x).toBeCloseTo(10, 1);
    probe.free();
  });

  test("walked straight into a turned wall, it is redirected along it, not stuck", () => {
    // A wall turned 45°, its face crossing below the ball.
    const probe = createLeanProbe((state) => addFixedBox(state, 0, 20, 100, 10, Math.PI / 4))!;
    let x = -20, y = -40;
    for (let i = 0; i < 40; i++) {
      const m = probe.slide(x, y, 3, 0, 2);
      x += m.x;
      y += m.y;
    }
    // It reached the wall and slid along it (sideways), still making way down.
    expect(Math.abs(x + 20)).toBeGreaterThan(5);
    expect(y).toBeGreaterThan(-35);
    probe.free();
  });

  test("clear: a ball off a wall or grazing it is clear, one sunk into it is not", () => {
    // A wall whose top face is y = 20.
    const probe = createLeanProbe((state) => addFixedBox(state, 0, 30, 100, 10))!;
    expect(probe.clear(0, 10, 3)).toBe(true);
    expect(probe.clear(0, 17, 3)).toBe(true);
    expect(probe.clear(0, 17, 4)).toBe(false);
    expect(probe.clear(0, 17, 3)).toBe(true);
    expect(probe.clear(0, 17.02, 3)).toBe(true);
    expect(probe.clear(0, 18.5, 3)).toBe(false);
    expect(probe.clear(0, 30, 3)).toBe(false);
    expect(probe.clear(200, 30, 3)).toBe(true);
    probe.free();
  });

  test("wall queries preserve cuboid clearance, casts and sliding across overlapping boxes", () => {
    const makeWall = (useFixedBox: boolean) => createLeanProbe(state => {
      for (const x of [-8, 8]) {
        if (useFixedBox) addFixedBox(state, x, 6, 10, 4);
        else state.world!.createCollider(RAPIER.ColliderDesc.cuboid(10, 4)
          .setTranslation(x, 6).setCollisionGroups(0x00010002).setFriction(0));
      }
    })!;
    const probe = makeWall(true), cuboids = makeWall(false);
    try {
      for (const x of [-10, -2, 0, 2, 10]) {
        expect(probe.clear(x, 6, 1)).toBe(cuboids.clear(x, 6, 1));
        expect(probe.cast(x, 6, 1, 20, 0)).toBe(cuboids.cast(x, 6, 1, 20, 0));
        expect(probe.cast(x, -5, 1, 0, 10)).toBeCloseTo(cuboids.cast(x, -5, 1, 0, 10), 3);
      }
      expect(probe.clear(0, 6, 1)).toBe(false);
      const along = probe.slide(-10, 0.98, 1, 20, 2);
      const reference = cuboids.slide(-10, 0.98, 1, 20, 2);
      expect(along.x).toBeCloseTo(reference.x, 1);
      expect(along.y).toBeCloseTo(reference.y, 1);
      expect(along.x).toBeGreaterThan(19.9);
    } finally { probe.free(); cuboids.free(); }
  });

  test("reuses the clearance shape until its radius changes and releases it with the probe", () => {
    const probe = createLeanProbe(() => {})!;
    const shapes = vi.spyOn(RAPIER.Ball.prototype, "intoRaw");
    try {
      probe.clear(0, 0, 2);
      const first = vi.spyOn(shapes.mock.results[0].value, "free");
      probe.clear(1, 0, 2);
      expect(shapes).toHaveBeenCalledTimes(1);
      probe.clear(1, 0, 3);
      expect(first).toHaveBeenCalledOnce();
      const second = vi.spyOn(shapes.mock.results[1].value, "free");
      probe.free();
      expect(second).toHaveBeenCalledOnce();
    } finally { shapes.mockRestore(); }
  });

  test("casts with changing radii release native shapes and reuse a repeated radius", () => {
    const probe = createLeanProbe(() => {})!;
    const shapes = vi.spyOn(RAPIER.Ball.prototype, "intoRaw");
    const frees = [];
    try {
      for (let i = 0; i < 64; i++) {
        const radius = 1.25 + i / 100;
        expect(probe.cast(0, 0, radius, 1, 0)).toBe(1);
        frees.push(vi.spyOn(shapes.mock.results[i].value, "free"));
        probe.cast(1, 0, radius, 1, 0);
      }
      expect(shapes).toHaveBeenCalledTimes(64);
      expect(frees.some(free => free.mock.calls.length)).toBe(true);
    } finally { probe.free(); shapes.mockRestore(); }
    for (const free of frees) expect(free).toHaveBeenCalledOnce();
  });

  test("frees its Rapier world", () => {
    const before = liveLeanPhysicsWorlds();
    createLeanProbe(() => {})!.free();
    expect(liveLeanPhysicsWorlds()).toBe(before);
  });
});
