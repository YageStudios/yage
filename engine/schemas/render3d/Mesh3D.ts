import { Component, defaultValue, Schema, type } from "minecs";

@Component()
export class Mesh3D extends Schema {
  @type("string") @defaultValue("") asset: string;
  @type("boolean") @defaultValue(true) visible: boolean;
}
