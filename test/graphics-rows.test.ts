import * as PIXI from "pixi.js";
import { beforeAll, expect, test, vi } from "vitest";
import { GraphicsRows } from "../engine/systems/render/graphics-rows";
vi.unmock("pixi.js");
beforeAll(() => {
  class Canvas { width = 0; height = 0; getContext = () => ({ fillStyle: "", fillRect() {} }); }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

test("draw records snapshot styles, reset holes and retain perimeter scratch across clears", () => {
  const rows = new GraphicsRows(), fill = new PIXI.FillStyle(), line = new PIXI.LineStyle();
  const matrix = new PIXI.Matrix(1.2, .3, -.7, .9, .13, .17);
  fill.color = 0x123456; fill.alpha = .43; fill.visible = true; fill.matrix = matrix;
  line.color = 0x918273; line.alpha = .67; line.width = 1.3; line.alignment = .3;
  line.visible = true; line.native = true; line.cap = PIXI.LINE_CAP.ROUND; line.join = PIXI.LINE_JOIN.BEVEL; line.miterLimit = 3.7;
  const circle = new PIXI.Circle(1.1, 2.2, 3.3);
  const row = rows.take(circle, fill, line, matrix);
  expect(row.fillStyle).toEqual(fill);
  expect(row.fillStyle).not.toBe(fill);
  expect(row.lineStyle).toEqual(line);
  expect(row.lineStyle).not.toBe(line);
  expect(row.matrix).toBe(matrix);
  const points = row.points; points.push(1.1, 2.2);
  row.holes.push(new PIXI.GraphicsData(circle));
  fill.alpha = .17; line.width = 4.3;
  expect(row.fillStyle.alpha).toBe(.43);
  expect(row.lineStyle.width).toBe(1.3);
  rows.clear();
  const rectangle = new PIXI.Rectangle(4.4, 5.5, 6.6, 7.7);
  const next = rows.take(rectangle, fill, line, matrix);
  expect(next).toBe(row);
  expect(next.points).toBe(points);
  expect(next.holes).toHaveLength(0);
  expect(next.shape).toBe(rectangle);
  expect(next.type).toBe(PIXI.SHAPES.RECT);
  expect(next.fillStyle.alpha).toBe(.17);
  expect(next.lineStyle.width).toBe(4.3);
});

test("transient large drawings retain at most 1024 draw records", () => {
  const rows = new GraphicsRows(), fill = new PIXI.FillStyle(), line = new PIXI.LineStyle();
  const matrix = new PIXI.Matrix(), shape = new PIXI.Circle(1, 2, 3);
  const first = Array.from({ length: 1025 }, () => rows.take(shape, fill, line, matrix));
  rows.clear();
  for (let i = 0; i < first.length; i++) {
    const next = rows.take(shape, fill, line, matrix);
    if (i < 1024) expect(next).toBe(first[i]);
    else expect(next).not.toBe(first[i]);
  }
});
