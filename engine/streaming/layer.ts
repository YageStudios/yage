/**
 * Draws streamed chunks in one Pixi viewport.
 *
 * Each chunk's entities are one instanced, depth-tested mesh positioned at the chunk's origin.
 * Depth comes from each entity's on-screen foot position, so entities from neighbouring chunks
 * overlap correctly with no cross-chunk sorting, and an entity that has strayed past its border
 * (before its hand-off lands) still draws in the right order. Ground layers draw first and don't
 * touch the depth buffer.
 *
 * Draw order: ground, (depth-sorted roofs, see `roofDepth`), soft drop shadows (blended, no depth), opaque sprite cores (depth-tested and
 * written), then the sprites' anti-aliased edges (blended, depth-tested, not written) so smooth
 * art keeps soft outlines without sorting, (roofs), then the sun's shadows over all of it (one
 * deferred pass, shadow-pass.ts). Static props (trees, lamps…) use the same machinery
 * with their own atlas, so people walk behind and in front of them correctly.
 */
import * as PIXI from "pixi.js";
import { SIT_GLSL, SEAT_CORNER_GLSL } from "./seated";
export { SIT_DROP } from "./seated";
import { glowUniforms, MAX_GLOW_RAMP, MAX_GLOWS, MAX_PALETTE, paletteArray, type GlowRange } from "./tint";
import { CHUNK_COORD_MAX, CHUNK_COORD_MIN, chunkKey } from "./coord";
import { PAIR_ALPHA, SnapshotPair } from "./interp";
import { Facings } from "./facing";
import { U32Index } from "../utils/u32-index";
import { EMPTY_SLOT, POSITION_SCALE, type Snapshot } from "./protocol";
import { FarBake, type FarBakeOptions } from "./far";
import { StaticSet, tintTree, type StaticSpec } from "./statics";
import { LightPass, lightUniforms } from "./window-light";
import { sendsAhead, ShadowPass, SUN_SOLID_ID } from "./shadow-pass";
import { empty } from "yage/utils/empty";

const GL_FLOAT = 5126;
const GL_SHORT = 5122;
const GL_UNSIGNED_BYTE = 5121;
const GL_UNSIGNED_SHORT = 5123;
export { glowOf, glowUniforms, MAX_PALETTE, paletteArray, tintIndices, type GlowRange } from "./tint";
/**
 * A kneeler's cut (of its height above the feet, at its middle), half its art's width (of the quad's),
 * how far its top leans forward over its knees and a rigged kneeler's head hangs forward about its
 * neck (radians): see POSE.Kneel.
 */
const KNEEL_CUT = 0.26;
const KNEEL_HALF = 0.25;
const KNEEL_LEAN = 0.45;
const KNEEL_BOW = 0.7;
/** Sprites shorter than this on screen (px) draw without their rims and drop shadows (ChunkLayer `setDetail`). */
export const DETAIL_PIXELS = 6;
/** At most this many rigged sprite ranges (ChunkLayerStyle `rig`). */
export const MAX_RIGS = 8;
// A kneeler (POSE.Kneel) is drawn as its body in two pieces (aPiece 0, 1), each keeping its side of a
// cut falling to the front through KNEEL_CUT of its height above the feet (kneelCut): the top leans
// KNEEL_LEAN forward about the cut's middle, the bottom is mirrored across the line at 45 degrees through it,
// so it lies flat behind, and the cut (45 degrees less half the lean) is the angle that keeps the two cut
// faces meeting exactly (a mitre, the top leaning over the front). Its feet stay where it
// stands; the L sits on the ground at the art's sides (KNEEL_HALF of the quad's width from its middle).
// A rigged sprite (ChunkLayerStyle `rig`) kneels in its rig's parts: the body (headless) cut so, its head
// (aPiece 2) and the hair behind it (aPiece 3, looking at the viewer) whole, hung forward KNEEL_BOW about
// the neck. It is drawn in them too whenever it turns any way but to the viewer (aLook, LOOK, or the way
// it walks with the rig's \`follow\`): body and head together, side on (mirrored, looking left) or from behind.
const KNEEL_GLSL = `
const float KNEEL_CUT = ${KNEEL_CUT.toFixed(3)};
const float KNEEL_HALF = ${KNEEL_HALF.toFixed(3)};
const float KNEEL_BOW = ${KNEEL_BOW.toFixed(3)};
const float KNEEL_LEAN = ${KNEEL_LEAN.toFixed(3)};
const float KNEEL_SLOPE = ${Math.tan(Math.PI / 4 - KNEEL_LEAN / 2).toFixed(4)};
// How far past a kneeler's piece's side of the cut a point c is (quad corner units, y up from the feet;
// aspect: width over height): above 0 is not drawn.
float kneelCut(vec2 c, float aspect, float piece) {
  float mitre = c.y + KNEEL_CUT - KNEEL_SLOPE * aspect * c.x;
  return piece > 0.5 ? -mitre : mitre;
}
// p turned a radians about o, its top toward the front.
vec2 turnAbout(vec2 p, vec2 o, float a) {
  vec2 d = p - o;
  float s = sin(a);
  float k = cos(a);
  return o + vec2(k * d.x - s * d.y, s * d.x + k * d.y);
}
`;
/** How much of a sleeper shows above the covers (of its height, from the top). */
const TUCKED = 0.5;


/**
 * How an entity is posed; see `ChunkLayer.setPoses`. SitLeft is a sitter facing left (drawn
 * mirrored). Fallen lies turned like Lie but uncovered (down on the ground, not in a bed). Hunch is
 * bent over: the whole figure tilted rigidly about its feet by `turn` radians (negative leans left);
 * never sheared or squashed, and never animated by the layer (callers swap poses or move parts).
 * Roll is the whole figure turned rigidly by `turn` radians about its middle, where it stands (a
 * caller turning it frame by frame tumbles it: see `ChunkLayer.poseEntity`). Hidden is not drawn
 * here at all, for a moment the page draws the entity itself (a rig animated part by part). Mirror
 * (Kneel) is any sprite on its knees, facing right (`turn` below 0: left): cut on a diagonal through its
 * hips, the top standing and the bottom flipped (mirrored square to the cut) to lie flat behind it as shins,
 * the two cut faces meeting in a mitre, a backwards L; a rigged sprite (ChunkLayerStyle `rig`) also hangs
 * its head (its own part) forward over what is in front of it. Every piece is rigid.
 */
/** Snapshot ticks a placed entity is drawn on in a layer after leaving its snapshots (a hand-off, before the next chunk's layer has it). */
const CARRY_TICKS = 12;
/** Distinct gids looked up in one snapshot (`slotOf`) past which it indexes the whole snapshot at once. */
const INDEX_AFTER = 8;
/** `snapshot`'s first slot at or after `from` holding `gid`, or -1 (a loop: a subarray to search was garbage). */
const slotFrom = (snapshot: Snapshot, gid: number, from: number) => {
  const gids = snapshot.gid;
  for (let i = from; i < snapshot.count; i++) if (gids[i] === gid) return i;
  return -1;
};
/** Every this many `ChunkScene.owners` asks, gids not asked after in as many are forgotten. */
const FORGET_ASKS = 1024;

/** A chunk layer drawing an entity, and the entity's first slot in its snapshot (`ChunkScene.owners`). */
export type ChunkOwner = { key: number; cx: number; cy: number; layer: ChunkLayer; slot: number };

/**
 * Raised: standing on a floor above the ground, drawn (with its shadow and depth) `turn` storeys up by the
 * scene's per-storey lift (`ChunkScene.setStorey`): the floor a building's upper storey is shown on.
 * RaisedLie: lying (as Lie, tucked in) on a floor above the ground: `turn`'s whole part the storey, its
 * fraction the lying angle in turns (`raisedLieTurn`).
 * RaisedSit: sitting (as Sit) on a floor above the ground: `turn` the storey, negative facing left (as SitLeft).
 * Dithered: standing with ordered pixel coverage supplied in `turn`. Shadows retain the full silhouette.
 * Translucent: standing at ground level, blended at the opacity supplied in `turn`.
 */
export const POSE = { Stand: 0, Lie: 1, Sit: 2, SitLeft: 3, Fallen: 4, Hunch: 5, Roll: 6, Hidden: 7, Kneel: 8, Raised: 9, RaisedLie: 10, RaisedSit: 11, Translucent: 12, Dithered: 13 } as const;
/** A RaisedLie pose's turn: lying at `angle` (radians, as Lie's turn) `storey` floors up. */
export const raisedLieTurn = (storey: number, angle: number) => {
  const t = angle / (2 * Math.PI);
  return storey + Math.min(0.999, t - Math.floor(t));
};
/** The storey a pose stands, lies or sits on (Raised, RaisedLie, RaisedSit), else 0. */
export const poseStorey = (pose: number, turn: number) =>
  pose === POSE.Raised ? turn : pose === POSE.RaisedLie ? Math.floor(turn) : pose === POSE.RaisedSit ? Math.abs(turn) : 0;
export type PoseKind = (typeof POSE)[keyof typeof POSE];
/**
 * Which way a rigged sprite's head looks (ChunkLayerStyle `rig`), on screen: at the viewer (its standing
 * art), right, away, left. Any other way draws it in its parts, the head from its rig's view (left the
 * right one mirrored).
 */
export const LOOK = { Front: 0, Right: 1, Back: 2, Left: 3 } as const;
export type LookKind = (typeof LOOK)[keyof typeof LOOK];
/** A slot's pose; `look` turns its head (unset: on its feet, Hunch or Raised, the way it last walked; else at the viewer). */
export type PoseEntry = { slot: number; pose: PoseKind; turn: number; look?: LookKind };

/** A layer's own copy of a setPoses list: its first `n` entries, reused call after call. */
class PoseList {
  tick = 0;
  n = 0;
  readonly entries: PoseEntry[] = [];
  copy(from: readonly PoseEntry[]) {
    const entries = this.entries;
    for (let i = 0; i < from.length; i++) {
      const src = from[i];
      if (i === entries.length) entries.push({ slot: 0, pose: POSE.Stand, turn: 0, look: undefined });
      const e = entries[i];
      e.slot = src.slot;
      e.pose = src.pose;
      e.turn = src.turn;
      e.look = src.look;
    }
    this.n = from.length;
  }
}

/** At most this many ChunkLayerStyle `scales` ranges. */
export const MAX_SCALES = 4;

const instanceHeader = `
precision highp float;
uniform float uTime;
attribute vec2 aCorner;
attribute float aPrevX;
attribute float aPrevY;
attribute float aCurX;
attribute float aCurY;
attribute float aSprite;
attribute float aTint;
attribute vec2 aPose;
attribute float aLook;
attribute float aPiece;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
uniform float uAlpha[1];
uniform float uPositionScale;
uniform vec2 uSize;
uniform float uMinPixels;
uniform vec3 uScales[${MAX_SCALES}];
uniform vec4 uRigs[${MAX_RIGS}];
uniform vec2 uRigGrid;
uniform float uRigNeck;
uniform vec2 uStorey;

// Where it stands on the ground, a storey's lift left out: its depth (lower on screen is nearer), so one
// raised up a building is ordered by where the building stands, not hidden by the roofs behind it.
vec2 groundOf() {
  return mix(vec2(aPrevX, aPrevY), vec2(aCurX, aCurY), uAlpha[0]) / uPositionScale;
}
vec2 footOf() {
  vec2 foot = groundOf();
  float kind = floor(aPose.x + 0.5);
  if (kind == 12.0 || kind == 13.0) return foot;
  return kind > 10.5 ? foot + uStorey * abs(aPose.y) : kind > 9.5 ? foot + uStorey * floor(aPose.y) : kind > 8.5 ? foot + uStorey * aPose.y : foot;
}
// Lying (Lie, or RaisedLie up a floor): tucked in, no blob.
bool lyingOf() {
  return (aPose.x > 0.5 && aPose.x < 1.5) || (aPose.x > 9.5 && aPose.x < 10.5);
}
// Its sprite's height against the layer's (ChunkLayerStyle \`scales\`, [from, to) ranges, the last match wins).
float scaleOf() {
  float sprite = aSprite + 0.5;
  float scale = 1.0;
  for (int i = 0; i < ${MAX_SCALES}; i++) {
    vec3 r = uScales[i];
    if (sprite >= r.x && sprite < r.y) scale = r.z;
  }
  return scale;
}
// Its solids' salt in the heights (shadow-pass.ts sunSolidId): sprites side by side differ.
float saltOf() {
  return mod(aCurX * 7.0 + aCurY * 13.0, 254.0);
}
${KNEEL_GLSL}
${SIT_GLSL}
bool sitting() { return aPose.x == 2.0 || aPose.x == 3.0 || aPose.x == 11.0; }
bool kneeling() {
  float kind = floor(aPose.x + 0.5);
  return kind > 7.5 && kind < 8.5;
}
// Its rigged range (ChunkLayerStyle \`rig\`: [from, to, at, heads × 2 + 1 if it has its own left views], the
// last match wins); at below 0 when none.
vec4 rigOf() {
  float sprite = aSprite + 0.5;
  vec4 rig = vec4(0.0, 0.0, -1.0, 2.0);
  for (int i = 0; i < ${MAX_RIGS}; i++) {
    vec4 r = uRigs[i];
    if (sprite >= r.x && sprite < r.y) rig = r;
  }
  return rig;
}
// Which way it turns (LOOK) in its art's own frame (aLook: as posed, or the way it last walked, see
// Facings). A kneeler facing left is its art mirrored.
float lookOf() {
  float look = floor(aLook + 0.5);
  return kneeling() && aPose.y < 0.0 && mod(look, 2.0) > 0.5 ? 4.0 - look : look;
}
// Drawn from its rig's parts: a rigged sprite kneeling or turned any way but to the viewer.
bool rigged() {
  return rigOf().z > -0.5 && (kneeling() || lookOf() > 0.5);
}
// Whether its rig has views of its own looking left (asymmetric art), else its side views mirrored.
bool sidedOf() {
  return mod(floor(rigOf().w + 0.5), 2.0) > 0.5;
}
// Its rig's views per part (3, or 4 with its own left) and which it shows (LOOK order; left is right mirrored without).
float viewsOf() {
  return sidedOf() ? 4.0 : 3.0;
}
float viewOf() {
  float look = lookOf();
  return look > 2.5 && !sidedOf() ? 1.0 : look;
}
bool mirroredOf() {
  return lookOf() > 2.5 && !sidedOf();
}
// The quad's corner: the legs only kneeling, the head only rigged, the hair behind only rigged and
// looking at the viewer (else all at the feet, drawing nothing).
vec2 cornerOf() {
  if (aPiece < 0.5) return aCorner;
  if (aPiece == 1.0 && sitting() && lookOf() == 2.0) return vec2(0.0);
  if (aPiece > 2.5 ? !rigged() || lookOf() > 0.5 : aPiece > 1.5 ? !rigged() : !(kneeling() || sitting())) return vec2(0.0);
  return aCorner;
}
// A rig part's cell in the rig's atlas (part 0 the hair behind, 1 the body, 2 the head). A range of
// bodies × heads looks keeps, from its at: each body's views, each head's hair behind, then each head's
// views (ChunkLayerStyle \`rig\`).
float rigCellOf(float part) {
  vec4 r = rigOf();
  float heads = floor(floor(r.w + 0.5) / 2.0);
  float views = viewsOf();
  float i = floor(aSprite + 0.5 - r.x);
  float body = floor((i + 0.5) / heads);
  float head = i - body * heads;
  float bodies = floor((r.y - r.x) / heads + 0.5);
  float view = viewOf();
  if (part < 0.5) return r.z + bodies * views + head;
  if (part < 1.5) return r.z + body * views + view;
  return r.z + bodies * views + heads + head * views + view;
}
vec4 rigCellUv(float index) {
  vec2 cell = vec2(floor(mod(index + 0.5, uRigGrid.x)), floor((index + 0.5) / uRigGrid.x));
  return vec4(cell / uRigGrid, 1.0 / uRigGrid);
}
// Its piece's atlas cell (uv corner, uv size): its sprite's on \`grid\`, else its part's in the rig's atlas.
vec4 cellOf(vec2 grid) {
  if (rigged()) return rigCellUv(rigCellOf(aPiece > 2.5 ? 0.0 : aPiece > 1.5 ? 2.0 : 1.0));
  vec2 cell = vec2(floor(mod(aSprite + 0.5, grid.x)), floor((aSprite + 0.5) / grid.x));
  return vec4(cell / grid, 1.0 / grid);
}
// Where a corner of its piece reads its cell: a rig looking left reads its side views mirrored.
vec2 uvOf(vec2 corner, vec2 grid) {
  vec4 cell = cellOf(grid);
  float x = rigged() && mirroredOf() ? -corner.x : corner.x;
  return cell.xy + vec2(x + 0.5, corner.y + 1.0) * cell.zw;
}
// How far past its piece's side of the cut a corner is (see kneelCut): never, standing, nor a head.
float cutOf(vec2 corner, vec2 size) {
  if (sitting() && aPiece < 1.5) {
    float cut = seatCut(corner * vec2(size.x / size.y, 1.0), lookOf());
    if (lookOf() == 2.0) return cut - 0.118;
    return aPiece < 0.5 ? cut : -cut;
  }
  return kneeling() && aPiece < 1.5 ? kneelCut(corner, size.x / size.y, aPiece) : -1.0;
}
// Which way a piece is nudged in depth: a rigged head over its body, the hair behind it under.
float depthOf() {
  return aPiece > 2.5 ? 0.000002 : aPiece > 1.5 ? -0.000002 : 0.0;
}
// A pose (see ChunkLayer.setPoses) moves the sprite's corners about its feet: lying, the quad
// turns by aPose.y about its middle, which lands on the feet (a sleeper centred on the bed);
// sitting (RaisedSit too, a storey up), its legs extend rigidly from the hips, mirrored when it faces left; fallen, it turns like a
// sleeper but nothing covers it; hunched, it tilts rigidly about its feet by aPose.y radians;
// rolling, it turns by aPose.y about its middle, which stays where it stands; hidden, it is a point;
// kneeling, it is cut in two (see KNEEL_GLSL), the bottom mirrored to lie behind, a rigged head hung
// forward about the neck, and set down onto the ground.
vec2 posedOf(vec2 corner, vec2 size) {
  vec2 p = corner * size;
  float kind = floor(aPose.x + 0.5);
  if (kind == 12.0 || kind == 13.0) return p;
  if (kind == 2.0 || kind == 3.0 || kind == 11.0) {
    if (aPiece == 1.0) p = size.y * seatLeg(p / size.y, lookOf());
    p.y += size.y * SIT_DROP;
    if (kind == 3.0 || (kind == 11.0 && aPose.y < 0.0)) p.x = -p.x;
    return p;
  }
  if (kind > 9.5) {
    vec2 c = p + vec2(0.0, 0.5 * size.y);
    float a = fract(aPose.y) * 6.28318530718;
    float s = sin(a);
    float k = cos(a);
    return vec2(k * c.x - s * c.y, s * c.x + k * c.y);
  }
  if (kind > 8.5) return p;
  if (kind > 7.5) {
    vec2 m = vec2(0.0, -KNEEL_CUT * size.y);
    vec2 q;
    if (aPiece > 1.5) {
      q = turnAbout(turnAbout(p, vec2(0.0, -uRigNeck * size.y), KNEEL_BOW), m, KNEEL_LEAN);
    } else if (aPiece > 0.5) {
      vec2 d = p - m;
      q = m + vec2(-d.y, -d.x);
    } else {
      q = turnAbout(p, m, KNEEL_LEAN);
    }
    q.y += KNEEL_CUT * size.y - KNEEL_HALF * size.x;
    if (aPose.y < 0.0) q.x = -q.x;
    return q;
  }
  if (kind > 6.5) return vec2(0.0);
  if (kind > 5.5) {
    vec2 c = p + vec2(0.0, 0.5 * size.y);
    float s = sin(aPose.y);
    float k = cos(aPose.y);
    return vec2(k * c.x - s * c.y, s * c.x + k * c.y) - vec2(0.0, 0.5 * size.y);
  }
  if (kind > 4.5) {
    float s = sin(aPose.y);
    float k = cos(aPose.y);
    return vec2(k * p.x - s * p.y, s * p.x + k * p.y);
  }
  if (kind == 1.0 || kind == 4.0) {
    vec2 c = p + vec2(0.0, 0.5 * size.y);
    float s = sin(aPose.y);
    float k = cos(aPose.y);
    return vec2(k * c.x - s * c.y, s * c.x + k * c.y);
  }
  return p;
}
float growOf() {
  float pixelsPerUnit = length(vec2(translationMatrix[0][0], translationMatrix[0][1]));
  return max(1.0, uMinPixels / max(uSize.y * pixelsPerUnit, 0.0001));
}
`;

