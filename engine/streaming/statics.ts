/**
 * Static world art that is not on the tile grid, for ChunkScene:
 *
 *  - decals: per-chunk display objects drawn over the ground and under every sprite (road and rail
 *    meshes built with "yage/streaming/vector", markings, yards), positioned at the chunk origin
 *    and culled with the chunk;
 *  - static instances: objects placed at any world position and angle (building prefabs), built
 *    in their own local frame. An instance can be listed by every chunk it overlaps under one
 *    stable id: it is built once, on its first listing, and destroyed when no chunk lists it (or kept,
 *    detached, for a relisting: ChunkScene's `keepStatics`).
 *    Each has an `under` part (floors, walls; under every sprite) and an optional `over` part
 *    (roofs; over every sprite, so it can fade when someone is inside).
 *
 * With depth-sorted roofs (ChunkScene's `roofDepth`) the `over` parts draw before the sprites
 * instead, each with a depth occluder over its rectangle (`occluderMesh`): every point of the roof
 * takes the depth of the footprint's near (screen-bottom) edge below it, so a sprite whose feet are
 * nearer than that edge (someone on the pavement in front) draws over the roof and one whose feet
 * are behind it (someone inside) stays hidden. A faded roof (alpha ≤ 0.6, see-through) drops its
 * occluder and draws after the sprites instead (`StaticSet.seeThrough`), at the same depth: over
 * whoever is behind it, half seen through it, and under whoever is in front.
 * The occluders stand in their own container (`StaticSet.occluders`, after the over parts).
 * An instance whose over part stands up the screen past its rectangle (a building's walls and the
 * roof on top of them: `rise`) has its occluder reach that far up too, at the same near-edge depth,
 * and as far out all round as the over part overhangs it (`overhang`), so what stands
 * behind is hidden right to the over part's drawn edge, not cut a little inside it.
 * Where people pass through the rectangle (a doorway: `openings`) its depth across the opening's width is
 * one, the threshold's, so a sprite going through goes behind it all at once, not cut slantwise by a turned wall.
 */
import * as PIXI from "pixi.js";
import { FRAME_US_MAX, frameUs, withinFrameUs } from "../game/FrameBudget";
import type { FarBake } from "./far";
import type { ShadowPass } from "./shadow-pass";
import { rotatedBounds, type Point, type Rect, type VectorMesh } from "./vector";
import { footprintContainsAt, footprintCoversAt, footprintIsRectangle, footprintSlabs, type StaticFootprint } from "./polygon-depth";
import {
  DRIVING_MASK_DEFAULT_TAPER,
  DRIVING_MASK_EPS,
  DRIVING_MASK_MAX_POINTS,
  DrivingCorridorMask,
  evaluateDrivingMask,
} from "./driving-mask";

export {
  DRIVING_MASK_DEFAULT_TAPER,
  DRIVING_MASK_EPS,
  DRIVING_MASK_MAX_POINTS,
  DrivingCorridorMask,
  evaluateDrivingMask,
};

/** A Pixi geometry with `aVertexPosition` plus one attribute per mesh attribute (`uv` → `aUv`). */
export const meshGeometry = (mesh: VectorMesh) => {
  const geometry = new PIXI.Geometry().addAttribute("aVertexPosition", new Float32Array(mesh.positions), 2);
  for (const [name, a] of Object.entries(mesh.attributes)) {
    geometry.addAttribute(`a${name[0].toUpperCase()}${name.slice(1)}`, new Float32Array(a.data), a.size);
  }
  const vertices = mesh.positions.length / 2;
  geometry.addIndex(vertices > 65535 ? new Uint32Array(mesh.indices) : new Uint16Array(mesh.indices));
  return geometry;
};

/** Triangulates a simple polygon (e.g. a junction's area) into a mesh with a `uv` = position. */
export const fillPolygon = (points: readonly Point[]): VectorMesh => {
  const flat = points.flatMap((p) => [p.x, p.y]);
  return { positions: flat, attributes: { uv: { size: 2, data: [...flat] } }, indices: PIXI.utils.earcut(flat) };
};

export type StaticParts = {
  under?: PIXI.DisplayObject;
  over?: PIXI.DisplayObject;
  /**
   * What it stands up from the ground, seen from straight above in its own frame, each shape filled
   * with `solidColor(top, base)` (shadow-pass.ts; `heightColor(height)` for one standing on the ground): the scene's one shadow pass casts the sun's shadows
   * from it, onto the ground, other instances' roofs and its own alike.
   */
  heights?: PIXI.DisplayObject;
  /** The tops it shows on screen (roofs, where its `over` draws them), each filled with `heightColor(height, rise)`: what the shadow pass shades. */
  tops?: PIXI.DisplayObject;
  /**
   * Drawn over every instance's over part (and under the people), in its own frame: what must stay in
   * sight whoever stands in front (a doorway its walls hide, drawn as a ghost over the roof). Shown and
   * hidden with the over part.
   */
  above?: PIXI.DisplayObject;
};

export type StaticSpec = {
  /** Stable across every chunk that lists the instance. */
  id: string | number;
  /** Where the local origin (0, 0) lands, in world units. */
  x: number;
  y: number;
  /** Radians; local +x points along (cos, sin) and local +y along (−sin, cos). */
  angle: number;
  /** Local size, world units: bounds for culling and `at`. */
  w: number;
  h: number;
  /** Measured outer outline and holes, in the same local units as w/h. Omitted for rectangles. */
  footprint?: StaticFootprint;
  /** Stacking of the `over` part among other instances' (e.g. a building's height, so a tall roof and
   *  the shadow it casts lie over a lower neighbour's). Equal heights keep listing order. Between
   *  neighbours whose rectangles lie one up the screen of the other, that order wins (`behind`).
   *  Applied at the next cull. */
  z?: number;
  /** How far (world units) the over part reaches straight up the screen past the rectangle (a
   *  building's walls, its roof on top): culled with it, and its occluder reaches as far. */
  rise?: number;
  /** How far (world units) the over part's drawn edge reaches past the rectangle all round: its
   *  occluder covers that too, at the rectangle's own near-edge depth, so what stands behind hides
   *  right to the drawn edge while whoever stands in front of the rectangle stays over the overhang.
   *  Read once `build` has run. A `footprint` other than the plain rectangle takes none. */
  overhang?: number;
  /** Where sprites pass through the rectangle (doorways): each a threshold point (local units) and half
   *  its width across the screen (world units). Over it the occluder holds the threshold's depth. */
  openings?: readonly Opening[];
  /** Builds the parts in local coordinates; called once, when the id is first listed. */
  build: () => StaticParts;
  /** Small dressing (a bench, a lamp): zoomed out to sparse (ChunkScene `sparse`) neither built nor drawn, and in no far picture. */
  detail?: boolean;
  /** The chunk roof preview draws this instance before its detailed picture exists. */
  roofInPreview?: boolean;
};

export type StaticInstance = {
  readonly spec: StaticSpec;
  readonly under: PIXI.Container;
  readonly over: PIXI.Container;
  /** Its heights and tops (`StaticParts`), in the scene's shadow pass. */
  readonly heights: PIXI.Container;
  readonly tops: PIXI.Container;
  /** Its above part (`StaticParts`), in `StaticSet.aboveRoot`; null without one. */
  readonly above: PIXI.Container | null;
  /** The over part's depth occluder (depth-sorted roofs only). */
  readonly occluder: PIXI.Mesh<PIXI.Shader> | null;
  readonly bounds: Rect;
  /** Chunk keys that list the instance. */
  readonly holders: Set<number>;
};

/** Where an instance reaches (world), its rise included. */
const boundsOf = (s: StaticSpec): Rect => {
  const b = rotatedBounds(s.x, s.y, s.w, s.h, s.angle);
  return { ...b, minY: b.minY - (s.rise ?? 0) };
};

const place = (c: PIXI.Container, s: StaticSpec) => {
  c.position.set(s.x, s.y);
  c.rotation = s.angle;
};

/** Destroys an instance's built parts. */
const destroyParts = (item: StaticInstance) => {
  item.under.destroy({ children: true });
  item.over.destroy({ children: true });
  item.above?.destroy({ children: true });
  item.occluder?.destroy();
  item.heights.destroy({ children: true });
  item.tops.destroy({ children: true });
};

/** Whether a listing puts an instance where a kept one stands (same place, size and turn). */
const samePlace = (a: StaticSpec, b: StaticSpec) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.angle === b.angle;

const EMISSIVE = new WeakSet<PIXI.DisplayObject>();
/** Marks what gives light (a lit window, neon, a lamp's glow): the scene's tint never dims it or what it holds. */
export const emissive = <T extends PIXI.DisplayObject>(object: T) => (EMISSIVE.add(object), object);
const NIGHT_LIT = new WeakSet<PIXI.DisplayObject>();
/**
 * An emissive the night turns up and down (a lit window): its alpha is the scene's glow
 * (ChunkScene.setGlow). Far pictures (far.ts) draw it apart, at full, and show it at the glow as it is now.
 */
export const nightLit = <T extends PIXI.DisplayObject>(object: T) => (EMISSIVE.add(object), NIGHT_LIT.add(object), object);
export const isEmissive = (object: PIXI.DisplayObject) => EMISSIVE.has(object);
export const isNightLit = (object: PIXI.DisplayObject) => NIGHT_LIT.has(object);

/** A Pixi Color's fields tintTree writes (Pixi 7's own: `_value`, `_components`, `_int`). */
type ColorFields = { _value: unknown; _components: Float32Array; _int: number; toLittleEndianNumber(): number };
/**
 * Sets `color` to the whole-number `rgb` as `color.setValue(rgb)` would (alpha 1), without its
 * normalize: that clamps its components through a forEach closure and destructures them, garbage on
 * every object each time the scene's tint moves. Whether the fields are there is checked; a Color
 * without them (another Pixi) takes the setter (false).
 */
const writeTint = (color: ColorFields | undefined, rgb: number) => {
  if (!color) return false;
  const c = color._components;
  if (!(c instanceof Float32Array) || typeof color._int !== "number") return false;
  color._value = rgb;
  c[0] = ((rgb >> 16) & 255) / 255;
  c[1] = ((rgb >> 8) & 255) / 255;
  c[2] = (rgb & 255) / 255;
  c[3] = 1;
  color._int = rgb;
  return true;
};
type Tinted = { _tintColor: ColorFields; _tintRGB: number; _colorDirty?: boolean };

/** Multiplies plain sprites, meshes with a mesh material, and graphics by `rgb`, all but what is emissive. */
export const tintTree = (object: PIXI.DisplayObject, rgb: number) => {
  if (EMISSIVE.has(object)) return;
  // `rgb` is a whole 24-bit colour: written into each Color in place, and only where it differs.
  if (object instanceof PIXI.Sprite) {
    if (object.tint !== rgb) {
      const t = object as unknown as Tinted;
      if (writeTint(t._tintColor, rgb)) t._tintRGB = t._tintColor.toLittleEndianNumber();
      else object.tint = rgb;
    }
  } else if (object instanceof PIXI.Graphics) {
    if (object.tint !== rgb && !writeTint((object as unknown as Tinted)._tintColor, rgb)) object.tint = rgb;
  } else if (object instanceof PIXI.Mesh && object.shader instanceof PIXI.MeshMaterial) {
    const material = object.shader;
    if (material.tint !== rgb) {
      const t = material as unknown as Tinted;
      if (writeTint(t._tintColor, rgb)) (t._tintRGB = t._tintColor.toLittleEndianNumber()), (t._colorDirty = true);
      else object.tint = rgb;
    }
  }
  if (object instanceof PIXI.Container) {
    const children = object.children;
    for (let i = 0; i < children.length; i++) tintTree(children[i], rgb);
  }
};

