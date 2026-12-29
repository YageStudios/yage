/**
 * The sun's shadows for static instances, one pass over everything they draw (ChunkScene's
 * `castRoot`): the scene is flat, but each instance says how tall it stands, so the pass treats it
 * as 3D. Two buffers, drawn where the camera puts things:
 *
 *  - heights: every instance's `StaticParts.heights` and every props layer's (ChunkLayerStyle
 *    `heights`), seen from straight above (a building's footprint at its height, the water tower on
 *    its roof higher still, a bench's seat), reaching past the screen's edge toward the sun, so what
 *    stands just off screen still shades what's on it. Each shape keeps its top and its underside
 *    (`solidColor`): a lamp's arm or an awning stands clear of the ground, and the sun gets under it.
 *    A props layer's plans are blue besides: its sprites draw over this pass;
 *  - tops: what each screen px shows, a G-buffer (`heightColor`): every instance's
 *    `StaticParts.tops`, the roofs as the screen shows them (lifted up the screen by their walls'
 *    `rise`), each with its height and rise, and its walls' faces in `WALL_COLOR`; and every
 *    sprite's texels (`surfaces`, ChunkLayer's), in the scene's order and depth: on a props layer
 *    with a `surface` atlas each texel's height, rise and solid (`paintSurface`), else standing
 *    upright over its feet; the rest is ground, at 0;
 *  - casts: upright sprites' own shadows on the ground (ChunkLayerStyle `cast`: a tree's silhouette
 *    laid toward the sun), anything drawn marking shade.
 *
 * Drawn over the whole scene, last. One quad over the screen: each pixel finds its point on the
 * ground plan (down the screen by its rise) and marches from there toward the sun (north-west; shadows fall toward +x, +y, a unit
 * of height one unit along each) through the heights; if something stands above the ray it is in
 * shade, at the pass's darkness. So towers shade the street and the lower roofs beside them, a
 * parapet the deck inside it, a water tower the roof it stands on, and a tree the ground beside it,
 * each once however many overlap, and a sprite's texels as the ground around them, a tree's crown
 * the trunk under it. Then the shade is box blurred onto the screen, so its px steps soften.
 * The march skips, a block at a time, stretches of the heights with nothing tall enough to stand
 * over the ray there (their tallest tops, 8 and 64 heights px a side), so open ground costs a few
 * samples: the same shade, sooner.
 * A face turned from the sun (a wall's, a sprite's side), and a pixel whose own plan point is inside
 * a static standing from under it to over it (the foot of a water tower on its roof), is left as its
 * art draws it; the ground under something held up (a bus's body, a canopy) or under a sprite
 * isn't, so its shade meets them.
 *
 * Drawn the way LightPass draws its light, not through a Pixi filter, which would drop a camera
 * sitting in the projection (ProjectedCamera) for what draws after.
 */
import * as PIXI from "pixi.js";
import { FramePrint } from "./frame-print";
import { renderInto } from "./window-light";

const GL_FLOAT = 5126;
/** A rise is kept to a 16th of a world px: its plan point within a screen px at any zoom. */
const RISE_FRACTION = 16;
/** The tallest rise kept (world px). */
const MAX_RISE = 512 - 1 / RISE_FRACTION;

/**
 * The fill colour a `heights` or `tops` shape is drawn in for something `height` px tall (world
 * px, to 255), its roof drawn `rise` px up the screen (to `MAX_RISE`): the rise's whole px in
 * green (its 256 in blue's bit 4), its 16ths in blue's low bits.
 */
export const heightColor = (height: number, rise = 0) => {
  const r = Math.round(Math.max(0, Math.min(MAX_RISE, rise)) * RISE_FRACTION);
  return (Math.max(0, Math.min(255, Math.round(height))) << 16) | (((r >> 4) & 255) << 8) | ((r >> 12) << 4) | (r & 15);
};

/**
 * The fill colour a `heights` shape is drawn in for a solid from `base` up to `top` (world px, to
 * 255): `base` 0 stands on the ground, above it the sun passes under (a lamp's arm, a table top).
 */
export const solidColor = (top: number, base = 0) => (Math.max(0, Math.min(255, Math.round(top))) << 16) | (Math.max(0, Math.min(255, Math.round(base))) << 8);

/** The fill colour a `tops` shape is drawn in for a wall's face (blue's high bit, a side): the sun leaves it as its art draws it. */
export const WALL_COLOR = 0x000080;

const vertex = `
precision highp float;
attribute vec2 aVertexPosition;
void main() {
  gl_Position = vec4(aVertexPosition, 0.0, 1.0);
}
`;

const STEPS = 32;
/** Heights px a side of a block the march may skip whole (`sunCoarse`). */
const COARSE = 8;
/** How far (world px) the march looks a px (or half one) at a time before stepping out further apart. */
const NEAR = 32;
/**
 * GLSL: `sunSolidId(id, salt)`, what a sprite's solid `id` (its heights atlas's blue, 1-254) is in
 * the heights buffer's blue drawn with `salt` (`saltOf`, its instance's): the same solid of two
 * sprites side by side differs. 0 is a static's.
 */
export const SUN_SOLID_ID = `
float sunSolidId(float id, float salt) {
  return 1.0 + mod(floor(id + 0.5) + floor(salt + 0.5), 254.0);
}
`;
/**
 * GLSL: `sunShade(ground, h, slack, own)`, 1 where the sun is hidden from plan point `ground` (screen
 * px) at `h` world px up by a solid over `slack` world px above its line, else 0: a march toward the
 * sun through `uSunHeights` (ShadowPass's heights), near a world px a step (half one
 * zoomed in, where a world px is several on screen: a post or a lamp's lantern is thinner than the
 * far steps, and the steps would show along its edges), then further apart out to `uSunReach`.
 * Solid `own` (`sunSolidId`, -1 for none: 0 is every static's) never hides it: a flat topped solid can't shade its own
 * top, and what of a rounded one (a crown) faces away from the sun its art shades.
 */