const vertex = `${instanceHeader}
uniform vec2 uGrid;
uniform vec3 uPalette[${MAX_PALETTE}];
uniform vec3 uFields;
varying vec2 vUv;
varying vec3 vColor;
varying vec3 vColor2;
varying vec3 vColor3;
varying float vOpacity;
varying float vTucked;
varying float vSalt;
varying vec2 vUp;
varying float vCut;
varying vec3 vSeatCorner;
varying float vRig;

void main() {
  // A sleeper is tucked in: the bed covers it below the chest (see the fragment shader).
  vTucked = lyingOf() ? aCorner.y + 1.0 : -1.0;
  // Negative values encode coverage separately from blended opacity without another varying.
  vOpacity = aPose.x == 13.0 ? -1.0 - clamp(aPose.y, 0.0, 1.0)
           : aPose.x == 12.0 ? clamp(aPose.y, 0.0, 1.0) : 1.0;
  vSalt = saltOf();
  if (aTint > ${EMPTY_SLOT - 0.5}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vUp = vec2(0.0);
    vColor = vColor2 = vColor3 = vec3(0.0);
    vSeatCorner = vec3(0.0);
    vCut = 1.0;
    vRig = 0.0;
    return;
  }
  vec2 foot = footOf();
  float grow = growOf();
  mat3 m = projectionMatrix * translationMatrix;
  vec2 corner = cornerOf();
  vec2 size = uSize * (grow * scaleOf());
  vCut = cutOf(corner, size);
  vec2 posed = posedOf(corner, size);
  vSeatCorner = sitting() ? seatCorner(posed / size.y, lookOf()) : vec3(0.0);
  // How far up the screen from its feet (world px), and how high that stands.
  vUp = vec2(-posed.y, -posed.y / grow);
  vec3 clip = m * vec3(foot + posed, 1.0);
  vec3 clipFoot = m * vec3(groundOf(), 1.0);
  // Lower on screen is nearer, in every chunk alike.
  gl_Position = vec4(clip.xy, clamp(clipFoot.y * 0.5 + depthOf(), -0.999, 0.999), 1.0);
  vUv = uvOf(corner, uGrid);
  vRig = rigged() ? 1.0 : 0.0;
  if (uFields.x > 0.5) {
    // The tint byte packs up to three palette indices (e.g. clothes, hair, skin).
    float t = aTint + 0.5;
    float a = floor(mod(t, uFields.x));
    t = floor(t / uFields.x) + 0.5;
    float b = floor(mod(t, uFields.y));
    float c = floor(t / uFields.y);
    vColor = uPalette[int(a)];
    vColor2 = uPalette[int(uFields.x + b + 0.5)];
    vColor3 = uPalette[int(uFields.x + uFields.y + c + 0.5)];
  } else {
    vColor = uPalette[int(aTint + 0.5)];
    vColor2 = vColor3 = vec3(1.0);
  }
}
`;

const fragment = `
precision highp float;
varying vec2 vUv;
varying vec3 vColor;
varying vec3 vColor2;
varying vec3 vColor3;
varying float vOpacity;
varying float vTucked;
varying float vCut;
varying vec3 vSeatCorner;
${SEAT_CORNER_GLSL}
varying float vRig;
uniform sampler2D uAtlas;
uniform sampler2D uMask;
uniform sampler2D uRigAtlas;
uniform sampler2D uRigMask;
uniform float uMasked;
uniform float uEdges;
uniform vec3 uLight;
uniform sampler2D uLights;
uniform vec2 uLightScreen;

void main() {
  if (vTucked > ${TUCKED.toFixed(2)} || vCut > 0.0 || seatCornerCut(vSeatCorner)) discard;
  vec4 texel = vRig > 0.5 ? texture2D(uRigAtlas, vUv) : texture2D(uAtlas, vUv);
  float opacity = vOpacity;
  if (opacity < 0.0) {
    // Bayer 4x4. Both passes use the same screen pixel and only the soft rim blends.
    vec2 p = floor(gl_FragCoord.xy);
    vec2 lo = mod(p, 2.0), hi = mod(floor(p * .5), 2.0);
    float rank = 4.0 * (2.0 * abs(lo.x - lo.y) + lo.y) + 2.0 * abs(hi.x - hi.y) + hi.y;
    if (rank + .5 > (-opacity - 1.0) * 16.0) discard;
    opacity = 1.0;
  }
  // The opaque pass draws solid cores; the edge pass blends the soft rims over them.
  if (uEdges > 0.5) {
    if ((texel.a >= 0.97 && opacity >= 1.0) || texel.a < 0.03) discard;
  } else if (texel.a < 0.97 || opacity < 1.0) {
    discard;
  }
  vec3 raw = texel.rgb / texel.a;
  vec3 color;
  if (uMasked > 0.5) {
    // The mask says how much of each palette colour multiplies the (greyscale-shaded) art.
    vec4 m = vRig > 0.5 ? texture2D(uRigMask, vUv) : texture2D(uMask, vUv);
    vec3 w = clamp(m.rgb / max(m.a, 0.004), 0.0, 1.0);
    color = raw * mix(vec3(1.0), vColor, w.r) * mix(vec3(1.0), vColor2, w.g) * mix(vec3(1.0), vColor3, w.b);
  } else {
    // Opaque texels take the tint; texels drawn at about 70% alpha keep their own colour.
    float tinted = clamp((texel.a - 0.7) / 0.25, 0.0, 1.0);
    color = mix(raw, raw * vColor, tinted);
  }
  if (vSeatCorner.y > 0.0) {
    float rim = smoothstep(0.059, 0.072, seatCornerRadius(vSeatCorner));
    color = mix(color, vec3(0.12), rim);
  }
  // The ambient, and the lamps and lit windows on the ground the sprite stands over (window-light.ts).
  color *= uLight + texture2D(uLights, vec2(gl_FragCoord.x, uLightScreen.y - gl_FragCoord.y) / uLightScreen).rgb;
  float alpha = uEdges > 0.5 ? texel.a * opacity : 1.0;
  gl_FragColor = vec4(color * alpha, alpha);
}
`;

// What each texel shows the sun (shadow-pass.ts tops), drawn as the sprite is: its surface
// (ChunkLayerStyle \`surface\`) with its solid salted as in the heights, else standing upright
// over its feet, on no solid. A soft rim over half opaque is the sprite's.
const surfaceFragment = `
precision highp float;
varying vec2 vUv;
varying float vTucked;
varying float vSalt;
varying vec2 vUp;
varying float vCut;
varying vec3 vSeatCorner;
${SEAT_CORNER_GLSL}
varying float vRig;
uniform sampler2D uAtlas;
uniform sampler2D uRigAtlas;
uniform sampler2D uSurface;
uniform float uSurfaced;
${SUN_SOLID_ID}

void main() {
  if (vTucked > ${TUCKED.toFixed(2)} || vCut > 0.0 || seatCornerCut(vSeatCorner) || (vRig > 0.5 ? texture2D(uRigAtlas, vUv) : texture2D(uAtlas, vUv)).a < 0.5) discard;
  if (uSurfaced > 0.5) {
    vec4 surface = floor(texture2D(uSurface, vUv) * 255.0 + 0.5);
    gl_FragColor = vec4(surface.rgb, surface.a < 254.5 ? sunSolidId(surface.a, vSalt) : 255.0) / 255.0;
    return;
  }
  // heightColor's rise: whole px in green (256 in blue's bit 4), 16ths in blue's low bits.
  float r = floor(clamp(vUp.x, 0.0, 511.0) * 16.0 + 0.5);
  gl_FragColor = vec4(min(255.0, max(0.0, vUp.y)), mod(floor(r / 16.0), 256.0), mod(r, 16.0) + 16.0 * floor(r / 4096.0), 255.0) / 255.0;
}
`;

const shadowVertex = `${instanceHeader}
uniform vec2 uShadowSize;
uniform vec2 uShadowOffset;
varying vec2 vLocal;

void main() {
  // Lying, fallen and hidden (POSE.Hidden: on another floor) people cast no blob.
  if (aTint > ${EMPTY_SLOT - 0.5} || lyingOf() || (aPose.x > 3.5 && aPose.x < 4.5) || (aPose.x > 6.5 && aPose.x < 7.5)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vLocal = vec2(9.0);
    return;
  }
  vec2 foot = footOf();
  float grow = growOf();
  vec2 corner = aPiece > 0.5 ? vec2(0.0, -0.5) : aCorner;
  vLocal = vec2(corner.x, corner.y + 0.5) * 2.0;
  mat3 m = projectionMatrix * translationMatrix;
  vec3 clip = m * vec3(foot + (vLocal * 0.5 * uShadowSize + uShadowOffset) * (grow * scaleOf()), 1.0);
  // The feet's depth: only tested with depth-sorted roofs (a roof hides the shadows behind it).
  vec3 clipFoot = m * vec3(groundOf(), 1.0);
  gl_Position = vec4(clip.xy, clamp(clipFoot.y * 0.5, -0.999, 0.999), 1.0);
}
`;

const shadowFragment = `
precision mediump float;
varying vec2 vLocal;
uniform float uShadowAlpha;

void main() {
  float d = length(vLocal);
  float a = uShadowAlpha * (1.0 - smoothstep(0.25, 1.0, d));
  if (a < 0.004) discard;
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}
`;

// An upright sprite's shadow on the ground (ChunkLayerStyle `cast`): each texel `v` above where the
// sprite stands lands `v · length` toward +x, +y from there (the sun in the north-west, as the
// statics' heights cast), so the shadow starts at the feet.
const castVertex = `${instanceHeader}
uniform vec2 uGrid;
uniform float uCastLength;
uniform float uCastFeet;
varying vec2 vUv;
varying vec2 vCell;
varying float vUp;
varying float vCut;
varying vec3 vSeatCorner;
varying float vRig;

void main() {
  if (aTint > ${EMPTY_SLOT - 0.5}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vCell = vec2(0.0);
    vUp = 0.0;
    vSeatCorner = vec3(0.0);
    vCut = 1.0;
    vRig = 0.0;
    return;
  }
  vec2 foot = footOf();
  float grow = growOf();
  float scale = scaleOf();
  vec2 corner = cornerOf();
  vec2 size = uSize * (grow * scale);
  vCut = cutOf(corner, size);
  vec2 p = posedOf(corner, size);
  vSeatCorner = sitting() ? seatCorner(p / size.y, lookOf()) : vec3(0.0);
  float feet = uCastFeet * grow * scale;
  // Below the feet (the art's margin) lies nothing.
  vUp = -p.y - feet;
  float up = vUp * uCastLength;
  mat3 m = projectionMatrix * translationMatrix;
  gl_Position = vec4((m * vec3(foot + vec2(p.x + up, up - feet), 1.0)).xy, 0.0, 1.0);
  vUv = uvOf(corner, uGrid);
  vRig = rigged() ? 1.0 : 0.0;
  vCell = (vec2(floor(mod(aSprite + 0.5, uGrid.x)), floor((aSprite + 0.5) / uGrid.x)) + 0.5) / uGrid;
}
`;

const castFragment = `
precision mediump float;
varying vec2 vUv;
varying vec2 vCell;
varying float vUp;
varying float vCut;
varying vec3 vSeatCorner;
${SEAT_CORNER_GLSL}
varying float vRig;
uniform sampler2D uAtlas;
uniform sampler2D uRigAtlas;
uniform sampler2D uCasting;

void main() {
  if (vUp < 0.0 || vCut > 0.0 || seatCornerCut(vSeatCorner) || texture2D(uCasting, vCell).a < 0.5 || (vRig > 0.5 ? texture2D(uRigAtlas, vUv) : texture2D(uAtlas, vUv)).a < 0.5) discard;
  gl_FragColor = vec4(1.0);
}
`;

// A prop's plan for the sun's shadows (ChunkLayerStyle `heights`): its cell of the heights atlas,
// laid flat on the ground with the sprite's feet `uLift` above the cell's bottom middle.
const heightsVertex = `${instanceHeader}
uniform vec2 uGrid;
uniform float uLift;
varying vec2 vUv;
varying float vSalt;

void main() {
  if (aTint > ${EMPTY_SLOT - 0.5}) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vec2(0.0);
    vSalt = 0.0;
    return;
  }
  mat3 m = projectionMatrix * translationMatrix;
  // One piece, whatever its pose.
  vec2 corner = aPiece > 0.5 ? vec2(0.0) : aCorner;
  gl_Position = vec4((m * vec3(footOf() + (corner * uSize + vec2(0.0, uLift)) * scaleOf(), 1.0)).xy, 0.0, 1.0);
  float column = floor(mod(aSprite + 0.5, uGrid.x));
  vec2 cell = vec2(column, floor((aSprite + 0.5) / uGrid.x));
  vUv = (cell + vec2(corner.x + 0.5, corner.y + 1.0)) / uGrid;
  vSalt = saltOf();
}
`;

