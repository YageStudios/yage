import * as PIXI from "pixi.js";
import { beforeAll, expect, test, vi } from "vitest";
import { GraphicsRedraw } from "../engine/systems/render/graphics-redraw";
import { LeanGraphics } from "../engine/systems/render/lean-graphics";
vi.unmock("pixi.js");

beforeAll(() => {
  class Canvas { width = 0; height = 0; getContext = () => ({ fillStyle: "", fillRect() {} }); }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

test("complete redraws retain exact Pixi geometry and invalidate every changed input", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  const points = [1.3, 2.7, 19.1, 3.2, 8.4, 17.6];
  const base = PIXI.BaseTexture.fromBuffer(new Uint8Array(64 * 64 * 4), 64, 64);
  const texture = new PIXI.Texture(base, new PIXI.Rectangle(0, 0, 32, 32));
  const shift = new PIXI.Matrix(), uv = new PIXI.Matrix();
  const pen = { width: .75, color: 0x123456, alpha: .53, alignment: .5, native: false, cap: PIXI.LINE_CAP.BUTT, join: PIXI.LINE_JOIN.MITER, miterLimit: 10 };
  const fill = { texture, matrix: uv, color: 0x918273, alpha: .43 };
  let radius = 3.7, count = 6, hole = false;
  const draw = (g: PIXI.Graphics) => {
    g.setMatrix(shift).lineTextureStyle({ ...pen, texture }).beginTextureFill(fill);
    if (count > 0) g.drawPolygon(points);
    if (count > 1) g.drawCircle(13.1, 12.7, radius);
    if (count > 2) g.drawEllipse(22.3, 13.7, 4.9, 3.1);
    if (count > 3) g.drawRect(1.2, 1.3, 7.6, 5.3);
    if (count > 4) g.drawRoundedRect(3.7, 8.1, 13.9, 12.1, 2.3);
    if (count > 5) g.moveTo(30.1, 3.3).lineTo(31.7, 13.9).lineTo(22.4, 18.2);
    if (hole) g.beginHole().drawCircle(4, 4, .7).endHole();
    g.endFill().finishPoly();
  };
  const mutations = [
    () => {}, () => { points[2] += .1; }, () => { radius += .2; },
    () => { pen.width += .25; }, () => { pen.color++; }, () => { pen.alpha -= .1; },
    () => { pen.alignment = .2; }, () => { pen.native = true; }, () => { pen.native = false; pen.cap = PIXI.LINE_CAP.SQUARE; },
    () => { pen.join = PIXI.LINE_JOIN.BEVEL; }, () => { pen.miterLimit = 2; },
    () => { fill.color++; }, () => { fill.alpha -= .1; }, () => { uv.tx += .3; }, () => { shift.ty += .7; },
    () => { texture.frame.x = 3; }, () => { texture.frame.width = 29; },
    () => { lean.geometry.closePointEps = stock.geometry.closePointEps = .002; },
    () => { count = 2; }, () => { count = 0; }, () => { count = 6; },
    () => { hole = true; }, () => { count = 2; }, () => { count = 0; },
    () => { count = 6; }, () => { hole = false; },
  ];
  try {
    for (const mutate of mutations) {
      mutate();
      let dirty = -1;
      for (let repeat = 0; repeat < 3; repeat++) {
        lean.beginRedraw(); draw(lean); lean.endRedraw(); lean.geometry.updateBatches();
        stock.clear(); draw(stock); stock.geometry.updateBatches();
        expect(lean.geometry.points).toEqual(stock.geometry.points);
        expect(lean.geometry.indices).toEqual(stock.geometry.indices);
        expect(lean.geometry.uvs).toEqual(stock.geometry.uvs);
        expect(lean.geometry.colors).toEqual(stock.geometry.colors);
        if (repeat && !hole) expect(lean.geometry.batchDirty).toBe(dirty);
        dirty = lean.geometry.batchDirty;
      }
    }
    // Ordinary drawing between retained redraws invalidates the saved comparison too.
    lean.clear().beginFill(0xff0000).drawCircle(1, 1, 2).endFill(); lean.geometry.updateBatches();
    lean.beginRedraw(); draw(lean); lean.endRedraw(); lean.geometry.updateBatches();
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(() => { lean.beginRedraw(); lean.beginRedraw(); }).toThrow("already open");
    lean.endRedraw().endRedraw();
    const plain = new LeanGraphics(new PIXI.GraphicsGeometry());
    expect(() => plain.beginRedraw()).toThrow("requires LeanGeometry"); plain.destroy();
  } finally { lean.destroy(); stock.destroy(); texture.destroy(); base.destroy(); }
});

test("oversized shapes and command counts remain complete and rebuild conservatively", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  const points = Array.from({ length: 130 }, (_, i) => [Math.cos(i / 130 * 6.28) * 7, Math.sin(i / 130 * 6.28) * 7]).flat();
  try {
    let previous = -1;
    for (let frame = 0; frame < 3; frame++) {
      lean.beginRedraw(); stock.clear();
      for (const g of [lean, stock]) {
        g.beginFill(0xffffff).drawPolygon(points);
        for (let i = 0; i < 1025; i++) g.drawRect(i, 0, 1, 1);
        g.endFill().finishPoly();
      }
      lean.endRedraw(); lean.geometry.updateBatches(); stock.geometry.updateBatches();
      expect(lean.geometry.points).toEqual(stock.geometry.points);
      expect(lean.geometry.indices).toEqual(stock.geometry.indices);
      expect(lean.geometry.batchDirty).toBeGreaterThan(previous); previous = lean.geometry.batchDirty;
    }
  } finally { lean.destroy(); stock.destroy(); }
});

test("changing polygon lengths reuse redraw storage after both sizes have been seen", () => {
  const redraw = new GraphicsRedraw();
  const polygon = new PIXI.Polygon([0, 0, 2, 0, 1, 1]);
  const fill = new PIXI.FillStyle(), line = new PIXI.LineStyle(), matrix = new PIXI.Matrix();
  const record = () => {
    redraw.begin();
    redraw.record(polygon, fill, line, matrix);
    return redraw.finish();
  };
  expect(record()).toBe(true);
  polygon.points.push(0, 2);
  expect(record()).toBe(true);
  let allocations = 0;
  const buffers = Float64Array;
  vi.stubGlobal("Float64Array", class extends buffers {
    constructor(length: number) { super(length); allocations++; }
  });
  try {
    for (let i = 0; i < 100; i++) {
      if (i % 2) polygon.points.push(0, 2);
      else polygon.points.length = 6;
      expect(record()).toBe(true);
      expect(record()).toBe(false);
    }
  } finally { vi.stubGlobal("Float64Array", buffers); }
  expect(allocations).toBe(0);
});