/** A way through a static's rectangle (a doorway): its threshold (local units) and half its width across the screen (world units). */
export type Opening = { x: number; y: number; half: number };

const occluderVertex = `
attribute vec2 aVertexPosition;
attribute vec2 aNear;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;

void main() {
  mat3 m = projectionMatrix * translationMatrix;
  vec3 clip = m * vec3(aVertexPosition, 1.0);
  vec3 near = m * vec3(aNear, 1.0);
  // The same depth a sprite with its feet at \`near\` gets (layer.ts): lower on screen is nearer.
  gl_Position = vec4(clip.xy, clamp(near.y * 0.5, -0.999, 0.999), 1.0);
}
`;
const occluderFragment = `
precision mediump float;
void main() {
  gl_FragColor = vec4(0.0);
}
`;
let occluderProgram: PIXI.Program | null = null;
const silhouetteVertex = `
attribute vec2 aVertexPosition;
attribute vec2 aNear;
attribute vec2 aUv;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
varying vec2 vUv;

void main() {
  mat3 m = projectionMatrix * translationMatrix;
  vec3 clip = m * vec3(aVertexPosition, 1.0);
  vec3 near = m * vec3(aNear, 1.0);
  vUv = aUv;
  gl_Position = vec4(clip.xy, clamp(near.y * 0.5, -0.999, 0.999), 1.0);
}
`;
const silhouetteFragment = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uSampler;
void main() {
  if (texture2D(uSampler, vUv).a < 0.5) discard;
  gl_FragColor = vec4(0.0);
}
`;
let silhouetteProgram: PIXI.Program | null = null;
/** Occluders that are a static's own drawn pixels (`silhouette`): a far picture's depth leaves them out. */
export const SILHOUETTES = new WeakSet<PIXI.DisplayObject>();

/**
 * A w × h rectangle turned by `angle` (world axes from its origin): its corners, their sorted x, and
 * its near edge as a sprite `reach` wide each side meets it: under each x, the nearest of the
 * rectangle's lower (screen-bottom) edge across x ± reach (held at the corners past its sides). A
 * sprite draws at its feet's one depth, so on an edge that runs down the screen its far side would
 * otherwise reach under the wall nearer than its feet and be cut off where they cross.
 * Across an opening (as wide as a sprite meeting it) it is the opening's threshold: a sprite going
 * through goes behind at once as its feet pass the threshold, not cut slantwise by a turned wall.
 * `cuts` lists the x where that edge bends or steps, between `from` and `to`.
 */
const nearEdgeOf = (w: number, h: number, angle: number, reach: number, openings: readonly Opening[] = []) => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const world = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ].map(([x, y]) => ({ x: x * c - y * s, y: x * s + y * c }));
  const xs = world.map((p) => p.x).sort((a, b) => a - b);
  const clamp = (x: number) => Math.max(xs[0], Math.min(xs[3], x));
  // The rectangle's lowest-on-screen y at world x (clamped to its sides).
  const bottom = (at: number) => {
    const x = clamp(at);
    let hi = -Infinity;
    for (let i = 0; i < 4; i++) {
      const a = world[i];
      const b = world[(i + 1) % 4];
      const x0 = Math.min(a.x, b.x);
      const x1 = Math.max(a.x, b.x);
      if (x < x0 - 1e-6 || x > x1 + 1e-6) continue;
      hi = Math.max(hi, x1 - x0 < 1e-4 ? Math.max(a.y, b.y) : a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x));
    }
    return hi;
  };
  // The bottom edge is convex upward (a rectangle), so its nearest across the window is at one end.
  const edge = (x: number) => Math.min(bottom(x - reach), bottom(x + reach));
  const ways = openings.map((o) => ({ x: o.x * c - o.y * s, y: o.x * s + o.y * c, half: o.half + reach }));
  const near = (x: number) => {
    for (const o of ways) if (Math.abs(x - o.x) <= o.half) return o.y;
    return edge(x);
  };
  const cuts = (from: number, to: number) => {
    const at = [from, to, ...xs.flatMap((x) => [x - reach, x, x + reach]), ...ways.flatMap((o) => [o.x - o.half, o.x + o.half])].filter((x) => x >= from && x <= to).sort((a, b) => a - b);
    const out: number[] = [];
    for (const x of at) if (!out.length || x - out[out.length - 1] > 1e-4) out.push(x);
    // Where the window's two ends swap as the nearer, between bends.
    const gap = (x: number) => bottom(x - reach) - bottom(x + reach);
    for (let i = out.length - 2; i >= 0; i--) {
      const [a, b] = [out[i], out[i + 1]];
      const [ga, gb] = [gap(a + 1e-6), gap(b - 1e-6)];
      if (ga * gb < 0) out.splice(i + 1, 0, a + ((b - a) * ga) / (ga - gb));
    }
    return out;
  };
  return { world, xs, near, cuts, bottom };
};

/**
 * The depth-slab polygons of a w × h local rectangle turned by `angle` (world: local +x along
 * (cos, sin)): the rectangle cut into vertical strips at its corners' x, each with its corners and,
 * per corner, the point under it on the rectangle's near edge as a sprite `reach` wide meets it
 * (`nearEdgeOf`; straight below on its lower edge for none); each strip reaching `rise` further up
 * the screen. Local units.
 */
export const occluderSlabs = (w: number, h: number, angle: number, rise = 0, reach = 0, overhang = 0, openings: readonly Opening[] = []) => {
  const { xs: footXs, near, cuts } = nearEdgeOf(w, h, angle, reach, openings);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const local = (p: Point): Point => ({ x: p.x * c + p.y * s, y: -p.x * s + p.y * c });
  // What it covers: the rectangle grown by `overhang` all round, at the depth of its own near
  // edge, so what stands in front of the rectangle stays over the overhang.
  const world = [
    [-overhang, -overhang],
    [w + overhang, -overhang],
    [w + overhang, h + overhang],
    [-overhang, h + overhang],
  ].map(([x, y]) => ({ x: x * c - y * s, y: x * s + y * c }));
  const xs = world.map((p) => p.x).sort((a, b) => a - b);
  // Lowest and highest world y of the rectangle at world x.
  const span = (x: number) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < 4; i++) {
      const a = world[i];
      const b = world[(i + 1) % 4];
      const x0 = Math.min(a.x, b.x);
      const x1 = Math.max(a.x, b.x);
      if (x < x0 - 1e-6 || x > x1 + 1e-6) continue;
      if (x1 - x0 < 1e-4) {
        lo = Math.min(lo, a.y, b.y);
        hi = Math.max(hi, a.y, b.y);
        continue;
      }
      const y = a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x);
      lo = Math.min(lo, y);
      hi = Math.max(hi, y);
    }
    return { lo, hi };
  };
  const at = [...cuts(xs[0], xs[3]), ...xs, ...footXs].filter((x) => x >= xs[0] && x <= xs[3]).sort((a, b) => a - b).filter((x, i, all) => i === 0 || x - all[i - 1] > 1e-4);
  const slabs: { corners: Point[]; near: Point[] }[] = [];
  for (let i = 0; i + 1 < at.length; i++) {
    const xa = at[i];
    const xb = at[i + 1];
    const a = span(xa);
    const b = span(xb);
    const corners = [
      { x: xa, y: a.lo - rise },
      { x: xb, y: b.lo - rise },
      { x: xb, y: b.hi },
      { x: xa, y: a.hi },
    ];
    // Each strip's own side of a step (an opening's edge).
    const [na, nb] = [{ x: xa, y: near(xa + 1e-6) }, { x: xb, y: near(xb - 1e-6) }];
    slabs.push({ corners: corners.map(local), near: [na, nb, nb, na].map(local) });
  }
  return slabs;
};

/** A depth-only mesh over a static's local rectangle; see the module notes. */
export const occluderMesh = (w: number, h: number, angle: number, rise = 0, reach = 0, overhang = 0, openings: readonly Opening[] = [], footprint?: StaticFootprint) => {
  const positions: number[] = [];
  const near: number[] = [];
  const indices: number[] = [];
  // A footprint that is just the rectangle takes the rectangle's slabs, so its overhang still covers.
  const polygon = footprint && !footprintIsRectangle(footprint, w, h) ? footprint : undefined;
  for (const slab of polygon ? footprintSlabs(polygon, angle, rise, reach, openings) : occluderSlabs(w, h, angle, rise, reach, overhang, openings)) {
    const base = positions.length / 2;
    for (let k = 0; k < 4; k++) {
      positions.push(slab.corners[k].x, slab.corners[k].y);
      near.push(slab.near[k].x, slab.near[k].y);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return depthMesh(positions, near, indices);
};

/**
 * The see-through pass's strips (`occluderSlabs` in world axes, from the static's origin): the
 * rectangle's near-edge depth (as a sprite `reach` wide meets it) under every point of `reach`
 * (where its over part draws, world units from the origin; past the rectangle's sides, its
 * nearest corner's).
 */
export const seeThroughSlabs = (w: number, h: number, angle: number, around: Rect, reach = 0, openings: readonly Opening[] = []) => {
  const { near, cuts, world, bottom } = nearEdgeOf(w, h, angle, reach, openings);
  const at = cuts(around.minX, around.maxX);
  const slabs: { corners: Point[]; near: Point[]; baseY: number[] }[] = [];
  for (let i = 0; i + 1 < at.length; i++) {
    const [xa, xb] = [at[i], at[i + 1]];
    const [na, nb] = [{ x: xa, y: near(xa + 1e-6) }, { x: xb, y: near(xb - 1e-6) }];
    slabs.push({
      corners: [
        { x: xa, y: around.minY },
        { x: xb, y: around.minY },
        { x: xb, y: around.maxY },
        { x: xa, y: around.maxY },
      ],
      near: [na, nb, nb, na],
      // The far ground edge is the near edge reflected through the footprint centre.
      baseY: [xa, xb].map(x => world[2].y - bottom(world[2].x - x)),
    });
  }
  return slabs;
};

/** Minimum per-edge cutout weight treated as active (below this, the instance returns to its opaque depth occluder). */
export const CUTOUT_EPS = 0.004;

const seeThroughVertex = `
attribute vec2 aVertexPosition;
attribute vec2 aNear;
attribute float aWallBase;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
uniform vec4 uFrame;
uniform mediump vec4 uCutoutBox;
varying vec2 vUv;
varying vec2 vLocal;
varying vec2 vOffset;
varying float vWallBase;

