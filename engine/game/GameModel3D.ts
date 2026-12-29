import { GameModel } from "./GameModel";
import { initPhysics3D } from "../systems/physics3d/index";
import { Physics3D, Collisions3D } from "../schemas/physics3d/index";
import { Camera3D } from "../schemas/render3d/Camera3D";
import { Render3DSystem, type RenderBackend3D } from "../systems/render3d/Render3DSystem";

export type ModelOptions3D = Parameters<typeof GameModel>[0] & {
  gravity?: { x: number; y: number; z: number };
};

/** Await once during startup. Additional rooms use the same loaded WASM,
 * with independent physics, resource and draw-system instances. */
export async function createGameModel3D(options: ModelOptions3D) {
  await initPhysics3D();
  return createReadyModel3D(options);
}
export function createReadyModel3D({ gravity, ...options }: ModelOptions3D) {
  const model = GameModel(options);
  const core = model.coreEntity;
  if (!model.hasComponent(Collisions3D, core)) model.addComponent(Collisions3D, core);
  if (!model.hasComponent(Physics3D, core)) {
    model.addComponent(
      Physics3D,
      core,
      gravity
        ? {
            gravityX: gravity.x,
            gravityY: gravity.y,
            gravityZ: gravity.z,
          }
        : {}
    );
  }
  if (!model.hasComponent(Camera3D, core)) model.addComponent(Camera3D, core);
  return model;
}

export function attachRenderer3D(model: GameModel, renderer: RenderBackend3D) {
  const system = model.getSystem(Render3DSystem);
  system.attach(renderer);
  return () => system.detach();
}
export function drawFrame3D(
  model: GameModel,
  frame: Pick<Camera3D, "view" | "width" | "height" | "dt">,
  cameraId = model.coreEntity
) {
  Object.assign(model.getTypedUnsafe(Camera3D, cameraId), frame);
  model.stepDraw();
}
