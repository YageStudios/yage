import * as PIXI from "pixi.js";

const PATCHED = Symbol("yage.colorNoGarbage");

type Internals = {
  setValue(value: PIXI.ColorSource): Internals;
  toArray(out?: number[] | Float32Array): number[] | Float32Array;
  toRgbArray(out?: number[] | Float32Array): number[] | Float32Array;
  round(steps: number): Internals;
  multiply(value: PIXI.ColorSource): Internals;
  _components: Float32Array;
  _int: number;
  _value: unknown;
  refreshInt(): void;
  _clamp<T extends number | ArrayLike<number>>(value: T, min?: number, max?: number): T;
  [PATCHED]?: true;
};

/**
 * Pixi's Color, without garbage: its refreshInt, toArray, toRgbArray, round and multiply read their
 * components with array destructuring (an iterator each call) and _clamp loops with a `forEach`
 * closure, and Graphics, Mesh and our RetainedGraphics run them for every tint every draw. Each is the
 * same arithmetic in plain indexed reads; what they return and write is unchanged.
 */
export const installColorNoGarbage = () => {
  const proto = PIXI.Color.prototype as unknown as Internals;
  if (proto[PATCHED]) return;
  proto._clamp = function <T extends number | ArrayLike<number>>(value: T, min = 0, max = 1): T {
    if (typeof value === "number") return Math.min(Math.max(value, min), max) as T;
    const v = value as unknown as number[];
    for (let i = 0; i < v.length; i++) v[i] = Math.min(Math.max(v[i], min), max);
    return value;
  };
  proto.refreshInt = function (this: Internals) {
    const c = this._clamp(this._components);
    this._int = ((c[0] * 255) << 16) + ((c[1] * 255) << 8) + ((c[2] * 255) | 0);
  };
  proto.toArray = function (this: Internals, out?: number[] | Float32Array) {
    const o = out ?? [];
    const c = this._components;
    o[0] = c[0];
    o[1] = c[1];
    o[2] = c[2];
    o[3] = c[3];
    return o;
  };
  proto.toRgbArray = function (this: Internals, out?: number[] | Float32Array) {
    const o = out ?? [];
    const c = this._components;
    o[0] = c[0];
    o[1] = c[1];
    o[2] = c[2];
    return o;
  };
  proto.round = function (this: Internals, steps: number) {
    const c = this._components;
    c[0] = Math.round(c[0] * steps) / steps;
    c[1] = Math.round(c[1] * steps) / steps;
    c[2] = Math.round(c[2] * steps) / steps;
    this.refreshInt();
    this._value = null;
    return this;
  };
  const temp = (PIXI.Color as unknown as { temp: Internals }).temp;
  proto.multiply = function (this: Internals, value: PIXI.ColorSource) {
    const t = temp.setValue(value), o = t._components, c = this._components;
    c[0] *= o[0];
    c[1] *= o[1];
    c[2] *= o[2];
    c[3] *= o[3];
    this.refreshInt();
    this._value = null;
    return this;
  };
  proto[PATCHED] = true;
};

const PACKED = Symbol("yage.packNoGarbage");

type Element = { uvs: Float32Array; indices: Uint16Array; vertexData: Float32Array; worldAlpha: number; _tintRGB: number; _texture: PIXI.Texture };
type Packer = { vertexSize: number; packInterleavedGeometry(element: Element, attributes: PIXI.ViewableBuffer, index: Uint16Array, aIndex: number, iIndex: number): void; [PACKED]?: true };

/**
 * BatchRenderer.packInterleavedGeometry, its premultiplied tint worked out in place: Color's
 * toPremultiplied returns a uint32 out of small-integer range, a fresh heap number for every sprite
 * and Graphics batch packed. The same arithmetic, on the same Color.shared parse of the tint.
 */
export const installPackNoGarbage = () => {
  const proto = PIXI.BatchRenderer.prototype as unknown as Packer;
  if (proto[PACKED]) return;
  const shared = (PIXI.Color as unknown as { shared: Internals }).shared;
  proto.packInterleavedGeometry = function (this: Packer, element, attributes, indexBuffer, aIndex, iIndex) {
    const uint32View = attributes.uint32View, float32View = attributes.float32View;
    const packedVertices = aIndex / this.vertexSize, uvs = element.uvs, indices = element.indices, vertexData = element.vertexData;
    const base = element._texture.baseTexture as PIXI.BaseTexture & { _batchLocation: number };
    const textureId = base._batchLocation, alpha = Math.min(element.worldAlpha, 1), rgb = base.alphaMode > 0;
    const int = shared.setValue(element._tintRGB)._int;
    let argb: number;
    if (alpha === 1) argb = (255 << 24) + int;
    else if (alpha === 0) argb = rgb ? 0 : int;
    else {
      let r = (int >> 16) & 255, g = (int >> 8) & 255, b = int & 255;
      if (rgb) (r = (r * alpha + 0.5) | 0), (g = (g * alpha + 0.5) | 0), (b = (b * alpha + 0.5) | 0);
      argb = ((alpha * 255) << 24) + (r << 16) + (g << 8) + b;
    }
    for (let i = 0; i < vertexData.length; i += 2) {
      float32View[aIndex++] = vertexData[i];
      float32View[aIndex++] = vertexData[i + 1];
      float32View[aIndex++] = uvs[i];
      float32View[aIndex++] = uvs[i + 1];
      uint32View[aIndex++] = argb;
      float32View[aIndex++] = textureId;
    }
    for (let i = 0; i < indices.length; i++) indexBuffer[iIndex++] = packedVertices + indices[i];
  };
  proto[PACKED] = true;
};
