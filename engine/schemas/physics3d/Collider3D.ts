import { Component, defaultValue, Schema, type } from "minecs";

/** Cuboid half-extents and body-local offsets in metres. Groups use Rapier's
 * upper 16 membership bits and lower 16 filter bits. */
@Component()
export class Collider3D extends Schema {
  @type("string") @defaultValue("cuboid") shape: "cuboid" | "ball";
  @type("number") @defaultValue(0.5) hx: number;
  @type("number") @defaultValue(0.5) hy: number;
  @type("number") @defaultValue(0.5) hz: number;
  @type("number") @defaultValue(0.5) radius: number;
  @type("number") @defaultValue(0) offsetX: number;
  @type("number") @defaultValue(0) offsetY: number;
  @type("number") @defaultValue(0) offsetZ: number;
  @type("boolean") @defaultValue(false) sensor: boolean;
  @type("number") @defaultValue(0xffffffff) groups: number;
  @type("boolean") @defaultValue(false) events: boolean;
  @type("number") @defaultValue(0.5) friction: number;
  @type("number") @defaultValue(0) restitution: number;
  @type("number") @defaultValue(1) density: number;
  @type("boolean") @defaultValue(true) enabled: boolean;
}
