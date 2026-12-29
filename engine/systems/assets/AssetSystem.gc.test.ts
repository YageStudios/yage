import { createWorld } from "minecs";
import { expect, it } from "vitest";
import { expectZeroGC } from "yage/testing/gc";
import { assetsFor } from "./AssetSystem";

it("reads decoded assets from the model cache during draw", async () => {
  const world = createWorld(16);
  const assets = assetsFor(world);
  const data = await assets.request<ArrayBuffer>(world, { key: "sky" });
  let value: ArrayBuffer | undefined;
  await expectZeroGC(function readAsset() {
    value = assets.read<ArrayBuffer>("sky");
  }, { label: "AssetSystem" });
  expect(value).toBe(data);
  assets.release(world, "sky");
});
