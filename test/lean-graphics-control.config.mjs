// Positive control: restore the pre-optimization implementation; the allocation gate must fail.
// npm run test:gc -- --config test/lean-graphics-control.config.mjs engine/systems/render/lean-graphics.gc.test.ts
import { mergeConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import config from "../vite.config.js";
export default mergeConfig(config, { plugins: [{
  name: "lean-graphics-allocation-regression-control",
  enforce: "pre",
  transform(_code, id) {
    if (id.endsWith("/engine/systems/render/lean-graphics.ts"))
      return readFileSync(new URL("../docs/validation/2026-11-13-lean-gc/lean-graphics-before.ts.txt", import.meta.url), "utf8");
  },
}] });
