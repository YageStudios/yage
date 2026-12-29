import { Component, defaultValue, Schema, type } from "minecs";

/** The viewport is independent of any specific renderer. */
@Component()
export class Camera3D extends Schema {
  @type("string") @defaultValue("default") view: string;
  @type("number") @defaultValue(0) width: number;
  @type("number") @defaultValue(0) height: number;
  @type("number") @defaultValue(0) dt: number;
  @type("boolean") @defaultValue(true) enabled: boolean;
}
