import { Component, Schema, defaultValue, type } from "minecs";

// Only values cross the input boundary. Native events, callbacks and browser nodes
// remain with the platform adapter. A system can consume the same records in replay.
export class InputAction extends Schema {
  @type("string") name: string;
  @type("string") value: string;
  @type("number") pointer: number;
  @type("number") x: number;
  @type("number") y: number;
  @type("number") at: number;
}

// Presence of InputActions opts a PlayerInput into the local input pipeline.
// Network-driven players can keep using PlayerInput without this component.
@Component()
export class InputActions extends Schema {
  @type(["string"]) @defaultValue([]) presses: string[];
  @type(["string"]) @defaultValue([]) releases: string[];
  @type(["string"]) @defaultValue([]) pressed: string[];
  @type(["string"]) @defaultValue([]) released: string[];
  @type([InputAction]) @defaultValue([]) pending: InputAction[];
  @type("string") @defaultValue("") lastAction: string;
  @type("number") @defaultValue(0) sequence: number;
}
