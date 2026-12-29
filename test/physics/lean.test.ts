import RAPIER from "@dimforge/rapier2d-deterministic-compat";
import { addComponent, addEntity, Component, defaultValue, removeEntity, Schema, SerialMode, serializeWorld, stepWorld, System, type, type World } from "minecs";
import { beforeAll, describe, expect, test, vi } from "vitest";
import {
  addFixedBox,
  armLeanPhysics,
  LeanBody,
  LeanBodyKind,
  leanCast,
  leanPhysicsLive,
  leanPhysicsOf,
  LeanPhysicsSystem,
  LeanPhysics,
  leanPhysicsGuards,
  liveLeanPhysicsWorlds,
  loadRapier,
  rapierLoaded,
  releaseLeanPhysics,
  releaseLeanPhysicsState,
  seatLeanBody,
  setLeanStepBudget,
  tileSpeed,
} from "yage/physics/lean";
import { leanWorldType } from "yage/world/lean";

@Component("PhysicsTestPos")
class PhysicsTestPos extends Schema {
  @type("float32") @defaultValue(0) x: number;
  @type("float32") @defaultValue(0) y: number;
}

/** Walks every entity toward its goal at a fixed speed: the game's own movement, before contact. */
@Component("PhysicsTestGoal")
class PhysicsTestGoal extends Schema {
  @type("float32") @defaultValue(0) x: number;
  @type("float32") @defaultValue(0) y: number;
}

@System(LeanBody, PhysicsTestPos)
class Physics extends LeanPhysicsSystem {
  static depth = 10;
  static position = { component: PhysicsTestPos, x: "x", y: "y" };
}

const Kind = leanWorldType({
  size: 64,
  components: [PhysicsTestPos, PhysicsTestGoal, LeanBody],
  systems: [Physics],
  context: {
    components: [LeanPhysics],
    dispose(context, entity) {
      releaseLeanPhysicsState(context(LeanPhysics, entity));
    },
  },
});

const SPEED = 20;
const DT = 0.1;

const spawn = (world: World, x: number, y: number, gx: number, gy: number, body: Partial<LeanBody> = {}) => {
  const eid = addEntity(world);
  addComponent(world, PhysicsTestPos, eid, { x, y });
  addComponent(world, PhysicsTestGoal, eid, { x: gx, y: gy });
  addComponent(world, LeanBody, eid, { radius: 1, maxSpeed: SPEED * 1.5, ...body });
  return eid;
};

/** The game's step: move toward goals, then (armed) let Rapier resolve contact. */
const step = (world: World, armed = true, build?: (state: LeanPhysics) => void) => {
  const pos = world(PhysicsTestPos).store;
  const goal = world(PhysicsTestGoal).store;
  for (const eid of world.entitySparseSet.dense as number[]) {
    const dx = goal.x[eid] - pos.x[eid];
    const dy = goal.y[eid] - pos.y[eid];
    const d = Math.hypot(dx, dy);
    const travel = Math.min(d, SPEED * DT);
    if (d > 0) {
      pos.x[eid] += (dx / d) * travel;
      pos.y[eid] += (dy / d) * travel;
    }
  }
  if (armed) expect(armLeanPhysics(world, { dt: DT, build })).toBe(true);
  stepWorld(world);
};

const wall = (state: LeanPhysics) => addFixedBox(state, 10, 0, 1, 10);

beforeAll(async () => {
  // test/setup.ts's fake window traps Rapier's wasm mid-step; workers and node have the real globals.
  vi.stubGlobal("window", globalThis);
  await loadRapier();
});