const heightsFragment = `
precision highp float;
varying vec2 vUv;
varying float vSalt;
uniform sampler2D uHeights;
${SUN_SOLID_ID}

void main() {
  vec4 texel = texture2D(uHeights, vUv);
  if (texel.a < 0.5) discard;
  // Blue: its solid; the sprite's texels on it are never shaded by it (shadow-pass.ts).
  gl_FragColor = vec4(texel.rg / texel.a, sunSolidId(texel.b / texel.a * 255.0, vSalt) / 255.0, 1.0);
}
`;

const glowVertex = `${instanceHeader}
uniform vec2 uGrid;
uniform vec4 uGlowBounds[${MAX_GLOWS}];
uniform vec4 uGlowShape[${MAX_GLOWS}];
uniform vec3 uGlowRamp[${MAX_GLOW_RAMP}];
uniform float uGlowRadius;
uniform float uGlowMinPixels;
uniform float uGlowTime;
varying vec2 vUv;
varying vec4 vCell;
varying vec2 vReach;
varying vec4 vGlow;
varying vec4 vKneel;

void main() {
  vKneel = vec4(0.0);
  // Find this sprite's glow range (the last match wins), then its colour on that range's ramp.
  float sprite = aSprite + 0.5;
  vec4 bounds = vec4(0.0);
  vec4 shape = vec4(0.0);
  for (int i = 0; i < ${MAX_GLOWS}; i++) {
    vec4 b = uGlowBounds[i];
    if (sprite >= b.x && sprite < b.y) {
      bounds = b;
      shape = uGlowShape[i];
    }
  }
  // A hidden one (POSE.Hidden: on another floor) glows nowhere.
  if (aTint > ${EMPTY_SLOT - 0.5} || shape.x <= 0.0 || (aPose.x > 6.5 && aPose.x < 7.5)) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vUv = vReach = vec2(0.0);
    vCell = vGlow = vec4(0.0);
    return;
  }
  float stages = shape.z;
  float stage = 0.0;
  if (bounds.z > 0.0) stage = floor((sprite - bounds.x) / bounds.z);
  else if (bounds.w > 0.0) stage = mod(floor((aTint + 0.5) / bounds.w), stages);
  stage = clamp(stage, 0.0, stages - 1.0);
  float rampIndex = floor(shape.w) + stage;
  vec3 color = vec3(0.0);
  for (int j = 0; j < ${MAX_GLOW_RAMP}; j++) {
    if (float(j) == rampIndex) color = uGlowRamp[j];
  }
  // The last stage throbs (a host about to die), each sprite a little out of step.
  float pulse = fract(shape.w) * 2.0;
  float throb = 0.0;
  float strength = shape.x;
  if (pulse > 0.0 && stage >= stages - 1.0) {
    throb = pulse * (0.5 + 0.5 * sin(uGlowTime * 5.0 + aPrevX * 0.37 + aPrevY * 0.21));
    strength *= 1.0 - 0.3 * pulse + 0.8 * throb;
  }
  vGlow = vec4(color, strength);
  vec2 foot = footOf();
  float grow = growOf();
  float pixelsPerUnit = length(vec2(translationMatrix[0][0], translationMatrix[0][1]));
  vec2 size = uSize * (grow * scaleOf());
  // The halo keeps a minimum width on screen, so the hive still reads far out.
  float reach = max(uGlowRadius * grow, uGlowMinPixels / max(pixelsPerUnit, 0.0001)) * shape.y * (1.0 + 0.35 * throb);
  vec2 margin = vec2(reach) / size;
  mat3 m = projectionMatrix * translationMatrix;
  bool seated = sitting();
  if (kneeling() || rigged() || seated) {
    // A kneeler's or a rig's halo is one, round all its pieces as posed (see glowFragment): on the first
    // piece, a quad its height (and the reach) about its feet each way, in its art's frame in vUv (posed px
    // over its height); its body's cell; how it is drawn (x: 1 kneeling, 2 rigged, 3 both, 4 more mirrored),
    // its head's rig cell (y) and its hair behind's (z, below 0 when not drawn).
    if (aPiece > 0.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vUv = vReach = vec2(0.0);
      vCell = vGlow = vec4(0.0);
      return;
    }
    vec2 local = vec2(aCorner.x * 2.0, aCorner.y) * (size.y + 2.0 * reach) + vec2(0.0, reach);
    if (seated) local.y += SIT_DROP;
    bool mirror = (kneeling() && aPose.y < 0.0) || aPose.x == 3.0 || (aPose.x == 11.0 && aPose.y < 0.0);
    vec3 clipAt = m * vec3(foot + vec2(mirror ? -local.x : local.x, local.y), 1.0);
    vec3 clipFeet = m * vec3(foot, 1.0);
    gl_Position = vec4(clipAt.xy, clamp(clipFeet.y * 0.5, -0.999, 0.999), 1.0);
    vUv = local / size.y;
    vReach = vec2(reach / size.y, size.x / size.y);
    bool rig = rigged();
    vKneel = vec4(
      (kneeling() ? 1.0 : 0.0) + (rig ? 2.0 : 0.0) + (rig && mirroredOf() ? 4.0 : 0.0),
      rig ? rigCellOf(2.0) : 0.0,
      rig && lookOf() < 0.5 ? rigCellOf(0.0) : -1.0,
      seated ? lookOf() + 1.0 : 0.0);
    vCell = cellOf(uGrid);
    return;
  }
  vec2 corner = aPiece > 0.5 ? vec2(0.0) : aCorner * (1.0 + 2.0 * margin) + vec2(0.0, -margin.y);
  vec3 clip = m * vec3(foot + posedOf(corner, size), 1.0);
  vec3 clipFoot = m * vec3(groundOf(), 1.0);
  gl_Position = vec4(clip.xy, clamp(clipFoot.y * 0.5, -0.999, 0.999), 1.0);
  float column = floor(mod(aSprite + 0.5, uGrid.x));
  vec2 cell = vec2(column, floor((aSprite + 0.5) / uGrid.x));
  vUv = (cell + vec2(corner.x + 0.5, corner.y + 1.0)) / uGrid;
  vCell = vec4(cell / uGrid, (cell + 1.0) / uGrid);
  vReach = margin / uGrid;
}
`;

const glowFragment = `
precision mediump float;
varying vec2 vUv;
varying vec4 vCell;
varying vec2 vReach;
varying vec4 vGlow;
varying vec4 vKneel;
uniform sampler2D uAtlas;
uniform sampler2D uRigAtlas;
uniform highp float uRigNeck;
uniform highp vec2 uRigGrid;
${KNEEL_GLSL}
${SIT_GLSL}

float coverage(vec2 uv) {
  if (uv.x < vCell.x || uv.y < vCell.y || uv.x > vCell.z || uv.y > vCell.w) return 0.0;
  return texture2D(uAtlas, uv).a;
}

// A rig part's cell (uv corner, uv size) by its index in the rig's atlas.
vec4 rigCell(float index) {
  vec2 cell = vec2(floor(mod(index + 0.5, uRigGrid.x)), floor((index + 0.5) / uRigGrid.x));
  return vec4(cell / uRigGrid, 1.0 / uRigGrid);
}

// A kneeler's piece's coverage at corner c (quad corner units) of its cell (uv corner, uv size), from its
// rig's atlas or the atlas.
float partCoverage(vec2 c, vec4 cell, bool rig) {
  if (c.x < -0.5 || c.x > 0.5 || c.y < -1.0 || c.y > 0.0) return 0.0;
  vec2 uv = cell.xy + (c + vec2(0.5, 1.0)) * cell.zw;
  return rig ? texture2D(uRigAtlas, uv).a : texture2D(uAtlas, uv).a;
}

// A kneeler's or a rig's coverage at l (posed px over its height, in its art's frame): each piece's, its
// pose undone (posedOf), a kneeler's body within its side of the cut.
${SEAT_CORNER_GLSL}
float kneelCoverage(vec2 l) {
  float aspect = vReach.y;
  bool kneel = mod(vKneel.x, 2.0) > 0.5;
  bool rig = mod(vKneel.x, 4.0) > 1.5;
  float flip = vKneel.x > 3.5 ? -1.0 : 1.0;
  vec2 toCorner = vec2(1.0 / aspect, 1.0);
  if (vKneel.w > 0.5) {
    float look = vKneel.w - 1.0;
    if (seatCornerCut(seatCorner(l, look))) return 0.0;
    vec2 torso = l - vec2(0.0, SIT_DROP);
    vec2 scale = vec2(flip / aspect, 1.0);
    float a = seatCut(torso, look) <= (look == 2.0 ? 0.118 : 0.0) ? partCoverage(torso * scale, vCell, rig) : 0.0;
    if (look != 2.0) {
      vec2 leg = look == 0.0 ? vec2(torso.x, -SIT_HIP + (torso.y + SIT_HIP) / 0.60) : seatLeg(torso, look);
      if (seatCut(leg, look) >= 0.0) a = max(a, partCoverage(leg * scale, vCell, rig));
    }
    if (rig) {
      a = max(a, partCoverage(torso * scale, rigCell(vKneel.y), true));
      if (vKneel.z >= 0.0) a = max(a, partCoverage(torso * scale, rigCell(vKneel.z), true));
    }
    return a;
  }
  vec2 q = kneel ? l - vec2(0.0, KNEEL_CUT - KNEEL_HALF * aspect) : l;
  vec2 m = vec2(0.0, -KNEEL_CUT);
  // The top's pose undone: its lean (kneeling).
  vec2 top = kneel ? turnAbout(q, m, -KNEEL_LEAN) : q;
  vec2 c = top * toCorner;
  float a = kneel && kneelCut(c, aspect, 0.0) > 0.0 ? 0.0 : partCoverage(vec2(flip * c.x, c.y), vCell, rig);
  if (kneel) {
    vec2 d = q - m;
    c = (m + vec2(-d.y, -d.x)) * toCorner;
    if (kneelCut(c, aspect, 1.0) <= 0.0) a = max(a, partCoverage(c, vCell, rig));
  }
  if (rig) {
    c = turnAbout(top, vec2(0.0, -uRigNeck), kneel ? -KNEEL_BOW : 0.0) * toCorner;
    a = max(a, partCoverage(vec2(flip * c.x, c.y), rigCell(vKneel.y), true));
    if (vKneel.z > -0.5) a = max(a, partCoverage(c, rigCell(vKneel.z), true));
  }
  return a;
}

float sampled(vec2 at) {
  return (vKneel.x > 0.5 || vKneel.w > 0.5) ? kneelCoverage(at) : coverage(at);
}

void main() {
  // A dilated, softened silhouette: coverage sampled on two rings around the pixel.
  float a = sampled(vUv);
  float ring = 0.0;
  float near = 0.0;
  vec2 reach = (vKneel.x > 0.5 || vKneel.w > 0.5) ? vec2(vReach.x) : vReach;
  for (int i = 0; i < 10; i++) {
    float t = float(i) * 0.6283;
    vec2 d = vec2(cos(t), sin(t));
    ring += sampled(vUv + d * reach);
    near += sampled(vUv + d * reach * 0.45);
  }
  float halo = max(a, max(near / 10.0 * 2.4, ring / 10.0 * 1.3));
  halo = smoothstep(0.0, 1.0, clamp(halo, 0.0, 1.0)) * min(vGlow.a, 1.0);
  if (halo < 0.004) discard;
  gl_FragColor = vec4(vGlow.rgb * halo * max(vGlow.a, 1.0), halo);
}
`;

export type ChunkLayerStyle = {
  /**
   * Sprite atlas: a grid of equally sized cells, read row by row (sprite index = row × columns +
   * column). Without a `mask`, fully opaque texels are multiplied by the entity's palette colour,
   * texels at about 70% alpha (e.g. skin, outlines) are drawn as they are, and below 50% is
   * transparent.
   */
  atlas: PIXI.Texture;
  /**
   * Optional tint mask with the atlas's layout: its red, green and blue say how much of the
   * entity's first, second and third palette colour multiply each texel. The atlas alpha is then
   * plain coverage, with soft edges blended.
   */
  mask?: PIXI.Texture;
  /**
   * With a mask: how many palette entries each of the three colours chooses from. The tint byte
   * is a + b × fields[0] + c × fields[0] × fields[1]; colour a is palette[a], b is
   * palette[fields[0] + b], c is palette[fields[0] + fields[1] + c]. Tint 255 still means empty.
   */
  fields?: [number, number, number];
  /** Filter the atlas smoothly with mipmaps (drawn art) rather than nearest (pixel art). */
  smooth?: boolean;
  /** Atlas columns and rows. */
  grid: [number, number];
  /** Sprite size in world units; sprites are anchored at the bottom centre (the feet). */
  size: [number, number];
  /** RGB colours (0xRRGGBB) multiplied into the sprite, indexed by snapshot tint. */
  palette: number[];
  /** Sprites never draw smaller than this many screen pixels tall, so far zooms show dots. */
  minPixels?: number;
  /** A soft elliptical drop shadow under each sprite (world units, offset from the feet). */
  shadow?: { size: [number, number]; offset?: [number, number]; alpha?: number };
  /**
   * The sun's shadows of upright sprites (a tree, a lamp post), with the statics' (ChunkScene
   * `castShadow`, shadow-pass.ts): each of `sprites` lays its silhouette on the ground toward the
   * south-east, `length` (default 1) world units per unit it stands above its feet, which are
   * `feet` (default 0) world units above the sprite's bottom edge.
   */
  cast?: { sprites: readonly number[]; length?: number; feet?: number };
  /**
   * Each sprite seen from straight above for the sun's shadows (shadow-pass.ts heights): an atlas on
   * the same grid, each cell `size` world units with the sprite's feet at its bottom middle (or
   * `heightsLift` above it), every shape filled with `solidColor(top, base)`; an empty cell stands
   * nothing up.
   */
  heights?: PIXI.Texture;
  /**
   * Whether the style's textures upload without a stall: while it says no, its sprites skip every pass
   * (a lazily painted atlas painting off the page, rather than painted on the page the frame it is first
   * drawn). Asked as each layer of the style is made and each draw, so the first ask (a chunk listed ahead of
   * the view) can begin that painting. Always ready when left out.
   */
  ready?: () => boolean;
  /**
   * How far up its cell (world units) the heights atlas puts the feet, leaving room below them for
   * what reaches out in front of the footprint (a street light's arm); default 0.
   */
  heightsLift?: number;
  /**
   * Each texel's surface for the sun's shadows on the sprite itself (shadow-pass.ts `paintSurface`,
   * from `heights`): an atlas on the same grid as `atlas`, each opaque texel's height and rise.
   */
  surface?: PIXI.Texture;
  /**
   * Soft glowing halos around the silhouettes of some sprites (e.g. one sprite set), drawn under
   * every sprite and unaffected by `setLight`. At most MAX_GLOWS (6) ranges (see GlowRange: one colour or a
   * ramp picked by sprite offset or tint, an optional pulse and a wider ring). `radius` is in
   * world units; the halo is never thinner than `minPixels` on screen.
   */
  glow?: { radius: number; minPixels?: number; ranges: GlowRange[] };
  /**
   * Sprites drawn taller than `size` (e.g. one set of big creatures among people): each [from, to)
   * range's quad, drop shadow, cast shadow and glow are `scale` times the layer's, about its feet,
   * and its atlas cell is stretched to fit (so draw that art filling its cell). At most
   * MAX_SCALES ranges; the last match wins. The minimum on-screen size still goes by `size`.
   */
  scales?: readonly SpriteScale[];
  /**
   * Sprites drawn as rigs of rigid parts when a pose moves their parts apart (POSE.Kneel: the head
   * hung forward over the body) or they turn from the viewer (LOOK, or the way they walk: `follow`, how
   * far in world px a standing sprite goes before it turns that way, holding it while it stands: Facings,
   * and `place`d ones by the page's moves). An atlas (and
   * tint mask, with `mask`) on `grid` of parts, each a cell the atlas's size where it sits in the standing
   * sprite's. Each of `ranges` (at most MAX_RIGS) is `bodies` × `heads` looks (sprite `from + body × heads
   * + head`), its parts from cell `at` on: each body's (headless) views, each head's hair behind (drawn
   * looking at the viewer), then each head's views. The views are at the viewer, looking right (side on)
   * and away, plus looking left with `sided` (asymmetric art; else left is right mirrored). `neck` is
   * where the head turns, of the sprite's height above its feet.
   */
  rig?: { atlas: PIXI.Texture; mask?: PIXI.Texture; grid: [number, number]; neck: number; follow?: number; ranges: readonly RigRange[] };
};

/** One range of sprites drawn as rigs (ChunkLayerStyle `rig`): `heads` looks per body, its parts from cell `at`; `sided`, its own left views. */
export type RigRange = { from: number; to: number; at: number; heads: number; sided?: boolean };

/** A rig range's cells in the rig's atlas (see ChunkLayerStyle `rig`). */
export const rigCells = ({ from, to, heads, sided }: RigRange) => {
  const views = sided ? 4 : 3;
  return ((to - from) / heads) * views + heads * (1 + views);
};