const SUN_SHADE = `
uniform sampler2D uSunHeights;
uniform sampler2D uSunCoarse;
uniform vec2 uSunCoarseSize;
uniform sampler2D uSunCoarser;
uniform vec2 uSunCoarserSize;
uniform vec4 uSunFrame;
uniform float uSunScale;
uniform float uSunReach;
${SUN_SOLID_ID}
vec3 sunSolid(vec2 ground, vec2 o) {
  return texture2D(uSunHeights, (ground - o * uSunScale - uSunFrame.xy) / uSunFrame.zw).rgb * 255.0;
}
float sunHides(vec3 solid, float h, vec2 o, float slack, float own) {
  float t = (o.x + o.y) * 0.5;
  return solid.x > h + t + slack && solid.y <= h + t && abs(solid.z - own) > 0.5 ? 1.0 : 0.0;
}
// The tallest top (world px) in a block of the heights (COARSE px a side, and a px past each edge:
// a sample's px is never off by more than one from the block it's reckoned in), and in a block of
// those (COARSE blocks a side, and a block past each edge); clamped to the buffer as the heights' samples are.
float sunCoarse(vec2 block) {
  return texture2D(uSunCoarse, (clamp(block, vec2(0.0), uSunCoarseSize - 1.0) + 0.5) / uSunCoarseSize).r * 255.0;
}
float sunCoarser(vec2 block) {
  return texture2D(uSunCoarser, (clamp(block, vec2(0.0), uSunCoarserSize - 1.0) + 0.5) / uSunCoarserSize).r * 255.0;
}
// The first near sample (see sunShade) past block (size heights px a side) of the heights:
// past its left edge (o.x past it) or its top edge (o.y past it).
float sunLeaves(vec2 base, vec2 block, float size, float span, float i) {
  vec2 exits = floor((base - block * size) / span) + 1.0;
  return max(min(2.0 * exits.x - 1.0, 2.0 * exits.y), i + 1.0);
}
// How far (world px) the far march stays in block (size heights px a side).
float sunStays(vec2 base, vec2 block, float size) {
  vec2 room = base - block * size;
  return min(room.x, room.y) / uSunScale;
}
float sunShade(vec2 ground, float h, float slack, float own) {
  float step = uSunScale >= 2.0 ? 0.5 : 1.0;
  // Heights px at no offset, and a step's px.
  vec2 base = ground - uSunFrame.xy;
  float span = step * uSunScale;
  // A step across, then one up: a diagonal step would pass between two solids touching at a corner.
  // Sample i is o = (ceil(i / 2), floor(i / 2)) steps out, (o.x + o.y) / 2 = i * step / 2 along.
  // Entering a block (or a block of blocks) of the heights, if nothing in it stands over the ray
  // where it comes in (the lowest the ray is in it), none of its samples can hide the sun: skip to
  // where the ray leaves it. Else its samples are tested as ever: the same shade, sooner.
  float last = ${NEAR * 2}.0 / step;
  float i = 1.0;
  float leave = 0.0;
  float leaveBig = 0.0;
  // Each turn tests a sample or skips a block, each at most one per sample.
  for (int k = 0; k < ${NEAR * 8}; k++) {
    if (i > last) break;
    vec2 o = vec2(ceil(i * 0.5), floor(i * 0.5)) * step;
    if (i >= leave) {
      vec2 at = base - o * uSunScale;
      float under = h + i * step * 0.5 + slack;
      if (i >= leaveBig) {
        vec2 big = floor(at / ${COARSE * COARSE}.0);
        leaveBig = sunLeaves(base, big, ${COARSE * COARSE}.0, span, i);
        if (sunCoarser(big) <= under) {
          i = leaveBig;
          continue;
        }
      }
      vec2 block = floor(at / ${COARSE}.0);
      leave = sunLeaves(base, block, ${COARSE}.0, span, i);
      if (sunCoarse(block) <= under) {
        i = leave;
        continue;
      }
    }
    if (sunHides(sunSolid(ground, o), h, o, slack, own) > 0.5) return 1.0;
    i += 1.0;
  }
  float reach = uSunReach - h - ${NEAR}.0;
  // Out to where the far march is known clear, and to where its block of blocks was looked at.
  float clear = 0.0;
  float looked = 0.0;
  for (int i = 1; i <= ${STEPS}; i++) {
    if (reach <= 0.0) break;
    float f = float(i) / ${STEPS}.0;
    float t = ${NEAR}.0 + f * f * reach;
    if (t <= clear) continue;
    vec2 at = base - vec2(t) * uSunScale;
    float under = h + t + slack;
    if (t > looked) {
      vec2 big = floor(at / ${COARSE * COARSE}.0);
      looked = sunStays(base, big, ${COARSE * COARSE}.0);
      if (sunCoarser(big) <= under) {
        clear = looked;
        continue;
      }
    }
    vec2 block = floor(at / ${COARSE}.0);
    if (sunCoarse(block) <= under) {
      clear = sunStays(base, block, ${COARSE}.0);
      continue;
    }
    if (sunHides(sunSolid(ground, vec2(t)), h, vec2(t), slack, own) > 0.5) return 1.0;
  }
  return 0.0;
}
`;
/**
 * The heights' tallest tops, a px a block of COARSE heights px a side (and the px around it), so the
 * march skips the open stretches a block at a time (`sunCoarse`).
 */
