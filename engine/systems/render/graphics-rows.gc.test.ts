import * as PIXI from "pixi.js";
import { expect, test, vi } from "vitest";
import { expectZeroGC } from "../../testing/gc";
import { GraphicsRows } from "./graphics-rows";

test("reusing populated draw records allocates no garbage", async () => {
  class Canvas { width = 0; height = 0; getContext = () => ({ fillStyle: "", fillRect() {} }); }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
  const rows = new GraphicsRows(), fill = new PIXI.FillStyle(), line = new PIXI.LineStyle();
  fill.color = 0xff1234; fill.alpha = .43; fill.visible = true;
  line.color = 0x123456; line.alpha = .71; line.width = 1.3; line.visible = true;
  const shapes = Array.from({ length: 32 }, (_, i) => new PIXI.Circle(i + .13, i + .27, 12.3));
  const matrix = new PIXI.Matrix(1.2, .3, -.7, .9, .13, .17);
  const first = rows.take(shapes[0], fill, line, matrix);
  await expectZeroGC(function redrawRecords() {
    rows.clear();
    for (let i = 0; i < shapes.length; i++) rows.take(shapes[i], fill, line, matrix);
  }, { warmup: 1000, frames: 3000 });
  rows.clear();
  const same = rows.take(shapes[0], fill, line, matrix);
  expect(same).toBe(first);
  expect(same.fillStyle.alpha).toBe(.43);
  expect(same.lineStyle.width).toBe(1.3);
  expect(same.shape).toBe(shapes[0]);
});
