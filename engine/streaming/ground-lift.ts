/**
 * The ground's height, shared by every world-drawing shader: a point on a hill draws higher up the screen by
 * its ground's lift, and everything standing there (its sprites, a building, what it holds) by the lift
 * under its foot, depth and all: lower on screen is still nearer (layer.ts), which holds on any slope a
 * walker can stand on (a rise of 1 / 0.7 a run, the buildings' rise, before a slope overhangs itself).
 * What is drawn as plain sprites (a static's container) moves by the lift at its foot (`groundLiftAt`).
 *
 * The game fills one float picture of lifts (world units up the screen) around the view and says where it
 * sits in clip space each frame (`setGroundLift`); with none set every shader reads 0 and nothing moves.
 * Shaders include GROUND_LIFT and add `groundLift(clipFoot.xy)` to their clip y; their uniforms take
 * `groundLift: groundLiftUniforms()`.
 */
import * as PIXI from "pixi.js";

export const GROUND_LIFT = `
uniform sampler2D uGroundLift;
// uv in the lift picture = clip.xy * map.xy + map.zw.
uniform vec4 uGroundLiftMap;
// Clip y a world unit of lift (0: no lift).
uniform float uGroundLiftScale;
float groundLift(vec2 clipFoot) {
  if (uGroundLiftScale == 0.0) return 0.0;
  vec2 uv = clipFoot * uGroundLiftMap.xy + uGroundLiftMap.zw;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  return texture2D(uGroundLift, uv).r * uGroundLiftScale;
}
`;

let group: PIXI.UniformGroup | null = null;
/** The one group every lifting shader shares. */
export const groundLiftUniforms = () =>
  (group ??= PIXI.UniformGroup.from({ uGroundLift: PIXI.Texture.EMPTY, uGroundLiftMap: new Float32Array([0, 0, 0, 0]), uGroundLiftScale: 0 }));

/**
 * Lifts the ground by `lifts` (a float picture, world units each texel) this frame: `map` takes clip xy to
 * its uv (uv = clip · map.xy + map.zw), `scale` is the clip y of a world unit up the screen. Null turns it off.
 */
export const setGroundLift = (lifts: PIXI.Texture | null, map?: ArrayLike<number>, scale = 0) => {
  const uniforms = groundLiftUniforms().uniforms;
  if (!lifts || !map) { uniforms.uGroundLiftScale = 0; return; }
  uniforms.uGroundLift = lifts;
  (uniforms.uGroundLiftMap as Float32Array).set(map);
  uniforms.uGroundLiftScale = scale;
};

let sampler: ((x: number, y: number) => number) | null = null;
let reach = 0;
/** The lift (world units up the screen) under a world point, for what draws on the CPU (a static's sprites, the camera, a click). */
export const groundLiftAt = (x: number, y: number) => (sampler ? sampler(x, y) : 0);
/** The most any point is lifted (world units): what stands that far below the view may be lifted into it. */
export const groundLiftReach = () => (sampler ? reach : 0);
/** The CPU's read of the same lifts the shaders draw (null: none), and the most it lifts. */
export const setGroundLiftSampler = (read: ((x: number, y: number) => number) | null, most = 0) => {
  sampler = read;
  reach = Math.max(0, most);
};
