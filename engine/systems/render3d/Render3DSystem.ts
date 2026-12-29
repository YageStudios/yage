import { System, DrawSystemImpl, defineQuery } from "minecs";
import type { ReadOnlyGameModel } from "../../game/GameModel";
import { Camera3D } from "../../schemas/render3d/Camera3D";
import { Mesh3D } from "../../schemas/render3d/Mesh3D";
import { Transform3D } from "../../schemas/physics3d/index";

const Camera3DSchema = Camera3D;
const Mesh3DSchema = Mesh3D;
const Transform3DSchema = Transform3D;

export type RenderItem3D = {
  entity: number;
  transform: Readonly<Transform3D>;
  mesh: Readonly<Mesh3D>;
};
export interface RenderBackend3D {
  render(
    world: ReadOnlyGameModel,
    camera: Readonly<Camera3D>,
    items: readonly RenderItem3D[],
    cameraId: number
  ): void;
}

/** Renderer backends are per model, never serialized. Query the scene once per draw. */
@System(Camera3D)
export class Render3DSystem extends DrawSystemImpl<ReadOnlyGameModel> {
  static frameMod = 1;
  private meshes = defineQuery([Transform3D, Mesh3D]);
  private items: RenderItem3D[] = [];
  private backend?: RenderBackend3D;
  attach(backend: RenderBackend3D) {
    this.backend = backend;
  }
  detach() {
    this.backend = undefined;
    this.items.length = 0;
  }
  run(world: ReadOnlyGameModel, cameraId: number) {
    const camera = world.getTypedUnsafe(Camera3DSchema, cameraId);
    if (!this.backend || !camera.enabled || !camera.width || !camera.height) return;
    const list = this.items;
    const entities = this.meshes(world);
    let count = 0;
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const mesh = world.getTypedUnsafe(Mesh3DSchema, entity);
      if (!mesh.visible) continue;
      const transform = world.getTypedUnsafe(Transform3DSchema, entity);
      const item = list[count++];
      if (item) {
        item.entity = entity;
        item.mesh = mesh;
        item.transform = transform;
      } else list.push({ entity, mesh, transform });
    }
    while (list.length > count) list.pop();
    this.backend.render(world, camera, list, cameraId);
  }
}