/** `rig` as the shaders' uniforms: its ranges ([from, to, at, heads × 2 + sided] each, unused slots matching nothing), grid and neck. */
export function rigUniforms(rig?: ChunkLayerStyle["rig"]) {
  const ranges = rig?.ranges ?? [];
  if (ranges.length > MAX_RIGS) throw new Error(`ChunkLayerStyle.rig: at most ${MAX_RIGS} ranges, got ${ranges.length}`);
  const uRigs = new Float32Array(MAX_RIGS * 4);
  ranges.forEach((r, i) => uRigs.set([r.from, r.to, r.at, r.heads * 2 + (r.sided ? 1 : 0)], i * 4));
  return { uRigs, uRigGrid: new Float32Array(rig?.grid ?? [1, 1]), uRigNeck: rig?.neck ?? 0 };
}

/** One range of sprites drawn `scale` times the layer's size (ChunkLayerStyle `scales`). */
export type SpriteScale = { from: number; to: number; scale: number };


/** `scales` as the shaders' uScales: [from, to, scale] each, unused slots matching nothing. */
export function scaleUniforms(scales: readonly SpriteScale[] = []) {
  if (scales.length > MAX_SCALES) throw new Error(`ChunkLayerStyle.scales: at most ${MAX_SCALES} ranges, got ${scales.length}`);
  const out = new Float32Array(MAX_SCALES * 3);
  scales.forEach((r, i) => out.set([r.from, r.to, r.scale], i * 3));
  return out;
}

/** One style's GPU programs and shared uniforms. */
/** A uniform group's storey lift to (x, y), uploaded only when it changes. */
const liftGroup = (group: PIXI.UniformGroup | null | undefined, x: number, y: number) => {
  const lift = group?.uniforms.uStorey as Float32Array | undefined;
  if (!group || !lift || (lift[0] === Math.fround(x) && lift[1] === Math.fround(y))) return;
  lift[0] = x;
  lift[1] = y;
  group.update();
};

class LayerKind {
  readonly program: PIXI.Program;
  readonly surfaceProgram: PIXI.Program;
  readonly shared: PIXI.UniformGroup;
  readonly shadowProgram: PIXI.Program | null;
  readonly shadowShared: PIXI.UniformGroup | null;
  readonly glowProgram: PIXI.Program | null = null;
  readonly glowShared: PIXI.UniformGroup | null = null;
  readonly castProgram: PIXI.Program | null = null;
  readonly heightsProgram: PIXI.Program | null = null;
  /** Which sprites cast (`style.cast`), one texel per atlas cell. */
  readonly casting: PIXI.Texture | null = null;
  readonly style: ChunkLayerStyle;
  /** Which way each entity faces, kept between frames (`rig.follow`), for every layer of this kind. */
  readonly facings: Facings | null;

  constructor(style: ChunkLayerStyle) {
    this.style = style;
    this.facings = style.rig?.follow ? new Facings(style.rig.follow) : null;
    for (const texture of [style.atlas, style.mask, style.rig?.atlas, style.rig?.mask]) {
      if (!texture) continue;
      texture.baseTexture.scaleMode = style.smooth ? PIXI.SCALE_MODES.LINEAR : PIXI.SCALE_MODES.NEAREST;
      texture.baseTexture.mipmap = style.smooth ? PIXI.MIPMAP_MODES.ON : PIXI.MIPMAP_MODES.OFF;
    }
    const scales = scaleUniforms(style.scales);
    const rig = rigUniforms(style.rig);
    this.program = PIXI.Program.from(vertex, fragment, "yage-chunk-layer");
    this.surfaceProgram = PIXI.Program.from(vertex, surfaceFragment, "yage-chunk-surface");
    this.shared = new PIXI.UniformGroup({
      uPositionScale: POSITION_SCALE,
      uStorey: new Float32Array(2),
      uSize: new Float32Array(style.size),
      uMinPixels: style.minPixels ?? 2,
      uScales: scales,
      uGrid: new Float32Array(style.grid),
      uPalette: paletteArray(style.palette),
      uFields: new Float32Array(style.mask && style.fields ? style.fields : [0, 0, 0]),
      uMasked: style.mask ? 1 : 0,
      uLight: new Float32Array([1, 1, 1]),
      uTime: 0,
      ...rig,
    });
    if (style.shadow) {
      this.shadowProgram = PIXI.Program.from(shadowVertex, shadowFragment, "yage-chunk-shadow");
      const alpha = style.shadow.alpha ?? 0.3;
      this.shadowShared = new PIXI.UniformGroup({
        uPositionScale: POSITION_SCALE,
        uStorey: new Float32Array(2),
        uSize: new Float32Array(style.size),
        uMinPixels: style.minPixels ?? 2,
        uScales: scales,
        uShadowSize: new Float32Array(style.shadow.size),
        uShadowOffset: new Float32Array(style.shadow.offset ?? [0, 0]),
        uShadowAlpha: alpha,
        uTime: 0,
      });
    } else {
      this.shadowProgram = null;
      this.shadowShared = null;
    }
    if (style.cast) {
      const [columns, rows] = style.grid;
      const cells = new Uint8Array(columns * rows * 4);
      for (const sprite of style.cast.sprites) if (sprite >= 0 && sprite < columns * rows) cells.fill(255, sprite * 4, sprite * 4 + 4);
      this.casting = PIXI.Texture.fromBuffer(cells, columns, rows, { scaleMode: PIXI.SCALE_MODES.NEAREST, mipmap: PIXI.MIPMAP_MODES.OFF });
      this.castProgram = PIXI.Program.from(castVertex, castFragment, "yage-chunk-cast");
    }
    if (style.heights) {
      // Exact heights: never blended between texels.
      style.heights.baseTexture.scaleMode = PIXI.SCALE_MODES.NEAREST;
      style.heights.baseTexture.mipmap = PIXI.MIPMAP_MODES.OFF;
      this.heightsProgram = PIXI.Program.from(heightsVertex, heightsFragment, "yage-chunk-heights");
    }
    if (style.surface) {
      style.surface.baseTexture.scaleMode = PIXI.SCALE_MODES.NEAREST;
      style.surface.baseTexture.mipmap = PIXI.MIPMAP_MODES.OFF;
    }
    if (style.glow) {
      const glow = glowUniforms(style.glow.ranges);
      this.glowProgram = PIXI.Program.from(glowVertex, glowFragment, "yage-chunk-glow");
      this.glowShared = new PIXI.UniformGroup({
        uPositionScale: POSITION_SCALE,
        uStorey: new Float32Array(2),
        uSize: new Float32Array(style.size),
        uMinPixels: style.minPixels ?? 2,
        uScales: scales,
        uGrid: new Float32Array(style.grid),
        uGlowBounds: glow.bounds,
        uGlowShape: glow.shape,
        uGlowRamp: glow.ramp,
        uGlowTime: 0,
        uTime: 0,
        uGlowRadius: style.glow.radius,
        uGlowMinPixels: style.glow.minPixels ?? 2,
        ...rig,
      });
    }
  }

  shader(edges: boolean) {
    return new PIXI.Shader(this.program, {
      uAtlas: this.style.atlas,
      uMask: this.style.mask ?? this.style.atlas,
      uRigAtlas: this.style.rig?.atlas ?? this.style.atlas,
      uRigMask: this.style.rig?.mask ?? this.style.rig?.atlas ?? this.style.atlas,
      uAlpha: new Float32Array([1]),
      uEdges: edges ? 1 : 0,
      shared: this.shared,
      lights: lightUniforms(),
    });
  }

  /** Its sprites' surfaces for the shadow pass (`surfaceFragment`). */
  surfaceShader() {
    return new PIXI.Shader(this.surfaceProgram, {
      uAtlas: this.style.atlas,
      uRigAtlas: this.style.rig?.atlas ?? this.style.atlas,
      uAlpha: new Float32Array([1]),
      uSurface: this.style.surface ?? this.style.atlas,
      uSurfaced: this.style.surface ? 1 : 0,
      shared: this.shared,
    });
  }

  /** Animation clock for pulsing glows, from a time in milliseconds (taken in ms: seconds made at the call were a boxed fraction a frame). */
  setTime(ms: number) {
    const t = (ms / 1000) % 1000;
    this.shared.uniforms.uTime = t;
    this.shared.update();
    if (this.shadowShared) {
      this.shadowShared.uniforms.uTime = t;
      this.shadowShared.update();
    }
    if (!this.glowShared) return;
    this.glowShared.uniforms.uGlowTime = t;
    this.glowShared.uniforms.uTime = t;
    this.glowShared.update();
  }

  /** The lift (world units) a storey up draws a Raised sprite (POSE.Raised) by. */
  setStorey(x: number, y: number) {
    liftGroup(this.shared, x, y);
    liftGroup(this.shadowShared, x, y);
    liftGroup(this.glowShared, x, y);
  }

  setLight(light: [number, number, number], shadow: number) {
    // Into the one array (a new one each call was garbage every frame), uploaded only when it changes.
    const now = (this.shared.uniforms.uLight ??= new Float32Array(3)) as Float32Array;
    const changed = now[0] !== Math.fround(light[0]) || now[1] !== Math.fround(light[1]) || now[2] !== Math.fround(light[2]);
    if (changed) {
      now[0] = light[0];
      now[1] = light[1];
      now[2] = light[2];
      this.shared.update();
    }
    if (this.shadowShared) {
      const configuration = this.style.shadow;
      if (!configuration) throw new Error("Chunk shadow uniforms require a shadow style");
      const alpha = (configuration.alpha ?? 0.3) * shadow;
      if (this.shadowShared.uniforms.uShadowAlpha !== alpha) {
        this.shadowShared.uniforms.uShadowAlpha = alpha;
        this.shadowShared.update();
      }
    }
  }
}

/** One chunk's entities as a single instanced draw (plus its edge and shadow passes). */
export class ChunkLayer extends PIXI.Mesh<PIXI.Shader> {
  readonly pair: SnapshotPair;
  /** Soft anti-aliased rims, drawn after every layer's opaque pass. */
  readonly edges: PIXI.Mesh<PIXI.Shader>;
  /** Drop shadows, drawn before any sprite; null when the style has none. */
  readonly shadow: PIXI.Mesh<PIXI.Shader> | null;
  /** Silhouette halos, drawn after shadows and before any sprite; null when the style has none. */
  readonly glow: PIXI.Mesh<PIXI.Shader> | null;
  /** The sun's shadows of upright sprites, for ChunkScene's shadow pass; null when the style has none (`cast`). */
  readonly cast: PIXI.Mesh<PIXI.Shader> | null;
  /** The sprites' plans at their heights, for ChunkScene's shadow pass; null when the style has none (`heights`). */
  readonly heights: PIXI.Mesh<PIXI.Shader> | null;
  /** What the sprites' texels show the sun, for ChunkScene's shadow pass, depth-tested as they are. */
  readonly surface: PIXI.Mesh<PIXI.Shader>;
  private readonly prevX: PIXI.Buffer;
  private readonly prevY: PIXI.Buffer;
  private readonly curX: PIXI.Buffer;
  private readonly curY: PIXI.Buffer;
  private readonly sprite: PIXI.Buffer;
  private readonly tintBuffer: PIXI.Buffer;
  private readonly poseBuffer: PIXI.Buffer;
  private readonly lookBuffer: PIXI.Buffer;
  private poseData = new Float32Array(2);
  /** Which way each instance's head looks (LOOK). */
  private lookData = new Uint8Array(1);
  /** The poses drawn (copies of the caller's: setPoses). */
  private poses = new PoseList();
  /**
   * Poses sent ahead of the drawn snapshot, applied as their tick is reached: the first
   * `posesAheadCount`, oldest first; the lists past them are spares to copy the next into.
   */
  private readonly posesAhead: PoseList[] = [];
  private posesAheadCount = 0;
  /** The pair's version last written to the buffers. */
  private written = -1;
  private extent: number;
  /** The entity drawn where the page puts it (`place`), not between its snapshots; -1 none. */
  private placedGid = -1;
  /** Which way each entity faces (the kind's, shared across chunks), or null without a rig's follow. */
  private readonly facings: Facings | null;
  /** The entity posed by gid (`poseEntity`), and its pose. */
  private posedGid = -1;
  private posedPose: PoseKind = POSE.Stand;
  private posedTurn = 0;
  private posedLook: LookKind = LOOK.Front;
  /** Entities held in a pose by gid (`holdPose`), any number at once. */
  private readonly held = new U32Index(8);
  private heldPose = new Uint8Array(8);
  private heldTurn = new Float64Array(8);
  private heldLook = new Uint8Array(8);
  /** A pose call changed what writePoses would write (written at the next interpolate/render/read, once per frame however many calls). */
  /** Applies presentation to the tick-aligned slot poses before entity overrides. */
  filterPoses?: (snapshot: Snapshot, data: Float32Array) => void;
  invalidatePoses() {
    this.posesDirty = true;
  }

  private posesDirty = false;
  /**
   * The drawn snapshot's first slot per gid looked up (`slotOf`), -1 for none: kept until the pair's
   * snapshot changes. Past INDEX_AFTER gids it holds every gid of the snapshot (`all`).
   */
  /**
   * slotOf's answers for the drawn snapshot: the first few gids asked (`gids`/`at`, `n` of them), then
   * the whole snapshot indexed (`found`, `all`). Arrays, not a map cleared each snapshot: a cleared map makes a new table.
   */
  private readonly slots = { snapshot: null as Snapshot | null, version: -1, gids: new Float64Array(INDEX_AFTER), at: new Int32Array(INDEX_AFTER), n: 0, found: new U32Index(128), foundAt: new Int32Array(128), all: false };
  private placedX = 0;
  private placedY = 0;
  /** The storey the placed entity stands on (`place`): raised by the scene's lift that many floors. */
  private placedStorey = 0;
  /** False: the placed entity is drawn by another layer (its copy here is hidden). */
  private placedShown = true;
  /** The placed entity's look in the last snapshot here that had it, and that snapshot's tick: drawn on for a few ticks after it leaves (a hand-off's gap). */
  private carrySprite = 0;
  private carryTint = 0;
  private carryTick = -Infinity;
  private placeX = new Int16Array(0);
  private placeY = new Int16Array(0);
  private placeSprite = new Uint16Array(0);
  private placeTint = new Uint8Array(0);
  /**
   * What the last `writePlaced` laid out: for that snapshot (and pair version), the placed gid, shown or
   * not, at slot `at` of `n` instances (-1: not drawn here). A `place` that changes none of it moves the
   * one slot (`patch`) instead of laying the whole snapshot out again.
   */
  private readonly laid: { snapshot: Snapshot | null; version: number; gid: number; shown: boolean; at: number; n: number } = { snapshot: null, version: -1, gid: -1, shown: false, at: -1, n: 0 };

  /** Lays `laid` (one object, rewritten). */
  private lay(snapshot: Snapshot, at: number, n: number) {
    const laid = this.laid;
    laid.snapshot = snapshot;
    laid.version = this.pair.version;
    laid.gid = this.placedGid;
    laid.shown = this.placedShown;
    laid.at = at;
    laid.n = n;
  }

  /** `pair.prevX`/`prevY`'s first `count`, as views kept while the arrays and count hold (an upload per snapshot made two). */
  private prevViews(count: number) {
    const pair = this.pair;
    if (this.prevXView.buffer !== pair.prevX.buffer || this.prevXView.length !== count) this.prevXView = pair.prevX.subarray(0, count);
    if (this.prevYView.buffer !== pair.prevY.buffer || this.prevYView.length !== count) this.prevYView = pair.prevY.subarray(0, count);
  }
  private prevXView = new Int16Array(0);
  private prevYView = new Int16Array(0);
  /** writePlaced's first `n` of the place arrays (prev, then cur, in placeX/placeY), kept while the arrays and n hold (as `prevViews`). */
  private placeViews(n: number) {
    if (this.placePrevX.buffer === this.placeX.buffer && this.placePrevX.length === n) return;
    this.placePrevX = this.placeX.subarray(0, n);
    this.placeCurX = this.placeX.subarray(n, n * 2);
    this.placePrevY = this.placeY.subarray(0, n);
    this.placeCurY = this.placeY.subarray(n, n * 2);
    this.placeSpriteView = this.placeSprite.subarray(0, n);
    this.placeTintView = this.placeTint.subarray(0, n);
  }
  private placePrevX = new Int16Array(0);
  private placeCurX = new Int16Array(0);
  private placePrevY = new Int16Array(0);
  private placeCurY = new Int16Array(0);
  private placeSpriteView = new Uint16Array(0);
  private placeTintView = new Uint8Array(0);
  /** Single instances changed in place, ever (`patch`): a shadow pass's print of these meshes counts them. */
  private patched = 0;
  /** Single instances changed in place since their buffer's last upload: uploaded alone before the next draw (`flushPatches`). */
  private readonly patchBuffers: PIXI.Buffer[] = [];
  private readonly patchAts: number[] = [];
  /** The style's sprite height (world units), for `setDetail`'s screen size. */
  readonly spriteHeight: number;
  /** Shown, and drawn with the edge and shadow passes (false: a few pixels tall, without them). */
  private shown = false;
  private detail = true;
  /** Left out of the view whatever it holds (ChunkScene `sparse`). */
  private hidden = false;

