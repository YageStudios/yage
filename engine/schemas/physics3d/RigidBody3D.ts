import { Component, defaultValue, Schema, type } from "minecs";

/** Linear velocity in metres per second, angular velocity in radians per second. */
@Component()
export class RigidBody3D extends Schema {
  @type("string") @defaultValue("dynamic") kind: "dynamic" | "kinematic" | "fixed";
  @type("number") @defaultValue(0) vx: number;
  @type("number") @defaultValue(0) vy: number;
  @type("number") @defaultValue(0) vz: number;
  @type("number") @defaultValue(0) wx: number;
  @type("number") @defaultValue(0) wy: number;
  @type("number") @defaultValue(0) wz: number;
  @type("boolean") @defaultValue(false) ccd: boolean;
}
