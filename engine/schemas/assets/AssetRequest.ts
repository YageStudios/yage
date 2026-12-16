import { Component, defaultValue, Schema, type } from "minecs";

/** Serializable intent and progress. Decoded data and promises never enter a snapshot. */
@Component()
export class AssetRequest extends Schema {
  @type("string") @defaultValue("") key: string;
  @type("string") @defaultValue("") url: string;
  @type("string") @defaultValue("binary") format: string;
  @type("string") @defaultValue("queued") status: "queued" | "loading" | "ready" | "failed";
  @type("string") @defaultValue("") error: string;
  @type("number") @defaultValue(0) bytes: number;
}
