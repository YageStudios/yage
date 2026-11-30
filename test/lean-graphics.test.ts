import * as PIXI from "pixi.js";
import { beforeAll, expect, test, vi } from "vitest";
import { LeanGraphics } from "../engine/systems/render/lean-graphics";
vi.unmock("pixi.js");

beforeAll(() => {
  class Canvas {
    width = 0;
    height = 0;
    getContext = (kind: string) =>
      kind === "2d" ? { fillStyle: "", fillRect() {} } : null;
  }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

const draw = (g: PIXI.Graphics) => {
  for (let i = 0; i < 40; i++) {
    const c = (i * 0x2f1b37) & 0xffffff, a = [1, 0.5, 0.37, 0][i % 4];
    g.lineStyle({ width: 1 + (i % 3), color: c, alpha: a, cap: PIXI.LINE_CAP.ROUND, join: PIXI.LINE_JOIN.ROUND });
    g.moveTo(i, 0).lineTo(i + 7, 5).lineTo(i + 3, 9);
    g.lineStyle(0);
    g.beginFill(c ^ 0xffffff, a || undefined).drawEllipse(i * 3, 4, 3, 2).endFill();
  }
  // Colours Pixi has to parse, and a matrix fill that keeps Pixi's own UVs.
  g.beginFill("#123456", 0.25).drawRect(0, 0, 3, 3).endFill();
  g.lineStyle(2, "rgba(10, 20, 30, 0.5)").moveTo(0, 0).lineTo(4, 4);
  g.lineStyle(0);
  g.beginTextureFill({ texture: PIXI.Texture.WHITE, color: 0xff8800, matrix: new PIXI.Matrix(2, 0, 0, 2, 1, 1) }).drawRect(5, 5, 4, 4).endFill();
  g.finishPoly();
};

test("lean graphics batch the same colours, UV count, styles and vertices as Pixi's own", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  draw(lean);
  draw(stock);
  lean.geometry.updateBatches();
  stock.geometry.updateBatches();
  const g = (x: PIXI.Graphics) => x.geometry as unknown as { colors: number[]; uvs: number[]; points: number[]; indices: number[] };
  expect(g(lean).points.length).toBeGreaterThan(400);
  expect(g(lean).points).toEqual(g(stock).points);
  expect(g(lean).indices).toEqual(g(stock).indices);
  expect(g(lean).colors).toEqual(g(stock).colors);
  expect(g(lean).uvs.length).toBe(g(stock).uvs.length);
  // The matrix rect's UVs are Pixi's.
  const tail = (x: PIXI.Graphics) => g(x).uvs.slice(-8);
  expect(tail(lean)).toEqual(tail(stock));
  const styles = (x: PIXI.Graphics) => x.geometry.graphicsData.map((d) => [d.fillStyle.color, d.fillStyle.alpha, d.fillStyle.visible, d.lineStyle.color, d.lineStyle.alpha, d.lineStyle.visible]);
  expect(styles(lean)).toEqual(styles(stock));
  lean.destroy();
  stock.destroy();
});

test("redrawn shapes preserve independent geometry and positional line styles", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  for (const x of [0, 0, 2]) {
    lean.beginRedraw();
    stock.clear();
    for (const graphics of [lean, stock]) {
      graphics.lineStyle(2, 0x234567, .4, .25, true).drawRect(x, 0, 4, 8);
      graphics.lineStyle(1, 0xff8800).drawRect(12, 2, 3, 6);
      graphics.lineStyle(0).beginFill(0xabc123).drawCircle(3, 2, x + 1).drawEllipse(x, 5, 7, x + 2).endFill();
    }
    lean.endRedraw();
    lean.geometry.updateBatches();
    stock.geometry.updateBatches();
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    for (let i = 0; i < 4; i++) {
      const row = lean.geometry.graphicsData[i], expected = stock.geometry.graphicsData[i];
      expect(row.shape).toEqual(expected.shape);
      expect(row.lineStyle).toEqual(expected.lineStyle);
    }
  }
  lean.destroy();
  stock.destroy();
});