void main() {
  vec3 seen = translationMatrix * vec3(aVertexPosition, 1.0);
  vec3 clip = projectionMatrix * seen;
  vec3 near = projectionMatrix * translationMatrix * vec3(aNear, 1.0);
  vUv = (seen.xy - uFrame.xy) * uFrame.zw;
  // Compare the screen pixel to the ground footprint where the wall actually meets the actor.
  vec2 shifted = aVertexPosition;
  vOffset = aVertexPosition;
  vWallBase = aWallBase;
  vLocal = vec2(
    shifted.x * uCutoutBox.z + shifted.y * uCutoutBox.w,
    -shifted.x * uCutoutBox.w + shifted.y * uCutoutBox.z
  );
  gl_Position = vec4(clip.xy, clamp(near.y * 0.5, -0.999, 0.999), 1.0);
}
`;
const seeThroughFragment = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;
varying vec2 vLocal;
varying vec2 vOffset;
varying float vWallBase;
uniform sampler2D uPicture;
uniform sampler2D uStreet;
uniform vec2 uStreetTexel;
uniform vec2 uMax;
uniform vec4 uCutoutEdges;
uniform vec4 uCutoutBands;
uniform mediump vec4 uCutoutBox;
uniform vec4 uDrivingPoints[${DRIVING_MASK_MAX_POINTS}];
uniform int uDrivingCount;
uniform float uDrivingTaper;

void main() {
  if (vUv.x < 0.0 || vUv.y < 0.0 || vUv.x > uMax.x || vUv.y > uMax.y) discard;
  vec4 color = texture2D(uPicture, vUv);
  vec4 inward = vec4(vLocal.x, uCutoutBox.x - vLocal.x, vLocal.y, uCutoutBox.y - vLocal.y);
  vec4 cut = uCutoutEdges * (1.0 - smoothstep(vec4(0.0), max(uCutoutBands, vec4(1.0)), inward));
  float fade = max(max(cut.x, cut.y), max(cut.z, cut.w));
  if (uDrivingCount > 1 && vOffset.y < vWallBase) {
    float streetFade = 0.0;
    float nearest = 1e20;
    // Every roof samples the same street at the pixel being drawn. The footprint
    // bounds only clip that sample to the part of the exterior above its footing.
    vec4 prev = uDrivingPoints[0];
    for (int i = 1; i < ${DRIVING_MASK_MAX_POINTS}; i++) {
      if (i >= uDrivingCount) break;
      vec4 curr = uDrivingPoints[i];
      vec2 ab = curr.xy - prev.xy;
      // A roof above a narrow road can overhang its far curb. Carry that
      // street sample up to the eave, stopping at the building's actual base.
      vec2 probe = vOffset;
      float roadY = clamp(probe.y, min(prev.y, curr.y), max(prev.y, curr.y));
      if (abs(ab.x) > 0.0001) {
        float alongX = clamp((probe.x - prev.x) / ab.x, 0.0, 1.0);
        roadY = prev.y + alongX * ab.y;
      }
      probe.y = clamp(roadY, probe.y, vWallBase);
      float t = clamp(dot(probe - prev.xy, ab) / max(dot(ab, ab), 0.0001), 0.0, 1.0);
      float distance = length(probe - (prev.xy + ab * t));
      if (distance < nearest) {
        nearest = distance;
        float distanceToCurb = distance - mix(prev.z, curr.z, t);
        float lateral = 1.0 - smoothstep(0.0, max(uDrivingTaper, 1.0), distanceToCurb);
        streetFade = lateral * mix(prev.w, curr.w, t);
      }
      prev = curr;
    }
    // All roofs reveal the same underlying street, even where their silhouettes overlap.
    color = mix(color, texture2D(uStreet, gl_FragCoord.xy * uStreetTexel) * color.a, streetFade);
  }
  gl_FragColor = color * (1.0 - fade);
}
`;
let seeThroughProgram: PIXI.Program | null = null;
const byOverZIndex = (a: StaticInstance, b: StaticInstance) => a.over.zIndex - b.over.zIndex;

/**
 * Draws the see-through (faded or edge-cutout) instances' over parts after the sprites: each taken
 * as it draws into a picture of its own, laid back over the scene on its `seeThroughSlabs` with
 * the depth of its near edge (depth-tested, not written), so the sprites in front of it keep it
 * off them. When an instance has an edge cutout, the fragment shader fades only the requested
 * full-length local edges with a smooth inward taper while leaving unaffected pixels opaque.
 */
class SeeThrough extends PIXI.Container {
  readonly faded = new Set<StaticInstance>();
  /** Half a sprite's width (`StaticSet`'s `reach`). */
  reach = 0;
  private readonly drawn = new Map<StaticInstance, { picture: PIXI.RenderTexture; mesh: PIXI.Mesh<PIXI.Shader> }>();
  /** Per-instance edge cutouts: [left, right, top, bottom, bandL, bandR, bandT, bandB]. */
  private readonly cutouts = new Map<StaticInstance, Float32Array>();
  /** Shared world-space ground-level street corridor mask for driving mode. */
  readonly drivingMask = new DrivingCorridorMask();
  /** Instances currently routed through the driving corridor mask. */
  readonly drivingMasked = new Set<StaticInstance>();
  private street: PIXI.RenderTexture | null = null;
  /** Reusable draw-order buffer when more than one see-through instance is active. */
  private readonly order: StaticInstance[] = [];

  /** Whether the instance draws here (and not with the other over parts): faded and shown. */
  set(item: StaticInstance, faded: boolean) {
    (item.over as { renderable: boolean }).renderable = !faded;
    if (faded) this.faded.add(item);
    else this.dropDrawn(item);
  }

  /** Sets per-edge GPU cutout weights (0..1) and local taper band widths for `item`; returns whether active. */
  setCutout(
    item: StaticInstance,
    left: number,
    right: number,
    top: number,
    bottom: number,
    bandL: number,
    bandR: number,
    bandT: number,
    bandB: number,
  ) {
    const l = left > 1 ? 1 : left < 0 ? 0 : left;
    const r = right > 1 ? 1 : right < 0 ? 0 : right;
    const t = top > 1 ? 1 : top < 0 ? 0 : top;
    const b = bottom > 1 ? 1 : bottom < 0 ? 0 : bottom;
    if (l <= CUTOUT_EPS && r <= CUTOUT_EPS && t <= CUTOUT_EPS && b <= CUTOUT_EPS) {
      this.cutouts.delete(item);
      return false;
    }
    let data = this.cutouts.get(item);
    if (!data) this.cutouts.set(item, (data = new Float32Array(8)));
    data[0] = l;
    data[1] = r;
    data[2] = t;
    data[3] = b;
    data[4] = bandL;
    data[5] = bandR;
    data[6] = bandT;
    data[7] = bandB;
    return true;
  }

  clearCutout(item: StaticInstance) {
    return this.cutouts.delete(item);
  }

  hasCutout(item: StaticInstance) {
    return this.cutouts.has(item);
  }

  cutoutOf(item: StaticInstance): Readonly<Float32Array> | undefined {
    return this.cutouts.get(item);
  }

  setDrivingCorridor(points: ArrayLike<number>, count: number, taper = DRIVING_MASK_DEFAULT_TAPER): boolean {
    return this.drivingMask.set(points, count, taper);
  }

  clearDrivingCorridor(): void {
    this.drivingMask.clear();
    this.street?.destroy(true);
    this.street = null;
  }

  setDrivingMasked(item: StaticInstance, active: boolean): boolean {
    if (active && this.drivingMask.count >= 2) {
      this.drivingMasked.add(item);
      return true;
    }
    this.drivingMasked.delete(item);
    return false;
  }

  hasDrivingMask(item: StaticInstance): boolean {
    return this.drivingMask.count >= 2 && this.drivingMasked.has(item);
  }

  hasMask(item: StaticInstance): boolean {
    return this.cutouts.has(item) || this.hasDrivingMask(item);
  }

  private dropDrawn(item: StaticInstance) {
    this.faded.delete(item);
    const drawn = this.drawn.get(item);
    if (!drawn) return;
    this.drawn.delete(item);
    drawn.picture.destroy(true);
    drawn.mesh.destroy();
  }

  drop(item: StaticInstance) {
    this.cutouts.delete(item);
    this.drivingMasked.delete(item);
    this.dropDrawn(item);
  }