  constructor(kind: LayerKind, extent: number, expectedInterval: number, tickInterval = expectedInterval) {
    // Each layer has its own shader objects (one program, shared uniform group) for its own alpha.
    // The quad four times: a kneeler's pieces (see KNEEL_GLSL), drawn hair behind, legs, body, head;
    // all but the first only kneeling.
    const quad = [-0.5, -1, 0.5, -1, 0.5, 0, -0.5, 0];
    const corners = new PIXI.Buffer(new Float32Array([...quad, ...quad, ...quad, ...quad]), true);
    const pieces = new PIXI.Buffer(new Float32Array([0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]), true);
    const empty16 = () => new PIXI.Buffer(new Int16Array(1), false);
    const empty8 = () => new PIXI.Buffer(new Uint8Array(1), false);
    const prevX = empty16();
    const prevY = empty16();
    const curX = empty16();
    const curY = empty16();
    const sprite = new PIXI.Buffer(new Uint16Array(1), false);
    const tint = empty8();
    const pose = new PIXI.Buffer(new Float32Array(2), false);
    const look = empty8();
    const geometry = new PIXI.Geometry()
      .addAttribute("aCorner", corners, 2, false, GL_FLOAT as PIXI.TYPES)
      .addAttribute("aPiece", pieces, 1, false, GL_FLOAT as PIXI.TYPES)
      .addAttribute("aPrevX", prevX, 1, false, GL_SHORT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aPrevY", prevY, 1, false, GL_SHORT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aCurX", curX, 1, false, GL_SHORT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aCurY", curY, 1, false, GL_SHORT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aSprite", sprite, 1, false, GL_UNSIGNED_SHORT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aTint", tint, 1, false, GL_UNSIGNED_BYTE as PIXI.TYPES, 0, 0, true)
      .addAttribute("aPose", pose, 2, false, GL_FLOAT as PIXI.TYPES, 0, 0, true)
      .addAttribute("aLook", look, 1, false, GL_UNSIGNED_BYTE as PIXI.TYPES, 0, 0, true)
      .addIndex(new Uint16Array([12, 13, 14, 12, 14, 15, 4, 5, 6, 4, 6, 7, 0, 1, 2, 0, 2, 3, 8, 9, 10, 8, 10, 11]));
    geometry.instanceCount = 0;
    const state = PIXI.State.for2d();
    state.depthTest = true;
    state.depthMask = true;
    state.blend = false;
    super(geometry, kind.shader(false), state);
    this.facings = kind.facings;
    const edgeState = PIXI.State.for2d();
    edgeState.depthTest = true;
    edgeState.depthMask = false;
    edgeState.blend = true;
    this.edges = new PIXI.Mesh(geometry, kind.shader(true), edgeState);
    this.spriteHeight = kind.style.size[1];
    if (kind.shadowProgram) {
      const shared = kind.shadowShared;
      if (!shared) throw new Error("Chunk shadow program requires shared uniforms");
      const shadowState = PIXI.State.for2d();
      shadowState.depthTest = false;
      shadowState.depthMask = false;
      shadowState.blend = true;
      this.shadow = new PIXI.Mesh(geometry, new PIXI.Shader(kind.shadowProgram, { uAlpha: new Float32Array([1]), shared }), shadowState);
    } else {
      this.shadow = null;
    }
    if (kind.glowProgram) {
      const shared = kind.glowShared;
      if (!shared) throw new Error("Chunk glow program requires shared uniforms");
      const glowState = PIXI.State.for2d();
      glowState.depthTest = false;
      glowState.depthMask = false;
      glowState.blend = true;
      // Additive: halos read as light, and overlapping halos in a crowd brighten together.
      glowState.blendMode = PIXI.BLEND_MODES.ADD;
      this.glow = new PIXI.Mesh(geometry, new PIXI.Shader(kind.glowProgram, { uAlpha: new Float32Array([1]), uAtlas: kind.style.atlas, uRigAtlas: kind.style.rig?.atlas ?? kind.style.atlas, shared }), glowState);
    } else {
      this.glow = null;
    }
    if (kind.castProgram && kind.casting && kind.style.cast) {
      const castState = PIXI.State.for2d();
      castState.depthTest = false;
      castState.depthMask = false;
      castState.blend = false;
      const uniforms = { uAlpha: new Float32Array([1]), uAtlas: kind.style.atlas, uRigAtlas: kind.style.rig?.atlas ?? kind.style.atlas, uCasting: kind.casting, uCastLength: kind.style.cast.length ?? 1, uCastFeet: kind.style.cast.feet ?? 0, shared: kind.shared };
      this.cast = new PIXI.Mesh(geometry, new PIXI.Shader(kind.castProgram, uniforms), castState);
    } else {
      this.cast = null;
    }
    const surfaceState = PIXI.State.for2d();
    surfaceState.depthTest = true;
    surfaceState.depthMask = true;
    surfaceState.blend = false;
    this.surface = new PIXI.Mesh(geometry, kind.surfaceShader(), surfaceState);
    if (kind.heightsProgram && kind.style.heights) {
      const heightsState = PIXI.State.for2d();
      heightsState.depthTest = false;
      heightsState.depthMask = false;
      heightsState.blend = false;
      this.heights = new PIXI.Mesh(geometry, new PIXI.Shader(kind.heightsProgram, { uAlpha: new Float32Array([1]), uHeights: kind.style.heights, uLift: kind.style.heightsLift ?? 0, shared: kind.shared }), heightsState);
    } else {
      this.heights = null;
    }
    this.prevX = prevX;
    this.prevY = prevY;
    this.curX = curX;
    this.curY = curY;
    this.sprite = sprite;
    this.tintBuffer = tint;
    this.poseBuffer = pose;
    this.lookBuffer = look;
    this.extent = extent;
    this.pair = new SnapshotPair(expectedInterval, tickInterval);
    for (const mesh of this.companions()) {
      // Companions share a program but own their uniforms, and may retire through different parents.
      const shader = mesh.shader;
      mesh.once("destroyed", () => shader.destroy());
      mesh.eventMode = "none";
      mesh.visible = false;
      if (mesh === this) continue;
      (mesh as unknown as { extent: number }).extent = extent;
      (mesh as unknown as { _calculateBounds: () => void })._calculateBounds = this._calculateBounds.bind(mesh);
    }
    // Whichever pass draws first (a shadow pass draws ahead of the layer) uploads the moved slots first.
    const ready = kind.style.ready;
    // Asked as a layer of the style is made (its chunk listed ahead of the view), so a lazy atlas begins ahead.
    ready?.();
    for (const mesh of this.companions()) {
      const render = (mesh as unknown as { _render: (renderer: PIXI.Renderer) => void })._render.bind(mesh);
      (mesh as unknown as { _render: (renderer: PIXI.Renderer) => void })._render = (renderer) => {
        if (ready && !ready()) return;
        this.flushPatches(renderer);
        render(renderer);
      };
      sendsAhead(mesh, () => this.patched);
    }
  }

  /** This mesh and its edge and shadow passes (one array, built once: the passes are fixed at construction). */
  companions(): readonly PIXI.Mesh<PIXI.Shader>[] {
    if (this.meshes) return this.meshes;
    const meshes: PIXI.Mesh<PIXI.Shader>[] = [this, this.edges];
    if (this.shadow) meshes.push(this.shadow);
    if (this.glow) meshes.push(this.glow);
    if (this.cast) meshes.push(this.cast);
    if (this.heights) meshes.push(this.heights);
    meshes.push(this.surface);
    return (this.meshes = meshes);
  }
  private meshes: PIXI.Mesh<PIXI.Shader>[] | null = null;

  setPosition(x: number, y: number) {
    const meshes = this.companions();
    for (let i = 0; i < meshes.length; i++) meshes[i].position.set(x, y);
  }

  setVisible(visible: boolean) {
    this.shown = visible;
    const drawn = visible && !this.hidden;
    const meshes = this.companions();
    for (let i = 0; i < meshes.length; i++) meshes[i].visible = drawn;
    this.edges.visible = drawn && this.detail;
    if (this.shadow) this.shadow.visible = drawn && this.detail;
  }

  /** Left out of the view, however much it holds, until shown again (ChunkScene `sparse`). */
  setHidden(hidden: boolean) {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.setVisible(this.shown);
  }

  /**
   * Whether the soft rims and drop shadows draw: sprites a few pixels tall show neither, so far zooms
   * skip those two passes a chunk. Halos stay (their `minPixels` keeps them marking far sprites).
   */
  setDetail(full: boolean) {
    if (this.detail === full) return;
    this.detail = full;
    this.setVisible(this.shown);
  }

  /** Queues a snapshot for the pair's playout (the first, or a stale one, shows at once). */
  push(snapshot: Snapshot, now: number) {
    this.pair.push(snapshot, now);
    if (this.write()) this.setVisible(this.drawnCount > 0);
  }

  /** Whether the laid-out placement has a drawable sprite, including a copy masked for another layer. */
  get hasPlacedSprite() {
    const { at, snapshot } = this.laid;
    return at >= 0 && !!snapshot && (at >= snapshot.count || snapshot.tint[at] !== EMPTY_SLOT);
  }

  /** Entities in the drawn snapshot. */
  get count() {
    return this.pair.current?.count ?? 0;
  }

  /** Instances drawn: the snapshot's, and a placed entity carried past it (`place`). */
  get drawnCount() {
    return this.geometry.instanceCount;
  }

  /** Writes the pair's current snapshot to the buffers if it changed; true if it did. */
  private write() {
    if (this.pair.version === this.written) return false;
    this.written = this.pair.version;
    const snapshot = this.pair.current!;
    const lists = this.posesAhead;
    let ahead = 0;
    while (ahead < this.posesAheadCount && lists[ahead].tick <= snapshot.tick) ahead++;
    if (ahead) {
      // The last reached is drawn; the drawn list and the others reached become spares past the rest.
      const reached = lists[ahead - 1];
      lists[ahead - 1] = this.poses;
      this.poses = reached;
      for (let r = 0; r < ahead; r++) {
        const spent = lists[0];
        for (let i = 1; i < lists.length; i++) lists[i - 1] = lists[i];
        lists[lists.length - 1] = spent;
      }
      this.posesAheadCount -= ahead;
    }
    this.follow();
    this.writePlaced();
    this.writePoses();
    return true;
  }

  /** Turns every entity in the new snapshot the way it has walked (Facings), but the placed one: `place` turns it. */
  private follow() {
    const facings = this.facings;
    const snapshot = this.pair.current;
    if (!facings || !snapshot) return;
    const ox = this.position.x, oy = this.position.y, xy = facings.xy;
    for (let i = 0; i < snapshot.count; i++) {
      const gid = snapshot.gid[i];
      if (snapshot.tint[i] === EMPTY_SLOT || gid === this.placedGid) continue;
      xy[0] = ox + snapshot.x[i] / POSITION_SCALE;
      xy[1] = oy + snapshot.y[i] / POSITION_SCALE;
      facings.moveTo(gid);
    }
    facings.wrote();
  }

  /**
   * Poses some slots (lying turned by `turn` radians, clockwise on screen, from upright; sitting);
   * every other slot stands. Kept across snapshots until the next call, so a slot keeps its pose
   * while the snapshots that move it arrive between pose updates. Given the tick they were taken
   * on, they wait for the drawn snapshot to reach it, so a pose turns with the snapshot it goes with.
   * The entries are copied into the layer's own: the caller may reuse `poses` (and its entries) as
   * soon as this returns.
   */
  setPoses(poses: readonly PoseEntry[], tick?: number) {
    const drawn = this.pair.current?.tick;
    if (tick !== undefined && drawn !== undefined && tick > drawn) {
      const lists = this.posesAhead;
      while (this.posesAheadCount && lists[this.posesAheadCount - 1].tick >= tick) this.posesAheadCount--;
      if (lists.length === this.posesAheadCount) lists.push(new PoseList());
      const list = lists[this.posesAheadCount++];
      list.tick = tick;
      list.copy(poses);
      return;
    }
    this.posesAheadCount = 0;
    this.poses.copy(poses);
    this.writePoses();
  }

  /**
   * Poses entity `gid` (over any slot pose it has), its head looking `look`, until the next call, found
   * again by gid in each snapshot (and as the placed entity carried past them); a gid of -1 lets it go.
   * For what the page animates itself on one entity, frame by frame (a roll's turn): presentation only.
   */
  poseEntity(gid: number, pose: PoseKind = POSE.Stand, turn = 0, look: LookKind = LOOK.Front, drawn?: boolean) {
    if (gid < 0 && this.posedGid < 0) return;
    const was = this.posedGid;
    if (gid === was && pose === this.posedPose && turn === this.posedTurn && look === this.posedLook) return;
    this.posedGid = gid;
    this.posedPose = pose;
    this.posedTurn = turn;
    this.posedLook = look;
    if ((drawn ?? this.draws(gid)) || (was !== gid && this.draws(was))) this.posesDirty = true;
  }

  /**
   * Holds entity `gid` in a pose (over any slot pose it has) until `releasePose`, found again by gid
   * in each snapshot like `poseEntity`, for any number of entities at once (a crowd each swinging on
   * its own beat). Presentation only. `poseEntity`'s one entity wins where both name the same gid.
   */
  holdPose(gid: number, pose: PoseKind, turn = 0, look: LookKind = LOOK.Front, drawn?: boolean) {
    const held = this.held;
    const row = held.add(gid);
    if (!held.added && this.heldPose[row] === pose && this.heldTurn[row] === turn && this.heldLook[row] === look) return;
    if (row >= this.heldPose.length) {
      const size = this.heldPose.length * 2;
      const p = new Uint8Array(size), t = new Float64Array(size), l = new Uint8Array(size);
      p.set(this.heldPose), t.set(this.heldTurn), l.set(this.heldLook);
      this.heldPose = p, this.heldTurn = t, this.heldLook = l;
    }
    this.heldPose[row] = pose;
    this.heldTurn[row] = turn;
    this.heldLook[row] = look;
    if (drawn ?? this.draws(gid)) this.posesDirty = true;
  }

  /**
   * Entity `gid`'s look was set from outside (`Facings.face`): its slot's look is written again before
   * the next draw. `drawn`, on these pose calls, is the scene saying whether this layer draws it (`ChunkScene.owners`).
   */
  faced(gid: number, drawn?: boolean) {
    if (drawn ?? this.draws(gid)) this.posesDirty = true;
  }

  /** Lets an entity `holdPose` held go. */
  releasePose(gid: number, drawn?: boolean) {
    const held = this.held;
    const row = held.get(gid);
    if (row < 0) return;
    // The last row moves into this one; the rest stay where they are.
    const last = held.count - 1;
    if (row !== last) {
      held.keys[row] = held.keys[last];
      this.heldPose[row] = this.heldPose[last];
      this.heldTurn[row] = this.heldTurn[last];
      this.heldLook[row] = this.heldLook[last];
    }
    held.reindex(last);
    if (drawn ?? this.draws(gid)) this.posesDirty = true;
  }

  /**
   * The drawn snapshot's first slot at or after `from` holding entity `gid` (whatever its tint), or -1.
   * From the start it is remembered until the snapshot changes, so asking every frame costs a lookup.
   */
  slotOf(gid: number, from = 0): number {
    const snapshot = this.pair.current;
    if (!snapshot || gid < 0) return -1;
    if (from > 0) return slotFrom(snapshot, gid, from);
    const slots = this.slots;
    if (slots.snapshot !== snapshot || slots.version !== this.pair.version) {
      slots.snapshot = snapshot;
      slots.version = this.pair.version;
      slots.n = 0;
      if (slots.all) slots.found.clear();
      slots.all = false;
    }
    if (slots.all) return this.foundSlot(gid);
    for (let k = 0; k < slots.n; k++) if (slots.gids[k] === gid) return slots.at[k];
    if (slots.n < INDEX_AFTER) {
      const slot = slotFrom(snapshot, gid, 0);
      slots.gids[slots.n] = gid;
      slots.at[slots.n++] = slot;
      return slot;
    }
    // Many asked of this snapshot: index it whole, the first slot of each gid winning.
    // The first slot of each gid wins: later slots of a gid already indexed are skipped.
    const found = slots.found;
    if (slots.foundAt.length < snapshot.count) slots.foundAt = new Int32Array(snapshot.count * 2);
    for (let i = 0; i < snapshot.count; i++) {
      const row = found.add(snapshot.gid[i]);
      if (found.added) slots.foundAt[row] = i;
    }
    slots.all = true;
    return this.foundSlot(gid);
  }

  private foundSlot(gid: number) {
    const row = this.slots.found.get(gid);
    return row < 0 ? -1 : this.slots.foundAt[row];
  }

  /** Whether this layer draws entity `gid`: in its snapshot, or the placed entity carried past it. */
  private draws(gid: number) {
    const snapshot = this.pair.current;
    if (!snapshot || gid < 0) return false;
    return this.slotOf(gid) >= 0 || this.carries(gid);
  }

  /** Whether entity `gid` is the placed one, drawn here past the snapshot that no longer has it (a hand-off's gap). */
  carries(gid: number) {
    return gid >= 0 && gid === this.placedGid && !!this.pair.current && this.geometry.instanceCount > this.pair.current.count;
  }

  /** Which way each instance faces (LOOK): as its head looks when posed, else the way it last walked. */
  get lookArray(): Uint8Array {
    this.flushPoses();
    const count = this.geometry.instanceCount;
    if (this.lookView.buffer !== this.lookData.buffer || this.lookView.length !== count) this.lookView = this.lookData.subarray(0, count);
    return this.lookView;
  }

  /** The pose data per instance (mode, turn): a kept view, read it before the layer changes. */
  get poseArray(): Float32Array {
    this.flushPoses();
    const count = this.geometry.instanceCount;
    if (this.poseView.buffer !== this.poseData.buffer || this.poseView.length !== count * 2) this.poseView = this.poseData.subarray(0, count * 2);
    return this.poseView;
  }

  private flushPoses() {
    if (this.posesDirty) this.writePoses();
  }

  override render(renderer: PIXI.Renderer) {
    this.flushPoses();
    super.render(renderer);
  }

  private writePoses() {
    this.posesDirty = false;
    const count = Math.max(1, this.geometry.instanceCount);
    if (this.poseData.length < count * 2) this.poseData = new Float32Array(count * 2);
    else this.poseData.fill(0);
    if (this.lookData.length < count) this.lookData = new Uint8Array(count);
    else this.lookData.fill(0);
    // Standing, each faces the way it last walked; a pose below says otherwise.
    const current = this.pair.current;
    if (this.facings && current) {
      const n = Math.min(count, current.count);
      for (let i = 0; i < n; i++) this.lookData[i] = this.facings.look(current.gid[i]);
      if (this.placedGid >= 0 && count > current.count) this.lookData[current.count] = this.facings.look(this.placedGid);
    }
    const poses = this.poses;
    for (let i = 0; i < poses.n; i++) {
      const p = poses.entries[i];
      if (p.slot >= count) continue;
      this.poseData[p.slot * 2] = p.pose;
      this.poseData[p.slot * 2 + 1] = p.turn;
      if (p.look !== undefined) this.lookData[p.slot] = p.look;
      else if (p.pose === POSE.Hunch || p.pose === POSE.Raised) {
        // A previous entry for this slot may already have overwritten its walked facing.
        const gid = current && p.slot < current.count ? current.gid[p.slot] : this.placedGid;
        this.lookData[p.slot] = gid >= 0 ? this.facings?.look(gid) ?? LOOK.Front : LOOK.Front;
      } else this.lookData[p.slot] = LOOK.Front;
    }
    const snapshot = this.pair.current;
    if (snapshot) this.filterPoses?.(snapshot, this.poseData);
    // The placed entity is drawn where the page puts it, on the storey the page says (`place`): not
    // raised nor hidden by its slot's pose (a pose by gid, below, still can). Raised by its storey, its
    // depth stays its ground's, as every raised person's (footOf, groundOf).
    if (this.placedGid >= 0 && snapshot) {
      let slot = this.slotOf(this.placedGid);
      if (slot < 0 && this.geometry.instanceCount > snapshot.count) slot = snapshot.count;
      if (slot >= 0 && slot < count) {
        const kind = this.poseData[slot * 2];
        if (this.placedStorey > 0) {
          this.poseData[slot * 2] = POSE.Raised;
          this.poseData[slot * 2 + 1] = this.placedStorey;
        } else if (kind === POSE.Raised || kind === POSE.RaisedLie || kind === POSE.RaisedSit || kind === POSE.Hidden) this.poseData[slot * 2] = this.poseData[slot * 2 + 1] = 0;
      }
    }
    if (this.held.count && snapshot) {
      const held = this.held;
      for (let row = 0; row < held.count; row++) {
        const slot = this.slotOf(held.keys[row]);
        if (slot < 0 || slot >= count) continue;
        this.poseData[slot * 2] = this.heldPose[row];
        this.poseData[slot * 2 + 1] = this.heldTurn[row];
        this.lookData[slot] = this.heldLook[row];
      }
    }
    if (this.posedGid >= 0 && snapshot) {
      let slot = this.slotOf(this.posedGid);
      if (slot < 0 && this.posedGid === this.placedGid && this.geometry.instanceCount > snapshot.count) slot = snapshot.count;
      if (slot >= 0 && slot < count) {
        this.poseData[slot * 2] = this.posedPose;
        this.poseData[slot * 2 + 1] = this.posedTurn;
        this.lookData[slot] = this.posedLook;
      }
    }
    // Held or posed by gid a floor up, the placed entity stays on its floor: one pose per slot, so a
    // tilt, a roll or a kneel there gives way to the raise (hidden still hides it).
    if (this.placedStorey > 0 && this.placedGid >= 0 && snapshot) {
      let slot = this.slotOf(this.placedGid);
      if (slot < 0 && this.geometry.instanceCount > snapshot.count) slot = snapshot.count;
      if (slot >= 0 && slot < count && this.poseData[slot * 2] !== POSE.Hidden) {
        this.poseData[slot * 2] = POSE.Raised;
        this.poseData[slot * 2 + 1] = this.placedStorey;
      }
    }
    if (this.poseView.buffer !== this.poseData.buffer || this.poseView.length !== count * 2) this.poseView = this.poseData.subarray(0, count * 2);
    if (this.lookView.buffer !== this.lookData.buffer || this.lookView.length !== count) this.lookView = this.lookData.subarray(0, count);
    this.poseBuffer.update(this.poseView);
    this.lookBuffer.update(this.lookView);
  }
  /** What writePoses uploads: the pose and look data's first `count`, kept while the arrays and count hold (as `prevViews`). */
  private poseView = new Float32Array(0);
  private lookView = new Uint8Array(0);

  /**
   * Draws entity `gid` at chunk-local (x, y) (world units from the chunk's corner) instead of
   * between its snapshots, until the next call; a gid of -1 lets it go. For what the page knows
   * ahead of the stream (the entity it steers, moved on its keys every frame): presentation only,
   * the snapshots themselves are untouched. Kept across snapshots, found again by gid in each; gone
   * from one (handed to the next chunk, not there yet) it is drawn on as last seen for CARRY_TICKS.
   * `shown` false hides it here instead (another layer draws it: `ChunkScene.place`).
   * `storey` above 0 stands it that many floors up (POSE.Raised by the scene's `setStorey` lift): drawn
   * lifted, its depth its ground's, as a raised person's.
   */
  place(gid: number, x = 0, y = 0, shown = true, storey = 0) {
    if (gid < 0 && this.placedGid < 0) return;
    if (gid !== this.placedGid) this.carryTick = -Infinity;
    if (storey !== this.placedStorey) {
      this.placedStorey = storey;
      this.posesDirty = true;
    }
    const px = Math.round(x * POSITION_SCALE), py = Math.round(y * POSITION_SCALE);
    const moved = px !== this.placedX || py !== this.placedY;
    this.placedGid = gid;
    this.placedShown = shown;
    this.placedX = px;
    this.placedY = py;
    // Steered between snapshots: it turns the way the page walks it.
    let turned = false;
    if (gid >= 0 && shown && this.facings) {
      const was = this.facings.look(gid);
      turned = this.facings.move(gid, this.position.x + x, this.position.y + y) !== was;
    }
    const snapshot = this.pair.current;
    if (!snapshot) return;
    const laid = this.laid;
    if (laid.snapshot === snapshot && laid.version === this.pair.version && laid.gid === gid && laid.shown === shown) {
      // The same layout: only its slot moves (drawn here and shown), and only its look can have turned.
      if (moved && laid.at >= 0 && shown) this.movePlaced(laid.at, laid.n);
      if (turned) this.posesDirty = true;
      return;
    }
    this.writePlaced();
    this.writePoses();
  }

  /** The placed entity's slot `at` (of `n` laid out) to its placed spot, in the laid-out arrays, the rest untouched. */
  private movePlaced(at: number, n: number) {
    const x = Math.max(-32768, Math.min(32767, this.placedX));
    const y = Math.max(-32768, Math.min(32767, this.placedY));
    this.placeX[at] = this.placeX[n + at] = x;
    this.placeY[at] = this.placeY[n + at] = y;
    this.patch(this.prevX, at);
    this.patch(this.curX, at);
    this.patch(this.prevY, at);
    this.patch(this.curY, at);
  }

  /**
   * Instance `at` of `buffer` changed in its data in place. Not uploaded yet, or a whole upload already
   * pending, that upload carries it; uploaded, it goes up alone before the next draw (`flushPatches`).
   */
  private patch(buffer: PIXI.Buffer, at: number) {
    this.patched++;
    // Its uploads, by context (a for-in: Object.values made an array a patch).
    const uploads = buffer._glBuffers;
    let contexts = 0;
    for (const uid in uploads) {
      if (uploads[uid].updateID !== buffer._updateID) return;
      contexts++;
    }
    if (!contexts) return;
    if (contexts > 1) {
      buffer.update();
      return;
    }
    const buffers = this.patchBuffers, ats = this.patchAts, last = buffers.length - 1;
    if (last >= 0 && buffers[last] === buffer && ats[last] === at) return;
    buffers.push(buffer);
    ats.push(at);
  }

  /** Uploads the single instances `patch` queued (one sub-upload each), before a draw of this layer's geometry. */
  flushPatches(renderer: Pick<PIXI.Renderer, "gl" | "CONTEXT_UID">) {
    const buffers = this.patchBuffers, ats = this.patchAts;
    if (!buffers.length) return;
    const gl = renderer.gl;
    // WebGL2 sends one element of the data itself; WebGL1 only a view of it.
    const two = typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext;
    for (let i = 0; i < buffers.length; i++) {
      const buffer = buffers[i], at = ats[i];
      const uploaded = buffer._glBuffers[renderer.CONTEXT_UID];
      const data = buffer.data as Int16Array;
      // Re-uploaded whole since (or about to be), or laid out again shorter: nothing of its own to send.
      if (!uploaded || uploaded.updateID !== buffer._updateID || at >= data.length) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, uploaded.buffer);
      if (two) (gl as WebGL2RenderingContext).bufferSubData(gl.ARRAY_BUFFER, at * data.BYTES_PER_ELEMENT, data, at, 1);
      else gl.bufferSubData(gl.ARRAY_BUFFER, at * data.BYTES_PER_ELEMENT, data.subarray(at, at + 1));
    }
    empty(buffers);
    empty(ats);
  }

