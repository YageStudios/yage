import { System, createWorld } from "minecs";
import { test, expect } from "vitest";
import { GameModel } from "yage/game/GameModel";
import { InputManager, InputEventType } from "yage/inputs/InputManager";
import { PlayerEventManager } from "yage/inputs/PlayerEventManager";
import { InputActions } from "yage/schemas/actions/InputActions";
import { PlayerInput } from "yage/schemas/core/PlayerInput";
import {
  InputCommandSystem,
  dispatchInputAction,
  bindInputActions,
  queueInputAction,
  resetInputActions,
  takeInputActions,
} from "yage/systems/actions/index";

function fixture(inputManager = new InputManager()) {
  const world = GameModel({
    roomId: "actions",
    world: createWorld(64),
    inputManager,
    playerEventManager: new PlayerEventManager(),
  });
  const player = world.addEntity();
  world.addComponent(PlayerInput, player);
  world.addComponent(InputActions, player);
  return {
    world,
    player,
    manager: inputManager,
    actions: world.getTypedUnsafe(InputActions, player),
    input: world.getTypedUnsafe(PlayerInput, player),
  };
}

test("held buttons and pointer state advance with the ECS while subframe taps survive once", () => {
  const local = fixture();
  const { world, manager, actions, input } = local;
  const detach = bindInputActions(manager, () => local);
  manager.dispatchEvent("tap", true, InputEventType.KEYBOARD);
  manager.dispatchEvent("tap", false, InputEventType.KEYBOARD);
  manager.dispatchEvent("gas", true, InputEventType.TOUCH);
  manager.setPointerState(14, 28, 1);
  expect(world.frame).toBe(0);
  expect(actions.pressed).toEqual([]);
  world.step();
  expect(actions.pressed).toEqual(["tap", "gas"]);
  expect(actions.released).toEqual(["tap"]);
  expect(input.keyMap.has("tap")).toBe(false);
  expect(input.keyMap.has("gas")).toBe(true);
  expect(input.mousePosition).toMatchObject({ x: 14, y: 28 });
  expect(input.buttons).toBe(1);
  expect(input.mouseActive).toBe(true);
  manager.clearPointerState();
  manager.dispatchEvent("gas", false, InputEventType.TOUCH);
  expect(input.keyMap.has("gas")).toBe(true);
  world.step();
  expect(actions.pressed).toEqual([]);
  expect(actions.released).toEqual(["gas"]);
  expect(input.prevKeyMap.has("gas")).toBe(true);
  expect(input.keyMap.has("gas")).toBe(false);
  expect(input.mouseActive).toBe(false);
  expect(input.buttons).toBe(0);
  detach();
  world.destroy();
});

test("paused commands drain in order without advancing time or consuming a newly queued action", () => {
  const { world, player, actions } = fixture();
  queueInputAction(world, player, { name: "camera", value: "cab" });
  queueInputAction(world, player, {
    name: "point",
    pointer: 4,
    x: 0.33,
    y: 0.8,
    at: 32,
  });
  const batch = takeInputActions(world, player);
  queueInputAction(world, player, { name: "resume" });
  expect(batch.map((item) => item.name)).toEqual(["camera", "point"]);
  expect(batch[1]).toMatchObject({ pointer: 4, x: 0.33, y: 0.8, at: 32 });
  expect(actions.lastAction).toBe("resume");
  expect(actions.sequence).toBe(3);
  expect(takeInputActions(world, player).map((item) => item.name)).toEqual(["resume"]);
  expect(takeInputActions(world, player)).toEqual([]);
  expect(world.timeElapsed).toBe(0);
  world.destroy();
});

test("input delivery follows the active room and ignores detached or destroyed targets", () => {
  const manager = new InputManager();
  const a = fixture(manager),
    b = fixture(manager);
  let active = a;
  const detach = bindInputActions(manager, () => active);
  manager.dispatchEvent("steer", true, InputEventType.KEYBOARD);
  active = b;
  manager.dispatchEvent("steer", false, InputEventType.KEYBOARD);
  expect(a.actions.presses).toEqual(["steer"]);
  expect(a.actions.releases).toEqual([]);
  expect(b.actions.presses).toEqual([]);
  expect(b.actions.releases).toEqual(["steer"]);
  resetInputActions(b.world, b.player);
  expect(b.actions.releases).toEqual([]);
  b.world.destroy();
  manager.dispatchEvent("resume", true, InputEventType.KEYBOARD);
  active = a;
  detach();
  manager.dispatchEvent("again", true, InputEventType.KEYBOARD);
  expect(a.actions.presses).toEqual(["steer"]);
  a.world.destroy();
});

@System(InputActions, PlayerInput)
class TestCommands extends InputCommandSystem {
  received: string[] = [];
  run = (model: ReturnType<typeof GameModel>, id: number) => {
    this.received.push(...takeInputActions(model, id).map((message) => message.name));
  };
}

test("dispatch uses the active ECS query even with the simulation clock stopped", () => {
  const { world, player, actions } = fixture();
  world.paused = true;
  const commands = world.getSystem(TestCommands);
  dispatchInputAction(world, player, { name: "press" });
  expect(commands.received).toEqual(["press"]);
  expect(actions.pending).toEqual([]);
  expect(world.frame).toBe(0);
  world.removeComponent(PlayerInput, player);
  dispatchInputAction(world, player, { name: "later" });
  expect(commands.received).toEqual(["press"]);
  expect(actions.pending.map((m) => m.name)).toEqual(["later"]);
  world.destroy();
});
