import { expect, test } from "vitest";
import { createWorld } from "minecs";
import { initRapier, makeTestGame, setupRealPhysicsGlobals } from "../helpers/realPhysics";
import { createGameModel3D } from "yage/game/GameModel3D";
import { InputManager } from "yage/inputs/InputManager";
import { PlayerEventManager } from "yage/inputs/PlayerEventManager";
import { Physics } from "yage/schemas/physics/Physics";
import { Transform } from "yage/schemas/entity/Transform";
import { RigidBox } from "yage/schemas/physics/RigidBox";
import { PhysicsSystem } from "yage/systems/physics/Physics";
import { Collider3D, RigidBody3D, Transform3D } from "yage/schemas/physics3d/index";
import { getPhysics3D } from "yage/systems/physics3d/index";

setupRealPhysicsGlobals();

test("2D and 3D simulations can share an entity and restore independently", async () => {
  await initRapier();
  const copy = makeTestGame("flat");
  copy.addComponent(Physics, copy.coreEntity);
  const flat = copy.serializeState();
  expect(flat).not.toHaveProperty("physics3d");
  const model = await createGameModel3D({
    world: createWorld(), roomId: "mixed", inputManager: new InputManager(),
    playerEventManager: new PlayerEventManager(), gravity: {x: 0, y: 0, z: -10},
  });
  try {
    expect(model.serializeState().physics).toBeUndefined();
    model.addComponent(Physics, model.coreEntity, {gravityY: -600});
    const id = model.addEntity();
    model.addComponent(Transform, id, {x: 10, y: 0});
    model.addComponent(RigidBox, id, {width: 10, height: 10, mass: 1});
    model.addComponent(Transform3D, id);
    model.addComponent(RigidBody3D, id);
    model.addComponent(Collider3D, id);
    for (let i = 0; i < 20; i++) model.step();
    expect(model(Transform, id).y).toBeLessThan(0);
    expect(model(Transform3D, id).z).toBeLessThan(0);
    expect(model(Transform3D, id).y).toBe(0);
    await copy.deserializeState(JSON.parse(JSON.stringify(model.serializeState())));
    model.step();
    copy.step();
    expect(copy(Transform, id).y).toBe(model(Transform, id).y);
    expect(copy(Transform3D, id).z).toBe(model(Transform3D, id).z);
    model.removeComponent(Collider3D, id);
    expect(getPhysics3D(model).getBody(id)).toBeUndefined();
    expect(model.getSystem(PhysicsSystem).getRigidBody(id).isValid()).toBe(true);
    await copy.deserializeState(flat);
    copy.step();
    expect(copy.serializeState()).not.toHaveProperty("physics3d");
    expect(() => getPhysics3D(copy).world).toThrow(/Physics3D/);
  } finally {
    model.destroy();
    copy.destroy();
  }
});
