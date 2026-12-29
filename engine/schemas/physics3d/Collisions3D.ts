import { Component, defaultValue, Schema, type } from "minecs";

export class CollisionEvent3D extends Schema {
  @type("number") a: number;
  @type("number") b: number;
  @type("number") handleA: number;
  @type("number") handleB: number;
  @type("boolean") started: boolean;
}

/** Collision and sensor transitions for the most recent step, on the core entity. */
@Component()
export class Collisions3D extends Schema {
  @type([CollisionEvent3D]) @defaultValue([]) events: CollisionEvent3D[];
}
