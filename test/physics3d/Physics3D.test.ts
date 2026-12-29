import { beforeAll, afterEach, expect, test } from "vitest";
import { makeTestGame, setupRealPhysicsGlobals } from "../helpers/realPhysics";
import { Collider3D, Collisions3D, Physics3D, RigidBody3D, Transform3D } from "yage/schemas/physics3d/index";
import { getPhysics3D, initPhysics3D } from "yage/systems/physics3d/index";
import type { GameModel } from "yage/game/GameModel";

setupRealPhysicsGlobals();
beforeAll(async () => { await Promise.all([initPhysics3D(), initPhysics3D()]); });

const active: GameModel[] = [];
function room(name = "physics3d") {
  const model = makeTestGame(name);
  model.addComponent(Physics3D, model.coreEntity);
  active.push(model);
  return model;
}

afterEach(() => {
  while (active.length) active.pop()!.destroy();
});

function spawn(model: GameModel, y: number, kind: RigidBody3D["kind"] = "dynamic") {
  const id = model.addEntity();
  model.addComponent(Transform3D, id, { y });
  model.addComponent(RigidBody3D, id, { kind });
  model.addComponent(Collider3D, id, { events: true });
  return id;
}

test("dynamic bodies fall under gravity, collide, write back and release on component removal", () => {
  const model = room(), physics = getPhysics3D(model);
  const floor = spawn(model, -0.5, "fixed"), box = spawn(model, 3);
  expect(physics.world.bodies.len()).toBe(2);
  const collisions = model.getTypedUnsafe(Collisions3D, model.coreEntity);
  let starts = 0;
  for (let i = 0; i < 240; ++i) {
    model.step(1000 / 120);
    for (const hit of collisions.events) {
      expect([hit.a, hit.b].sort()).toEqual([box, floor].sort());
      if (hit.started) ++starts;
    }
  }
  expect(starts).toBeGreaterThan(0);
  expect(model.getTypedUnsafe(Transform3D, box).y).toBeCloseTo(0.5, 1);
  expect(physics.world.timestep).toBeCloseTo(1 / 120);
  model.removeComponent(Collider3D, box);
  expect(physics.getBody(box)).toBeUndefined();
  model.addComponent(Collider3D, box, { shape: "ball", radius: 1 });
  // Minecs defers query removal when removing and re-adding in one tick.
  model.step();
  expect(physics.getBody(box)?.collider(0).radius()).toBe(1);
  model.removeEntity(floor);
  expect(physics.world.colliders.len()).toBe(1);
});

test("kinematic synchronization updates overlap, ray and sweep before the next physics step", () => {
  const model = room(), physics = getPhysics3D(model);
  const car = spawn(model, 1, "kinematic");
  const query = { x: 0, y: 1, z: 0, hx: 1, hy: 1, hz: 1 };
  expect(physics.queryCuboid(query).map(h => h.entity)).toEqual([car]);
  model.step();
  const pose = model.getTypedUnsafe(Transform3D, car);
  pose.x = 40;
  physics.sync(model, car);
  expect(physics.queryCuboid(query)).toHaveLength(0);
  expect(physics.queryCuboid({ ...query, x: 40 })).toHaveLength(1);
  const ray = { x: 10, y: 0, z: 0 };
  expect(physics.raycast(query, ray, 45)?.distance).toBeCloseTo(39.5);
  expect(physics.raycast(query, ray, 20)).toBeNull();
  expect(physics.castCuboid(query, { x: 50, y: 0, z: 0 })?.toi).toBeCloseTo(38.5 / 50);
  model.step();
  expect(physics.queryCuboid({ ...query, x: 40 })).toHaveLength(1);
  expect(physics.castCuboid(query, { x: 50, y: 0, z: 0 })?.toi).toBeCloseTo(38.5 / 50);
  model.getTypedUnsafe(Collider3D, car).enabled = false;
  physics.sync(model, car);
  expect(physics.raycast(query, ray, 45)).toBeNull();
});

