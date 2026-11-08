/**
 * A Graphics for what is drawn flat on the ground among a chunk layer's sprites (a van, a stretcher,
 * a lamp's glow on the street): every point is at the depth of the ground it is on, as the sprites'
 * feet and the roofs' near edges are (layer.ts: lower on screen is nearer). A roof hides what lies
 * behind its near edge, and people standing on the drawing draw over it. Depth-tested, not written,
 * blended; solid fills only (no textured fills).
 *
 * Add it to the scene's layers' container (an entity or edge root), with no filter or render target
 * between them, so the depth is still there when it draws.
 */
import * as PIXI from "pixi.js";
import { GROUND_LIFT, groundLiftUniforms } from "./ground-lift";

const vertex = `
precision highp float;
attribute vec2 aVertexPosition;
attribute vec4 aColor;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
uniform vec4 tint;
varying vec4 vColor;
${GROUND_LIFT}
void main() {
  vec3 clip = projectionMatrix * translationMatrix * vec3(aVertexPosition, 1.0);
  // Flat on the ground, lifted with it; the layers' depth (layer.ts): the point's own ground is its feet.
  clip.y += groundLift(clip.xy);
  gl_Position = vec4(clip.xy, clamp(clip.y * 0.5, -0.999, 0.999), 1.0);
  vColor = aColor * tint;
}
`;

const fragment = `
precision mediump float;
varying vec4 vColor;

void main() {
  gl_FragColor = vColor;
}
`;

/** Never batched: the batcher's shader writes no depth, so every frame takes the direct path with DepthGraphics' own. */
class DirectGeometry extends PIXI.GraphicsGeometry {
  override isBatchable() { return false; }
}

let shared: PIXI.Program | null = null;

export class DepthGraphics extends PIXI.Graphics {
  constructor() {
    super(new DirectGeometry());
    shared ??= PIXI.Program.from(vertex, fragment, "depth-graphics");
    this.shader = new PIXI.Shader(shared, { tint: new Float32Array([1, 1, 1, 1]), translationMatrix: new PIXI.Matrix(), groundLift: groundLiftUniforms() });
    // Graphics' own state (private in its types), which its direct path sets.
    const state = (this as unknown as { state: PIXI.State }).state;
    state.depthTest = true;
    state.depthMask = false;
    state.blend = true;
  }
}
