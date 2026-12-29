// @vitest-environment jsdom
import { vi } from "vitest";
vi.unmock("pixi.js");
import * as PIXI from "pixi.js";
import { describe, expect, it } from "vitest";
import { ChunkScene, type ChunkLayerStyle } from "yage/streaming/layer";
import {
  DRIVING_MASK_MAX_POINTS,
  DrivingCorridorMask,
  evaluateDrivingMask,
  type StaticSpec,
} from "yage/streaming/statics";

HTMLCanvasElement.prototype.getContext = (() => null) as never;

const style: ChunkLayerStyle = { atlas: PIXI.Texture.EMPTY, grid: [1, 1], size: [16, 16], palette: [0xffffff] };
const everywhere = { minX: -1e6, minY: -1e6, maxX: 1e6, maxY: 1e6 };

const makeBuilding = (id: string, x: number, y: number, w: number, h: number, angle: number, rise: number, z = 100): StaticSpec => ({
  id,
  x,
  y,
  w,
  h,
  angle,
  rise,
  z,
  build: () => {
    const over = new PIXI.Sprite(PIXI.Texture.EMPTY);
    over.width = w;
    over.height = h;
    return { over };
  },
});

describe("DrivingCorridorMask and StaticSet driving mask", () => {
  it("holds full longitudinal strength inside the ground-level street corridor and tapers strictly outside the street edge", () => {
    const mask = new DrivingCorridorMask();
    // Straight east-west street along y = 0, halfRoad = 64 px, strength ramping from 0.75 at x = 0 to 0.25 at x = 200.
    const pts = new Float32Array([
      0, 0, 64, 0.75,
      200, 0, 64, 0.25,
    ]);
    expect(mask.set(pts, 2, 24)).toBe(true);

    // Inside the street (|y| <= 64): zero lateral taper, exact per-pixel longitudinal interpolation.
    expect(evaluateDrivingMask(mask, 0, 0)).toBeCloseTo(0.75, 5);
    expect(evaluateDrivingMask(mask, 0, 63.9)).toBeCloseTo(0.75, 5);
    expect(evaluateDrivingMask(mask, 100, 0)).toBeCloseTo(0.5, 5);
    expect(evaluateDrivingMask(mask, 100, 64)).toBeCloseTo(0.5, 5);
    expect(evaluateDrivingMask(mask, 100, -64)).toBeCloseTo(0.5, 5);
    expect(evaluateDrivingMask(mask, 200, 60)).toBeCloseTo(0.25, 5);

    // Outside the street edge (y > 64): smooth monotonic taper to 0 over taper = 24 px.
    const atMidTaper = evaluateDrivingMask(mask, 100, 76); // 12 px outside edge -> smoothstep(0.5) = 0.5
    expect(atMidTaper).toBeCloseTo(0.25, 5);
    expect(evaluateDrivingMask(mask, 100, 70)).toBeGreaterThan(atMidTaper);
    expect(evaluateDrivingMask(mask, 100, 82)).toBeLessThan(atMidTaper);
    expect(evaluateDrivingMask(mask, 100, 88)).toBe(0);
    expect(evaluateDrivingMask(mask, 100, 120)).toBe(0);
  });

  it("follows a 90-degree street bend smoothly with round join and per-pixel strength", () => {
    const mask = new DrivingCorridorMask();
    const pts = new Float32Array([
      0, 0, 48, 0.75,
      100, 0, 48, 0.75,
      100, 100, 48, 0.35,
    ]);
    mask.set(pts, 3, 20);

    // Inside both legs and the outer bend radius: full strength.
    expect(evaluateDrivingMask(mask, 50, 40)).toBeCloseTo(0.75, 5);
    expect(evaluateDrivingMask(mask, 100, 0)).toBeCloseTo(0.75, 5);
    expect(evaluateDrivingMask(mask, 130, 30)).toBeCloseTo(0.63, 5);
    // Halfway down the southbound leg: interpolated strength ~ 0.55.
    expect(evaluateDrivingMask(mask, 100, 50)).toBeCloseTo(0.55, 5);
    // Past the outer bend edge (distance 48 + 10 = 58 from (100, 0)): tapered to half strength.
    const diag = 58 / Math.SQRT2;
    expect(evaluateDrivingMask(mask, 100 + diag, -diag)).toBeCloseTo(0.75 * 0.5, 4);
    expect(evaluateDrivingMask(mask, 100 + 80, -80)).toBe(0);
  });

  it("uploads building-relative sub-ranges within DRIVING_MASK_MAX_POINTS and rejects disjoint buildings", () => {
    const mask = new DrivingCorridorMask();
    const count = 60;
    const pts = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      pts[i * 4] = i * 40;
      pts[i * 4 + 1] = 0;
      pts[i * 4 + 2] = 48;
      pts[i * 4 + 3] = 0.75;
    }
    mask.set(pts, count, 24);
    const out = new Float32Array(DRIVING_MASK_MAX_POINTS * 4);

    // Building near x = 400..520 overlaps only a small contiguous slice of the 60-station corridor.
    const n = mask.upload(400, 64, 400, 0, 520, 160, out);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(n).toBeLessThanOrEqual(DRIVING_MASK_MAX_POINTS);
    // Shifted relative to (400, 64): y should be -64.
    expect(out[1]).toBe(-64);
    expect(out[2]).toBe(48);
    expect(out[3]).toBeCloseTo(0.75, 5);

    // Far-away building returns 0 points.
    expect(mask.upload(400, 500, 400, 400, 520, 560, out)).toBe(0);
  });

  it("retains both ends of a long reverse corridor on a single large parcel", () => {
    const mask = new DrivingCorridorMask();
    const count = 160;
    const points = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      points.set([-i * 5, -i * 3, 12, 1 - i / count], i * 4);
    }
    expect(mask.set(points, count, 10)).toBe(true);
    const uploaded = new Float32Array(DRIVING_MASK_MAX_POINTS * 4);
    const n = mask.upload(10, 20, -1000, -1000, 100, 100, uploaded);
    expect(n).toBe(DRIVING_MASK_MAX_POINTS);
    for (const station of [0, n - 1]) {
      const source = station === 0 ? 0 : (count - 1) * 4;
      expect(Array.from(uploaded.slice(station * 4, station * 4 + 4))).toEqual([
        points[source] - 10, points[source + 1] - 20, points[source + 2], points[source + 3],
      ]);
    }
    points.fill(0);
    expect(mask.set(points, count, 10)).toBe(false);
    expect(mask.upload(0, 0, -1000, -1000, 100, 100, uploaded)).toBe(0);
    expect(evaluateDrivingMask(mask, 0, 0)).toBe(0);
  });

  it("routes driving-masked buildings through SeeThrough without house-relative cutout weights and restores unaffected ones", () => {
    const scene = new ChunkScene({ chunkSize: 512, style, roofDepth: true });
    scene.setStatics(0, 0, [
      makeBuilding("south-a", 100, 64, 120, 96, 0, 64, 200),
      makeBuilding("south-b", 230, 80, 120, 96, 0.35, 80, 200),
      makeBuilding("north-unaffected", 100, -180, 120, 96, 0, 64, 100),
    ]);
    scene.update(everywhere);

    const southA = scene.statics.items.get("south-a")!;
    const southB = scene.statics.items.get("south-b")!;
    const north = scene.statics.items.get("north-unaffected")!;

    const pts = new Float32Array([
      0, 0, 64, 0.75,
      400, 0, 64, 0.75,
    ]);
    scene.statics.setDrivingMask(pts, 2, 24);
    scene.statics.setDrivingMasked(southA, true);
    scene.statics.setDrivingMasked(southB, true);

    expect(scene.statics.hasDrivingMask(southA)).toBe(true);
    expect(scene.statics.hasDrivingMask(southB)).toBe(true);
    expect(scene.statics.hasDrivingMask(north)).toBe(false);
    // No house-relative cutout weights set.
    expect(scene.statics.hasCutout(southA)).toBe(false);
    expect(scene.statics.hasCutout(southB)).toBe(false);
    // Affected buildings drop occluders; unaffected north building keeps its opaque occluder.
    expect(southA.occluder!.visible).toBe(false);
    expect(southB.occluder!.visible).toBe(false);
    expect(north.occluder!.visible).toBe(true);
    // Interiors remain roofed (over.alpha stays 1).
    expect(southA.over.alpha).toBe(1);
    expect(scene.statics.roofed(150, 100)).toBe(true);

    vi.spyOn(southA.over, "render").mockImplementation(() => {});
    vi.spyOn(southB.over, "render").mockImplementation(() => {});
    const rendered: PIXI.Mesh[] = [];
    vi.spyOn(PIXI.Mesh.prototype, "render").mockImplementation(function (this: PIXI.Mesh) { rendered.push(this); });
    const projectionMatrix = new PIXI.Matrix(0.005, 0, 0, -0.005, -1, 1);
    const renderer = {
      resolution: 1,
      projection: { projectionMatrix },
      batch: { flush: vi.fn() },
      globalUniforms: { update: vi.fn() },
      context: { webGLVersion: 2 },
      framebuffer: { current: null, viewport: new PIXI.Rectangle(0, 0, 500, 500), bind: vi.fn() },
      gl: { drawingBufferWidth: 500, drawingBufferHeight: 500, getContextAttributes: () => ({ alpha: false, antialias: true }), bindFramebuffer: vi.fn(), blitFramebuffer: vi.fn() },
      renderTexture: {
        current: null,
        sourceFrame: new PIXI.Rectangle(0, 0, 500, 500),
        destinationFrame: new PIXI.Rectangle(0, 0, 500, 500),
        bind: vi.fn(),
        clear: vi.fn(),
      },
    };
    try {
      scene.statics.seeThrough.render(renderer as unknown as PIXI.Renderer);
      expect(rendered).toHaveLength(2);
      const uA = rendered[0].shader.uniforms;
      const uB = rendered[1].shader.uniforms;
      expect(renderer.gl.blitFramebuffer).toHaveBeenCalledTimes(1);
      expect(uA.uStreet).toBe(uB.uStreet);
      expect(uA.uStreet.baseTexture.format).toBe(PIXI.FORMATS.RGB);
      expect(uA.uDrivingCount).toBe(2);
      expect(uA.uDrivingTaper).toBe(24);
      expect(Array.from(uA.uCutoutEdges as Float32Array)).toEqual([0, 0, 0, 0]);
      // Building-relative street coordinates: southA at (100, 64) -> street y = -64; southB at (230, 80) -> street y = -80.
      expect((uA.uDrivingPoints as Float32Array)[1]).toBe(-64);
      expect((uB.uDrivingPoints as Float32Array)[1]).toBe(-80);

      // Clearing driving mask restores all affected buildings immediately.
      scene.statics.clearDrivingMask();
      expect(uA.uStreet.destroyed).toBe(true);
      expect(scene.statics.hasDrivingMask(southA)).toBe(false);
      expect(scene.statics.hasDrivingMask(southB)).toBe(false);
      expect(southA.occluder!.visible).toBe(true);
      expect(southB.occluder!.visible).toBe(true);
      expect(scene.statics.seeThrough.faded.size).toBe(0);
    } finally {
      scene.destroy();
      vi.restoreAllMocks();
    }
  });
});
