import { addComponent, addEntity, createWorld, getSystem } from "minecs";
import { expect, it } from "vitest";
import { expectZeroGC } from "yage/testing/gc";
import type { GameModel } from "../../game/GameModel";
import { Physics3D, Collisions3D, Transform3D, RigidBody3D, Collider3D } from "../../schemas/physics3d";
import { initPhysics3D, getPhysics3D, BodySync3DSystem } from "./index";

it("steps and publishes a falling body", async () => {
  await initPhysics3D();
  const model = createWorld(16) as GameModel;
  model.getTypedUnsafe = model;
  model.getTyped = model;
  model.getSystem = system => getSystem(model, system);
  model.frameDt = 10;
  const core = model.coreEntity = addEntity(model);
  Object.assign(model, { hasComponent: () => true });
  addComponent(model, Collisions3D, core);
  addComponent(model, Physics3D, core);
  const id = addEntity(model);
  addComponent(model, Transform3D, id, {x: 1.5});
  addComponent(model, RigidBody3D, id, {vx: 1.25});
  addComponent(model, Collider3D, id);
  const physics = getPhysics3D(model);
  const sync = getSystem(model, BodySync3DSystem);
  try {
    await expectZeroGC(function syncFrame() { sync.run(model, id); }, {warmup: 20000, label: "BodySync3DSystem"});
    await expectZeroGC(function physicsFrame() { physics.run(model, core); }, {warmup: 20000, label: "Physics3DSystem"});
    expect(model(Transform3D, id).y).toBeLessThan(-100);
    expect(model(Transform3D, id).x).toBeGreaterThan(100);
  } finally {
    physics.cleanup();
  }
});
