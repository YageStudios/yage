import * as PIXI from "pixi.js";
import { Viewport } from "pixi-viewport";

const PATCHED = Symbol("yage.pixiNoGarbage");

type Element = { _texture: PIXI.Texture; blendMode: number; vertexData: Float32Array; indices: Uint16Array };
type DrawCall = { start: number; size: number; blend: number; texArray: unknown };
type Batcher = {
  _bufferedElements: (Element | null)[];
  _attributeBuffer: PIXI.ViewableBuffer;
  _indexBuffer: Uint16Array;
  vertexSize: number;
  _dcIndex: number;
  _aIndex: number;
  _iIndex: number;
  packInterleavedGeometry(element: Element, attributes: PIXI.ViewableBuffer, index: Uint16Array, aIndex: number, iIndex: number): void;
  buildDrawCalls(texArray: unknown, start: number, finish: number): void;
};

/**
 * BatchRenderer.buildDrawCalls, its attribute index kept a small integer: Pixi steps it by
 * `vertexData.length / 2 * vertexSize`, a division V8 types as a double, so the index carried round
 * the loop past packInterleavedGeometry is a heap number every element batched. `>> 1` of the
 * (always even) length is the same value as an integer; the rest is Pixi's code as it is.
 */
const installBuildDrawCalls = () => {
  const proto = PIXI.BatchRenderer.prototype as unknown as Batcher;
  const drawCalls = (PIXI.BatchRenderer as unknown as { _drawCallPool: DrawCall[] })._drawCallPool;
  const premultiplyBlendMode = PIXI.utils.premultiplyBlendMode;
  proto.buildDrawCalls = function (this: Batcher, texArray, start, finish) {
    const elements = this._bufferedElements, attributes = this._attributeBuffer, indexBuffer = this._indexBuffer, vertexSize = this.vertexSize;
    let dcIndex = this._dcIndex, aIndex = this._aIndex | 0, iIndex = this._iIndex | 0, drawCall = drawCalls[dcIndex];
    drawCall.start = this._iIndex;
    drawCall.texArray = texArray;
    for (let i = start; i < finish; ++i) {
      const sprite = elements[i]!, tex = sprite._texture.baseTexture, spriteBlendMode = premultiplyBlendMode[tex.alphaMode ? 1 : 0][sprite.blendMode];
      elements[i] = null;
      if (start < i && drawCall.blend !== spriteBlendMode) {
        drawCall.size = iIndex - drawCall.start;
        start = i;
        drawCall = drawCalls[++dcIndex];
        drawCall.texArray = texArray;
        drawCall.start = iIndex;
      }
      this.packInterleavedGeometry(sprite, attributes, indexBuffer, aIndex, iIndex);
      aIndex = (aIndex + (sprite.vertexData.length >> 1) * vertexSize) | 0;
      iIndex = (iIndex + sprite.indices.length) | 0;
      drawCall.blend = spriteBlendMode;
    }
    if (start < finish) {
      drawCall.size = iIndex - drawCall.start;
      ++dcIndex;
    }
    this._dcIndex = dcIndex;
    this._aIndex = aIndex;
    this._iIndex = iIndex;
  };
};

type StateChecks = { checks: ((system: unknown, state: unknown) => void)[]; updateCheck(func: (system: unknown, state: unknown) => void, value: boolean): void };

/**
 * StateSystem.updateCheck, without its splice: turning blending off (a Graphics drawn with blend
 * off, every frame) spliced the check out, a removed-items array each time, and pushing it back
 * regrew the list. The same list in the same order, the entry shifted out in place.
 */
const installUpdateCheck = () => {
  const proto = PIXI.StateSystem.prototype as unknown as StateChecks;
  proto.updateCheck = function (this: StateChecks, func, value) {
    const checks = this.checks;
    const index = checks.indexOf(func);
    if (value) {
      if (index === -1) checks.push(func);
    } else if (index !== -1) {
      for (let i = index; i < checks.length - 1; i++) checks[i] = checks[i + 1];
      checks.pop();
    }
  };
};

type ColorInternals = { _components: Float32Array; _int: number; _value: unknown; refreshInt(): void; premultiply(alpha: number, applyToRGB?: boolean): ColorInternals };

/**
 * Color.premultiply and refreshInt with the clamp written out: Graphics._renderDirect premultiplies
 * its tint every draw, and _clamp, called with a number or an array, ran polymorphic, boxing each
 * component it read. The same arithmetic on the same Float32Array.
 */