const coarseFragment = `
precision highp float;
uniform sampler2D uHeights;
uniform vec2 uSize;
void main() {
  vec2 block = floor(gl_FragCoord.xy) * ${COARSE}.0;
  float top = 0.0;
  for (int y = -1; y <= ${COARSE}; y++)
    for (int x = -1; x <= ${COARSE}; x++) top = max(top, texture2D(uHeights, (block + vec2(float(x), float(y)) + 0.5) / uSize).r);
  gl_FragColor = vec4(top, 0.0, 0.0, 1.0);
}
`;
const fragment = `
precision highp float;
uniform float uFloorOnly;
uniform sampler2D uTops;
uniform vec2 uView;
uniform float uRes;
uniform vec2 uFrac;
uniform sampler2D uPrev;
uniform vec2 uPrevSize;
uniform vec2 uPrevFrac;
uniform vec2 uShift;
uniform float uReuse;
${SUN_SHADE}
void main() {
  // The buffer's px sit on a grid fixed to the world (\`ShadowPass.grid\`): this px's centre on the
  // screen, in buffer px, upward.
  vec2 at = gl_FragCoord.xy - 1.0 + uFrac;
  if (uReuse > 0.5) {
    // The same world px in the last shade, kept where its centre was on screen when it was marched
    // (one off the edge read the G-buffer clamped).
    vec2 prev = gl_FragCoord.xy + uShift;
    vec2 was = prev - 1.0 + uPrevFrac;
    if (was.x >= 0.0 && was.y >= 0.0 && was.x <= uView.x * uRes && was.y <= uView.y * uRes && prev.x < uPrevSize.x && prev.y < uPrevSize.y) {
      gl_FragColor = texture2D(uPrev, prev / uPrevSize);
      return;
    }
  }
  vec2 p = vec2(at.x, uView.y * uRes - at.y) / uRes;
  if (uFloorOnly > 0.5) {
    gl_FragColor = vec4(1.0, 0.0, 0.0, sunShade(p, 0.0, 0.5, -1.0));
    return;
  }
  // The G-buffer is upside down, as the screen is (its depth orders as the scene's does).
  vec4 top = floor(texture2D(uTops, vec2(p.x / uView.x, 1.0 - p.y / uView.y)) * 255.0 + 0.5);
  // A face turned from the sun: as its art draws it.
  if (top.b >= 128.0) {
    gl_FragColor = vec4(0.0);
    return;
  }
  float h = top.r;
  float rise = top.g + 256.0 * mod(floor(top.b / 16.0), 2.0) + mod(top.b, 16.0) / ${RISE_FRACTION}.0;
  vec2 ground = p + vec2(0.0, rise * uSunScale);
  float shade = 0.0;
  float open = 0.0;
  if (top.a > 0.5 && top.a < 254.5) {
    // A sprite's texel on its solid (alpha): never shaded by that solid, a px of slack (its height
    // and plan point are each rounded to within half a px).
    shade = sunShade(ground, h, 1.0, top.a);
  } else {
    // What stands at our own plan point: its top, its underside and (blue) whether it's a sprite's.
    vec4 own = texture2D(uSunHeights, (ground - uSunFrame.xy) / uSunFrame.zw);
    float tol = h < 0.5 ? 0.5 : 1.5;
    bool inside = own.r * 255.0 > h + tol && own.g * 255.0 <= h + tol;
    // Inside a static standing from under us up: its body, as its art draws it. Ground under a
    // thing held up (a bus's body over its wheels, a canopy) marches like any other. Ground inside
    // a sprite's plan is under it, in its shade: where its plan reaches a hair past its art that's
    // the foot of its shadow.
    if (inside && own.b > 0.5 / 255.0) shade = 1.0;
    bool covered = inside && own.b < 0.5 / 255.0;
    // Sprites' shadows lie on open ground only, never up a wall or over a roof: red marks where the
    // blur may lay them (the casts move every frame; the march over the statics stays as it was).
    if (h < 0.5 && !covered) open = 1.0;
    if (!covered && shade < 1.0) shade = max(shade, sunShade(ground, h, 0.5, -1.0));
  }
  gl_FragColor = vec4(open, 0.0, 0.0, shade);
}
`;
/** How far (buffer px) the shade's blur reaches each way, at most. */
const BLUR = 2;
/**
 * The shade through a gaussian `uBlur` buffer px each way (`BLUR` at most; binomial weights),
 * one axis a pass (`uDir`): across into a scratch buffer, then down into the blurred one, drawn
 * only when the shade is. A shadow's edge, stepped by the heights' px, softens over a px or two.
 * Red carries the open ground (the casts' mask) blurred alike.
 */
const blurFragment = `
precision highp float;
uniform sampler2D uShade;
uniform vec2 uSize;
uniform float uBlur;
uniform vec2 uDir;
void main() {
  vec2 at = gl_FragCoord.xy;
  vec4 c = texture2D(uShade, at / uSize);
  vec4 n1 = texture2D(uShade, (at + uDir) / uSize) + texture2D(uShade, (at - uDir) / uSize);
  vec4 sum;
  if (uBlur > 1.5) {
    vec4 n2 = texture2D(uShade, (at + 2.0 * uDir) / uSize) + texture2D(uShade, (at - 2.0 * uDir) / uSize);
    sum = (6.0 * c + 4.0 * n1 + n2) / 16.0;
  } else sum = (2.0 * c + n1) / 4.0;
  gl_FragColor = vec4(sum.r, 0.0, 0.0, sum.a);
}
`;
/**
 * The blurred shade laid on the screen every frame, a sample a px (the sprites' casts, which move,
 * on its open ground): the march and the blur run only when what they're drawn from changes.
 */
const layFragment = `
precision highp float;
uniform sampler2D uBlurred;
uniform sampler2D uCasts;
uniform vec2 uView;
uniform float uRes;
uniform float uScale;
uniform vec2 uFrac;
uniform vec2 uSize;
uniform float uDarkness;
void main() {
  vec2 screen = gl_FragCoord.xy / uRes;
  vec2 uv = screen / uView;
  vec4 b = texture2D(uBlurred, (screen * uScale + 1.0 - uFrac) / uSize);
  gl_FragColor = vec4(0.0, 0.0, 0.0, max(b.a, b.r * texture2D(uCasts, uv).a) * uDarkness);
}
`;

/**
 * A sprite atlas's surfaces for the sun (ChunkLayerStyle `surface`), from its art and its heights
 * atlas (same grid, `per` px a world unit, the heights `lift` world units down from the art): each
 * opaque texel's height (world px), its rise up the screen (`heightColor`'s), whether it's on a side
 * (blue's high bit; else a top) and the solid it's on (alpha, the heights' blue: 1-254), what its
 * own view ray down through its cell's heights meets first, heights standing `rise` world px up the
 * screen a world px tall. A texel that meets nothing (a fringe past the plan) takes its nearest
 * neighbour's within a few px, else it lies on the ground where it draws, on no solid (255). Not
 * premultiplied: upload it as is (`PIXI.ALPHA_MODES.NPM`).
 */
