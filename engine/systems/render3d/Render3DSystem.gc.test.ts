import { addComponent, addEntity, createWorld, getSystem } from "minecs";
import { expect, it } from "vitest";
import { expectZeroGC } from "yage/testing/gc";
import type { GameModel, ReadOnlyGameModel } from "../../game/GameModel";
import { Camera3D } from "../../schemas/render3d/Camera3D";
import { Mesh3D } from "../../schemas/render3d/Mesh3D";
import { Transform3D } from "../../schemas/physics3d";
import { Render3DSystem } from "./Render3DSystem";

it("draws the visible mesh at its current pose", async () => {
  const model = createWorld(16) as GameModel;
  model.getTypedUnsafe = model;
  const camera = addEntity(model), id = addEntity(model);
  addComponent(model, Camera3D, camera, {width: 800, height: 600});
  addComponent(model, Mesh3D, id, {asset: "cube"});
  addComponent(model, Transform3D, id, {x: 1.25});
  const system = getSystem(model, Render3DSystem);
  let drawn = 0;
  system.attach({render(_, __, items) { if (items[0].entity === id) drawn++; }});
  await expectZeroGC(function draw() { system.run(model as unknown as ReadOnlyGameModel, camera); }, {warmup: 20000, label: "Render3DSystem"});
  expect(drawn).toBeGreaterThan(1000);
});