  override render(renderer: PIXI.Renderer) {
    if (!this.visible || !this.faded.size) return;
    // The projection (a camera may have put its view in: yage ProjectedCamera) takes the over parts'
    // world to the screen: what of the world shows, and how many pixels a world unit takes.
    const projection = renderer.projection.projectionMatrix;
    const view = renderer.renderTexture.destinationFrame;
    const resolution = renderer.renderTexture.current?.baseTexture.resolution ?? renderer.resolution;
    const sx = (Math.abs(projection.a) * view.width * resolution) / 2;
    const sy = (Math.abs(projection.d) * view.height * resolution) / 2;
    const corner = (x: number, y: number) => projection.applyInverse({ x, y });
    const [a, b] = [corner(-1, -1), corner(1, 1)];
    const shown = { minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x), minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y) };
    let list: Iterable<StaticInstance> = this.faded;
    if (this.faded.size > 1) {
      empty(this.order);
      for (const item of this.faded) this.order.push(item);
      this.order.sort(byOverZIndex);
      list = this.order;
    }
    if (this.drivingMasked.size && this.drivingMask.count >= 2) {
      renderer.batch.flush();
      const gl = renderer.gl;
      const framebuffer = renderer.framebuffer.current;
      const width = framebuffer?.width ?? gl.drawingBufferWidth;
      const height = framebuffer?.height ?? gl.drawingBufferHeight;
      // A multisampled screen must resolve to its own color format. WebGL 1
      // also requires a compatible target for the copy from an opaque screen.
      const format = framebuffer?.colorTextures[0]?.format ??
        (gl.getContextAttributes()?.alpha === false ? PIXI.FORMATS.RGB : PIXI.FORMATS.RGBA);
      if (this.street?.baseTexture.format !== format) {
        this.street?.destroy(true);
        this.street = PIXI.RenderTexture.create({ width, height, resolution: 1, scaleMode: PIXI.SCALE_MODES.NEAREST, format });
      }
      if (this.street.width !== width || this.street.height !== height) this.street.resize(width, height);
      if (renderer.context.webGLVersion === 2) {
        const viewport = renderer.framebuffer.viewport.clone();
        const gl2 = gl as WebGL2RenderingContext;
        const source = framebuffer?.glFramebuffers[renderer.CONTEXT_UID]?.framebuffer ?? null;
        renderer.framebuffer.bind(this.street.framebuffer);
        gl2.bindFramebuffer(gl2.READ_FRAMEBUFFER, source);
        gl2.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl2.COLOR_BUFFER_BIT, gl2.NEAREST);
        renderer.framebuffer.bind(framebuffer, viewport);
      } else {
        const viewport = renderer.framebuffer.viewport.clone();
        renderer.framebuffer.bind(this.street.framebuffer);
        renderer.framebuffer.bind(framebuffer, viewport);
        renderer.texture.unbind(this.street.baseTexture);
        renderer.texture.bind(this.street.baseTexture);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height);
      }
    }
    for (const item of list) {
      const over = item.over;
      if (over.destroyed || !over.visible || over.worldAlpha <= 0.004) continue;
      const bounds = over.getBounds(true);
      // Keep the capture on the destination pixel grid as the camera pans.
      const left = Math.max(0, Math.floor((bounds.x - shown.minX) * sx));
      const top = Math.max(0, Math.floor((bounds.y - shown.minY) * sy));
      const right = Math.min(Math.round(view.width * resolution), Math.ceil((bounds.right - shown.minX) * sx));
      const bottom = Math.min(Math.round(view.height * resolution), Math.ceil((bounds.bottom - shown.minY) * sy));
      const w = right - left, h = bottom - top;
      if (w <= 0 || h <= 0) continue;
      const minX = shown.minX + left / sx, maxX = minX + w / sx;
      const minY = shown.minY + top / sy, maxY = minY + h / sy;
      const { picture, mesh } = this.drawnOf(item, w, h);
      // The over part as it would have drawn, into its picture at the screen's density.
      renderer.batch.flush();
      const target = renderer.renderTexture;
      const [current, source, destination, saved] = [target.current, target.sourceFrame.clone(), target.destinationFrame.clone(), projection.clone()];
      target.bind(picture, new PIXI.Rectangle(minX, minY, maxX - minX, maxY - minY), new PIXI.Rectangle(0, 0, w, h));
      target.clear([0, 0, 0, 0]);
      (over as { renderable: boolean }).renderable = true;
      over.render(renderer);
      (over as { renderable: boolean }).renderable = false;
      renderer.batch.flush();
      target.bind(current ?? undefined, source, destination);
      renderer.projection.projectionMatrix.copyFrom(saved);
      renderer.globalUniforms.update();
      // Laid back over the scene where it reaches, at its near edge's depth.
      const reach = over.getLocalBounds(undefined, true);
      const corners = [
        [reach.x, reach.y],
        [reach.x + reach.width, reach.y],
        [reach.x + reach.width, reach.y + reach.height],
        [reach.x, reach.y + reach.height],
      ].map(([x, y]) => over.localTransform.apply({ x, y }));
      const around = {
        minX: Math.min(...corners.map((p) => p.x)) - item.spec.x,
        maxX: Math.max(...corners.map((p) => p.x)) - item.spec.x,
        minY: Math.min(...corners.map((p) => p.y)) - item.spec.y,
        maxY: Math.max(...corners.map((p) => p.y)) - item.spec.y,
      };
      const positions: number[] = [];
      const near: number[] = [];
      const wallBases: number[] = [];
      const rise = item.spec.rise ?? 0;
      const indices: number[] = [];
      const c = Math.cos(item.spec.angle), s = Math.sin(item.spec.angle);
      const screen = (p: Point) => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c });
      const slabs = item.spec.footprint
        ? footprintSlabs(item.spec.footprint, item.spec.angle, item.spec.rise, this.reach, item.spec.openings).map((slab) => {
          const corners = slab.corners.map(screen);
          return { corners, near: slab.near.map(screen), baseY: [corners[0].y + rise, corners[1].y + rise] };
        }) : seeThroughSlabs(item.spec.w, item.spec.h, item.spec.angle, around, this.reach, item.spec.openings);
      for (const slab of slabs) {
        const base = positions.length / 2;
        for (let k = 0; k < 4; k++) {
          const groundY = slab.baseY[k === 0 || k === 3 ? 0 : 1];
          wallBases.push(groundY);
          positions.push(slab.corners[k].x, slab.corners[k].y);
          near.push(slab.near[k].x, slab.near[k].y);
        }
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
      const geometry = mesh.geometry;
      geometry.getBuffer("aVertexPosition").update(new Float32Array(positions));
      geometry.getBuffer("aWallBase").update(new Float32Array(wallBases));
      geometry.getBuffer("aNear").update(new Float32Array(near));
      geometry.getIndex().update(positions.length / 2 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices));
      const uniforms = mesh.shader.uniforms;
      const [u, v] = [w / picture.width, h / picture.height];
      const uFrame = uniforms.uFrame as Float32Array;
      uFrame[0] = minX;
      uFrame[1] = minY;
      uFrame[2] = u / (maxX - minX);
      uFrame[3] = v / (maxY - minY);
      const uMax = uniforms.uMax as Float32Array;
      uMax[0] = u;
      uMax[1] = v;
      const uEdges = uniforms.uCutoutEdges as Float32Array;
      const uBands = uniforms.uCutoutBands as Float32Array;
      const uBox = uniforms.uCutoutBox as Float32Array;
      const cutout = this.cutouts.get(item);
      if (cutout) {
        uEdges[0] = cutout[0];
        uEdges[1] = cutout[1];
        uEdges[2] = cutout[2];
        uEdges[3] = cutout[3];
        uBands[0] = cutout[4];
        uBands[1] = cutout[5];
        uBands[2] = cutout[6];
        uBands[3] = cutout[7];
      } else {
        uEdges[0] = uEdges[1] = uEdges[2] = uEdges[3] = 0;
        uBands[0] = uBands[1] = uBands[2] = uBands[3] = 1;
      }
      uBox[0] = item.spec.w;
      uBox[1] = item.spec.h;
      uBox[2] = c;
      uBox[3] = s;
      if (this.hasDrivingMask(item) && this.street) {
        uniforms.uStreet = this.street;
        uniforms.uStreetTexel[0] = 1 / this.street.width;
        uniforms.uStreetTexel[1] = 1 / this.street.height;
        const uDrivingPoints = uniforms.uDrivingPoints as Float32Array;
        const b = item.bounds;
        uniforms.uDrivingCount = this.drivingMask.upload(
          item.spec.x,
          item.spec.y,
          b.minX,
          b.minY,
          b.maxX,
          b.maxY,
          uDrivingPoints,
        );
        uniforms.uDrivingTaper = this.drivingMask.taper;
      } else {
        uniforms.uDrivingCount = 0;
        uniforms.uStreet = PIXI.Texture.EMPTY;
      }
      mesh.position.set(item.spec.x, item.spec.y);
      mesh.transform.updateTransform(over.parent.transform);
      mesh.render(renderer);
    }
    if (this.order.length) empty(this.order);
  }

  /** The instance's picture (at least w × h px) and the mesh that lays it. */
  private drawnOf(item: StaticInstance, w: number, h: number) {
    let drawn = this.drawn.get(item);
    if (drawn && (drawn.picture.width < w || drawn.picture.height < h)) {
      drawn.picture.resize(Math.max(drawn.picture.width, Math.ceil(w / 64) * 64), Math.max(drawn.picture.height, Math.ceil(h / 64) * 64));
    }
    if (drawn) return drawn;
    seeThroughProgram ??= PIXI.Program.from(seeThroughVertex, seeThroughFragment, "yage-static-see-through");
    const picture = PIXI.RenderTexture.create({ width: Math.ceil(w / 64) * 64, height: Math.ceil(h / 64) * 64 });
    const geometry = new PIXI.Geometry()
      .addAttribute("aVertexPosition", new Float32Array(48), 2)
      .addAttribute("aNear", new Float32Array(48), 2)
      .addAttribute("aWallBase", new Float32Array(24), 1)
      .addIndex(new Uint16Array(36));
    const state = PIXI.State.for2d();
    state.depthTest = true;
    state.depthMask = false;
    state.blend = true;
    const mesh = new PIXI.Mesh(
      geometry,
      new PIXI.Shader(seeThroughProgram, {
        uPicture: picture,
        uStreet: PIXI.Texture.EMPTY,
        uStreetTexel: new Float32Array(2),
        uFrame: new Float32Array(4),
        uMax: new Float32Array(2),
        uCutoutEdges: new Float32Array(4),
        uCutoutBands: new Float32Array([1, 1, 1, 1]),
        uCutoutBox: new Float32Array(4),
        uDrivingPoints: new Float32Array(DRIVING_MASK_MAX_POINTS * 4),
        uDrivingCount: 0,
        uDrivingTaper: DRIVING_MASK_DEFAULT_TAPER,
      }),
      state,
    );
    drawn = { picture, mesh };
    this.drawn.set(item, drawn);
    return drawn;
  }
}

/** A depth-only mesh of occluder triangles: each vertex with the near-edge point that sets its depth. */
export const depthMesh = (positions: number[], near: number[], indices: number[]) => {
  occluderProgram ??= PIXI.Program.from(occluderVertex, occluderFragment, "yage-static-occluder");
  const index = positions.length / 2 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices);
  const geometry = new PIXI.Geometry().addAttribute("aVertexPosition", new Float32Array(positions), 2).addAttribute("aNear", new Float32Array(near), 2).addIndex(index);
  const state = PIXI.State.for2d();
  state.depthTest = true;
  state.depthMask = true;
  state.blend = true;
  const mesh = new PIXI.Mesh(geometry, new PIXI.Shader(occluderProgram, {}), state);
  mesh.eventMode = "none";
  return mesh;
};

/**
 * The occluder of a solid static drawn only as sprites (a street light, a market stall): a depth-only
 * copy of them in its own frame, each sprite's drawn pixels solid at the depth of its anchor (where it
 * stands), as a person's are at their feet. Someone behind it hides only where it is drawn, and
 * nobody beside it is cut by its empty rectangle. Null when anything else draws in it (roofs, walls:
 * their rectangle's occluder) or its sprites don't share one texture.
 */
export const silhouetteMesh = (over: PIXI.Container) => {
  const sprites: { sprite: PIXI.Sprite; m: PIXI.Matrix }[] = [];
  let other = false;
  const walk = (o: PIXI.DisplayObject, parent: PIXI.Matrix) => {
    o.transform.updateLocalTransform();
    const m = parent.clone().append(o.transform.localTransform);
    if (o instanceof PIXI.Sprite) sprites.push({ sprite: o, m });
    else if (o instanceof PIXI.Container && o.constructor === PIXI.Container) for (const child of o.children) walk(child, m);
    else other = true;
  };
  for (const child of over.children) walk(child, new PIXI.Matrix());
  if (other) return null;
  const base = sprites[0]?.sprite.texture.baseTexture;
  if (!base || sprites.some((s) => s.sprite.texture.baseTexture !== base)) return null;
  const positions: number[] = [];
  const uvs: number[] = [];
  const nears: number[] = [];
  const indices: number[] = [];
  for (const { sprite, m } of sprites) {
    const t = sprite.texture;
    const x0 = (t.trim ? t.trim.x : 0) - sprite.anchor.x * t.orig.width;
    const y0 = (t.trim ? t.trim.y : 0) - sprite.anchor.y * t.orig.height;
    const [x1, y1] = [x0 + (t.trim ?? t.frame).width, y0 + (t.trim ?? t.frame).height];
    const at = positions.length / 2;
    for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) {
      positions.push(m.a * x + m.c * y + m.tx, m.b * x + m.d * y + m.ty);
      nears.push(m.tx, m.ty);
    }
    uvs.push(...t._uvs.uvsFloat32);
    indices.push(at, at + 1, at + 2, at, at + 2, at + 3);
  }
  silhouetteProgram ??= PIXI.Program.from(silhouetteVertex, silhouetteFragment, "yage-static-silhouette");
  const geometry = new PIXI.Geometry()
    .addAttribute("aVertexPosition", new Float32Array(positions), 2)
    .addAttribute("aNear", new Float32Array(nears), 2)
    .addAttribute("aUv", new Float32Array(uvs), 2)
    .addIndex(new Uint16Array(indices));
  const state = PIXI.State.for2d();
  state.depthTest = true;
  state.depthMask = true;
  state.blend = true;
  const mesh = new PIXI.Mesh(geometry, new PIXI.Shader(silhouetteProgram, { uSampler: sprites[0].sprite.texture }), state);
  mesh.eventMode = "none";
  SILHOUETTES.add(mesh);
  return mesh;
};