export const paintSurface = (art: ImageData, heights: ImageData, cell: [number, number], per: number, lift: number, rise: number) => {
  const { width, height } = art;
  const a = art.data, hd = heights.data;
  const out = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const od = out.data;
  const found = new Uint8Array(width * height);
  const shift = Math.round(lift * per);
  // A row of cells at a time, each texel's nearest solid heights texel at or above it in its column within the cell
  // (-1: none): a view ray skips the open heights between solids instead of stepping through them a px at a time.
  const [cw, ch] = cell;
  const solidAt = new Int32Array(ch * width);
  let queue = new Int32Array(1024), queued = 0;
  for (let y0 = 0; y0 < height; y0 += ch) {
    const y1 = Math.min(height, y0 + ch);
    for (let x = 0; x < width; x++) {
      let last = -1;
      for (let hy = y0; hy < y1; hy++) {
        if (hd[4 * (hy * width + x) + 3] >= 128) last = hy;
        solidAt[(hy - y0) * width + x] = last;
      }
    }
    for (let y = y0; y < y1; y++) for (let x = 0; x < width; x++) {
      const k = y * width + x;
      if (a[4 * k + 3] < 8) continue;
      // Down the view ray from the far end of the cell: the first solid it's inside is the nearest.
      // (Only solid heights texels can stop it: one past a stretch of open ones meets them with none above.)
      const end = Math.max(y0, y - shift);
      let hy = y0 + ch - 1, above = false;
      while (hy >= end) {
        if (hy >= y1) { hy--; above = false; continue; }
        const next = solidAt[(hy - y0) * width + x];
        if (next !== hy) {
          above = false;
          hy = next;
          if (hy < end) break;
        }
        const up = hy - (y - shift);
        const j = 4 * (hy * width + x);
        const top = hd[j], base = hd[j + 1], at = up / per / rise;
        // Within a px of the solid, on it: never a hair under or over what it stands on.
        if (base <= at + 1 && top >= at - 1) {
          const z = Math.min(top, Math.max(base, at));
          // Meeting it over half a px above its top, or over a solid's plan the step before and higher
          // than this one's top, it's come down onto its top; else in through its side (from open
          // ground, or from under something), on its face.
          const onTop = at > top + 0.5 || (above && (up + 1) / per / rise > top);
          const color = heightColor(z, onTop ? up / per : 0);
          od[4 * k] = color >> 16;
          od[4 * k + 1] = (color >> 8) & 255;
          od[4 * k + 2] = onTop ? color & 255 : 128;
          od[4 * k + 3] = Math.min(254, Math.max(1, hd[j + 2]));
          found[k] = 1;
          if (queued === queue.length) { const grown = new Int32Array(queued * 2); grown.set(queue); queue = grown; }
          queue[queued++] = k;
          break;
        }
        above = true;
        hy--;
      }
    }
  }
  // Fringes: the nearest surface, a px a round.
  let next = new Int32Array(Math.max(1024, queued)), nexted = 0;
  const spread = (k: number, n: number) => {
    if (found[n] || a[4 * n + 3] < 8) return;
    found[n] = 1;
    od.copyWithin(4 * n, 4 * k, 4 * k + 4);
    if (nexted === next.length) { const grown = new Int32Array(nexted * 2); grown.set(next); next = grown; }
    next[nexted++] = n;
  };
  for (let round = 0; round < 4 && queued; round++) {
    nexted = 0;
    for (let q = 0; q < queued; q++) {
      const k = queue[q], x = k % width, y = (k - x) / width;
      const cx = Math.floor(x / cw), cy = Math.floor(y / ch);
      if (x + 1 < width && Math.floor((x + 1) / cw) === cx) spread(k, k + 1);
      if (x > 0 && Math.floor((x - 1) / cw) === cx) spread(k, k - 1);
      if (y + 1 < height && Math.floor((y + 1) / ch) === cy) spread(k, k + width);
      if (y > 0 && Math.floor((y - 1) / ch) === cy) spread(k, k - width);
    }
    [queue, next] = [next, queue];
    queued = nexted;
  }
  for (let k = 0; k < width * height; k++) if (!found[k] && a[4 * k + 3] >= 8) { od[4 * k] = 0; od[4 * k + 1] = 0; od[4 * k + 2] = 0; od[4 * k + 3] = 255; }
  return out;
};

// Doubles go through the print's `at` (FramePrint.nums): handed to `num` one by one, each was a new heap number.
const printMatrix = (print: FramePrint, m: PIXI.Matrix) => {
  const at = print.at;
  at[0] = m.a;
  at[1] = m.b;
  at[2] = m.c;
  at[3] = m.d;
  at[4] = m.tx;
  at[5] = m.ty;
  print.nums(6);
};

const printRect = (print: FramePrint, rect: PIXI.Rectangle) => {
  const at = print.at;
  at[0] = rect.x;
  at[1] = rect.y;
  at[2] = rect.width;
  at[3] = rect.height;
  print.nums(4);
};

/** Any shown (a loop: a `some` closure made each frame was garbage). */
const anyShown = (children: readonly PIXI.DisplayObject[]) => {
  for (let i = 0; i < children.length; i++) if (children[i].visible) return true;
  return false;
};

/** The buffers a frame print is of (ShadowPass.printed). */
const HEIGHTS = 0, TOPS = 1, CASTS = 2;
/** Clear to nothing (one array, not one a draw). */
const CLEAR: [number, number, number, number] = [0, 0, 0, 0];

const printBase = (print: FramePrint, base: PIXI.BaseTexture) => {
  print.ref(base);
  // Drawn into, a render texture changes with no count of it.
  if (base instanceof PIXI.BaseRenderTexture) print.poison();
  const at = print.at;
  at[0] = base.dirtyId;
  at[1] = base.dirtyStyleId;
  at[2] = base.width;
  at[3] = base.height;
  print.nums(4);
};

/** Every element a number (a loop: printed every frame, an `every` closure was garbage). */
const numbers = (values: unknown[]) => {
  for (let i = 0; i < values.length; i++) if (typeof values[i] !== "number") return false;
  return true;
};

const printValue = (print: FramePrint, value: unknown) => {
  if (typeof value === "number") print.num(value);
  else if (typeof value === "boolean") print.num(value ? 1 : 0);
  else if (value === null || value === undefined) print.ref(value);
  else if (!print.firstSight(value)) print.ref(value);
  else if (value instanceof PIXI.Texture) {
    print.ref(value);
    print.num(value._updateID);
    printBase(print, value.baseTexture);
  } else if (value instanceof PIXI.BaseTexture) printBase(print, value);
  else if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const array = value as unknown as ArrayLike<number>;
    print.ref(value);
    print.num(array.length);
    const at = print.at;
    for (let i = 0; i < array.length; ) {
      const count = Math.min(at.length, array.length - i);
      for (let k = 0; k < count; k++) at[k] = array[i + k];
      print.nums(count);
      i += count;
    }
  } else if (Array.isArray(value) && numbers(value)) {
    print.ref(value);
    print.num(value.length);
    for (let i = 0; i < value.length; i++) print.num(value[i]);
  } else if (value instanceof PIXI.Matrix) printMatrix(print, value);
  else if (value instanceof PIXI.Point || value instanceof PIXI.ObservablePoint) {
    print.at[0] = value.x;
    print.at[1] = value.y;
    print.nums(2);
  } else print.poison();
};

/**
 * Where each of a shader's active uniforms is held: its own uniforms, or a group's in them (the key
 * it's under, and the group, so a group put in its place is seen). Set from the object's transform and
 * the camera, both printed, the matrices aren't.
 */
type Holders = { uniforms: Record<string, unknown>; at: { key: string | null; group: PIXI.UniformGroup | null; name: string }[] };
const holders = new WeakMap<PIXI.Shader, Holders>();
/** Each group still where it was found. */
const heldStill = (at: Holders["at"], uniforms: Record<string, unknown>) => {
  for (let i = 0; i < at.length; i++) if (at[i].key !== null && uniforms[at[i].key!] !== at[i].group) return false;
  return true;
};
/**
 * A number uniform's field made tagged (see tagged-alpha): printShader reads every shader's uniforms by
 * name, a megamorphic read that boxes a double field each time. Once a field's layout is generalized it
 * stays so for every object of that shape.
 */
