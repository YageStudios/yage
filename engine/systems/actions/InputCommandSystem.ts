import { SystemImpl } from "minecs";
import type { GameModel } from "../../game/GameModel";
import { InputActions } from "../../schemas/actions/InputActions";
import { queueInputAction, type ActionMessage } from "./InputActionsSystem";

/**
 * Extend this with a query containing InputActions and any game-specific
 * intent. One matching command consumer owns a player's queue. Unlike held
 * inputs, commands may also be dispatched while a scene is paused.
 */
export class InputCommandSystem extends SystemImpl<GameModel> {
  static depth = 8;
}

/** Run the matching ECS consumer during the browser's user-activation window.
 * If no consumer is active the action remains available for a later tick.
 * Do not sample hardware, step physics, or advance the simulation clock. */
export function dispatchInputAction(model: GameModel, player: number, action: ActionMessage) {
  if (model.destroyed || !model.hasComponent(InputActions, player)) return;
  queueInputAction(model, player, action);
  const handler = model
    .getSystemsByType(InputActions.type, player)
    .find((system) => system instanceof InputCommandSystem);
  handler?.run?.(model, player);
}
