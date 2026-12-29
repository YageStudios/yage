import * as PIXI from "pixi.js";
import { beforeAll, expect, test, vi } from "vitest";
import { expectZeroGC } from "../../testing/gc";
import { GraphicsRedraw } from "./graphics-redraw";

beforeAll(() => {
  class Canvas { width = 0; height = 0; getContext = () => ({ fillStyle: "", fillRect() {} }); }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

test("populated command comparison has literal zero steady allocation", async () => {
  const cache = new GraphicsRedraw(), matrix = new PIXI.Matrix(1.2, .3, -.4, .9, 12.3, -18.7);
  const fill = new PIXI.FillStyle(), line = new PIXI.LineStyle();
  const base = PIXI.BaseTexture.fromBuffer(new Uint8Array(16), 2, 2), texture = new PIXI.Texture(base);
  fill.texture = line.texture = texture; fill.visible = line.visible = true;
  fill.color = 0x123456; fill.alpha = .43; line.width = 1.7; line.alpha = .67;
  const shapes = [new PIXI.Circle(1.3, 2.7, 3.9), new PIXI.Ellipse(3.1, 4.9, 2.7, 1.1), new PIXI.Rectangle(1.7, 3.9, 7.1, 8.3), new PIXI.RoundedRectangle(.3, .7, 3.1, 4.7, .9), new PIXI.Polygon([1.3, 2.7, 9.1, 3.3, 7.7, 8.9])];
  let changed = true;
  try {
    await expectZeroGC(function compareDrawing() {
      cache.begin();
      for (let i = 0; i < 64; i++) cache.record(shapes[i % shapes.length], fill, line, matrix);
      changed = cache.finish();
    }, { warmup: 5000, frames: 10000 });
    expect(changed).toBe(false);
    expect(cache.count).toBe(64);
  } finally { texture.destroy(); base.destroy(); }
});
