import { System, SystemImpl } from "minecs";
import type { InputManager } from "yage/inputs/InputManager";
import type { GameModel } from "yage/game/GameModel";
import { InputActions, type InputAction } from "yage/schemas/actions/InputActions";
import { PlayerInput } from "yage/schemas/core/PlayerInput";

const InputActionsSchema = InputActions;
const PlayerInputSchema = PlayerInput;

export type ActionMessage = Pick<InputAction, "name"> &
  Partial<Pick<InputAction, "value" | "pointer" | "x" | "y" | "at">>;

// InputManager keeps device states. These helpers address one ECS player so
// changing scenes cannot leak momentary presses or queued actions between worlds.
export function captureButton(model: GameModel, player: number, key: string, down: boolean) {
  const state = model.getTypedUnsafe(InputActionsSchema, player);
  const events = down ? state.presses : state.releases;
  if (!events.includes(key)) events.push(key);
}

export function bindInputActions(
  manager: InputManager,
  target: () => { world: GameModel; player: number } | undefined
): () => void {
  return manager.onInputStateChanged((map, keys) => {
    const selected = target();
    if (!selected || selected.world.destroyed || !selected.world.hasComponent(InputActions, selected.player))
      return;
    for (const key of keys) captureButton(selected.world, selected.player, key, map.has(key));
  });
}

export function queueInputAction(model: GameModel, player: number, message: ActionMessage) {
  const state = model.getTypedUnsafe(InputActionsSchema, player);
  const { name, value = "", pointer = -1, x = 0, y = 0, at = 0 } = message;
  state.pending.push({ name, value, pointer, x, y, at } as InputAction);
  state.lastAction = name;
  state.sequence++;
}

// A paused scene can explicitly drain discrete commands without advancing
// its game clock, physics or held-button samples.
export function takeInputActions(model: GameModel, player: number): InputAction[] {
  const state = model.getTypedUnsafe(InputActionsSchema, player);
  const queue = state.pending;
  if (queue.length) state.pending = [];
  return queue;
}

export function resetInputActions(model: GameModel, player: number) {
  const state = model.getTypedUnsafe(InputActionsSchema, player);
  state.presses = [];
  state.releases = [];
  state.pressed = [];
  state.released = [];
  state.pending = [];
  const current = model.getTypedUnsafe(PlayerInputSchema, player);
  current.keyMap = new Map();
  current.prevKeyMap = new Map();
  current.mouseActive = false;
  current.buttons = 0;
  current.mousePosition = { x: 0, y: 0 };
}

@System(PlayerInput, InputActions)
export class InputActionsSystem extends SystemImpl<GameModel> {
  static depth = 7;
  static frameMod = 1;
  private previous: Map<string, boolean>;
  private changed = false;
  private compareKey = (value: boolean, key: string) => {
    if (this.previous.get(key) !== value) this.changed = true;
  };

  run = (model: GameModel, entity: number) => {
    const state = model.getTypedUnsafe(InputActionsSchema, entity);
    const current = model.getTypedUnsafe(PlayerInputSchema, entity);
    const manager = model.inputManager;
    this.previous = current.keyMap instanceof Map ? current.keyMap : new Map();
    current.prevKeyMap = this.previous;
    this.changed = manager.keyMap.size !== this.previous.size;
    manager.keyMap.forEach(this.compareKey);
    if (this.changed || current.keyMap !== this.previous) current.keyMap = manager.getKeyMap();
    if (!current.mousePosition) current.mousePosition = { x: 0, y: 0 };
    manager.copyPointerState(current);
    // Rotate the edge buffers so a subframe tap survives exactly one tick.
    const pressed = state.pressed;
    const released = state.released;
    while (pressed.length) pressed.pop();
    while (released.length) released.pop();
    state.pressed = state.presses;
    state.released = state.releases;
    state.presses = pressed;
    state.releases = released;
  };
}