const tagged = (uniforms: Record<string, unknown>, name: string) => {
  const value = uniforms[name];
  if (typeof value !== "number") return;
  uniforms[name] = null;
  uniforms[name] = value;
};

const holdersOf = (shader: PIXI.Shader): Holders | null => {
  const uniforms = shader.uniforms as Record<string, unknown>;
  const known = holders.get(shader);
  if (known && known.uniforms === uniforms && heldStill(known.at, uniforms)) return known;
  const data = shader.program.uniformData as Record<string, unknown> | undefined;
  if (!data) return null;
  const at: Holders["at"] = [];
  for (const name in data) {
    if (name === "projectionMatrix" || name === "translationMatrix") continue;
    if (name in uniforms) {
      at.push({ key: null, group: null, name });
      continue;
    }
    let found: Holders["at"][number] = { key: null, group: null, name };
    for (const key in uniforms) {
      const group = uniforms[key];
      if (group instanceof PIXI.UniformGroup && name in group.uniforms) {
        found = { key, group, name };
        break;
      }
    }
    at.push(found);
  }
  for (let i = 0; i < at.length; i++) tagged(at[i].group ? at[i].group!.uniforms : uniforms, at[i].name);
  const made = { uniforms, at };
  holders.set(shader, made);
  return made;
};

const printShader = (print: FramePrint, shader: PIXI.Shader) => {
  print.ref(shader);
  print.ref(shader.program);
  const held = holdersOf(shader);
  if (!held) return print.poison();
  for (let i = 0; i < held.at.length; i++) {
    const { group, name } = held.at[i];
    printValue(print, group ? group.uniforms[name] : held.uniforms[name]);
  }
};

const printGeometry = (print: FramePrint, geometry: PIXI.Geometry) => {
  print.ref(geometry);
  print.num(geometry.instanceCount);
  for (let i = 0; i < geometry.buffers.length; i++) {
    const buffer = geometry.buffers[i];
    print.ref(buffer);
    print.at[0] = buffer._updateID;
    print.at[1] = buffer.data?.length ?? 0;
    print.nums(2);
  }
};

/**
 * Meshes whose `_render` sends data of their own up before Mesh's draw (ChunkLayer's sub-uploads of
 * single instances), with a count of what each has sent: printed as Mesh's draws them, plus the count.
 */
const sentAhead = new WeakMap<PIXI.Mesh<PIXI.Shader>, () => number>();
/** `mesh`'s `_render` runs Mesh's after an upload `sent` counts: a shadow pass can still see into it. */
export const sendsAhead = (mesh: PIXI.Mesh<PIXI.Shader>, sent: () => number) => sentAhead.set(mesh, sent);

/** `object` and what's under it, as rendering it reads them (Container's `render`). */
export const printObject = (print: FramePrint, object: PIXI.DisplayObject) => {
  print.ref(object);
  const o = object as PIXI.Container;
  const at = print.at;
  at[0] = o.visible && o.renderable ? o.worldAlpha : -1;
  print.nums(1);
  if (!o.visible || !o.renderable || o.worldAlpha <= 0) return;
  if (o.mask || o.filters?.length) return print.poison();
  printMatrix(print, o.worldTransform);
  print.num(o.cullable ? 1 : 0);
  if (o.cullArea) printRect(print, o.cullArea);
  if (o instanceof PIXI.Mesh) {
    const sent = sentAhead.get(o);
    if (o.render !== PIXI.Mesh.prototype.render || (!sent && (o as any)._render !== (PIXI.Mesh.prototype as any)._render)) return print.poison();
    if (sent) print.num(sent());
    printGeometry(print, o.geometry);
    at[0] = o.size;
    at[1] = o.start;
    at[2] = o.drawMode;
    at[3] = o.tintValue;
    print.nums(4);
    print.ref(o.state);
    at[0] = o.state.data;
    at[1] = o.state.polygonOffset;
    print.nums(2);
    printShader(print, o.shader);
  } else if (o instanceof PIXI.Graphics) {
    if (o.render !== PIXI.Graphics.prototype.render || (o as any)._render !== (PIXI.Graphics.prototype as any)._render) return print.poison();
    const geometry = o.geometry as unknown as { dirty: number; clearDirty: number };
    print.ref(geometry);
    at[0] = geometry.dirty;
    at[1] = geometry.clearDirty;
    at[2] = (o as any)._tintRGB;
    at[3] = o.blendMode;
    print.nums(4);
    print.ref(o.shader);
    print.ref(o.pluginName);
  } else if (o instanceof PIXI.Sprite) {
    if (o.render !== PIXI.Sprite.prototype.render || (o as any)._render !== (PIXI.Sprite.prototype as any)._render) return print.poison();
    printValue(print, o.texture);
    at[0] = o.anchor.x;
    at[1] = o.anchor.y;
    at[2] = o.tintValue;
    at[3] = o.blendMode;
    print.nums(4);
    print.ref(o.pluginName);
    print.num(o.roundPixels ? 1 : 0);
  } else if (o.render !== PIXI.Container.prototype.render || (o as any)._render !== (PIXI.Container.prototype as any)._render) return print.poison();
  const children = o.children;
  print.num(children.length);
  for (let i = 0; i < children.length; i++) printObject(print, children[i]);
};

let program: PIXI.Program | null = null;
let depthWrite: PIXI.State | null = null;
let blurProgram: PIXI.Program | null = null;
let layProgram: PIXI.Program | null = null;
let coarseProgram: PIXI.Program | null = null;

/**
 * The tops, casts and shade draw at a quarter of the screen's (CSS) res: the shade march (its
 * heights march a px at a time toward the sun) is per-pixel work, the blur smooths the coarser
 * step and the lay upsamples it filtered. ?shadowScale=0.125 goes coarser; 1 keeps the screen's res.
 */
const SHADE_SCALE = Math.min(1, Math.max(0.125, typeof location === "undefined" ? 0.25 : Number(new URLSearchParams(location.search).get("shadowScale")) || 0.25));
const bufferOf = (resolution = 1) => {
  const buffer = PIXI.RenderTexture.create({ width: Math.ceil(1 / resolution), height: Math.ceil(1 / resolution), resolution });
  buffer.baseTexture.scaleMode = PIXI.SCALE_MODES.NEAREST;
  return buffer;
};

