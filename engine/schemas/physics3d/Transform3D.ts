import { Component, defaultValue, Schema, type } from "minecs";

/** World-space translation in metres and unit quaternion, with Y up. */
@Component()
export class Transform3D extends Schema {
  @type("number") @defaultValue(0) x: number;
  @type("number") @defaultValue(0) y: number;
  @type("number") @defaultValue(0) z: number;
  @type("number") @defaultValue(0) qx: number;
  @type("number") @defaultValue(0) qy: number;
  @type("number") @defaultValue(0) qz: number;
  @type("number") @defaultValue(1) qw: number;
}