/** A spec's rectangle's corners in the world, into `out` as x0, y0, … x3, y3. */
const cornersOf = (s: StaticSpec, out: Float64Array) => {
  const c = Math.cos(s.angle);
  const n = Math.sin(s.angle);
  out[0] = s.x;
  out[1] = s.y;
  out[2] = s.x + s.w * c;
  out[3] = s.y + s.w * n;
  out[4] = s.x + s.w * c - s.h * n;
  out[5] = s.y + s.w * n + s.h * c;
  out[6] = s.x - s.h * n;
  out[7] = s.y + s.h * c;
};

/** Where the vertical line at `x` crosses a corners quad (cornersOf): its lowest y, then its highest, into `out`. */
const spanAt = (poly: Float64Array, x: number, out: Float64Array) => {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 4; i++) {
    const ax = poly[i * 2], ay = poly[i * 2 + 1];
    const k = ((i + 1) % 4) * 2;
    const bx = poly[k], by = poly[k + 1];
    if ((ax - x) * (bx - x) > 0 || ax === bx) continue;
    const y = ay + ((x - ax) / (bx - ax)) * (by - ay);
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  out[0] = lo;
  out[1] = hi;
};

/** behind's scratch: a restack compares many pairs a frame, so it allocates nothing. */
const PA = new Float64Array(8), PB = new Float64Array(8), SA = new Float64Array(2), SB = new Float64Array(2);
const minX = (p: Float64Array) => Math.min(p[0], p[2], p[4], p[6]);
const maxX = (p: Float64Array) => Math.max(p[0], p[2], p[4], p[6]);

/**
 * Whether `a`'s rectangle lies wholly up the screen of `b`'s where both span some x (so b's over
 * part, standing up the screen from it, draws over a's): true, false the other way, null when they
 * share no x or overlap there. Two rectangles apart keep one order across every x they share
 * (they're convex), so the middle of that run settles it, at any angles.
 */
export const behind = (a: StaticSpec, b: StaticSpec): boolean | null => {
  cornersOf(a, PA);
  cornersOf(b, PB);
  const lo = Math.max(minX(PA), minX(PB));
  const hi = Math.min(maxX(PA), maxX(PB));
  if (hi - lo < 1e-6) return null;
  spanAt(PA, (lo + hi) / 2, SA);
  spanAt(PB, (lo + hi) / 2, SB);
  if (SA[1] <= SB[0] + 1e-6) return true;
  if (SB[1] <= SA[0] + 1e-6) return false;
  return null;
};

/** Lowest z first (restack, stack). */
const byZ = (a: StaticInstance, b: StaticInstance) => a.spec.z! - b.spec.z!;

/** World px per side of a StaticSet's lookup cell. */
/** Squared distance from a bounds' centre to a point. */
const distance = (b: Rect, x: number, y: number) => ((b.minX + b.maxX) / 2 - x) ** 2 + ((b.minY + b.maxY) / 2 - y) ** 2;
const CELL = 512;

/** A listed instance as the cull keeps it: the stamp of the last cull that looked at it (`GONE` once released). */
type Looked = StaticInstance & { looked: number };
const GONE = -1;

/** Empties `list` keeping its backing store (`length = 0` lets it go, and the next push makes another). */
const empty = (list: unknown[]) => {
  while (list.length) list.pop();
};

/**
 * The point at/covering/roofed look at and their local points, written in place: [0, 1] the world point,
 * [2, 3] its local point in the instance at hand (A), [4, 5] the screen-down end's local point (E).
 * A typed array, not point objects or arguments: a double written into an object field, or a computed
 * one passed to a call that isn't inlined, is boxed in a new HeapNumber (yage AGENTS.md, zero GC).
 */
const PROBE = new Float64Array(6);
const PX = 0,
  A = 2,
  E = 4;
/** Whether `item`'s local rectangle (its footprint, when measured) holds the probe's world point (`at`). */
const contains = (item: StaticInstance) => {
  const p = PROBE;
  const x = p[PX],
    y = p[PX + 1];
  const b = item.bounds;
  if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) return false;
  const s = item.spec;
  localInto(A, s, 0);
  const ax = p[A],
    ay = p[A + 1];
  return ax >= 0 && ay >= 0 && ax <= s.w && ay <= s.h && (!s.footprint || footprintContainsAt(s.footprint, p, A));
};
/** The probe's world point, `rise` down the screen, in `s`'s frame, into PROBE[at], PROBE[at + 1]. */
const localInto = (at: number, s: StaticSpec, rise: number) => {
  const p = PROBE;
  const c = Math.cos(s.angle);
  const sn = Math.sin(s.angle);
  const dx = p[PX] - s.x;
  const dy = p[PX + 1] + rise - s.y;
  p[at] = dx * c + dy * sn;
  p[at + 1] = -dx * sn + dy * c;
};

/** The instances of a scene; see ChunkScene.setStatics. */
/** The least a waiting cull asks the frame's floor for: any room at all builds the nearest item. */
const MIN_STEP_MS = 1e-3;
/** How far (world units) past its instance's bounds a ground shadow may reach: drawn while that near the view. */
const CAST_REACH = 320;
/**
 * How far past each edge of the view (a share of its width and height) lazy instances are built ahead,
 * hidden, so a pan finds them ready instead of empty lots that fill in one by one.
 */
const AHEAD_SHARE = 0.5;
/** Frames of the view's last move that the build-ahead order looks ahead by: what the pan reaches next builds first. */
const AHEAD_LEAD_FRAMES = 30;

export class StaticSet {
  readonly items = new Map<string | number, StaticInstance>();
  /**
   * Each lookup cell's instances (those whose bounds reach it), so `at` looks only near the point:
   * by row, then column (small whole-number keys; one key for both would be a boxed number per lookup).
   */
  private readonly cells = new Map<number, Map<number, StaticInstance[]>>();
  /** How many cells hold instances. */
  private cellCount = 0;

  private cell(i: number, j: number) {
    return this.cells.get(j)?.get(i);
  }
  /** Each chunk's listed instances, so relisting or dropping a chunk touches only its own. */
  private readonly byChunk = new Map<number, Set<StaticInstance>>();
  private tint = 0xffffff;
  /** The over parts' depth occluders, placed as their instances are; drawn after the over parts, before the sprites. */
  readonly occluders = new PIXI.Container();
  /** The instances' above parts, drawn over every over part (and its occluder), before the sprites. */
  readonly aboveRoot = new PIXI.Container();
  /** The see-through (faded) over parts, drawn after the sprites (depth-sorted roofs only; see the module notes). */
  readonly seeThrough = new SeeThrough();

  constructor(
    private readonly underRoot: PIXI.Container,
    private readonly overRoot: PIXI.Container,
    /** Give every over part a depth occluder (ChunkScene's `roofDepth`). */
    private readonly occlude = false,
    /**
     * Build an instance's parts the first time a cull finds it in view instead of when it is first
     * listed (ChunkScene's `buildStatics: "seen"`): instances never looked at cost nothing.
     */
    private readonly lazy = false,
    /**
     * Milliseconds a cull may spend building newly seen instances (lazy only), nearest the view's
     * centre first and within the frame's shared budget (yage/game/FrameBudget); the rest stay
     * hidden until a later cull. At least one builds per cull.
     */
    private readonly buildBudget = Infinity,
    /**
     * Milliseconds a cull always gets for building (lazy, budgeted only), whatever the frame's shared
     * budget has left: a pan brings buildings into view every frame, and while the frame is full the
     * one-a-cull minimum leaves whole blocks empty.
     */
    private readonly buildFloor = 0,
    /** The scene's shadow pass, which takes the instances' heights and tops; without one they cast no shadows. */
    private readonly shadow: ShadowPass | null = null,
    /**
     * Half the widest sprite's width (world units; ChunkScene's `roofReach`): how far either side of
     * its feet a sprite's depth has to hold against an occluder's near edge (`nearEdgeOf`).
     */
    private readonly reach = 0,
  ) {
    this.seeThrough.reach = reach;
  }

  private readonly seen: StaticInstance[] = [];
  /** Unbuilt instances in the build-ahead margin (lazy, budgeted only), found again when the margin's cells change or more are listed. */
  private ahead: StaticInstance[] = [];
  /** The build-ahead margin's cells at the last search (x0, x1, y0, y1). */
  private readonly aheadCells = new Float64Array(4);
  private aheadStale = true;
  /** The unbuilt in the margin this cull (reused). */
  private readonly aheadNow: StaticInstance[] = [];
  /** Where the cull's builds sort from (`nearer`), and its sort and builds, bound once. */
  private readonly sortFrom = new Float64Array(2);
  /** Nearest `sortFrom` first, every instance before any `detail` one (a lamp waits on the buildings round it, never they on it). */
  private readonly nearer = (a: StaticInstance, b: StaticInstance) =>
    (a.spec.detail ? 1 : 0) - (b.spec.detail ? 1 : 0) || distance(a.bounds, this.sortFrom[0], this.sortFrom[1]) - distance(b.bounds, this.sortFrom[0], this.sortFrom[1]);
  // withinFrameUs's budgets, in whole microseconds (yage/game/FrameBudget); buildEach takes them so.
  private readonly buildInView = (budgetUs: number) => this.buildEach(this.seen, Math.max(budgetUs, frameUs(this.buildBudget), frameUs(MIN_STEP_MS)));
  private readonly buildPreviewed = (budgetUs: number) => this.buildEach(this.seen, Math.max(budgetUs, frameUs(MIN_STEP_MS)));
  private readonly buildAhead = (budgetUs: number) => this.buildEach(this.aheadNow, budgetUs, false);
  /** The ahead instances the pan reaches within its lead (`soon`), built with what the in-view builds left of the budget. */
  private readonly buildSoon = (budgetUs: number) => this.buildEach(this.soonNow, Math.max(budgetUs, this.soonUs), false);
  /** The unbuilt in the margin that the moving view reaches within AHEAD_LEAD_FRAMES (reused). */
  private readonly soonNow: StaticInstance[] = [];
  /** What the in-view builds left of buildBudget this cull, for `soon` (whole microseconds). */
  private soonUs = 0;
  /** The view's centre at the last cull, for the direction it travels (`hasCentre`: there was one). */
  private readonly lastCentre = new Float64Array(2);
  private hasCentre = false;