export class ShadowPass extends PIXI.Container {
  /** How dark a shadow lies, 0–1. */
  darkness = 0.2;
  /**
   * Zoomed out (screen px per world px), shadows a px or two long: fading out from `fade[1]` down to
   * `fade[0]`, and below that the pass doesn't run at all (its buffers cost the same at any zoom).
   * [0, 0]: shadows at every zoom.
   */
  fade: [number, number] = [0, 0];
  /** The tallest anything stands (world px, to 255): how far toward the sun a pixel looks. */
  reach = 160;
  /** Instances' heights, from above (StaticSet adds them). */
  readonly heights = new PIXI.Container();
  /** Instances' tops, as the screen shows them (StaticSet adds them). */
  readonly tops = new PIXI.Container();
  /** Sprites' surfaces, as the screen shows them, depth-tested as the sprites are (ChunkScene adds them, ChunkLayer `surface`). */
  readonly surfaces = new PIXI.Container();
  /** Roofs' depth occluders (StaticSet adds them, with depth-sorted roofs): a sprite they hide is hidden in the tops too. */
  readonly occluders = new Set<PIXI.DisplayObject>();
  /** Upright sprites' shadows on the ground, as the screen shows them (ChunkScene adds them, ChunkLayerStyle `cast`). */
  readonly casts = new PIXI.Container();
  private readonly heightBuffer = bufferOf();
  private readonly topBuffer = bufferOf(SHADE_SCALE);
  private readonly castBuffer = bufferOf(SHADE_SCALE);
  /**
   * The shade, this frame's and last's (they swap), its px on a grid fixed to the world (a px past
   * the screen each way): a pan keeps every px still on screen and marches only the strips it
   * brings in. Sized in its own px (res 1), as the blur's are.
   */
  private readonly shades = [bufferOf(), bufferOf()];
  private shadeAt = 0;
  /** Whether `shades[shadeAt]` holds the shade drawn at `grid`. */
  private shadeValid = false;
  /** The world grid's whole px (buffer px, upward) the current shade was drawn at, and its fraction this frame. */
  private readonly grid = new Float64Array(2);
  private readonly frac = new Float32Array(2);
  private readonly prevFrac = new Float32Array(2);
  private readonly prevSize = new Float32Array([1, 1]);
  private readonly shift = new Float32Array(2);
  private readonly shadeSize = new Float32Array([1, 1]);
  /** What the shade's px mean on screen (its scale, the projection's turn and stretch, the screen): changed, none is kept. */
  private readonly lens = new FramePrint();
  /** Heights or tops whose camera or contents changed since they were drawn: drawn when a march needs them. */
  private heightsStale = true;
  private topsStale = true;
  private readonly blurredBuffer = (() => {
    const buffer = bufferOf();
    buffer.baseTexture.scaleMode = PIXI.SCALE_MODES.LINEAR;
    return buffer;
  })();
  /** The blur's across pass, read by its down pass. */
  private readonly acrossBuffer = bufferOf();
  private readonly blurDir = new Float32Array([1, 0]);
  /** The reach the blurred buffer was last drawn with (0: not drawn). */
  private blurredWith = 0;
  private readonly coarseBuffer = bufferOf();
  private readonly coarseSize = new Float32Array([1, 1]);
  private readonly coarserBuffer = bufferOf();
  private readonly coarserSize = new Float32Array([1, 1]);
  private readonly heightSize = new Float32Array([1, 1]);
  private readonly view = new Float32Array([1, 1]);
  private readonly frame = new Float32Array([0, 0, 1, 1]);
  /** The heights' frame (screen px), set each render. */
  private readonly frameRect = new PIXI.Rectangle();
  /** The scale the shade was printed at (a field read, not a double handed to a call). */
  private readonly shadeScale = new Float64Array(1);
  private readonly quad: PIXI.Mesh<PIXI.Shader>;
  private readonly blur: PIXI.Mesh<PIXI.Shader>;
  private readonly lay: PIXI.Mesh<PIXI.Shader>;
  private readonly coarse: PIXI.Mesh<PIXI.Shader>;
  /** What each buffer was last drawn from (`FramePrint`): unchanged, it's kept as drawn. */
  private readonly prints = { heights: new FramePrint(), tops: new FramePrint(), casts: new FramePrint() };
  /** All three shadow buffers share the camera and render target. */
  private readonly camera = new FramePrint();
  /** Frames each buffer was drawn and kept (heights, tops, casts, shade), for a profile to read. */
  readonly drawn = { heights: 0, tops: 0, casts: 0, shade: 0, reused: 0, kept: { heights: 0, tops: 0, casts: 0, shade: 0 } };
  /** Whether the last `printed` found its contents as last frame (whatever the camera did). */
  private contentSame = false;
  private readonly coarser: PIXI.Mesh<PIXI.Shader>;

  /** `roofsUnder`: the roofs draw under the sprites, depth-sorted (ChunkScene's `roofDepth`); else over them. */
  constructor(private readonly roofsUnder = false, readonly groundOnly = false) {
    super();
    this.eventMode = "none";
    this.addChild(this.heights, this.tops, this.surfaces, this.casts);
    this.topBuffer.framebuffer.enableDepth();
    program ??= PIXI.Program.from(vertex, fragment, "yage-shadow-pass");
    // The whole screen, in clip space.
    const geometry = new PIXI.Geometry().addAttribute("aVertexPosition", [-1, -1, 1, -1, 1, 1, -1, 1], 2, false, GL_FLOAT as PIXI.TYPES).addIndex([0, 1, 2, 0, 2, 3]);
    const shader = new PIXI.Shader(program, { uSunHeights: this.heightBuffer, uTops: this.topBuffer, uFloorOnly: groundOnly ? 1 : 0, uView: this.view, uRes: 1, uSunCoarse: this.coarseBuffer, uSunCoarseSize: this.coarseSize, uSunCoarser: this.coarserBuffer, uSunCoarserSize: this.coarserSize, uSunFrame: this.frame, uSunScale: 1, uSunReach: this.reach, uFrac: this.frac, uPrev: this.shades[1], uPrevSize: this.prevSize, uPrevFrac: this.prevFrac, uShift: this.shift, uReuse: 0 });
    this.quad = new PIXI.Mesh(geometry, shader);
    blurProgram ??= PIXI.Program.from(vertex, blurFragment, "yage-shadow-blur");
    this.blur = new PIXI.Mesh(geometry, new PIXI.Shader(blurProgram, { uShade: this.shades[0], uSize: this.shadeSize, uBlur: 1, uDir: this.blurDir }));
    layProgram ??= PIXI.Program.from(vertex, layFragment, "yage-shadow-lay");
    this.lay = new PIXI.Mesh(geometry, new PIXI.Shader(layProgram, { uBlurred: this.blurredBuffer, uCasts: this.castBuffer, uView: this.view, uRes: 1, uScale: SHADE_SCALE, uFrac: this.frac, uSize: this.shadeSize, uDarkness: this.darkness }));
    coarseProgram ??= PIXI.Program.from(vertex, coarseFragment, "yage-shadow-coarse");
    this.coarse = new PIXI.Mesh(geometry, new PIXI.Shader(coarseProgram, { uHeights: this.heightBuffer, uSize: this.heightSize }));
    this.coarser = new PIXI.Mesh(geometry, new PIXI.Shader(coarseProgram, { uHeights: this.coarseBuffer, uSize: this.coarseSize }));
  }