  private companionGid = -1;
  private companionDX = 0;
  private companionDY = 0;

  /** Shift a second visible entity relative to its streamed position, e.g. two sleepers
   * sharing one bed. A gid of -1 restores its streamed position. */
  offsetCompanion(gid: number, dx = 0, dy = 0) {
    const x = Math.round(dx * POSITION_SCALE), y = Math.round(dy * POSITION_SCALE);
    if (gid === this.companionGid && x === this.companionDX && y === this.companionDY) return;
    this.companionGid = gid;
    this.companionDX = x;
    this.companionDY = y;
    if (this.pair.current) this.writePlaced();
  }

  /** The current snapshot's instances, the placed entity's slot (or its carried one past them) at its placed spot. */
  private writePlaced() {
    const snapshot = this.pair.current!;
    const count = snapshot.count;
    const slot = this.slotOf(this.placedGid);
    if (slot >= 0 && snapshot.tint[slot] !== EMPTY_SLOT) {
      this.carrySprite = snapshot.sprite[slot];
      this.carryTint = snapshot.tint[slot];
      this.carryTick = snapshot.tick;
    }
    const carried = slot < 0 && this.placedGid >= 0 && this.placedShown && snapshot.tick - this.carryTick <= CARRY_TICKS;
    const companion = this.companionGid >= 0 ? this.slotOf(this.companionGid) : -1;
    if (slot < 0 && !carried && companion < 0) {
      this.prevViews(count);
      this.prevX.update(this.prevXView);
      this.prevY.update(this.prevYView);
      this.curX.update(snapshot.x);
      this.curY.update(snapshot.y);
      this.sprite.update(snapshot.sprite);
      this.tintBuffer.update(snapshot.tint);
      this.geometry.instanceCount = count;
      this.lay(snapshot, -1, count);
      return;
    }
    const n = count + (carried ? 1 : 0);
    if (this.placeX.length < n * 2) {
      this.placeX = new Int16Array(n * 3);
      this.placeY = new Int16Array(n * 3);
      this.placeSprite = new Uint16Array(n * 2);
      this.placeTint = new Uint8Array(n * 2);
    }
    const x = Math.max(-32768, Math.min(32767, this.placedX));
    const y = Math.max(-32768, Math.min(32767, this.placedY));
    this.placeViews(n);
    const prevX = this.placePrevX, curX = this.placeCurX, prevY = this.placePrevY, curY = this.placeCurY;
    const sprite = this.placeSpriteView, tint = this.placeTintView;
    // Copied by hand: the snapshot's arrays can be longer than its count, and a subarray of each is an object a write.
    const pair = this.pair, px = pair.prevX, py = pair.prevY, sx = snapshot.x, sy = snapshot.y, ss = snapshot.sprite, st = snapshot.tint;
    for (let i = 0; i < count; i++) {
      prevX[i] = px[i];
      prevY[i] = py[i];
      curX[i] = sx[i];
      curY[i] = sy[i];
      sprite[i] = ss[i];
      tint[i] = st[i];
    }
    if (companion >= 0) {
      prevX[companion] += this.companionDX;
      curX[companion] += this.companionDX;
      prevY[companion] += this.companionDY;
      curY[companion] += this.companionDY;
    }
    const at = carried ? count : slot;
    if (carried) {
      sprite[at] = this.carrySprite;
      tint[at] = this.carryTint;
    }
    if (at >= 0 && this.placedShown) {
      prevX[at] = curX[at] = x;
      prevY[at] = curY[at] = y;
    } else if (at >= 0) tint[at] = EMPTY_SLOT;
    this.prevX.update(prevX);
    this.prevY.update(prevY);
    this.curX.update(curX);
    this.curY.update(curY);
    this.sprite.update(sprite);
    this.tintBuffer.update(tint);
    this.geometry.instanceCount = n;
    this.lay(snapshot, at, n);
  }

  /** Plays the snapshots out to `now` and sets the interpolation point between the drawn two. */
  interpolate(now: number) {
    this.pair.advance(now);
    this.write();
    this.flushPoses();
    const pair = this.pair;
    pair.alphaAt(now);
    // Off the clock array, not the alphaNow getter: a fraction returned from a call is a new heap number.
    const clock = pair.clock;
    const meshes = this.companions();
    // A one-element uniform array uses uniform1fv, keeping its float32 value out of boxed scalar fields.
    for (let i = 0; i < meshes.length; i++) {
      const uniforms = meshes[i].shader.uniforms;
      (uniforms.uAlpha as Float32Array)[0] = clock[PAIR_ALPHA];
    }
  }

  // The chunk square plus its overlap margin, instead of the single template quad.
  _calculateBounds() {
    const extent = (this as unknown as { extent?: number }).extent ?? 0;
    this._bounds.addFrame(this.transform, -extent * 0.1, -extent * 0.1, extent * 1.1, extent * 1.1);
  }

  containsPoint() {
    return false;
  }

  destroy() {
    this.edges.destroy();
    this.shadow?.destroy();
    this.glow?.destroy();
    this.cast?.destroy();
    this.heights?.destroy();
    this.surface.destroy();
    super.destroy();
  }
}