test("convex quad shortcut matches Pixi for both windings, transforms, strokes and general fallbacks", () => {
  const shapes = [
    [0, 0, 4, 0, 4, 4, 0, 4],
    [0, 4, 4, 4, 4, 0, 0, 0],
    [0, 0, 4, 0, 1, 1, 0, 4], // concave
    [0, 0, 1, 0, 4, 0, 0, 4], // collinear
    [0, 0, 4, 4, 0, 4, 4, 0], // crossing
    [0, 0, 4, 0, 0, 4],
  ];
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  for (let i = 0; i < 100; i++) for (const shape of shapes) for (const hole of [false, true]) {
    for (const g of [lean, stock]) {
      g.clear();
      g.setMatrix(new PIXI.Matrix().rotate(i * .17).scale(.7, i % 2 ? -.9 : 1.3).translate(.13, -.71));
      g.lineStyle({ width: .7, color: 0x123456, alpha: .31 });
      g.beginFill(0xffa010, .67).drawPolygon(shape);
      if (hole) g.beginHole().drawCircle(1, 1, .1).endHole();
      g.endFill();
      g.finishPoly(); g.geometry.updateBatches();
    }
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    expect(lean.geometry.colors).toEqual(stock.geometry.colors);
    expect(lean.geometry.graphicsData.map(d => d.points)).toEqual(stock.geometry.graphicsData.map(d => d.points));
  }
  lean.destroy(); stock.destroy();
});

test("textured UVs stay exact for full textures, atlas regions and affine matrices", () => {
  const base = PIXI.BaseTexture.fromBuffer(new Uint8Array(64 * 32 * 4), 64, 32);
  const full = new PIXI.Texture(base), atlas = new PIXI.Texture(base, new PIXI.Rectangle(8, 4, 16, 12));
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  for (const texture of [full, atlas, PIXI.Texture.WHITE]) for (const matrix of [null, new PIXI.Matrix(1.3, -.7, .2, .9, -.13, 42.7)]) {
    for (const g of [lean, stock]) {
      g.clear();
      // More than one shape covers nonzero vertex/UV offsets and atlas wrapping at negative UVs.
      g.beginTextureFill({ texture, matrix: matrix ?? undefined, color: 0x918273, alpha: .43 }).drawRect(-123.1, -48.2, 91.7, 52.3).drawCircle(81.3, 19.1, 12.7).endFill();
      g.finishPoly(); g.geometry.updateBatches();
    }
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    if (texture !== PIXI.Texture.WHITE || matrix) expect(lean.geometry.uvs).toEqual(stock.geometry.uvs);
  }
  lean.destroy(); stock.destroy(); full.destroy(); atlas.destroy(); base.destroy();
});

test("numeric texture fill setup preserves styles, path boundaries and caller options", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  const texture = PIXI.Texture.WHITE, matrix = new PIXI.Matrix(1.2, .3, -.4, .9, .1, -.2);
  const variants = [undefined, {}, { color: "#123456", alpha: .4 }, { texture, color: 0x123456, alpha: .7 }, { texture, matrix, color: 0x123456, alpha: .7 }, { texture, matrix, color: 0, alpha: 0 }, { texture, matrix, color: 0, alpha: -1 }];
  for (const options of variants) {
    const before = options ? { ...options } : undefined;
    for (const g of [lean, stock]) {
      g.clear();
      g.beginFill(0x112233, .5).moveTo(1, 2).lineTo(3, 4).lineTo(7, 1);
      g.beginTextureFill(options).lineTo(11, 7).lineTo(6, 9).endFill();
      g.beginTextureFill(options).drawRect(1.1, 2.2, 3.3, 4.4).endFill();
      g.finishPoly(); g.geometry.updateBatches();
    }
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    expect(lean.geometry.colors).toEqual(stock.geometry.colors);
    expect(lean.geometry.graphicsData.map(d => d.fillStyle)).toEqual(stock.geometry.graphicsData.map(d => d.fillStyle));
    expect(options).toEqual(before);
    expect(matrix).toEqual(new PIXI.Matrix(1.2, .3, -.4, .9, .1, -.2));
  }
  lean.destroy(); stock.destroy();
});

test("quad shortcut preserves Pixi's rounding decisions at large world coordinates", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  for (const center of [0, 2e7, 1e12]) for (const radius of [1e-4, .1, 10, 1000]) for (const direction of [-1, 1]) for (let i = 0; i < 40; i++) {
    const points: number[] = [];
    for (let corner = 0; corner < 4; corner++) {
      const angle = i * .17 + corner * direction * Math.PI / 2;
      points.push(center + Math.cos(angle) * radius, center + Math.sin(angle) * radius);
    }
    for (const g of [lean, stock]) {
      g.clear().beginFill(0x918273, .43).drawPolygon(points).endFill();
      g.finishPoly(); g.geometry.updateBatches();
    }
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices, `${center}/${radius}/${i}`).toEqual(stock.geometry.indices);
  }
  lean.destroy(); stock.destroy();
});