test("static subcolliders respect masks, rotation, predicates, individual damage and entity cleanup", () => {
  const model = room(), physics = getPhysics3D(model);
  const building = model.addEntity();
  const shape = { x: 0, y: 0, z: 4, hx: 3, hy: 1, hz: 0.5, groups: (2 << 16) | 1 };
  const groups = (1 << 16) | 2;
  const [first] = physics.addStaticCuboids(building, [{ ...shape, tag: 18, yaw: Math.PI / 2 }]);
  physics.addStaticCuboids(building, [{ ...shape, z: 15, tag: 19 }]);
  const origin = { x: 0, y: 0, z: 0 }, direction = { x: 0, y: 0, z: 1 };
  for (let i = 0; i < 2; ++i) {
    if (i) physics.flush();
    expect(physics.queryCuboid(shape, undefined, groups).map(h => h.tag)).toEqual([18]);
    expect(physics.queryCuboid(shape, undefined, shape.groups)).toHaveLength(0);
    expect(physics.raycast(origin, direction, 20, undefined, groups)?.distance).toBeCloseTo(1);
    expect(physics.raycast(origin, direction, 20, h => h.tag === 19, groups)?.distance).toBeCloseTo(14.5);
    expect(physics.raycast(origin, direction, 20, undefined, shape.groups)).toBeNull();
  }
  physics.removeCollider(first);
  expect(physics.raycast(origin, direction, 20)?.tag).toBe(19);
  model.removeEntity(building);
  expect(physics.world.colliders.len()).toBe(0);
});

test("saved Rapier worlds restore independent body handles, fixture owners and deterministic motion", async () => {
  const original = room("first"), copy = room("second");
  const id = spawn(original, 9);
  const owner = original.addEntity();
  const [handle] = getPhysics3D(original).addStaticCuboids(owner, [
    { x: 0, y: -1, z: 0, hx: 5, hy: 1, hz: 5, tag: 123 },
  ]);
  for (let i = 0; i < 10; ++i) original.step();
  await copy.deserializeState(JSON.parse(JSON.stringify(original.serializeState())));
  expect(getPhysics3D(copy).getOwner(handle)?.tag).toBe(123);
  expect(getPhysics3D(copy).world).not.toBe(getPhysics3D(original).world);
  for (let i = 0; i < 120; ++i) {
    original.step();
    copy.step();
    expect(copy.getTypedUnsafe(Transform3D, id).y).toBe(original.getTypedUnsafe(Transform3D, id).y);
  }
  copy.destroy();
  original.step();
  expect(getPhysics3D(original).getBody(id)?.isValid()).toBe(true);
});

test("streaming fixtures neither advances the simulation clock nor loses sensor events", () => {
  const model = room(), physics = getPhysics3D(model);
  const box = spawn(model, 5);
  const trigger = spawn(model, 0, "kinematic");
  model.getTypedUnsafe(Collider3D, trigger).sensor = true;
  const owner = model.addEntity();
  physics.addStaticCuboids(owner, [{ x: 0, y: 0, z: 0, hx: 1, hy: 1, hz: 1 }]);
  const time = model.timeElapsed;
  physics.sync(model, trigger);
  physics.flush();
  expect(model.timeElapsed).toBe(time);
  expect(physics.getBody(box)?.translation().y).toBe(5);
  model.step();
  const collisions = model.getTypedUnsafe(Collisions3D, model.coreEntity);
  expect(collisions.events.some(e => e.started && [e.a,e.b].includes(trigger))).toBe(true);
  model.getTypedUnsafe(Transform3D, trigger).x = 15;
  model.step();
  expect(collisions.events.some(e => !e.started && [e.a,e.b].includes(trigger))).toBe(true);
  model.step();
  expect(collisions.events).toHaveLength(0);
});

test("published poses and velocities match Rapier after commands, gravity changes and impulses", () => {
  const model = room();
  const physics = getPhysics3D(model);
  const id = spawn(model, 5);
  const body = physics.getBody(id)!;
  const pose = model(Transform3D, id);
  const motion = model(RigidBody3D, id);
  Object.assign(pose, { x: 0.25, z: 1.5, qx: 0.6, qw: 0.8 });
  Object.assign(motion, { vx: 1.5, vy: 2.25, vz: -3.75, wx: 2, wy: -3, wz: 4, ccd: true });
  model(Physics3D, model.coreEntity).gravityZ = -8;
  for (let i = 0; i < 6; i++) {
    if (i === 1) body.applyImpulse({ x: 1, y: 3, z: 2 }, true);
    model.step(10);
    const q = body.rotation(), v = body.linvel(), w = body.angvel();
    expect(pose).toMatchObject({ ...body.translation(), qx: q.x, qy: q.y, qz: q.z, qw: q.w });
    expect(motion).toMatchObject({ vx: v.x, vy: v.y, vz: v.z, wx: w.x, wy: w.y, wz: w.z });
  }
  expect(body.isCcdEnabled()).toBe(true);
  expect(motion.vx).toBeGreaterThan(1.5);
  expect(physics.world.gravity.z).toBe(-8);
});
