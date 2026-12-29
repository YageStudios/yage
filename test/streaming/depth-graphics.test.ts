import * as PIXI from "pixi.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DepthGraphics } from "../../engine/streaming/depth-graphics";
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

describe("DepthGraphics", () => {
  it("draws flat on the ground at each point's own depth, never through the batcher", () => {
    const g = new DepthGraphics();
    g.beginFill(0xff0000, 1).drawRect(0, 0, 4, 4).endFill();
    const geometry = g.geometry;
    geometry.updateBatches();
    // The batcher's shader writes no depth: the direct path, with its own shader, every time.
    expect(geometry.batchable).toBe(false);
    expect(geometry.drawCalls.length).toBeGreaterThan(0);
    const state = (g as unknown as { state: PIXI.State }).state;
    expect({ test: state.depthTest, mask: state.depthMask, blend: state.blend }).toEqual({ test: true, mask: false, blend: true });
    // Its depth is its own point's (clip y), as a sprite's is its feet's.
    expect(g.shader.program.vertexSrc).toMatch(/gl_Position = vec4\(clip\.xy, clamp\(clip\.y \* 0\.5/);
    g.blendMode = PIXI.BLEND_MODES.ADD;
    expect(state.blendMode).toBe(PIXI.BLEND_MODES.ADD);
  });
});