test("round shape fans and packed attributes match Pixi across changing dense geometry", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  let previous: unknown;
  let capacity = 0;
  for (const count of [40, 3, 80, 0, 140, 4]) for (const hole of [false, true]) {
    for (const g of [lean, stock]) {
      g.clear();
      g.setMatrix(new PIXI.Matrix(1.2, -.3, .4, .7, -.2, 19.1));
      for (let i = 0; i < count; i++) {
        g.beginFill((i * 1234567) & 0xffffff, .43);
        if (i % 3 === 0) g.drawCircle(i + .17, i - .31, 12.3);
        else if (i % 3 === 1) g.drawEllipse(i + .13, i - .27, 17.1, 9.7);
        else g.drawRoundedRect(i + .11, i - .29, 37.3, 18.7, i % 4 ? 3.1 : 0);
        if (hole) g.beginHole().drawCircle(i + .17, i - .31, 1.1).endHole();
        g.endFill();
      }
      g.finishPoly(); g.geometry.updateBatches();
    }
    expect(lean.geometry.points).toEqual(stock.geometry.points);
    expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    expect(lean.geometry.colors).toEqual(stock.geometry.colors);
    if (!count) continue;
    const actual: unknown = lean.geometry._buffer.data;
    const original: unknown = stock.geometry._buffer.data;
    if (!(actual instanceof Float32Array) || !(original instanceof ArrayBuffer)) throw new Error("Expected direct packed geometry");
    // LeanGeometry intentionally samples (0,0) for white untransformed fills.
    const originalFloats = new Float32Array(original);
    for (let i = 0; i < originalFloats.length; i += 6) { originalFloats[i + 2] = 0; originalFloats[i + 3] = 0; }
    const usedBytes = lean.geometry.points.length * 12;
    expect(new Uint8Array(actual.buffer, actual.byteOffset, usedBytes)).toEqual(new Uint8Array(original));
    if (usedBytes <= capacity) expect(actual).toBe(previous);
    previous = actual; capacity = actual.byteLength;
  }
  lean.destroy(); stock.destroy();
});

test("drawingMatrix exposes the command transform independently of display position and clears with geometry", () => {
  const g = new LeanGraphics(), matrix = new PIXI.Matrix().translate(-27000000, -22000000);
  try {
    expect(g.drawingMatrix).toBeNull();
    g.position.set(27000000, 22000000); g.setMatrix(matrix);
    expect(g.drawingMatrix).toBe(matrix);
    expect(g.position.x).toBe(27000000);
    g.clear(); expect(g.drawingMatrix).toBeNull();
  } finally { g.destroy(); }
});

test("retained paths preserve Pixi endpoints across line styles and changing redraws", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  try {
    for (const count of [3, 1, 4, 4]) {
      lean.beginRedraw();
      stock.clear();
      for (const g of [lean, stock]) {
        g.lineStyle(1, 0xffffff).moveTo(0, 0);
        for (let i = 1; i <= count; i++) {
          g.lineTo(i * 4, 3).lineStyle(2, 0x113355).lineTo(i * 4, 8);
          g.moveTo(i * 4 + 1, 10);
        }
      }
      lean.endRedraw();
      stock.finishPoly();
      lean.geometry.updateBatches();
      stock.geometry.updateBatches();
      expect(lean.geometry.points).toEqual(stock.geometry.points);
      expect(lean.geometry.indices).toEqual(stock.geometry.indices);
    }
  } finally { lean.destroy(); stock.destroy(); }
});

test("small changing batches reuse the UV buffer and match Pixi's batch-local indices", () => {
  const lean = new LeanGraphics(), stock = new PIXI.Graphics();
  const matrix = new PIXI.Matrix(2, 0, 0, 2, 1, 1);
  const buffers = new Set<Float32Array>();
  try {
    for (let frame = 0; frame < 100; frame++) {
      for (const graphics of [lean, stock]) {
        graphics.clear();
        graphics.beginTextureFill({ texture: PIXI.Texture.WHITE, color: 0xff0000, matrix }).drawRect(frame, 2, 8, 3).endFill();
        graphics.beginTextureFill({ texture: PIXI.Texture.WHITE, color: 0x00ff00, matrix }).drawRect(1, frame, 4, 5).endFill();
        graphics.geometry.updateBatches();
      }
      expect(lean.geometry.batchable).toBe(true);
      expect(lean.geometry.uvsFloat32).toEqual(stock.geometry.uvsFloat32);
      expect(lean.geometry.indicesUint16).toEqual(stock.geometry.indicesUint16);
      buffers.add(lean.geometry.uvsFloat32);
    }
    expect(buffers.size).toBe(1);
  } finally { lean.destroy(); stock.destroy(); }
});
