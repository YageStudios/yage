// @vitest-environment jsdom
import { vi } from "vitest";
vi.unmock("pixi.js");
import * as PIXI from "pixi.js";
import { describe, expect, it } from "vitest";
import { ChunkScene, type ChunkLayerStyle } from "yage/streaming/layer";
import { DepthGraphics } from "yage/streaming/depth-graphics";

HTMLCanvasElement.prototype.getContext = ((kind: string) => (kind === "2d" ? { fillStyle: "", fillRect() {} } : null)) as never;

const style: ChunkLayerStyle = { atlas: PIXI.Texture.EMPTY, grid: [1, 1], size: [16, 16], palette: [0xffffff] };

describe("ChunkScene anchor", () => {
  it("draws world units about the chunk corner under the view, exact hundreds of millions of units out", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const y = 352281408.6;
    scene.update({ minX: 40000, minY: y - 500, maxX: 45000, maxY: y + 500 });
    expect(scene.origin).toEqual({ x: 40960, y: Math.floor(y / 2048) * 2048 });
    for (const g of [new PIXI.Graphics(), new DepthGraphics()]) {
      scene.anchor(g).beginFill(0xffffff).drawRect(42487.7, y, 3.5, 1.25).endFill();
      const geometry = g.geometry as unknown as { updateBatches(): void; points: number[] };
      geometry.updateBatches();
      // What reaches the GPU is small and in float32 still a 3.5 × 1.25 box; the position puts it back.
      const points = Float32Array.from(geometry.points);
      expect(points[2] - points[0]).toBeCloseTo(3.5, 4);
      expect(points[5] - points[3]).toBeCloseTo(1.25, 4);
      expect(points[0] + g.position.x).toBeCloseTo(42487.7, 3);
      expect(points[1] + g.position.y).toBeCloseTo(y, 3);
      // Cleared, it draws as given again.
      g.clear().beginFill(0xffffff).drawRect(1, 2, 3, 4).endFill();
      geometry.updateBatches();
      expect(geometry.points.slice(0, 2)).toEqual([1, 2]);
    }
    scene.destroy();
  });
});
