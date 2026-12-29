import { expect, it } from "vitest";
import { Runner } from "pixi.js";
import { expectZeroGC } from "../../testing/gc";
import { installRunnerAdd } from "./runner-add";

it("reuses the registered shader disposal listener without allocating", async () => {
  installRunnerAdd();
  const runner = new Runner("dispose"),
    listener = { dispose() {} };
  runner.add(listener);
  await expectZeroGC(
    function repeatedShaderBind() {
      for (let i = 0; i < 32; i++) runner.add(listener);
    },
    { label: "Runner.add during repeated shader binds" }
  );
  expect(runner.items).toEqual([listener]);
  runner.destroy();
});