export type ChunkSceneOptions = {
  chunkSize: number;
  style: ChunkLayerStyle;
  /**
   * Static per-chunk sprites (trees, lamps…) depth-sorted with the entities; see `setProps`. Several
   * styles give several prop sets (e.g. small props, then wide ones such as vehicles or stalls,
   * each with its own atlas and cell size); they all share the depth buffer.
   */
  props?: ChunkLayerStyle | readonly ChunkLayerStyle[];
  /** Expected milliseconds between snapshots, used until real arrivals are measured. */
  snapshotInterval?: number;
  /** Milliseconds per sim tick, the rate snapshots are played out at (default `snapshotInterval`). */
  tickInterval?: number;
  /**
   * Depth-sorted roofs: static instances' over parts draw before the sprites, each hiding the
   * sprites behind its near edge by depth (see statics.ts), so people in front of a building draw
   * over its roof and people inside stay under it. Drop shadows and glows are depth-tested too.
   */
  roofDepth?: boolean;
  /**
   * Half the widest sprite's width (world units), for `roofDepth`: a sprite draws at its feet's one
   * depth, so a building's near edge holds back that far either side of them, and someone at the foot
   * of a wall turned down the screen isn't cut through where the wall's edge passes the depth of their feet.
   */
  roofReach?: number;
  /**
   * When static instances build their parts: "listed" (default) as soon as a chunk lists them,
   * "seen" the first time one is in view, so a streamed-in ring of chunks costs nothing until the
   * camera reaches it.
   */
  buildStatics?: "listed" | "seen";
  /**
   * Built static instances kept (detached) after no chunk lists them, up to this many, oldest destroyed
   * first: a zoom out and back in finds them built (StaticSet.keepReleased). Default 0: destroyed at once.
   */
  keepStatics?: number;
  /** With `buildStatics: "seen"`, milliseconds an update may spend building them (nearest first); default unbounded. */
  staticBudget?: number;
  /** With `staticBudget`, milliseconds an update always gets for them, whatever the frame's shared budget has left. */
  staticFloor?: number;
  /** Zoomed far out, each chunk's static instances drawn as one picture (far.ts); `update` then needs its `far` argument. */
  farBake?: FarBakeOptions;
  /** How dark the sun's shadows from static instances (`StaticParts.heights`) lie, 0–1 at full light (default 0.2); scaled by `setLight`'s sun. */
  castShadow?: number;
  /** Composite sunlight onto the ground and roads before drawing buildings. */
  groundShadowsOnly?: boolean;
  /** Zoom (screen px per world px) the sun's shadows fade out between, gone below the first (ShadowPass `fade`); default at every zoom. */
  castFade?: [number, number];
  /**
   * Zoomed out under `below`, only what reads that far is drawn: no sprites (`style`), none of the
   * prop sets in `propSets`, and no static instance marked `detail`, which is neither built nor put
   * in a far picture there. `update` needs its `far` argument for the zoom.
   */
  sparse?: { below: number; propSets?: readonly number[] };
};

const NO_SETS: readonly number[] = [];

export type ChunkView = {
  cx: number;
  cy: number;
  ground: PIXI.Container;
  /** Over the ground, under every sprite; see `setDecals`. */
  decals: PIXI.Container | null;
  /** The chunk's far picture under its ground and over its decals; see `setFar`. */
  farUnder: PIXI.Container | null;
  farOver: PIXI.Container | null;
  layer: ChunkLayer | null;
  /** Prop set 0 (the same layer as `propSets[0]`). */
  props: ChunkLayer | null;
  /** One layer per prop style, by set index. */
  propSets: (ChunkLayer | null)[];
};

/**
 * Owns the per-chunk display objects. Add `root` to the game's viewport; feed snapshots with
 * `push` and call `update` once per frame before the viewport renders.
 */
export class ChunkScene {
  readonly root = new PIXI.Container();
  /** The screen's light (window-light.ts), drawn first so the ground and decals can sample it. */
  readonly lightPass = new LightPass();
  readonly groundRoot = new PIXI.Container();
  /** Per-chunk far pictures' grounds, under every chunk's ground; see `setFar`. */
  readonly farUnderRoot = new PIXI.Container();
  /** Per-chunk decals (road meshes…), over every chunk's ground. */
  readonly decalRoot = new PIXI.Container();
  /** Per-chunk far pictures' tops, over the decals and under the static instances; see `setFar`. */
  readonly farOverRoot = new PIXI.Container();
  /** The sun's shadows, one deferred pass over everything the scene draws, last (shadow-pass.ts). */
  readonly castRoot: ShadowPass;
  /** Static instances' lower parts (floors, walls), under every sprite and its shadow. */
  readonly staticRoot = new PIXI.Container();
  readonly shadowRoot = new PIXI.Container();
  readonly entityRoot = new PIXI.Container();
  readonly edgeRoot = new PIXI.Container();
  /** Static instances' upper parts (roofs), over every sprite. */
  readonly overRoot = new PIXI.Container();
  /** Static instances placed at any position and angle; see `setStatics`. */
  readonly statics: StaticSet;
  /** Their far-off chunks' pictures, with `farBake` (else null), where the static instances stack. */
  readonly far: FarBake | null;
  readonly views = new Map<number, ChunkView>();
  /** `views`' values in its order, kept in step with it, so per-frame walkers need no iterator. */
  readonly viewList: ChunkView[] = [];
  /** `views` by row, then column (small whole-number keys: a chunk key boxes a number per lookup), for `viewAt`. */
  private readonly viewRows = new Map<number, Map<number, ChunkView>>();
  /** The chunk's view, if it has one (`views.get(chunkKey(cx, cy))`, without the key). */
  private viewAt(cx: number, cy: number) {
    return this.viewRows.get(cy)?.get(cx);
  }
  /** The chunk's view (`views.get(chunkKey(cx, cy))`, without boxing the key), if it has one. */
  viewOf(cx: number, cy: number) {
    return this.viewAt(cx, cy);
  }
  /** Whether the chunk has a view (`views.has(chunkKey(cx, cy))`, without boxing the key). */
  hasView(cx: number, cy: number) {
    return this.viewRows.get(cy)?.has(cx) ?? false;
  }
  /**
   * The chunk corner nearest the view's middle (world units), kept by `update`: what `anchor` draws about.
   * A world far from 0,0 (a frame window hundreds of millions of units out) is drawn exactly only relative
   * to a point near the camera, since the GPU's floats snap anything that far out to tens of units.
   */
  readonly origin = { x: 0, y: 0 };
  /** What `place` draws, and the chunk whose layer draws it (-1 none). */
  private placedGid = -1;
  /** The chunk `place` draws the placed entity in (none: `placedHas` false). */
  private placedHas = false;
  private placedCx = 0;
  private placedCy = 0;
  private readonly placedWorld = new Float64Array(3);
  /** Each view's place in `views`' order (made later, later), so owners come back in view order. */
  private readonly viewSeq = new Map<number, number>();
  private viewsMade = 0;
  /**
   * The chunks last found drawing each gid asked after (`owners`): looked for again there and in their
   * neighbours (a hand-off goes next door), the whole scene only when none has it. Gids not asked
   * after for a while are forgotten.
   */
  /** By gid (typed rows: a Map keyed by a large gid boxed it each ask): where it was found (`trackedAt[row]`, the first `trackedN[row]`) and when last asked. */
  private readonly tracked = new U32Index(64);
  private readonly trackedAt: { cx: number; cy: number }[][] = [];
  private trackedN = new Int32Array(64);
  private trackedAsked = new Float64Array(64);
  private asks = 0;
  private readonly entities: LayerKind;
  private readonly propKinds: (LayerKind | null)[];
  private propLight: [number, number, number] = [1, 1, 1];
  private propShadow = 1;
  private readonly fixedPropCount: number;
  private readonly options: ChunkSceneOptions;

  constructor(options: ChunkSceneOptions) {
    this.options = options;
    this.castRoot = new ShadowPass(!!options.roofDepth, !!options.groundShadowsOnly);
    this.statics = new StaticSet(this.staticRoot, this.overRoot, !!options.roofDepth, options.buildStatics === "seen", options.staticBudget, options.staticFloor, this.castRoot, options.roofReach ?? 0);
    this.statics.keepReleased = options.keepStatics ?? 0;
    this.castRoot.darkness = options.castShadow ?? 0.2;
    if (options.castFade) this.castRoot.fade = options.castFade;
    this.entities = new LayerKind(options.style);
    const props = options.props ? (Array.isArray(options.props) ? options.props : [options.props]) : [];
    this.propKinds = props.map((style: ChunkLayerStyle) => new LayerKind(style));
    this.fixedPropCount = this.propKinds.length;
    this.far = options.farBake ? new FarBake(options.chunkSize, options.farBake) : null;
    this.statics.far = this.far;
    if (this.far) this.far.unbuilt = this.statics.pending;
    const far = this.far ? [this.far.root] : [];
    const under = [this.lightPass, this.farUnderRoot, this.groundRoot, this.decalRoot, this.farOverRoot, this.staticRoot];
    // The pictures over every static part (an instance shown as it is under one is drawn there by it too), under the people;
    // the sun's shadows over all of it.
    if (options.roofDepth) this.root.addChild(...under, this.overRoot, this.statics.occluders, this.statics.aboveRoot, ...far, this.shadowRoot, this.entityRoot, this.edgeRoot, this.statics.seeThrough, this.castRoot);
    else this.root.addChild(...under, ...far, this.shadowRoot, this.entityRoot, this.edgeRoot, this.overRoot, this.statics.aboveRoot, this.castRoot);
    if (options.groundShadowsOnly) {
      this.root.setChildIndex(this.castRoot, this.root.getChildIndex(this.farOverRoot));
      this.root.setChildIndex(this.shadowRoot, this.root.getChildIndex(this.farOverRoot));
    }
    // Named for render diagnostics (PixiViewport's subtree report prefers pixi labels): the panel's
    // package-prebundle mangles class names, so unlabeled layers show up as `_Container2#0` etc.
    // yage's pixi typings predate display-object labels, so set them structurally.
    const nameLayer = (layer: PIXI.Container, label: string) => ((layer as unknown as { label?: string }).label = label);
    nameLayer(this.lightPass, "light");
    nameLayer(this.farUnderRoot, "far-under");
    nameLayer(this.groundRoot, "ground");
    nameLayer(this.decalRoot, "decals");
    nameLayer(this.farOverRoot, "far-over");
    nameLayer(this.staticRoot, "statics");
    nameLayer(this.overRoot, "roofs");
    nameLayer(this.shadowRoot, "shadows");
    nameLayer(this.entityRoot, "entities");
    nameLayer(this.edgeRoot, "edges");
    nameLayer(this.castRoot, "cast");
    if (this.far) nameLayer(this.far.root, "far-bake");
    nameLayer(this.statics.occluders, "occluders");
    nameLayer(this.statics.aboveRoot, "above");
    nameLayer(this.statics.seeThrough, "see-through");
  }

  setPalette(palette: number[]) {
    this.entities.shared.uniforms.uPalette = paletteArray(palette);
    this.entities.shared.update();
  }

  /** How lit the night-lit windows (statics.ts nightLit) are now, 0 … 1: the far pictures show theirs at it. */
  setGlow(level: number) {
    this.statics.far?.setGlow(level);
  }

  private storeyX = 0;
  private storeyY = 0;
  /** One storey's lift (world units, `setStorey`): what is drawn with a Raised sprite (a held gun, a mask) goes up by it times the pose's storey, its depth staying its ground's. */
  get storeyLiftX() {
    return this.storeyX;
  }
  get storeyLiftY() {
    return this.storeyY;
  }
  /** The lift (world units) a storey up draws a Raised sprite by (POSE.Raised), for every kind. */
  setStorey(x: number, y: number) {
    this.storeyX = x;
    this.storeyY = y;
    this.entities.setStorey(x, y);
    const kinds = this.propKinds;
    for (let i = 0; i < kinds.length; i++) kinds[i]?.setStorey(x, y);
  }

  /**
   * Multiplies every sprite by `light` (RGB 0–1) and scales drop shadows by `shadow`, and the sun's
   * shadows from static instances and upright sprites by `sun` (the same unless given: at night
   * there is no sun to cast them, though a sprite still darkens the ground under it).
   */
  setLight(light: [number, number, number], shadow = 1, sun = shadow) {
    // Copied: the caller may refill `light` next frame.
    const kept = this.propLight;
    kept[0] = light[0];
    kept[1] = light[1];
    kept[2] = light[2];
    this.propShadow = shadow;
    this.entities.setLight(light, shadow);
    const darkness = (this.options.castShadow ?? 0.2) * sun;
    if (this.castRoot.darkness !== darkness) this.castRoot.darkness = darkness;
    const kinds = this.propKinds;
    for (let i = 0; i < kinds.length; i++) kinds[i]?.setLight(light, shadow);
    let rgb = 0;
    for (let i = 0; i < 3; i++) rgb = (rgb << 8) | Math.round(Math.max(0, Math.min(1, light[i])) * 255);
    if (rgb !== this.lightTint) {
      this.lightTint = rgb;
      for (const view of this.views.values()) for (const tree of [view.decals, view.farUnder, view.farOver]) if (tree) tintTree(tree, rgb);
    }
    this.statics.setTint(rgb);
  }

  private lightTint = 0xffffff;

  /**
   * Sets a chunk's decals: display objects in chunk-local units drawn over all ground and under
   * every sprite, tinted by `setLight` (sprites, graphics and mesh-material meshes; custom shaders
   * light themselves). The scene owns them from here; null clears them.
   */
  setDecals(cx: number, cy: number, objects: readonly PIXI.DisplayObject[] | null) {
    const view = this.view(cx, cy);
    view.decals?.destroy({ children: true });
    view.decals = null;
    if (!objects?.length) return;
    const decals = new PIXI.Container();
    decals.position.set(cx * this.options.chunkSize, cy * this.options.chunkSize);
    decals.addChild(...objects);
    tintTree(decals, this.lightTint);
    this.decalRoot.addChild(decals);
    view.decals = decals;
  }

  /**
   * Sets a chunk's far picture, a stand-in for what it shows from far off before its own parts are
   * made: `under` draws beneath every chunk's ground (so the ground covers it once painted), `over`
   * over the decals and under the static instances (so they cover it once built). Chunk-local
   * units, tinted by `setLight` like decals. The scene owns them from here; null clears either,
   * undefined leaves it as it is.
   */
  setFar(cx: number, cy: number, under: PIXI.DisplayObject | null | undefined, over?: PIXI.DisplayObject | null) {
    const view = this.view(cx, cy);
    if (under !== undefined) view.farUnder = this.wrapFar(view.farUnder, under, this.farUnderRoot, cx, cy);
    if (over !== undefined) view.farOver = this.wrapFar(view.farOver, over, this.farOverRoot, cx, cy);
  }

  private wrapFar(old: PIXI.Container | null, object: PIXI.DisplayObject | null, root: PIXI.Container, cx: number, cy: number) {
    old?.destroy({ children: true });
    if (!object) return null;
    const holder = new PIXI.Container();
    holder.position.set(cx * this.options.chunkSize, cy * this.options.chunkSize);
    holder.addChild(object);
    tintTree(holder, this.lightTint);
    root.addChild(holder);
    return holder;
  }

  /**
   * Lists the static instances (world units, any angle) that touch a chunk. Every chunk an
   * instance overlaps may list it under the same id: it is built once and kept until no loaded
   * chunk lists it. Null or empty clears this chunk's listings.
   */
  setStatics(cx: number, cy: number, specs: readonly StaticSpec[] | null) {
    // Clearing never makes a view: teardown clears every chunk ever listed, most long gone.
    if (specs) this.view(cx, cy);
    this.statics.list(chunkKey(cx, cy), specs ?? []);
  }

  /** The chunk's view, created on first use and positioned at the chunk's origin. */
  view(cx: number, cy: number): ChunkView {
    let view = this.viewAt(cx, cy);
    if (!view) {
      const key = chunkKey(cx, cy);
      const ground = new PIXI.Container();
      ground.position.set(cx * this.options.chunkSize, cy * this.options.chunkSize);
      this.groundRoot.addChild(ground);
      view = { cx, cy, ground, decals: null, farUnder: null, farOver: null, layer: null, props: null, propSets: [] };
      this.views.set(key, view);
      let row = this.viewRows.get(cy);
      if (!row) this.viewRows.set(cy, (row = new Map()));
      row.set(cx, view);
      this.viewList.push(view);
      this.viewSeq.set(key, this.viewsMade++);
    }
    return view;
  }

  /** An independently owned pawn layer for scene-authored figures, using this scene's style. */
  createPawnLayer(cx: number, cy: number, expectedInterval = 50) {
    return this.createLayer(this.entities, cx, cy, expectedInterval);
  }

  private createLayer(kind: LayerKind, cx: number, cy: number, expectedInterval = this.options.snapshotInterval ?? 50) {
    const layer = new ChunkLayer(kind, this.options.chunkSize, expectedInterval, this.options.tickInterval ?? expectedInterval);
    layer.setPosition(cx * this.options.chunkSize, cy * this.options.chunkSize);
    if (this.options.roofDepth) for (const pass of [layer.shadow, layer.glow]) if (pass) pass.state.depthTest = true;
    if (layer.shadow) this.shadowRoot.addChild(layer.shadow);
    if (layer.glow) this.shadowRoot.addChild(layer.glow);
    if (layer.cast) this.castRoot.casts.addChild(layer.cast);
    // The sun marches over what stands still: props are in its heights and tops, the entities (on
    // the move every frame, so the march would run every frame) only lay their casts.
    // First: a building drawn over a prop's plan stands over it (what's on a roof is part of the roof's heights).
    if (kind !== this.entities) {
      if (layer.heights) this.castRoot.heights.addChildAt(layer.heights, 0);
      this.castRoot.surfaces.addChild(layer.surface);
    }
    this.entityRoot.addChild(layer);
    this.edgeRoot.addChild(layer.edges);
    return layer;
  }