  /** Far-off chunks' pictures (ChunkScene's `farBake`): told of every instance and change (but `detail` ones), and hiding the instances it draws. */
  far: FarBake | null = null;
  /** Zoomed out to sparse: `detail` instances are left out (ChunkScene `sparse`). */
  private sparse = false;

  /**
   * Built instances no chunk lists any more, kept whole (detached) for when a chunk lists them again, oldest
   * first: a zoom out and back (every chunk let go, then listed again) finds its buildings still built instead
   * of building them all again. At most `keepReleased`; past it the oldest are destroyed. 0 keeps none.
   */
  private readonly parked = new Map<string | number, StaticInstance>();
  keepReleased = 0;

  /** Listed instances whose parts are not built yet (lazy only). */
  private readonly unbuilt = new Set<StaticInstance>();
  /** The instances listed and not built yet (FarBake holds a chunk's picture on them). */
  get pending(): ReadonlySet<StaticInstance> { return this.unbuilt; }
  private readonly listingOrder = new WeakMap<PIXI.DisplayObject, number>();
  private nextOrder = 0;

  private attach(root: PIXI.Container, item: StaticInstance, part: "under" | "over" | "heights" | "tops") {
    if (!this.lazy) {
      root.addChild(item[part]);
      return;
    }
    // Near-first builds can arrive out of listing order. Keep their original paint order without
    // attaching empty offscreen placeholders to the display trees.
    const order = this.listingOrder.get(item[part])!;
    for (let i = 0; i < root.children.length; i++) {
      if ((this.listingOrder.get(root.children[i]) ?? -Infinity) > order) {
        root.addChildAt(item[part], i);
        return;
      }
    }
    root.addChild(item[part]);
  }

  private build(item: StaticInstance) {
    this.attach(this.underRoot, item, "under");
    this.attach(this.overRoot, item, "over");
    if (this.shadow) {
      this.attach(this.shadow.heights, item, "heights");
      this.attach(this.shadow.tops, item, "tops");
    }
    const parts = item.spec.build();
    if (parts.under) item.under.addChild(parts.under);
    if (parts.over) item.over.addChild(parts.over);
    if (parts.heights) item.heights.addChild(parts.heights);
    if (parts.tops) item.tops.addChild(parts.tops);
    if (parts.above) {
      const above = new PIXI.Container();
      place(above, item.spec);
      above.addChild(parts.above);
      tintTree(above, this.tint);
      above.visible = item.over.visible;
      this.aboveRoot.addChild(above);
      (item as { above: PIXI.Container | null }).above = above;
    }
    tintTree(item.under, this.tint);
    tintTree(item.over, this.tint);
    if (this.occlude && parts.over) {
      const occluder =
        // Something people go into (its measured outline, walls rising, doorways) hides them by its near edge; a solid thing (a
        // street light, a stall) only where it is drawn.
        (item.spec.footprint || item.spec.rise || item.spec.openings?.length ? null : silhouetteMesh(item.over)) ??
        occluderMesh(item.spec.w, item.spec.h, item.spec.angle, item.spec.rise, this.reach, item.spec.overhang, item.spec.openings, item.spec.footprint);
      place(occluder, item.spec);
      occluder.visible = item.over.visible;
      this.occluders.addChild(occluder);
      this.shadow?.occluders.add(occluder);
      (item as { occluder: PIXI.Mesh<PIXI.Shader> | null }).occluder = occluder;
    }
    if (!item.spec.detail) this.far?.changed(item);
  }

  /** Whether `detail` instances are left out: neither built nor shown while they are. */
  setSparse(sparse: boolean) {
    if (this.sparse === sparse) return;
    this.sparse = sparse;
    this.aheadStale = true;
  }

  /** Replaces the instances listed by chunk `key`. */
  list(key: number, specs: readonly StaticSpec[]) {
    const ids = new Set(specs.map((s) => s.id));
    const held = this.byChunk.get(key);
    if (held) for (const item of [...held]) if (!ids.has(item.spec.id)) this.release(item, key);
    for (const spec of specs) {
      let item = this.items.get(spec.id) ?? this.revive(spec);
      if (!item) {
        const under = new PIXI.Container();
        const over = new PIXI.Container();
        const heights = new PIXI.Container();
        const tops = new PIXI.Container();
        place(under, spec);
        place(over, spec);
        place(heights, spec);
        place(tops, spec);
        if (spec.z !== undefined) {
          this.overRoot.sortableChildren = true;
          if (this.shadow) this.shadow.tops.sortableChildren = true;
        }
        item = { spec, under, over, heights, tops, above: null, occluder: null, bounds: boundsOf(spec), holders: new Set(), looked: 0 } as Looked;
        this.items.set(spec.id, item);
        this.index(item, true);
        if (spec.z !== undefined) this.stackFresh.push(item);
        this.fresh[this.freshCount++] = item as Looked;
        if (!spec.detail) this.far?.add(item);
        if (this.lazy) {
          const order = this.nextOrder++;
          for (const part of [under, over, heights, tops]) this.listingOrder.set(part, order);
          // Hidden until a cull sees it and builds it.
          under.visible = over.visible = heights.visible = tops.visible = false;
          this.unbuilt.add(item);
          this.aheadStale = true;
        } else this.build(item);
      }
      item.holders.add(key);
      let listed = this.byChunk.get(key);
      if (!listed) this.byChunk.set(key, (listed = new Set()));
      listed.add(item);
    }
  }

  /** Instances with a `z` listed since the last stacking, to slot in among those stacked. */
  private readonly stackFresh: StaticInstance[] = [];

  /**
   * Slots the instances with a `z` listed since the last stacking in among the stacked ones, each
   * between its overlapping neighbours, by restack's rule for a pair (`behind`, else z, else the later
   * one over). A restack ranks every instance (thousands, a city's worth) and a pan lists new ones
   * most frames; only when one finds no room (its neighbours' ranks, set apart, leave none) does the
   * whole set restack.
   */
  private stack() {
    const fresh = this.stackFresh;
    fresh.sort(byZ);
    let whole = false;
    for (let k = 0; k < fresh.length && !whole; k++) {
      const item = fresh[k];
      if (this.items.get(item.spec.id) === item) whole = !this.slot(item);
    }
    empty(fresh);
    if (whole) this.restack();
  }

  /** Ranks `item` between the stacked neighbours its bounds overlap (stack); false when no rank fits. */
  private slot(item: StaticInstance) {
    const b = item.bounds;
    let lo = 0;
    let hi = Infinity;
    for (let j = Math.floor(b.minY / CELL); j <= Math.floor(b.maxY / CELL); j++) {
      const row = this.cells.get(j);
      if (!row) continue;
      for (let i = Math.floor(b.minX / CELL); i <= Math.floor(b.maxX / CELL); i++) {
        const cell = row.get(i);
        if (!cell) continue;
        for (let c = 0; c < cell.length; c++) {
          const n = cell[c];
          const rank = n.over.zIndex;
          // Unranked (no z, or listed in this batch and not slotted yet: it meets this one when it is).
          if (n === item || n.spec.z === undefined || rank === 0) continue;
          const nb = n.bounds;
          if (b.maxX < nb.minX || nb.maxX < b.minX || b.maxY < nb.minY || nb.maxY < b.minY) continue;
          const order = behind(item.spec, n.spec);
          const first = order ?? item.spec.z! < n.spec.z!;
          if (first) hi = Math.min(hi, rank);
          else lo = Math.max(lo, rank);
        }
      }
    }
    const rank = hi === Infinity ? lo + 1 : (lo + hi) / 2;
    if (!(rank > lo && rank < hi)) return false;
    item.over.zIndex = item.tops.zIndex = rank;
    return true;
  }

