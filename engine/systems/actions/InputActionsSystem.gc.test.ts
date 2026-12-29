import { addComponent, addEntity, createWorld, getSystem } from "minecs";
import { expect, it } from "vitest";
import { expectZeroGC } from "yage/testing/gc";
import type { GameModel } from "../../game/GameModel";
import { InputManager } from "../../inputs/InputManager";
import { PlayerInput } from "../../schemas/core/PlayerInput";
import { InputActions } from "../../schemas/actions/InputActions";
import { InputActionsSystem } from "./InputActionsSystem";

it("samples a held key and pointer", async () => {
  const model = createWorld(16) as GameModel;
  model.getTypedUnsafe = model;
  model.inputManager = new InputManager();
  model.inputManager.keyMap.set("gas", true);
  model.inputManager.setPointerState(10, 20, 1);
  const id = addEntity(model);
  addComponent(model, PlayerInput, id);
  addComponent(model, InputActions, id);
  const system = getSystem(model, InputActionsSystem);
  await expectZeroGC(function sample() { system.run(model, id); }, {warmup: 20000, label: "InputActionsSystem"});
  expect(model(PlayerInput, id).keyMap.has("gas")).toBe(true);
  expect(model(PlayerInput, id).mousePosition.x).toBe(10);
});
