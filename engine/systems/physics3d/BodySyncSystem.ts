import { System, SystemImpl } from "minecs";
import type { GameModel } from "../../game/GameModel";
import { Transform3D, RigidBody3D, Collider3D } from "../../schemas/physics3d";
import { getPhysics3D } from "./Physics3DSystem";

/** Attach and release the Rapier body on entry to and exit from this query. */
@System(Transform3D, RigidBody3D, Collider3D)
export class BodySync3DSystem extends SystemImpl<GameModel> {
  static depth = 5;
  static frameMod = 1;
  private physics: ReturnType<typeof getPhysics3D>;

  init = (model: GameModel, entity: number): void => {
    this.physics = getPhysics3D(model);
    this.physics.sync(model, entity);
  };

  run = (model: GameModel, entity: number): void => {
    (this.physics ??= getPhysics3D(model)).sync(model, entity, true);
  };

  cleanup = (model: GameModel, entity: number): void => {
    getPhysics3D(model).removeBody(entity);
  };
}