const installPremultiply = () => {
  const proto = PIXI.Color.prototype as unknown as ColorInternals;
  const refresh = (color: ColorInternals) => {
    const c = color._components;
    for (let i = 0; i < 4; i++) {
      const v = c[i];
      // Math.min(Math.max(v, 0), 1): NaN stays NaN, -0 becomes 0.
      c[i] = v > 0 ? (v < 1 ? v : 1) : v === v ? 0 : v;
    }
    color._int = ((c[0] * 255) << 16) + ((c[1] * 255) << 8) + ((c[2] * 255) | 0);
  };
  proto.refreshInt = function (this: ColorInternals) {
    refresh(this);
  };
  proto.premultiply = function (this: ColorInternals, alpha: number, applyToRGB = true) {
    const c = this._components;
    if (applyToRGB) {
      c[0] *= alpha;
      c[1] *= alpha;
      c[2] *= alpha;
    }
    c[3] = alpha;
    refresh(this);
    this._value = null;
    return this;
  };
};

type ViewportInternals = {
  update(elapsed: number): void;
  pause: boolean;
  plugins: { update(elapsed: number): void };
  lastViewport: unknown;
  moving: boolean;
  zooming: boolean;
  _dirty: boolean;
  _hitAreaDefault: PIXI.Rectangle | null;
  forceHitArea: PIXI.IHitArea | null;
  hitArea: PIXI.IHitArea | null;
  x: number;
  y: number;
  scale: PIXI.ObservablePoint;
  left: number;
  top: number;
  worldScreenWidth: number;
  worldScreenHeight: number;
  emit(event: string, viewport: unknown): boolean;
  [LAST]?: Float64Array;
};
const LAST = Symbol("yage.viewportLast");
/** What lastViewport holds while a last view is kept (its numbers are in the viewport's LAST array). */
const KEPT = Object.freeze({});

/**
 * Viewport.update without its per-frame objects: it made a lastViewport literal and a hit-area
 * Rectangle every frame (and boxed their numbers). The last view goes in a Float64Array, and the
 * hit area is one Rectangle, written only when the view moved; the events, flags and hit area are
 * as before.
 */
const installViewportUpdate = () => {
  const proto = Viewport.prototype as unknown as ViewportInternals;
  proto.update = function (this: ViewportInternals, elapsed: number) {
    if (this.pause) return;
    this.plugins.update(elapsed);
    const last = this[LAST] ?? (this[LAST] = new Float64Array(4));
    // Paused (or never run): the pause setter nulls lastViewport.
    const had = this.lastViewport === KEPT;
    const x = this.x, y = this.y, scale = this.scale;
    const moved = !had || last[0] !== x || last[1] !== y || last[2] !== scale.x || last[3] !== scale.y;
    if (had) {
      if (last[0] !== x || last[1] !== y) this.moving = true;
      else if (this.moving) {
        this.emit("moved-end", this);
        this.moving = false;
      }
      if (last[2] !== scale.x || last[3] !== scale.y) this.zooming = true;
      else if (this.zooming) {
        this.emit("zoomed-end", this);
        this.zooming = false;
      }
    }
    if (!this.forceHitArea) {
      let area = this._hitAreaDefault;
      if (!area) area = this._hitAreaDefault = new PIXI.Rectangle(this.left, this.top, this.worldScreenWidth, this.worldScreenHeight);
      else if (moved || area.width !== this.worldScreenWidth || area.height !== this.worldScreenHeight) {
        area.x = this.left;
        area.y = this.top;
        area.width = this.worldScreenWidth;
        area.height = this.worldScreenHeight;
      }
      if (this.hitArea !== area) this.hitArea = area;
    }
    this._dirty = this._dirty || moved;
    if (moved) {
      last[0] = x;
      last[1] = y;
      last[2] = scale.x;
      last[3] = scale.y;
    }
    this.lastViewport = KEPT;
    this.emit("frame-end", this);
  };
};

/** Targeted Pixi (and pixi-viewport) replacements that allocate nothing per frame; each behaves as the original. */
export const installPixiNoGarbage = () => {
  const marker = PIXI.BatchRenderer.prototype as unknown as { [PATCHED]?: true };
  if (marker[PATCHED]) return;
  installBuildDrawCalls();
  installUpdateCheck();
  installPremultiply();
  installViewportUpdate();
  marker[PATCHED] = true;
};
