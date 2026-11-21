import * as PIXI from "pixi.js";
import { beforeAll, expect, test, vi } from "vitest";
import { expectZeroGC, measureAllocations } from "../../testing/gc";
import { LeanGeometry, LeanGraphics } from "./lean-graphics";

beforeAll(() => {
  class Canvas { width = 0; height = 0; getContext = () => ({ fillStyle: "", fillRect() {} }); }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

// Existing immediate drawing still allocates; this gate prevents its measured reduction regressing.
// Measured with every sample counted (≈41 KB/frame default tier, ≈44 KB mid-tier): the ceiling
// had been set while samples on a function's declaration line were dropped as bookkeeping.
test("animated textured quads stay within their tessellation allocation ceiling", async () => {
  const g = new LeanGraphics(), matrix = new PIXI.Matrix();
  const fill = { texture: PIXI.Texture.WHITE, matrix, color: 0x917263, alpha: .43 };
  const quads = Array.from({ length: 32 }, () => [0, 0, 0, 0, 0, 0, 0, 0]);
  const step = (frame: number) => {
    g.clear();
    for (let i = 0; i < quads.length; i++) {
      const p = quads[i], angle = frame * .017 + i * .19;
      matrix.identity().scale(.7, .9).rotate(angle).translate(12.3, 17.9);
      for (let j = 0; j < 4; j++) {
        const x = j === 1 || j === 2 ? 64 : 0, y = j > 1 ? 64 : 0;
        p[j * 2] = matrix.a * x + matrix.c * y + matrix.tx;
        p[j * 2 + 1] = matrix.b * x + matrix.d * y + matrix.ty;
      }
      g.lineStyle(0).beginTextureFill(fill).drawPolygon(p).endFill();
    }
    g.finishPoly(); g.geometry.updateBatches();
  };
  try {
    const report = await measureAllocations(step, { warmup: 500, frames: 1000 });
    console.log("textured quads bytes/frame", report.bytes / report.frames);
    expect(report.bytes / report.frames).toBeLessThanOrEqual(47_000);
    expect(g.geometry.graphicsData).toHaveLength(32);
    expect(g.geometry.points).toHaveLength(256);
    expect(g.geometry.indices).toHaveLength(192);
    expect(g.geometry.uvs).toHaveLength(256);
    expect(g.geometry.points.every(Number.isFinite)).toBe(true);
  } finally { g.destroy(); }
});


test("dense attribute packing reuses its staging storage without garbage", async () => {
  class Packing extends LeanGeometry { pack() { this.packAttributes(); } }
  const geometry = new Packing(), owner = new LeanGraphics(geometry);
  for (let i = 0; i < 1024; i++) {
    geometry.points.push(i + .125, -i - .25);
    geometry.uvs.push(i / 1024, 1 - i / 1024);
    geometry.colors.push(0xff123456);
    geometry.textureIds.push(i % 3);
  }
  geometry.indicesUint16 = new Uint16Array([0, 1, 2]);
  try {
    await expectZeroGC(function packFrame(frame: number) {
      geometry.points[0] = frame * .125;
      geometry.pack();
    }, { warmup: 1000, frames: 3000 });
    const data: unknown = geometry._buffer.data;
    if (!(data instanceof Float32Array)) throw new Error("Expected reusable packed float storage");
    const floats = data;
    const colors = new Uint32Array(floats.buffer, floats.byteOffset, floats.length);
    expect(floats[0]).toBe(3999 * .125);
    expect(floats[1]).toBe(-.25);
    expect(floats[2]).toBe(0);
    expect(floats[3]).toBe(1);
    expect(colors[4]).toBe(0xff123456);
    expect(floats[5]).toBe(0);
    expect(geometry._indexBuffer.data).toBe(geometry.indicesUint16);
  } finally { owner.destroy(); }
});
