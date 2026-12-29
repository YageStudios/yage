import { Component, defaultValue, Schema, type } from "minecs";

/** Attach once to the core entity of each model using Rapier 3D. */
@Component()
export class Physics3D extends Schema {
  @type("number") @defaultValue(0) gravityX: number;
  @type("number") @defaultValue(-9.81) gravityY: number;
  @type("number") @defaultValue(0) gravityZ: number;
}