  override updateTransform() {
    // Only this transform is needed to resolve the projected fade. The buffers use their children below.
    this.displayObjectUpdateTransform();
  }

  render(renderer: PIXI.Renderer) {
    if (!this.visible || this.worldAlpha <= 0 || this.darkness <= 0.002 || !(anyShown(this.heights.children) || anyShown(this.casts.children))) return;
    const { width, height } = renderer.screen;
    // Screen px per world px, where the camera and this pass's parents put the instances.
    const m = renderer.projection.projectionMatrix;
    const t = this.worldTransform;
    const scale = (Math.hypot(m.a, m.b) * Math.hypot(t.a, t.b) * width) / 2;
    const low = this.fade[0], high = this.fade[1];
    const faded = scale >= high ? 1 : scale <= low ? 0 : (scale - low) / (high - low);
    if (faded <= 0) return;
    for (const child of this.children) if (child.visible) child.updateTransform();
    this.renderer = renderer;
    // The heights reach past the screen toward the sun, and down it by the tallest rise (a roof at
    // the screen's foot stands on ground below it).
    const toward = Math.ceil(this.reach * scale);
    const below = Math.ceil(MAX_RISE * scale);
    const frame = this.frameRect;
    frame.x = -toward;
    frame.y = -toward;
    // A px or two of the shade's grid past the screen's edge marches too.
    const edge = Math.ceil(2 / SHADE_SCALE);
    // Resizing a screen-sized GPU attachment for every pixel of zoom padding
    // stalls the next draw. Extend the right and bottom margins in coarse-block
    // multiples, preserving the origin and one screen pixel per height texel.
    frame.width = shadowFrameSize(width + toward + edge);
    frame.height = shadowFrameSize(height + toward + below + edge);
    size(this.heightBuffer, frame.width, frame.height);
    if (!this.groundOnly) size(this.topBuffer, width, height);
    size(this.castBuffer, width, height);
    const bw = Math.ceil(width * SHADE_SCALE) + 1, bh = Math.ceil(height * SHADE_SCALE) + 1;
    size(this.blurredBuffer, bw, bh);
    size(this.acrossBuffer, bw, bh);
    // Contents printed every frame (their transforms are the world's, the camera's in the
    // projection): a pan changes the camera, not them.
    const prints = this.prints;
    const still = this.printCamera(this.camera, renderer, frame);
    this.shadeScale[0] = scale;
    if (!this.printed(prints.heights, still, HEIGHTS)) this.heightsStale = true;
    const heightsContent = this.contentSame;
    if (!this.groundOnly && !this.printed(prints.tops, still, TOPS)) this.topsStale = true;
    const topsContent = this.groundOnly || this.contentSame;
    if (this.printed(prints.casts, still, CASTS)) this.drawn.kept.casts++;
    else {
      this.drawn.casts++;
      renderInto(renderer, this.castBuffer, CLEAR, this.drawCasts);
    }
    this.view[0] = width;
    this.view[1] = height;
    this.frame[0] = frame.x;
    this.frame[1] = frame.y;
    this.frame[2] = frame.width;
    this.frame[3] = frame.height;
    // Where the world's origin lands, in shade px (upward, as gl_FragCoord): its whole px fix the grid, its fraction is this frame's.
    const ox = t.tx, oy = t.ty;
    const gx = ((m.a * ox + m.c * oy + m.tx + 1) / 2) * width * SHADE_SCALE;
    const gy = ((m.b * ox + m.d * oy + m.ty + 1) / 2) * height * SHADE_SCALE;
    const ix = Math.floor(gx), iy = Math.floor(gy);
    this.frac[0] = gx - ix;
    this.frac[1] = gy - iy;
    const lensSame = this.printLens(renderer, width, height, scale) && heightsContent && topsContent;
    const current = this.shades[this.shadeAt];
    const kept = this.shadeValid && lensSame && current.width === bw && current.height === bh;
    const shadeSame = kept && ix === this.grid[0] && iy === this.grid[1];
    if (shadeSame) this.drawn.kept.shade++;
    else {
      if (this.heightsStale) {
        this.heightsStale = false;
        this.drawHeights(renderer, frame);
      } else this.drawn.kept.heights++;
      if (!this.groundOnly && this.topsStale) {
        this.topsStale = false;
        this.drawTops(renderer, width, height);
      } else if (!this.groundOnly) this.drawn.kept.tops++;
      const next = this.shades[1 - this.shadeAt];
      size(next, bw, bh);
      const uniforms = this.quad.shader.uniforms;
      // The shade draws SHADE_SCALE buffer px per screen px (CSS), then blurs onto the screen.
      uniforms.uRes = SHADE_SCALE;
      uniforms.uSunScale = scale;
      uniforms.uSunReach = Math.min(255, this.reach);
      uniforms.uReuse = kept ? 1 : 0;
      uniforms.uPrev = current;
      this.shift[0] = this.grid[0] - ix;
      this.shift[1] = this.grid[1] - iy;
      this.prevSize[0] = current.width;
      this.prevSize[1] = current.height;
      if (kept) this.drawn.reused++;
      else this.drawn.shade++;
      renderInto(renderer, next, CLEAR, this.drawShade);
      this.shadeAt = 1 - this.shadeAt;
      this.shadeValid = true;
      this.grid[0] = ix;
      this.grid[1] = iy;
      this.prevFrac[0] = this.frac[0];
      this.prevFrac[1] = this.frac[1];
    }
    this.shadeSize[0] = bw;
    this.shadeSize[1] = bh;
    const box = scale >= 2 ? 2 : 1;
    if (!shadeSame || this.blurredWith !== box) {
      this.blurredWith = box;
      const blur = this.blur.shader.uniforms;
      blur.uBlur = box;
      blur.uShade = this.shades[this.shadeAt];
      this.blurDir[0] = 1;
      this.blurDir[1] = 0;
      renderInto(renderer, this.acrossBuffer, CLEAR, this.drawBlurred);
      blur.uShade = this.acrossBuffer;
      this.blurDir[0] = 0;
      this.blurDir[1] = 1;
      renderInto(renderer, this.blurredBuffer, CLEAR, this.drawBlurred);
    }
    const lay = this.lay.shader.uniforms;
    lay.uRes = renderer.view.width / width;
    lay.uDarkness = this.darkness * faded * this.worldAlpha;
    this.lay.render(renderer);
    renderer.batch.flush();
    this.renderer = null;
  }