  push(snapshot: Snapshot, now = performance.now()) {
    const view = this.view(snapshot.cx, snapshot.cy);
    if (!view.layer) {
      view.layer = this.createLayer(this.entities, snapshot.cx, snapshot.cy);
      // A layer can be created between the page's placement and the next draw.
      if (this.placedHas) this.placeInView(view, view.layer);
    }
    view.layer.push(snapshot, now);
  }

  /**
   * Sets a chunk's static props (positions chunk-local in POSITION_SCALE fixed point, like a
   * snapshot), drawn with prop style `set` (default the first). Null clears them.
   */
  setProps(cx: number, cy: number, props: Snapshot | null, set = 0) {
    const kind = this.propKinds[set];
    if (!kind) throw new Error(`ChunkScene was created without props style ${set}`);
    const view = props ? this.view(cx, cy) : this.viewAt(cx, cy);
    if (!view) return;
    let layer = view.propSets[set] ?? null;
    if (!props) {
      layer?.destroy();
      layer = null;
    } else {
      if (!layer) layer = this.createLayer(kind, cx, cy);
      layer.push(props, 0);
      layer.interpolate(Infinity);
    }
    view.propSets[set] = layer;
    if (set === 0) view.props = layer;
  }

  /** Registers a streamed prop atlas. The caller owns its textures until retirement. */
  addPropStyle(style: ChunkLayerStyle): number {
    const vacant = this.propKinds.findIndex((kind, i) => i >= this.fixedPropCount && kind === null);
    const index = vacant < 0 ? this.propKinds.length : vacant;
    const kind = new LayerKind(style);
    kind.setLight(this.propLight, this.propShadow);
    kind.setStorey(this.storeyX, this.storeyY);
    this.propKinds[index] = kind;
    return index;
  }

  /** Remove every referencing layer before the caller disposes its page textures. */
  removePropStyle(set: number): void {
    if (set < this.fixedPropCount) throw new Error("Cannot retire a fixed prop style");
    if (!this.propKinds[set]) return;
    for (const view of this.views.values()) {
      view.propSets[set]?.destroy();
      view.propSets[set] = null;
    }
    this.propKinds[set] = null;
  }

  /** Poses a chunk's entities (see `ChunkLayer.setPoses`, which copies `poses`); nothing until its layer exists. */
  setPoses(cx: number, cy: number, poses: readonly PoseEntry[], tick?: number) {
    this.viewAt(cx, cy)?.layer?.setPoses(poses, tick);
  }

  /** Holds entity `gid` in a pose in whichever chunk's layer draws it (see `ChunkLayer.holdPose`). */
  holdPose(gid: number, pose: PoseKind, turn = 0, look: LookKind = LOOK.Front) {
    this.findOwners(gid);
    // Every layer keeps the hold (it finds the gid again in its next snapshot); only those drawing it rewrite now.
    const views = this.viewList;
    for (let i = 0; i < views.length; i++) {
      const layer = views[i].layer;
      if (layer) layer.holdPose(gid, pose, turn, look, this.drawing(views[i], layer, gid));
    }
  }

  /** Whether `view`'s layer draws `gid`: one of the owners `findOwners` last found, or carrying it past them. */
  private drawing(view: ChunkView, layer: ChunkLayer, gid: number) {
    return this.ownerAt(view) >= 0 || layer.carries(gid);
  }

  /** Holds entity `gid` turned to `look` whichever way it walks (see `Facings.face`), -1 lets it go; nothing without a rig's follow. */
  face(gid: number, look: LookKind | -1) {
    this.entities.facings?.face(gid, look);
    this.findOwners(gid);
    const views = this.viewList;
    for (let i = 0; i < views.length; i++) {
      const layer = views[i].layer;
      if (layer) layer.faced(gid, this.drawing(views[i], layer, gid));
    }
  }

  /**
   * Every chunk layer whose drawn snapshot holds entity `gid`, in view order, with its first slot there:
   * one owner, or both while it is handed from chunk to chunk. Looked for where it was last found and
   * next door (each layer remembers its answer per snapshot: `ChunkLayer.slotOf`), so the cost does not
   * grow with the chunks loaded; the whole scene only when none of those has it. A copy left far away
   * (the run moved it, not handed off) while one of those still has it shows up once that one lets it go.
   */
  owners(gid: number): ChunkOwner[] {
    const found: ChunkOwner[] = [];
    this.findOwners(gid);
    for (let i = 0; i < this.ownerCount; i++) {
      const view = this.ownerViews[i]!;
      found.push({ key: chunkKey(view.cx, view.cy), cx: view.cx, cy: view.cy, layer: view.layer!, slot: this.ownerSlots[i] });
    }
    return found;
  }

  /** `owners` into the scene's own scratch: `ownerViews`/`ownerSlots`' first `ownerCount`, in view order. */
  private findOwners(gid: number) {
    this.ownerCount = 0;
    if (gid < 0) return;
    const asked = ++this.asks;
    if (asked % FORGET_ASKS === 0) this.forgetTracked(asked);
    const tracked = this.tracked;
    const row = tracked.add(gid);
    if (row >= this.trackedN.length) {
      const n = new Int32Array(this.trackedN.length * 2), a = new Float64Array(this.trackedN.length * 2);
      n.set(this.trackedN), a.set(this.trackedAsked);
      this.trackedN = n, this.trackedAsked = a;
    }
    if (tracked.added) this.trackedN[row] = 0;
    const at = this.trackedAt[row] ?? (this.trackedAt[row] = []);
    const views = this.viewList;
    const known = this.trackedN[row];
    if (known) {
      // The views next door to (or at) where it was last found; views are in creation order, the order owners go in.
      for (let i = 0; i < views.length; i++) {
        const view = views[i];
        for (let k = 0; k < known; k++) {
          const was = at[k];
          if (Math.abs(view.cx - was.cx) > 1 || Math.abs(view.cy - was.cy) > 1) continue;
          this.owner(gid, view);
          break;
        }
      }
    }
    if (!this.ownerCount) for (let i = 0; i < views.length; i++) this.owner(gid, views[i]);
    for (let i = 0; i < this.ownerCount; i++) {
      const view = this.ownerViews[i]!;
      if (i === at.length) at.push({ cx: 0, cy: 0 });
      at[i].cx = view.cx;
      at[i].cy = view.cy;
    }
    this.trackedN[row] = this.ownerCount;
    this.trackedAsked[row] = asked;
  }

  /** Drops the gids not asked after in FORGET_ASKS asks: the rows left compacted in order (their `at` lists move with them). */
  private forgetTracked(asked: number) {
    const tracked = this.tracked, keys = tracked.keys, n = tracked.count, lists = this.trackedAt;
    let kept = 0;
    for (let row = 0; row < n; row++) {
      if (asked - this.trackedAsked[row] > FORGET_ASKS) continue;
      if (kept !== row) {
        keys[kept] = keys[row];
        this.trackedN[kept] = this.trackedN[row];
        this.trackedAsked[kept] = this.trackedAsked[row];
        const list = lists[kept];
        lists[kept] = lists[row];
        lists[row] = list;
      }
      kept++;
    }
    if (kept !== n) tracked.reindex(kept);
  }

  private owner(gid: number, view: ChunkView) {
    const slot = view.layer?.slotOf(gid) ?? -1;
    if (slot < 0) return;
    const i = this.ownerCount++;
    if (i === this.ownerViews.length) {
      this.ownerViews.push(view);
      this.ownerSlots.push(slot);
    } else {
      this.ownerViews[i] = view;
      this.ownerSlots[i] = slot;
    }
  }

  /** Where `view` is among the owners `findOwners` last found (-1: not one). */
  private ownerAt(view: ChunkView | null) {
    for (let i = 0; i < this.ownerCount; i++) if (this.ownerViews[i] === view) return i;
    return -1;
  }

  /** The owners `findOwners` last found (only the first `ownerCount` are; the rest are stale, kept to be written over). */
  private readonly ownerViews: (ChunkView | null)[] = [];
  private readonly ownerSlots: number[] = [];
  private ownerCount = 0;

  /** Lets go an entity `holdPose` held. */
  releasePose(gid: number) {
    this.findOwners(gid);
    const views = this.viewList;
    for (let i = 0; i < views.length; i++) {
      const layer = views[i].layer;
      if (layer) layer.releasePose(gid, this.drawing(views[i], layer, gid));
    }
  }

  /** Poses entity `gid` in whichever chunk's layer draws it (see `ChunkLayer.poseEntity`); -1 lets it go. */
  poseEntity(gid: number, pose: PoseKind = POSE.Stand, turn = 0, look: LookKind = LOOK.Front) {
    this.findOwners(gid);
    const views = this.viewList;
    for (let i = 0; i < views.length; i++) {
      const layer = views[i].layer;
      if (layer) layer.poseEntity(gid, pose, turn, look, this.drawing(views[i], layer, gid));
    }
  }

  /**
   * Draws entity `gid` at world (x, y) in one chunk's layer, hiding it in the rest (see
   * `ChunkLayer.place`); -1 lets it go. The layer is the one that drew it last while its snapshot
   * still has it, else any whose snapshot has it: so it neither doubles nor drops out while it is
   * handed between chunks whose layers play out a little apart. `storey` above 0 stands it that many
   * floors up (see `ChunkLayer.place`).
   */
  place(gid: number, x = 0, y = 0, storey = 0) {
    this.findOwners(gid);
    // The chunk drawing it, by its coordinates (a view made again for the same chunk is the same chunk).
    let has = this.placedHas, pcx = this.placedCx, pcy = this.placedCy;
    if (gid < 0) has = false;
    else if (gid !== this.placedGid || !this.ownsChunk(has, pcx, pcy)) {
      if (this.ownerCount) {
        has = true;
        pcx = this.ownerViews[0]!.cx;
        pcy = this.ownerViews[0]!.cy;
      }
      if (gid !== this.placedGid && !this.ownsChunk(has, pcx, pcy)) has = false;
    }
    this.placedGid = gid;
    this.placedWorld[0] = x;
    this.placedWorld[1] = y;
    this.placedWorld[2] = storey;
    this.placedHas = has;
    this.placedCx = pcx;
    this.placedCy = pcy;
    const views = this.viewList;
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      if (view.layer) this.placeInView(view, view.layer);
    }
  }

  private placeInView(view: ChunkView, layer: ChunkLayer) {
    if (!this.placedHas) layer.place(-1);
    else if (view.cx === this.placedCx && view.cy === this.placedCy) {
      const size = this.options.chunkSize;
      layer.place(this.placedGid, this.placedWorld[0] - view.cx * size, this.placedWorld[1] - view.cy * size, true, this.placedWorld[2]);
    } else {
      // A hand-off can land here before the next placement.
      layer.place(this.placedGid, 0, 0, false);
    }
  }

  /** Whether an owner `findOwners` last found is chunk (cx, cy) (none when `has` is false). */
  private ownsChunk(has: boolean, cx: number, cy: number) {
    if (!has) return false;
    for (let i = 0; i < this.ownerCount; i++) if (this.ownerViews[i]!.cx === cx && this.ownerViews[i]!.cy === cy) return true;
    return false;
  }

  /** Drops a chunk's entity layer (e.g. when it stops being hot), keeping its ground. */
  dropEntities(cx: number, cy: number) {
    const view = this.viewAt(cx, cy);
    if (!view?.layer) return;
    view.layer.destroy();
    view.layer = null;
  }

  remove(cx: number, cy: number) {
    const key = chunkKey(cx, cy);
    const view = this.views.get(key);
    if (!view) return;
    view.layer?.destroy();
    for (const layer of view.propSets) layer?.destroy();
    view.ground.destroy({ children: true });
    view.decals?.destroy({ children: true });
    view.farUnder?.destroy({ children: true });
    view.farOver?.destroy({ children: true });
    this.statics.drop(key);
    const gone = this.views.get(key);
    if (gone) this.viewList.splice(this.viewList.indexOf(gone), 1);
    const row = this.viewRows.get(cy);
    if (row?.delete(cx) && !row.size) this.viewRows.delete(cy);
    this.views.delete(key);
    this.viewSeq.delete(key);
  }

  private readonly hasRoofPreview = (cx: number, cy: number) => (this.viewOf(cx, cy)?.farOver?.alpha ?? 0) > 0;

  /**
   * Culls chunks outside `view` (world units, expanded by one chunk for strays) and sets each
   * layer's interpolation point. With `farBake`, `far` gives the zoom and the renderer that makes
   * the far-off chunks' pictures, and `far.budget` (ms) overrides the pictures' frame budget for this frame.
   */
  update(view: { minX: number; minY: number; maxX: number; maxY: number }, now = performance.now(), far?: { zoom: number; renderer: PIXI.Renderer; budget?: number; previewed?: boolean }) {
    if (this.far && far) this.far.update(far.renderer, far.zoom, view, now, far.budget, far.previewed ? this.hasRoofPreview : false);
    else this.far?.rest(now);
    const size = this.options.chunkSize;
    this.origin.x = Math.floor((view.minX + view.maxX) / 2 / size) * size;
    this.origin.y = Math.floor((view.minY + view.maxY) / 2 / size) * size;
    this.entities.setTime(now);
    let drawn = 0;
    const sparse = !!far && !!this.options.sparse && far.zoom < this.options.sparse.below;
    this.statics.setSparse(sparse);
    const sparseSets = this.options.sparse?.propSets ?? NO_SETS;
    let placedCandidate: ChunkView | null = null;
    const chunks = this.viewList;
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      const x = chunk.cx * size;
      const y = chunk.cy * size;
      const inView = x + size * 1.1 >= view.minX && x - size * 0.1 <= view.maxX && y + size * 1.1 >= view.minY && y - size * 0.1 <= view.maxY;
      chunk.ground.visible = inView;
      if (chunk.decals) chunk.decals.visible = inView;
      if (chunk.farUnder) chunk.farUnder.visible = inView;
      if (chunk.farOver) chunk.farOver.visible = inView;
      const propSets = chunk.propSets;
      for (let set = 0; set < propSets.length; set++) {
        const props = propSets[set];
        if (!props) continue;
        props.setHidden(sparse && sparseSets.includes(set));
        props.setVisible(inView && props.count > 0);
      }
      if (chunk.layer) {
        chunk.layer.setHidden(sparse);
        // Upload before deciding visibility: an empty drawn chunk can now have a populated snapshot.
        if (inView && !sparse) chunk.layer.interpolate(now);
        // Off screen (or sparse) too, so effects and sounds keep time and the queue drains without uploads.
        else chunk.layer.pair.advance(now);
        const visible = inView && chunk.layer.drawnCount > 0;
        if (far) chunk.layer.setDetail(chunk.layer.spriteHeight * far.zoom >= DETAIL_PIXELS);
        chunk.layer.setVisible(visible);
        if (visible && !sparse) {
          drawn += chunk.layer.count;
          if (this.placedHas && !placedCandidate && chunk.layer.hasPlacedSprite) placedCandidate = chunk;
        }
      }
    }
    // Playout can expire the old drawer's carry in the same frame that a hidden copy lands.
    if (placedCandidate && (placedCandidate.cx !== this.placedCx || placedCandidate.cy !== this.placedCy)) {
      const drawer = this.viewAt(this.placedCx, this.placedCy)?.layer;
      if (!drawer?.visible || !drawer.hasPlacedSprite) {
        drawer?.place(this.placedGid, 0, 0, false);
        this.placedCx = placedCandidate.cx;
        this.placedCy = placedCandidate.cy;
        this.placeInView(placedCandidate, placedCandidate.layer!);
      }
    }
    this.statics.cull(view, far?.previewed);
    return drawn;
  }

  /**
   * Has `g` (just cleared: `clear` drops it) take what it draws next in world units and keep it relative to
   * `origin`, where it sits: exact however far out the world is. Graphics only; it holds until the next clear.
   */
  anchor<T extends PIXI.Graphics>(g: T): T {
    g.position.set(this.origin.x, this.origin.y);
    // Each graphic's own shift, kept and set again: a new one each frame, for every graphic anchored, was garbage.
    let shift = this.shifts.get(g);
    if (!shift) this.shifts.set(g, (shift = new PIXI.Matrix()));
    shift.set(1, 0, 0, 1, -this.origin.x, -this.origin.y);
    return g.setMatrix(shift);
  }
  private readonly shifts = new WeakMap<PIXI.Graphics, PIXI.Matrix>();

  destroy() {
    this.statics.clear();
    this.root.destroy({ children: true });
    this.views.clear();
    this.viewRows.clear();
    empty(this.viewList);
  }
}