  /**
   * Stacks the over parts of the instances with a `z`: one whose rectangle lies up the screen of a
   * neighbour's where they share an x (`behind`) draws first, whatever their z; z orders the rest
   * (lowest first). Ranks go to zIndex from 1, so instances without a z stay under them all.
   */
  private restack() {
    const stacked = [...this.items.values()].filter((item) => item.spec.z !== undefined);
    const after = new Map<StaticInstance, StaticInstance[]>();
    const waits = new Map<StaticInstance, number>();
    for (const [row, cells] of this.cells) for (const [column, cell] of cells) {
      for (let i = 0; i < cell.length; i++) {
        const a = cell[i];
        if (a.spec.z === undefined) continue;
        for (let j = i + 1; j < cell.length; j++) {
          const b = cell[j];
          if (b.spec.z === undefined) continue;
          const ab = a.bounds;
          const bb = b.bounds;
          if (ab.maxX < bb.minX || bb.maxX < ab.minX || ab.maxY < bb.minY || bb.maxY < ab.minY) continue;
          // Met once: in the cell holding their bounds' overlap's top-left.
          if (Math.floor(Math.max(ab.minX, bb.minX) / CELL) !== column || Math.floor(Math.max(ab.minY, bb.minY) / CELL) !== row) continue;
          const order = behind(a.spec, b.spec);
          if (order === null) continue;
          const [first, then] = order ? [a, b] : [b, a];
          const successors = after.get(first);
          if (successors) successors.push(then);
          else after.set(first, [then]);
          waits.set(then, (waits.get(then) ?? 0) + 1);
        }
      }
    }
    // Lowest z first among those with nothing left to wait for; a loop (overlapping rectangles
    // leave them to z) breaks at its lowest z.
    const left = new Set(stacked);
    // Ready instances as a heap on (z, arrival): the lowest z first, equal z in the order they came ready.
    const heap: [StaticInstance, number][] = [];
    let arrivals = 0;
    const before = (u: [StaticInstance, number], v: [StaticInstance, number]) => byZ(u[0], v[0]) < 0 || (byZ(u[0], v[0]) === 0 && u[1] < v[1]);
    const push = (item: StaticInstance) => {
      let i = heap.push([item, arrivals++]) - 1;
      while (i > 0) {
        const up = (i - 1) >> 1;
        if (!before(heap[i], heap[up])) break;
        [heap[i], heap[up]] = [heap[up], heap[i]];
        i = up;
      }
    };
    const pop = () => {
      const top = heap[0][0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let i = 0; ; ) {
          const l = i * 2 + 1, r = l + 1;
          let low = i;
          if (l < heap.length && before(heap[l], heap[low])) low = l;
          if (r < heap.length && before(heap[r], heap[low])) low = r;
          if (low === i) break;
          [heap[i], heap[low]] = [heap[low], heap[i]];
          i = low;
        }
      }
      return top;
    };
    // Initially ready items arrive before any released by the traversal. Merge their
    // sorted run with the heap so independent buildings never enter the heap.
    const ready = stacked.filter((item) => !waits.has(item)).sort(byZ);
    let next = 0;
    let rank = 1;
    while (left.size) {
      let item: StaticInstance;
      if (next < ready.length && (!heap.length || byZ(ready[next], heap[0][0]) <= 0)) item = ready[next++];
      else if (heap.length) item = pop();
      else {
        // The first of the lowest z left, as a stable sort of `left` would give.
        item = left.values().next().value!;
        for (const other of left) if (byZ(other, item) < 0) item = other;
      }
      if (!left.delete(item)) continue;
      item.over.zIndex = item.tops.zIndex = rank++;
      const successors = after.get(item);
      if (!successors) continue;
      for (const then of successors) {
        const n = waits.get(then)! - 1;
        waits.set(then, n);
        if (n === 0 && left.has(then)) push(then);
      }
    }
  }

  /** Drops chunk `key`'s listings. */
  drop(key: number) {
    const held = this.byChunk.get(key);
    if (held) for (const item of [...held]) this.release(item, key);
  }

  private release(item: StaticInstance, key: number) {
    item.holders.delete(key);
    const listed = this.byChunk.get(key);
    if (listed?.delete(item) && !listed.size) this.byChunk.delete(key);
    if (item.holders.size) return;
    this.seeThrough.drop(item);
    if (item.occluder) this.shadow?.occluders.delete(item.occluder);
    if (this.keepReleased > 0 && !this.unbuilt.has(item)) this.park(item);
    else destroyParts(item);
    this.far?.remove(item);
    this.items.delete(item.spec.id);
    this.index(item, false);
    this.unbuilt.delete(item);
    // Left in the cull's lists until they turn over: marked gone, they are passed by.
    (item as Looked).looked = GONE;
  }

  /** Detaches a built instance no chunk lists, keeping it for `revive`; the oldest past `keepReleased` go. */
  private park(item: StaticInstance) {
    for (const part of [item.under, item.over, item.heights, item.tops, item.above, item.occluder]) part?.parent?.removeChild(part);
    this.parked.delete(item.spec.id);
    this.parked.set(item.spec.id, item);
    if (this.parked.size <= this.keepReleased) return;
    for (const [id, old] of this.parked) {
      this.parked.delete(id);
      destroyParts(old);
      if (this.parked.size <= this.keepReleased) break;
    }
  }

  /** The kept instance `spec` lists again, put back as it was (null: none kept, or kept somewhere else). */
  private revive(spec: StaticSpec): StaticInstance | undefined {
    const item = this.parked.get(spec.id);
    if (!item) return undefined;
    this.parked.delete(spec.id);
    if (!samePlace(item.spec, spec)) {
      destroyParts(item);
      return undefined;
    }
    (item as { spec: StaticSpec }).spec = spec;
    (item as Looked).looked = 0;
    this.items.set(spec.id, item);
    this.index(item, true);
    if (spec.z !== undefined) this.stackFresh.push(item);
    this.fresh[this.freshCount++] = item as Looked;
    this.attach(this.underRoot, item, "under");
    this.attach(this.overRoot, item, "over");
    if (this.shadow) {
      this.attach(this.shadow.heights, item, "heights");
      this.attach(this.shadow.tops, item, "tops");
    }
    if (item.above) this.aboveRoot.addChild(item.above);
    if (item.occluder) {
      this.occluders.addChild(item.occluder);
      this.shadow?.occluders.add(item.occluder);
    }
    tintTree(item.under, this.tint);
    tintTree(item.over, this.tint);
    if (item.above) tintTree(item.above, this.tint);
    if (!spec.detail) {
      this.far?.add(item);
      this.far?.changed(item);
    }
    return item;
  }

  /** Adds `item` to (or takes it from) every lookup cell its bounds reach. */
  private index(item: StaticInstance, add: boolean) {
    const b = item.bounds;
    for (let j = Math.floor(b.minY / CELL); j <= Math.floor(b.maxY / CELL); j++) {
      for (let i = Math.floor(b.minX / CELL); i <= Math.floor(b.maxX / CELL); i++) {
        let row = this.cells.get(j);
        const cell = row?.get(i);
        if (add) {
          if (cell) cell.push(item);
          else {
            if (!row) this.cells.set(j, (row = new Map()));
            row.set(i, [item]);
            this.cellCount++;
          }
        } else if (cell) {
          cell.splice(cell.indexOf(item), 1);
          if (!cell.length) {
            row!.delete(i);
            if (!row!.size) this.cells.delete(j);
            this.cellCount--;
          }
        }
      }
    }
  }

  /**
   * Instances whose local rectangle contains the world point. With `out`, it is cleared, filled and
   * returned (a caller asking every frame passes its own scratch and nothing is made).
   */
  at(x: number, y: number, out?: StaticInstance[]) {
    (PROBE[PX] = x), (PROBE[PX + 1] = y);
    return this.atProbe(out ?? []);
  }

  /**
   * `at(xs[i], ys[j], out)` for a point held in number arrays (the same array twice for x, y pairs):
   * read here, so a per-frame caller passes no boxed double.
   */
  atIn(xs: ArrayLike<number>, i: number, ys: ArrayLike<number>, j: number, out: StaticInstance[]) {
    (PROBE[PX] = xs[i]), (PROBE[PX + 1] = ys[j]);
    return this.atProbe(out);
  }

  private atProbe(hits: StaticInstance[]) {
    empty(hits);
    const cell = this.cell(Math.floor(PROBE[PX] / CELL), Math.floor(PROBE[PX + 1] / CELL));
    if (!cell) return hits;
    for (let i = 0; i < cell.length; i++) if (contains(cell[i])) hits.push(cell[i]);
    return hits;
  }

  /**
   * Instances whose over part covers the world point on screen: its rectangle, or the walls and
   * roof standing `rise` up the screen from it (someone there is behind them). `out` as for `at`.
   */
  covering(x: number, y: number, out?: StaticInstance[]) {
    (PROBE[PX] = x), (PROBE[PX + 1] = y);
    return this.coveringProbe(out ?? []);
  }

  /** `covering(xs[i], ys[j], out)` for a point held in number arrays; see atIn. */
  coveringIn(xs: ArrayLike<number>, i: number, ys: ArrayLike<number>, j: number, out: StaticInstance[]) {
    (PROBE[PX] = xs[i]), (PROBE[PX + 1] = ys[j]);
    return this.coveringProbe(out);
  }

  private coveringProbe(hits: StaticInstance[]) {
    empty(hits);
    const p = PROBE;
    const x = p[PX],
      y = p[PX + 1];
    const cell = this.cell(Math.floor(x / CELL), Math.floor(y / CELL));
    if (!cell) return hits;
    for (let i = 0; i < cell.length; i++) {
      const item = cell[i];
      const b = item.bounds;
      if (x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) continue;
      // The screen-down segment from the point, `rise` long, against the rectangle (in its frame).
      const s = item.spec;
      localInto(A, s, 0);
      localInto(E, s, s.rise ?? 0);
      if (s.footprint) {
        if (footprintCoversAt(s.footprint, p, A, E)) hits.push(item);
        continue;
      }
      const ax = p[A],
        ay = p[A + 1];
      // Clipped against x in [0, w], then y in [0, h] (the two slabs written out: no per-call pairs).
      let t0 = 0;
      let t1 = 1;
      const dx = p[E] - ax;
      if (Math.abs(dx) < 1e-9) {
        if (ax < 0 || ax > s.w) t1 = -1;
      } else {
        const u = (0 - ax) / dx;
        const v = (s.w - ax) / dx;
        t0 = Math.max(t0, Math.min(u, v));
        t1 = Math.min(t1, Math.max(u, v));
      }
      const dy = p[E + 1] - ay;
      if (Math.abs(dy) < 1e-9) {
        if (ay < 0 || ay > s.h) t1 = -1;
      } else {
        const u = (0 - ay) / dy;
        const v = (s.h - ay) / dy;
        t0 = Math.max(t0, Math.min(u, v));
        t1 = Math.min(t1, Math.max(u, v));
      }
      if (t0 <= t1) hits.push(item);
    }
    return hits;
  }

  /** Sets a per-edge GPU cutout on `item` without lowering its whole-building `over.alpha`. */
  setCutout(
    item: StaticInstance,
    left: number,
    right: number,
    top: number,
    bottom: number,
    bandL: number,
    bandR: number,
    bandT: number,
    bandB: number,
  ) {
    this.seeThrough.setCutout(item, left, right, top, bottom, bandL, bandR, bandT, bandB);
    this.syncSeeThrough(item);
  }

  /** Clears any per-edge GPU cutout on `item`. */
  clearCutout(item: StaticInstance) {
    this.seeThrough.clearCutout(item);
    this.syncSeeThrough(item);
  }

  hasCutout(item: StaticInstance) {
    return this.seeThrough.hasCutout(item);
  }

  cutoutOf(item: StaticInstance): Readonly<Float32Array> | undefined {
    return this.seeThrough.cutoutOf(item);
  }

  /** Updates the world-space ground-level street corridor mask (`[x, y, halfRoad, strength]` per station). */
  setDrivingMask(points: ArrayLike<number>, count: number, taper = DRIVING_MASK_DEFAULT_TAPER) {
    const active = this.seeThrough.setDrivingCorridor(points, count, taper);
    if (!active) this.clearDrivingMask();
  }

  /** Marks or clears `item` as affected by the active driving street-corridor mask. */
  setDrivingMasked(item: StaticInstance, active: boolean) {
    this.seeThrough.setDrivingMasked(item, active);
    this.syncSeeThrough(item);
  }

  /** Clears the driving corridor mask and immediately restores every driving-masked instance. */
  clearDrivingMask() {
    this.seeThrough.clearDrivingCorridor();
    if (!this.seeThrough.drivingMasked.size) return;
    for (const item of this.seeThrough.drivingMasked) {
      this.seeThrough.drivingMasked.delete(item);
      this.syncSeeThrough(item);
    }
  }

  hasDrivingMask(item: StaticInstance) {
    return this.seeThrough.hasDrivingMask(item);
  }

  private syncSeeThrough(item: StaticInstance) {
    if (!item.occluder) return;
    const faded = item.over.visible && (item.over.alpha <= 0.6 || this.seeThrough.hasMask(item));
    item.occluder.visible = item.over.visible && !faded;
    this.seeThrough.set(item, faded);
  }

  /** Whether a roof hides the world point: a shown, unfaded over part over it. */
  roofed(x: number, y: number) {
    const cell = this.cell(Math.floor(x / CELL), Math.floor(y / CELL));
    if (!cell) return false;
    (PROBE[PX] = x), (PROBE[PX + 1] = y);
    for (let i = 0; i < cell.length; i++) {
      const it = cell[i];
      if (it.over.visible && it.over.alpha > 0.6 && it.over.children.length > 0 && contains(it)) return true;
    }
    return false;
  }

  /**
   * The instances the last cull looked at, and the list the next fills (swapped each cull; slots past
   * the count are emptied as a cull turns them over). An instance looked at by this cull carries its
   * stamp (`Looked`).
   */
  private lookedAt: (Looked | null)[] = [];
  private lookedCount = 0;
  private looking: (Looked | null)[] = [];
  private lookingCount = 0;
  private stamp = 0;
  /** Instances made since the last cull: it looks at them wherever they are (one built at once shows until hidden). */
  private readonly fresh: (Looked | null)[] = [];
  private freshCount = 0;
  /** Puts every instance in the looking list (a view wider than the cells held). */
  private readonly lookEvery = (item: StaticInstance) => this.look(item as Looked);

  private look(item: Looked) {
    if (item.looked === this.stamp) return;
    item.looked = this.stamp;
    this.looking[this.lookingCount++] = item;
  }

  /** Hides an instance the view has left, as a cull that looked at it would. */
  private hide(item: StaticInstance) {
    item.under.visible = item.over.visible = item.heights.visible = item.tops.visible = false;
    if (item.above) item.above.visible = false;
    if (item.occluder) {
      item.occluder.visible = false;
      this.seeThrough.set(item, false);
    }
  }

  cull(view: Rect, previewed = false) {
    if (this.stackFresh.length) this.stack();
    const seen = this.seen;
    // Only the instances whose lookup cells reach the view (and their shadows' reach) are looked at,
    // and those looked at last time that this misses are hidden; a view wider than the cells held
    // looks at every instance instead.
    const x0 = Math.floor((view.minX - CAST_REACH) / CELL), x1 = Math.floor((view.maxX + CAST_REACH) / CELL);
    const y0 = Math.floor((view.minY - CAST_REACH) / CELL), y1 = Math.floor((view.maxY + CAST_REACH) / CELL);
    const stamp = ++this.stamp;
    this.lookingCount = 0;
    if ((x1 - x0 + 1) * (y1 - y0 + 1) <= this.cellCount) {
      for (let j = y0; j <= y1; j++)
        for (let i = x0; i <= x1; i++) {
          const cell = this.cell(i, j);
          if (cell) for (let k = 0; k < cell.length; k++) this.look(cell[k] as Looked);
        }
    } else this.items.forEach(this.lookEvery);
    const looked = this.looking, count = this.lookingCount;
    const last = this.lookedAt;
    for (let i = 0; i < this.lookedCount; i++) {
      const item = last[i]!;
      if (item.looked !== stamp && item.looked !== GONE) this.hide(item);
    }
    for (let i = 0; i < this.freshCount; i++) {
      const item = this.fresh[i]!;
      if (item.looked !== stamp && item.looked !== GONE) this.hide(item);
      this.fresh[i] = null;
    }
    this.freshCount = 0;
    // The last cull's list is the next one's to fill: what it held past this cull's count is let go.
    for (let i = this.lookedCount; i < last.length && last[i]; i++) last[i] = null;
    for (let i = count; i < looked.length && looked[i]; i++) looked[i] = null;
    this.looking = last;
    this.lookedAt = looked;
    this.lookedCount = count;
    for (let n = 0; n < count; n++) {
      const item = looked[n]!;
      if (this.sparse && item.spec.detail) {
        this.hide(item);
        continue;
      }
      const b = item.bounds;
      const visible = b.maxX >= view.minX && b.minX <= view.maxX && b.maxY >= view.minY && b.minY <= view.maxY;
      if (visible && this.unbuilt.has(item)) {
        seen.push(item);
        continue;
      }
      // A far-off chunk's picture draws its instances (FarBake); never their shadows, one pass for all
      // (which shades the tops the picture shows, and takes heights from beyond the view's edge).
      const shown = visible && !this.far?.covers(item, this.seeThrough.hasMask(item));
      item.under.visible = shown;
      item.over.visible = shown && item.over.children.length > 0;
      if (item.above) item.above.visible = item.over.visible;
      item.heights.visible = item.heights.children.length > 0 && b.maxX + CAST_REACH >= view.minX && b.minX - CAST_REACH <= view.maxX && b.maxY + CAST_REACH >= view.minY && b.minY - CAST_REACH <= view.maxY;
      item.tops.visible = visible && item.tops.children.length > 0;
      // A faded, edge-cutout, or driving-masked roof shows what stands behind it through the see-through pass.
      if (item.occluder) {
        const faded = item.over.visible && (item.over.alpha <= 0.6 || this.seeThrough.hasMask(item));
        item.occluder.visible = item.over.visible && !faded;
        this.seeThrough.set(item, faded);
      }
    }
    const cx = (view.minX + view.maxX) / 2;
    const cy = (view.minY + view.maxY) / 2;
    const centre = this.lastCentre, moved = this.hasCentre;
    const lastX = centre[0], lastY = centre[1];
    centre[0] = cx;
    centre[1] = cy;
    this.hasCentre = true;
    const budgeted = this.buildBudget < Infinity;
    const cullStarted = performance.now();
    if (!budgeted) {
      if (seen.length) this.buildEach(seen, FRAME_US_MAX);
      empty(seen);
      return;
    }
    if (seen.length) {
      this.sortFrom[0] = cx;
      this.sortFrom[1] = cy;
      seen.sort(this.nearer);
      // Roof previews cover the view while builders share the frame budget. Without previews,
      // use the full in-view allowance to fill visible gaps.
      if (previewed) withinFrameUs(frameUs(this.buildBudget), this.buildPreviewed, "statics", frameUs(this.buildFloor));
      else withinFrameUs(frameUs(this.buildBudget), this.buildInView, "statics");
      empty(seen);
    }
    // Under the far pictures' zoom they stand in, and nothing is built ahead; past it (their
    // hysteresis band, FarBake.closing) a pan shows whole-sized buildings, so they are built ahead as below.
    if (this.far?.active && !this.far.closing) return;
    // Build ahead: the unbuilt instances within the margin round the view, hidden until a cull sees
    // them, nearest where the view is heading first, within the frame's shared budget and floor.
    const mx = (view.maxX - view.minX) * AHEAD_SHARE, my = (view.maxY - view.minY) * AHEAD_SHARE;
    const ax0 = Math.floor((view.minX - mx) / CELL), ax1 = Math.floor((view.maxX + mx) / CELL);
    const ay0 = Math.floor((view.minY - my) / CELL), ay1 = Math.floor((view.maxY + my) / CELL);
    const cells = this.aheadCells;
    if (ax0 !== cells[0] || ax1 !== cells[1] || ay0 !== cells[2] || ay1 !== cells[3] || this.aheadStale) {
      cells[0] = ax0;
      cells[1] = ax1;
      cells[2] = ay0;
      cells[3] = ay1;
      this.aheadStale = false;
      const found = new Set<StaticInstance>();
      if ((ax1 - ax0 + 1) * (ay1 - ay0 + 1) <= this.cellCount) {
        for (let j = ay0; j <= ay1; j++) for (let i = ax0; i <= ax1; i++) for (const item of this.cell(i, j) ?? []) if (this.unbuilt.has(item)) found.add(item);
      } else for (const item of this.unbuilt) found.add(item);
      this.ahead = [...found];
    }
    const ahead = this.aheadNow, soon = this.soonNow;
    empty(ahead);
    empty(soon);
    // Where the view will be AHEAD_LEAD_FRAMES on at its last frame's move, as far as the margin reaches:
    // what lies between here and there scrolls into view within the lead, and is built as if in view
    // (with what the in-view builds left of the budget), so a pan meets finished buildings, never empty lots.
    const lead = moved ? AHEAD_LEAD_FRAMES : 0;
    const vx = moved ? Math.max(-mx, Math.min(mx, (cx - lastX) * lead)) : 0, vy = moved ? Math.max(-my, Math.min(my, (cy - lastY) * lead)) : 0;
    const sx0 = view.minX + Math.min(0, vx), sx1 = view.maxX + Math.max(0, vx), sy0 = view.minY + Math.min(0, vy), sy1 = view.maxY + Math.max(0, vy);
    const swept = vx !== 0 || vy !== 0;
    for (let i = 0; i < this.ahead.length; i++) {
      const item = this.ahead[i];
      if (!this.unbuilt.has(item) || (this.sparse && item.spec.detail)) continue;
      const b = item.bounds;
      if (!(b.maxX >= view.minX - mx && b.minX <= view.maxX + mx && b.maxY >= view.minY - my && b.minY <= view.maxY + my)) continue;
      if (swept && b.maxX >= sx0 && b.minX <= sx1 && b.maxY >= sy0 && b.minY <= sy1) soon.push(item);
      else ahead.push(item);
    }
    if (!ahead.length && !soon.length) return;
    const hx = cx + (moved ? cx - lastX : 0) * lead, hy = cy + (moved ? cy - lastY : 0) * lead;
    this.sortFrom[0] = hx;
    this.sortFrom[1] = hy;
    const soonFirst = soon.length > 0;
    if (soonFirst) {
      soon.sort(this.nearer);
      this.soonUs = frameUs(Math.max(0, this.buildBudget - (performance.now() - cullStarted)));
      // The margin's floor goes to these first: they are on screen before the rest of it.
      withinFrameUs(frameUs(this.buildBudget), this.buildSoon, "statics-ahead", frameUs(Math.max(this.buildFloor, MIN_STEP_MS)));
      empty(soon);
    }
    if (!ahead.length) return;
    ahead.sort(this.nearer);
    withinFrameUs(frameUs(this.buildBudget), this.buildAhead, "statics-ahead", soonFirst ? 0 : frameUs(Math.max(this.buildFloor, MIN_STEP_MS)));
  }

  /**
   * Builds `items` in order until `budgetUs` (whole microseconds, FrameBudget.frameUs) runs out, at
   * least the first; shown at once when `shown` (they are in view), else left hidden for a later cull to show.
   */
  private buildEach(items: readonly StaticInstance[], budgetUs: number, shown = true) {
    // Nothing left this frame and the frame's floor went elsewhere: they wait their turn (FrameBudget).
    if (budgetUs <= 0) return;
    const budget = budgetUs / 1000;
    const started = performance.now();
    for (const item of items) {
      if (item !== items[0] && performance.now() - started >= budget) break;
      this.unbuilt.delete(item);
      this.build(item);
      // Under a held far picture (FarBake.unbuilt) it waits hidden for the rest of its chunk.
      if (!shown || this.far?.covers(item, this.seeThrough.hasMask(item))) continue;
      item.under.visible = true;
      item.over.visible = item.over.children.length > 0;
      if (item.above) item.above.visible = item.over.visible;
      if (item.occluder) {
        const faded = item.over.visible && (item.over.alpha <= 0.6 || this.seeThrough.hasMask(item));
        item.occluder.visible = item.over.visible && !faded;
        this.seeThrough.set(item, faded);
      }
      item.heights.visible = item.heights.children.length > 0;
      item.tops.visible = item.tops.children.length > 0;
    }
  }

  setTint(rgb: number) {
    if (rgb === this.tint) return;
    this.tint = rgb;
    this.far?.setTint(rgb);
    for (const item of this.items.values()) {
      tintTree(item.under, rgb);
      tintTree(item.over, rgb);
      if (item.above) tintTree(item.above, rgb);
    }
  }

  clear() {
    this.seeThrough.clearDrivingCorridor();
    for (const item of this.items.values()) {
      this.seeThrough.drop(item);
      destroyParts(item);
    }
    for (const item of this.parked.values()) destroyParts(item);
    this.parked.clear();
    this.items.clear();
    this.cells.clear();
    this.cellCount = 0;
    this.byChunk.clear();
    this.unbuilt.clear();
    this.lookedAt.fill(null);
    this.looking.fill(null);
    this.fresh.fill(null);
    this.lookedCount = this.lookingCount = this.freshCount = 0;
    this.far?.clear();
  }
}