  /** The renderer a render draws with, for its draws bound once (`drawCasts` and the rest: closures made each frame were garbage). */
  private renderer: PIXI.Renderer | null = null;
  private readonly drawCasts = () => this.casts.render(this.renderer!);
  private readonly drawShade = () => this.quad.render(this.renderer!);
  private readonly drawBlurred = () => this.blur.render(this.renderer!);
  private readonly drawHeightBuffer = () => this.heights.render(this.renderer!);
  private readonly drawCoarse = () => this.coarse.render(this.renderer!);
  private readonly drawCoarser = () => this.coarser.render(this.renderer!);
  private readonly drawTopBuffer = () => {
    const renderer = this.renderer!;
    if (this.roofsUnder) {
      this.tops.render(renderer);
      this.occluders.forEach(this.drawOccluder);
      this.surfaces.render(renderer);
    } else {
      this.surfaces.render(renderer);
      this.tops.render(renderer);
    }
  };
  private readonly drawOccluder = (occluder: PIXI.DisplayObject) => {
    if (occluder.worldVisible) occluder.render(this.renderer!);
  };
  /** The print `printOccluder` writes to (`printed`). */
  private printing: FramePrint | null = null;
  private readonly printOccluder = (occluder: PIXI.DisplayObject) => {
    if (occluder.destroyed) {
      this.occluders.delete(occluder);
      return;
    }
    const print = this.printing!;
    print.num(occluder.worldVisible ? 1 : 0);
    if (occluder.worldVisible) printObject(print, occluder);
  };

  /** Heights and tops can reuse shifted shade pixels during a pan. Casts must redraw on any camera change. */
  private printed(print: FramePrint, still: boolean, what: number) {
    if (!still && what === CASTS) {
      print.reset();
      return false;
    }
    print.begin();
    // Which buffer's contributors (by number, not a callback: closures made each frame were garbage).
    if (what === HEIGHTS) printObject(print, this.heights);
    else if (what === CASTS) printObject(print, this.casts);
    else {
      print.num(this.roofsUnder ? 1 : 0);
      printObject(print, this.tops);
      if (this.roofsUnder) {
        this.printing = print;
        this.occluders.forEach(this.printOccluder);
        this.printing = null;
      }
      printObject(print, this.surfaces);
    }
    this.contentSame = print.end();
    return still && this.contentSame;
  }

  /** Whether the shade's px mean what they did last frame: the target, the screen, the projection's turn and stretch (not its pan), the scale and reach. */
  private printLens(renderer: PIXI.Renderer, width: number, height: number, scale: number) {
    const print = this.lens;
    print.begin();
    const target = renderer.renderTexture;
    print.ref(target.current);
    printRect(print, target.sourceFrame);
    printRect(print, target.destinationFrame);
    if (renderer.projection.transform) print.poison();
    const m = renderer.projection.projectionMatrix, t = this.worldTransform, at = print.at;
    at[0] = m.a;
    at[1] = m.b;
    at[2] = m.c;
    at[3] = m.d;
    at[4] = t.a;
    at[5] = t.b;
    at[6] = t.c;
    at[7] = t.d;
    at[8] = width;
    at[9] = height;
    at[10] = renderer.view.width;
    at[11] = renderer.view.height;
    at[12] = scale;
    at[13] = Math.min(255, this.reach);
    print.nums(14);
    return print.end();
  }

  private printCamera(print: FramePrint, renderer: PIXI.Renderer, frame: PIXI.Rectangle) {
    print.begin();
    const target = renderer.renderTexture;
    print.ref(target.current);
    printRect(print, target.sourceFrame);
    printRect(print, target.destinationFrame);
    printRect(print, frame);
    printRect(print, renderer.screen);
    print.num(renderer.view.width);
    print.num(renderer.view.height);
    printMatrix(print, renderer.projection.projectionMatrix);
    if (renderer.projection.transform) printMatrix(print, renderer.projection.transform);
    else print.ref(null);
    printMatrix(print, this.worldTransform);
    return print.end();
  }

  private drawHeights(renderer: PIXI.Renderer, frame: PIXI.Rectangle) {
    this.drawn.heights++;
    renderInto(renderer, this.heightBuffer, CLEAR, this.drawHeightBuffer, frame);
    // Their tallest tops a block at a time, for the march to skip open stretches by.
    this.heightSize[0] = this.heightBuffer.width;
    this.heightSize[1] = this.heightBuffer.height;
    size(this.coarseBuffer, Math.ceil(this.heightBuffer.width / COARSE), Math.ceil(this.heightBuffer.height / COARSE));
    this.coarseSize[0] = this.coarseBuffer.width;
    this.coarseSize[1] = this.coarseBuffer.height;
    renderInto(renderer, this.coarseBuffer, CLEAR, this.drawCoarse);
    size(this.coarserBuffer, Math.ceil(this.coarseBuffer.width / COARSE), Math.ceil(this.coarseBuffer.height / COARSE));
    this.coarserSize[0] = this.coarserBuffer.width;
    this.coarserSize[1] = this.coarserBuffer.height;
    renderInto(renderer, this.coarserBuffer, CLEAR, this.drawCoarser);
  }

  private drawTops(renderer: PIXI.Renderer, width: number, height: number) {
    this.drawn.tops++;
    // In the scene's order: roofs under the sprites (their occluders hiding those behind them) or over them.
    // Depth writes on, or its clear leaves the depth as it was.
    renderer.batch.flush();
    renderer.state.set((depthWrite ??= Object.assign(PIXI.State.for2d(), { depthTest: true, depthMask: true })));
    renderInto(renderer, this.topBuffer, CLEAR, this.drawTopBuffer, undefined, true);
  }

  destroy(options?: PIXI.IDestroyOptions | boolean) {
    super.destroy(options);
    this.occluders.clear();
    this.heightBuffer.destroy(true);
    this.topBuffer.destroy(true);
    this.castBuffer.destroy(true);
    this.shades[0].destroy(true);
    this.shades[1].destroy(true);
    this.blurredBuffer.destroy(true);
    this.acrossBuffer.destroy(true);
    this.coarseBuffer.destroy(true);
    this.coarserBuffer.destroy(true);
    for (const mesh of [this.quad, this.coarse, this.coarser, this.blur, this.lay]) {
      const shader = mesh.shader;
      mesh.destroy();
      shader.destroy();
    }
  }
}

export const shadowFrameSize = (extent: number) => Math.ceil(extent / (COARSE * COARSE)) * COARSE * COARSE;

const size = (buffer: PIXI.RenderTexture, width: number, height: number) => {
  if (buffer.width !== Math.ceil(width) || buffer.height !== Math.ceil(height)) buffer.resize(Math.ceil(width), Math.ceil(height));
};