describe("lean physics", () => {
  test("Rapier's step reads no real clock: performance stays the real one, read only by the step budget", () => {
    const world = Kind.create();
    const now = vi.spyOn(performance, "now");
    try {
      spawn(world, 0, 0, 5, 0);
      spawn(world, 1, 0, -5, 0);
      for (let i = 0; i < 32; i++) step(world);
      // Only the step budget's own two reads on one step in sixteen (stepLeanPhysics); Rapier's ~26 a step answer 0 off a clock of its own.
      expect(now).toHaveBeenCalledTimes(4);
      expect(typeof performance.timeOrigin).toBe("number");
    } finally {
      now.mockRestore();
      Kind.dispose(world);
    }
  });
  test("steps a dense chunk with more than sixteen thousand colliders", () => {
    const world = Kind.create(6000);
    try {
      for (let i = 0; i < 5377; i++) spawn(world, (i % 100) * 5, Math.floor(i / 100) * 5, (i % 100) * 5, Math.floor(i / 100) * 5,
        { kind: i < 1345 ? LeanBodyKind.Off : LeanBodyKind.Dynamic });
      expect(() => step(world, true, state => {
        for (let i = 0; i < 11747; i++) addFixedBox(state, (i % 128) * 5 + 2, Math.floor(i / 128) * 5 + 2, 0.1, 0.1);
      })).not.toThrow();
      expect(leanPhysicsOf(world).bodies!.size).toBe(5377);
    } finally { Kind.dispose(world); }
  });
  test("rejects invalid positions even on disabled bodies before passing them to Rapier", () => {
    const world = Kind.create();
    try {
      const eid = spawn(world, Number.NaN, 0, 0, 0, { kind: LeanBodyKind.Off });
      expect(armLeanPhysics(world, { dt: DT })).toBe(true);
      expect(() => stepWorld(world)).toThrow(`Invalid physics position for entity ${eid}: NaN, 0 (kind ${LeanBodyKind.Off})`);
      expect(leanPhysicsOf(world).bodies!.size).toBe(0);
      world(PhysicsTestPos).store.x[eid] = 0;
      expect(armLeanPhysics(world, { dt: DT })).toBe(true);
      expect(() => stepWorld(world)).not.toThrow();
    } finally { Kind.dispose(world); }
  });
  test("a body seated on arrival starts where it stood, not where its position already points", () => {
    const world = Kind.create();
    try {
      spawn(world, -20, 0, -20, 0);
      step(world);
      // Handed in standing at the origin, with the game already pointing it 8 ahead.
      const eid = spawn(world, 8, 0, 8, 0);
      seatLeanBody(world, eid, 0, 0);
      step(world);
      expect(world(PhysicsTestPos).store.x[eid]).toBeCloseTo(SPEED * 1.5 * DT, 3);
      // Already seated: a second call leaves the body alone.
      seatLeanBody(world, eid, -5, 0);
      step(world);
      expect(world(PhysicsTestPos).store.x[eid]).toBeCloseTo(SPEED * 1.5 * DT + SPEED * DT, 3);
    } finally { Kind.dispose(world); }
  });
  test("loads Rapier once without the asset loader", async () => {
    expect(rapierLoaded()).toBe(true);
    const again = await loadRapier();
    expect(again).toBe(await loadRapier());
  });

  test("a fixed box stops a walker; the walker keeps its own heading", () => {
    const world = Kind.create();
    const eid = spawn(world, 0, 0, 20, 0);
    for (let i = 0; i < 40; i++) step(world, true, wall);
    const x = world(PhysicsTestPos).store.x[eid];
    // Wall face at 9, body radius 1: no further than 8 (Rapier's contact skin aside).
    expect(x).toBeLessThan(8.05);
    expect(x).toBeGreaterThan(7.5);
    expect(world(LeanBody).store.reach[eid]).toBeLessThan(0.2);
    Kind.dispose(world);
  });

  test("a dynamic ball slides across the joint of two stepped mesh boxes like fixed cuboids", () => {
    const run = (mesh: boolean) => {
      const world = Kind.create();
      try {
        const eid = spawn(world, -12, 0, 20, 8);
        armLeanPhysics(world, { dt: DT, build(state) {
          for (const x of [-10, 10]) {
            if (mesh) addFixedBox(state, x, 6, 11, 4);
            else state.world!.createCollider(RAPIER.ColliderDesc.cuboid(11, 4)
              .setTranslation(x, 6).setCollisionGroups(0x00010002).setFriction(0));
          }
        } });
        for (let i = 0; i < 13; i++) step(world);
        const pos = world(PhysicsTestPos).store;
        return [pos.x[eid], pos.y[eid]];
      } finally { Kind.dispose(world); }
    };
    const [x, y] = run(true), [referenceX, referenceY] = run(false);
    expect(x).toBeGreaterThan(5);
    expect(y).toBeLessThan(1.05);
    expect(x).toBeCloseTo(referenceX, 1);
    expect(y).toBeCloseTo(referenceY, 1);
  });

  test("ground speed slows a walker where it stands, and only there", () => {
    const world = Kind.create();
    try {
      const slow = spawn(world, 0, 0, 100, 0);
      const fast = spawn(world, 0, 20, 100, 20);
      // Tiles 4 units square: the band x in [0, 40) at y < 8 is shallow water (tile 1), half speed.
      const columns = 32, tiles = new Uint8Array(columns * 8);
      for (let j = 0; j < 2; j++) for (let i = 0; i < 10; i++) tiles[j * columns + i] = 1;
      const speedAt = tileSpeed(tiles, columns, 4, [1, 0.5]);
      expect(speedAt(2, 2)).toBe(0.5);
      expect(speedAt(50, 2)).toBe(1);
      expect(speedAt(-1, 2)).toBe(1);
      const pos = world(PhysicsTestPos).store;
      for (let i = 0; i < 10; i++) {
        step(world, false);
        expect(armLeanPhysics(world, { dt: DT, speedAt })).toBe(true);
        stepWorld(world);
      }
      // Ten steps of 2 units: the dry walker covers 20, the wader half that.
      expect(pos.x[fast]).toBeCloseTo(20, 0);
      expect(pos.x[slow]).toBeGreaterThan(9);
      expect(pos.x[slow]).toBeLessThan(11.5);
      expect(world(LeanBody).store.reach[slow]).toBeLessThan(0.6);
      // The option lasts one step: unarmed with it, the next step goes at full speed.
      const before = pos.x[slow];
      step(world);
      expect(pos.x[slow] - before).toBeCloseTo(2, 0);
    } finally { Kind.dispose(world); }
  });

  test("walkers heading for the same spot push each other apart", () => {
    const world = Kind.create();
    const a = spawn(world, -5, 0, 0, 0);
    const b = spawn(world, 5, 0, 0, 0);
    for (let i = 0; i < 30; i++) step(world);
    const pos = world(PhysicsTestPos).store;
    expect(Math.hypot(pos.x[a] - pos.x[b], pos.y[a] - pos.y[b])).toBeGreaterThan(1.9);
    Kind.dispose(world);
  });

  test("kinematic bodies go exactly where they're put and shove dynamic ones; off bodies ignore contact", () => {
    const world = Kind.create();
    const k = spawn(world, -5, 0, 5, 0, { kind: LeanBodyKind.Kinematic });
    const d = spawn(world, 0, 0, 0, 0);
    const off = spawn(world, 0, 3, 20, 3, { kind: LeanBodyKind.Off });
    for (let i = 0; i < 10; i++) step(world, true, (state) => addFixedBox(state, 10, 3, 1, 1));
    const pos = world(PhysicsTestPos).store;
    expect(pos.x[k]).toBeCloseTo(5, 5);
    expect(pos.x[d]).toBeGreaterThan(6);
    expect(pos.x[off]).toBeCloseTo(20, 5);
    Kind.dispose(world);
  });

  test("a dominant body holds its spot against walkers; they go round it", () => {
    const world = Kind.create();
    const seated = spawn(world, 0, 0, 0, 0, { dominance: 1 });
    const walker = spawn(world, -6, 0.2, 6, 0.2);
    for (let i = 0; i < 40; i++) step(world);
    const pos = world(PhysicsTestPos).store;
    expect(Math.hypot(pos.x[seated], pos.y[seated])).toBeLessThan(0.05);
    expect(pos.x[walker]).toBeGreaterThan(5);
    Kind.dispose(world);
  });

  test("a body past its slack catches up through fixed colliders", () => {
    const world = Kind.create();
    const eid = spawn(world, 0, 0, 20, 0, { slack: 4 });
    // The game puts it far past the wall (a schedule that moved on): it ghosts through.
    world(PhysicsTestPos).store.x[eid] = 0;
    step(world, true, wall);
    world(PhysicsTestGoal).store.x[eid] = 20;
    world(PhysicsTestPos).store.x[eid] = 20;
    for (let i = 0; i < 40; i++) {
      world(PhysicsTestPos).store.x[eid] = 20;
      armLeanPhysics(world, { dt: DT });
      stepWorld(world);
    }
    expect(world(PhysicsTestPos).store.x[eid]).toBeCloseTo(20, 3);
    Kind.dispose(world);
  });

  test("unarmed steps never touch Rapier or the positions", () => {
    const world = Kind.create();
    const eid = spawn(world, 0, 0, 20, 0);
    for (let i = 0; i < 40; i++) step(world, false);
    expect(leanPhysicsLive(world)).toBe(false);
    expect(world(PhysicsTestPos).store.x[eid]).toBeCloseTo(20, 4);
    // Armed once, then unarmed again: the second step is the game's alone.
    step(world, true, wall);
    const x = world(PhysicsTestPos).store.x[eid];
    stepWorld(world);
    expect(world(PhysicsTestPos).store.x[eid]).toBe(x);
    Kind.dispose(world);
  });

  test("runs repeat exactly", () => {
    const run = () => {
      const world = Kind.create();
      for (let i = 0; i < 12; i++) spawn(world, (i % 4) * 2.5, Math.floor(i / 4) * 2.5, 15 - i, (i * 7) % 5);
      // Out-of-order removal and reuse of entity ids.
      removeEntity(world, 3);
      for (let i = 0; i < 25; i++) step(world, true, wall);
      spawn(world, 1, 1, 12, 0);
      for (let i = 0; i < 25; i++) step(world, true, wall);
      const bytes = new Uint8Array(serializeWorld(SerialMode.BINARY, world) as ArrayBuffer);
      Kind.dispose(world);
      return bytes;
    };
    expect(run()).toEqual(run());
  });

  test("membership churn between steps, and worlds stepped in turn, step as each world stepped alone", () => {
    const churn = (world: World, i: number) => {
      // Same count, different members: one arrives on a new id, then one leaves; or one leaves and
      // its id comes back in another spot of the dense array.
      if (i % 3 === 0) {
        spawn(world, (i % 7) * 1.5, 4, 14 - (i % 6), i % 4);
        removeEntity(world, (world.entitySparseSet.dense as number[])[i % 5]);
      } else if (i % 3 === 1) {
        removeEntity(world, (world.entitySparseSet.dense as number[])[(i * 3) % 7]);
        spawn(world, 2, (i % 5) * 1.5, 12, (i * 3) % 6);
      }
      if (i === 10) for (let k = 0; k < 20; k++) spawn(world, k % 5, 6 + Math.floor(k / 5), 3, 8 - k / 4);
      if (i === 20) for (let k = 0; k < 15; k++) removeEntity(world, (world.entitySparseSet.dense as number[])[k]);
    };
    const make = () => {
      const world = Kind.create();
      for (let i = 0; i < 12; i++) spawn(world, (i % 4) * 2.5, Math.floor(i / 4) * 2.5, 15 - i, (i * 7) % 5);
      return world;
    };
    const bytes = (world: World) => new Uint8Array(serializeWorld(SerialMode.BINARY, world) as ArrayBuffer);
    const alone = make();
    for (let i = 0; i < 30; i++) (churn(alone, i), step(alone, true, wall));
    const a = make(), b = make();
    for (let i = 0; i < 30; i++) {
      churn(a, i);
      step(a, true, wall);
      if (i % 2) step(b, true, wall);
    }
    for (let i = 0; i < 30; i++) if (!(i % 2)) step(b, true, wall);
    expect(bytes(a)).toEqual(bytes(alone));
    expect(leanPhysicsOf(a).bodies!.size).toBe(a.entitySparseSet.dense.length);
    for (const world of [alone, a, b]) Kind.dispose(world);
  });

  test("bodies go with their entities, and Rapier worlds are freed with their lean worlds", () => {
    const before = liveLeanPhysicsWorlds();
    const worlds = [Kind.create(), Kind.create(), Kind.create()];
    for (const world of worlds) {
      spawn(world, 0, 0, 5, 0);
      const gone = spawn(world, 3, 3, 5, 0);
      step(world, true, wall);
      expect(leanPhysicsOf(world).bodies!.size).toBe(2);
      expect(leanPhysicsOf(world).fixed).toBe(1);
      removeEntity(world, gone);
      expect(leanPhysicsOf(world).bodies!.size).toBe(1);
    }
    // Each lean world has its own Rapier world.
    expect(new Set(worlds.map((w) => leanPhysicsOf(w).world)).size).toBe(3);
    expect(liveLeanPhysicsWorlds()).toBe(before + 3);
    releaseLeanPhysics(worlds[0]);
    expect(leanPhysicsLive(worlds[0])).toBe(false);
    expect(liveLeanPhysicsWorlds()).toBe(before + 2);
    // Released and armed again: rebuilt from scratch.
    step(worlds[0], true, wall);
    expect(leanPhysicsOf(worlds[0]).bodies!.size).toBe(1);
    for (const world of worlds) Kind.dispose(world);
    expect(liveLeanPhysicsWorlds()).toBe(before);
  });
});

describe("lean physics guards", () => {
  /** A wall 4 wide (x 8..12) and tall: a body spawned in it is nearer its left face. */
  const thick = (state: LeanPhysics) => addFixedBox(state, 10, 0, 2, 10);

  test("varied body sizes release native clearance shapes on eviction and disposal", () => {
    const world = Kind.create(128);
    const intoRaw = RAPIER.Ball.prototype.intoRaw;
    const released: number[] = [];
    const raw = vi.spyOn(RAPIER.Ball.prototype, "intoRaw").mockImplementation(function (this: RAPIER.Ball) {
      const shape = intoRaw.call(this);
      // Body collider radii are integers. Clearance radii are 99% of each radius.
      if (!Number.isInteger(this.radius)) {
        const radius = this.radius;
        const free = shape.free.bind(shape);
        shape.free = () => { released.push(radius); free(); };
      }
      return shape;
    });
    try {
      for (let i = 1; i <= 48; i++) spawn(world, i * 120, 0, i * 120, 0, { radius: i });
      step(world, true, thick);
      expect(released.length).toBeGreaterThan(0);
    } finally { Kind.dispose(world); raw.mockRestore(); }
    expect(released).toHaveLength(48);
    expect(new Set(released).size).toBe(48);
  });

  test("a body spawned inside a wall is moved to the nearest free spot, logged once, and the step finishes", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const world = Kind.create();
    try {
      const before = leanPhysicsGuards().nudged;
      const a = spawn(world, 9, 0, 9, 0);
      const b = spawn(world, 9, 3, 9, 3);
      step(world, true, thick);
      const pos = world(PhysicsTestPos).store;
      // Out of the wall on its near side: clear of x 8 by the radius, give or take a ring.
      for (const eid of [a, b]) {
        expect(pos.x[eid]).toBeLessThanOrEqual(7.11);
        expect(pos.x[eid]).toBeGreaterThan(5.5);
      }
      expect(leanPhysicsGuards().nudged).toBe(before + 2);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("moved to the nearest free spot")).length).toBeLessThanOrEqual(1);
    } finally { Kind.dispose(world); warn.mockRestore(); }
  });

  test("a body inside walls with no free spot near passes through them until it is clear", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const world = Kind.create();
    try {
      const before = leanPhysicsGuards().stuck;
      // Deep in a block 200 across; it walks out to the right.
      const eid = spawn(world, 0, 0, 120, 0);
      const block = (state: LeanPhysics) => addFixedBox(state, 0, 0, 100, 100);
      step(world, true, block);
      expect(leanPhysicsGuards().stuck).toBe(before + 1);
      for (let i = 0; i < 60; i++) step(world, true, block);
      // Out past the block's face, and on walls again: walking back in stops at the face.
      expect(world(PhysicsTestPos).store.x[eid]).toBeGreaterThan(101);
      world(PhysicsTestGoal).store.x[eid] = 50;
      for (let i = 0; i < 20; i++) step(world, true, block);
      expect(world(PhysicsTestPos).store.x[eid]).toBeGreaterThan(100.5);
    } finally { Kind.dispose(world); warn.mockRestore(); }
  });

  test("casts out of an embedded box use solid faces, including walls added before the next step", () => {
    const world = Kind.create();
    try {
      armLeanPhysics(world, { dt: DT, build: state => addFixedBox(state, 0, 0, 5, 5) });
      expect(leanPhysicsOf(world).world!.getCollider(0).shapeType()).toBe(RAPIER.ShapeType.TriMesh);
      expect(leanCast(world, 2, 0, 1, 20, 0)).toBe(1);
      expect(leanCast(world, 2, 0, 1, -20, 0)).toBe(0);
      addFixedBox(leanPhysicsOf(world), 15, 0, 1, 5);
      expect(leanCast(world, 2, 0, 1, 20, 0)).toBeCloseTo(0.55, 3);
    } finally { Kind.dispose(world); }
  });

  test("walls added after the world first stepped are seen by the guard", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const world = Kind.create();
    try {
      step(world, true, wall);
      addFixedBox(leanPhysicsOf(world), -10, 0, 2, 10);
      const eid = spawn(world, -9, 0, -9, 0);
      step(world, true);
      // Out of the new wall (x -12..-8): past its right face or its left one.
      const x = world(PhysicsTestPos).store.x[eid];
      expect(x >= -7.01 || x <= -12.99).toBe(true);
    } finally { Kind.dispose(world); warn.mockRestore(); }
  });

  test("a step over budget is logged once and changes nothing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = (budget: number) => {
      setLeanStepBudget(budget);
      const world = Kind.create();
      for (let i = 0; i < 6; i++) spawn(world, i * 3, 9, 20, 0);
      for (let i = 0; i < 10; i++) step(world, true, thick);
      const bytes = new Uint8Array(serializeWorld(SerialMode.BINARY, world) as ArrayBuffer);
      Kind.dispose(world);
      return bytes;
    };
    try {
      const before = leanPhysicsGuards().slowSteps;
      const quick = run(1e9);
      const slow = run(-1);
      expect(slow).toEqual(quick);
      expect(leanPhysicsGuards().slowSteps).toBe(before + 10);
      expect(warn.mock.calls.filter(([m]) => String(m).includes("budget")).length).toBe(1);
    } finally { setLeanStepBudget(100); warn.mockRestore(); }
  });

  test("a crowd of off bodies on one spot steps at once (Rapier keeps no collider for them)", () => {
    const world = Kind.create(2500);
    try {
      // People parked on one spot: with a disabled collider each, Rapier's second step rebuilt its
      // query tree over 2000 equal boxes for minutes.
      for (let i = 0; i < 2000; i++) spawn(world, 5, 5, 5, 5, { kind: LeanBodyKind.Off });
      for (let i = 0; i < 3; i++) step(world, true, wall);
      expect((leanPhysicsOf(world).world!.colliders as any).raw.len()).toBe(1);
      // Turned on again, a body meets walls.
      const eid = 1;
      world(LeanBody).store.kind[eid] = LeanBodyKind.Dynamic;
      world(PhysicsTestGoal).store.x[eid] = 20;
      for (let i = 0; i < 20; i++) step(world, true, wall);
      expect(world(PhysicsTestPos).store.x[eid]).toBeLessThan(8.05);
    } finally { Kind.dispose(world); }
  });

  test("a fixed box that is not a finite box with positive extents is skipped", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const world = Kind.create();
    try {
      const before = leanPhysicsGuards().badBoxes;
      step(world, true, (state) => { addFixedBox(state, Number.NaN, 0, 1, 1); addFixedBox(state, 0, 0, 0, 1); wall(state); });
      expect(leanPhysicsGuards().badBoxes).toBe(before + 2);
      expect(leanPhysicsOf(world).fixed).toBe(1);
    } finally { Kind.dispose(world); warn.mockRestore(); }
  });
});
