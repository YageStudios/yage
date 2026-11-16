import * as PIXI from "pixi.js";
import { GraphicsRows } from "./graphics-rows";
import { GraphicsAttributes } from "./graphics-attributes";
import { GraphicsRedraw } from "./graphics-redraw";

/**
 * For a Graphics drawn again every frame (many shapes): the per-shape colour work Pixi does through
 * Color (normalize, clamp, refresh, twice per shape when batching) is done here straight from a
 * number colour, and untextured shapes skip per-vertex UVs. Same values: a byte through /255 and
 * *255 comes back exactly, so Pixi's round trip changes nothing. Anything else goes to Pixi.
 */
export const premultiplied = (rgb: number, alpha: number) => {
  const bgr = ((rgb & 0xff) << 16) + (rgb & 0xff00) + ((rgb >> 16) & 0xff);
  if (alpha === 1) return (255 << 24) + bgr;
  if (alpha === 0) return 0;
  const r = (((bgr >> 16) & 0xff) * alpha + 0.5) | 0, g = (((bgr >> 8) & 0xff) * alpha + 0.5) | 0, b = ((bgr & 0xff) * alpha + 0.5) | 0;
  return ((alpha * 255) << 24) + (r << 16) + (g << 8) + b;
};

export const isRgb = (c: unknown): c is number => typeof c === "number" && c >= 0 && c <= 0xffffff;

export class LeanGeometry extends PIXI.GraphicsGeometry {
  private readonly rows = new GraphicsRows();

  private redraw?: GraphicsRedraw;

  beginRedraw() { (this.redraw ??= new GraphicsRedraw()).begin(this.closePointEps); }

  endRedraw() {
    const redraw = this.redraw;
    if (!redraw?.active) return;
    if (redraw.finish()) this.invalidate();
    this.graphicsData.length = redraw.count;
  }

  override clear() {
    if (!this.redraw?.active) { super.clear(); this.redraw?.reset(); }
    this.rows.clear();
    return this;
  }

  override drawHole(shape: PIXI.IShape, matrix: PIXI.Matrix) {
    if (this.redraw?.active) {
      this.graphicsData.length = this.redraw.count;
      this.redraw.reset();
    }
    return super.drawHole(shape, matrix);
  }

  invalidateRedraw() { this.redraw?.reset(); }

  drawSnapshot(shape: PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle, matrix: PIXI.Matrix) {
    if (this.redraw?.active) {
      this.redraw.record(shape, fill, line, matrix);
      this.graphicsData[this.redraw.count - 1] = this.rows.take(shape, fill, line, matrix);
    } else {
      this.redraw?.reset();
      this.graphicsData.push(this.rows.take(shape, fill, line, matrix));
      this.dirty++;
    }
    return this;
  }

  private readonly upload = new GraphicsAttributes();

  protected override packAttributes() {
    this._buffer.update(this.upload.write(this.points, this.uvs, this.colors, this.textureIds));
    this._indexBuffer.update(this.indicesUint16);
  }

  protected override processFill(data: PIXI.GraphicsData) {
    const p = data.points;
    // Smoke quads are convex: Pixi/earcut emits this same diagonal without needing a linked list.
    // Other windings, concave, degenerate and holed polygons keep Pixi's general triangulator.
    if (data.type !== PIXI.SHAPES.POLY || p.length !== 8 || data.holes.length) {
      super.processFill(data);
      return;
    }
    for (let i = 0; i < 4; i++) {
      const a = i * 2, b = ((i + 1) % 4) * 2, c = ((i + 2) % 4) * 2;
      const cross = (p[b] - p[a]) * (p[c + 1] - p[b + 1]) - (p[b + 1] - p[a + 1]) * (p[c] - p[b]);
      if (!Number.isFinite(cross) || cross <= 0) {
        super.processFill(data);
        return;
      }
    }
    let area = 0;
    for (let i = 0, previous = 6; i < 8; previous = i, i += 2) area += (p[i] - p[previous]) * (p[i + 1] + p[previous + 1]);
    // At large world coordinates, the area sum can cancel even for a nondegenerate quad.
    // Preserve Pixi/earcut's rounding decisions by using the general path in that case.
    if (!Number.isFinite(area) || area >= 0) {
      super.processFill(data);
      return;
    }
    const offset = this.points.length, base = offset / 2;
    for (let i = 0; i < 8; i++) this.points[offset + i] = p[i];
    this.indices.push(base + 2, base + 3, base, base, base + 1, base + 2);
  }

  protected override addColors(colors: number[], color: number, alpha: number, size: number, offset = 0) {
    if (!isRgb(color)) return super.addColors(colors, color, alpha, size, offset);
    const value = premultiplied(color, alpha);
    colors.length = Math.max(colors.length, offset + size);
    for (let i = 0; i < size; i++) colors[offset + i] = value;
  }

  protected override addUvs(verts: number[], uvs: number[], texture: PIXI.Texture, start: number, size: number, matrix: PIXI.Matrix | null = null) {
    const offset = uvs.length, end = offset + size * 2;
    uvs.length = end;
    if (texture === PIXI.Texture.WHITE && !matrix) {
      for (let i = offset; i < end; i++) uvs[i] = 0;
      return;
    }
    const frame = texture.frame;
    // Indexed writes keep computed doubles inside this loop rather than boxing arguments to push.
    for (let i = 0; i < size; i++) {
      const x = verts[(start + i) * 2], y = verts[(start + i) * 2 + 1];
      uvs[offset + i * 2] = (matrix ? matrix.a * x + matrix.c * y + matrix.tx : x) / frame.width;
      uvs[offset + i * 2 + 1] = (matrix ? matrix.b * x + matrix.d * y + matrix.ty : y) / frame.height;
    }
    const base = texture.baseTexture;
    if (frame.width < base.width || frame.height < base.height) this.adjustUvs(uvs, texture, offset, size);
  }
}

/** Graphics.normalizeColor (private in Pixi's types): a number colour is kept as it is, its alpha 1 unless given. */
function normalizeColor(this: PIXI.Graphics, options: { color?: PIXI.ColorSource; alpha?: number }) {
  const color = options.color ?? 0;
  if (isRgb(color)) {
    options.color = color;
    options.alpha ??= 1;
    return;
  }
  const temp = PIXI.Color.shared.setValue(color);
  options.color = temp.toNumber();
  options.alpha ??= temp.alpha;
}

/** A Graphics redrawn every frame: LeanGeometry, and the colour normalize above. */
export class LeanGraphics extends PIXI.Graphics {
  /** Draw-command transforms are baked into geometry, independently of child display objects. */
  get drawingMatrix(): PIXI.Matrix | null { return this._matrix; }

  /** Bracket a complete redraw whose commands often remain identical, preserving Pixi's mesh. */
  beginRedraw() {
    if (!(this.geometry instanceof LeanGeometry)) throw new Error("Redraw requires LeanGeometry");
    this.geometry.beginRedraw();
    return this.clear();
  }

  endRedraw() {
    this.finishPoly();
    if (this.geometry instanceof LeanGeometry) this.geometry.endRedraw();
    return this;
  }

  override drawShape(shape: PIXI.IShape) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) {
      if (this.geometry instanceof LeanGeometry) this.geometry.invalidateRedraw();
      return super.drawShape(shape);
    }
    this.geometry.drawSnapshot(shape, this._fillStyle, this._lineStyle, this._matrix);
    return this;
  }

  override lineTextureStyle(options?: PIXI.ILineStyleOptions) {
    if ((options?.width ?? 0) <= 0 && (options?.color === undefined || isRgb(options.color))) {
      if (this.currentPath) this.startPoly();
      this._lineStyle.reset();
      return this;
    }
    return super.lineTextureStyle(options);
  }

  override beginTextureFill(options?: PIXI.IFillStyleOptions) {
    // The complete numeric fill used by animated layers needs no merged options objects.
    if (!options || !isRgb(options.color) || !options.texture || typeof options.alpha !== "number") return super.beginTextureFill(options);
    if (this.currentPath) this.startPoly();
    if (!(options.alpha > 0)) this._fillStyle.reset();
    else {
      this._fillStyle.reset();
      this._fillStyle.visible = true;
      this._fillStyle.texture = options.texture;
      this._fillStyle.color = options.color;
      this._fillStyle.alpha = options.alpha;
      if (options.matrix) this._fillStyle.matrix = options.matrix.clone().invert();
    }
    return this;
  }

  constructor(geometry: PIXI.GraphicsGeometry = new LeanGeometry()) {
    super(geometry);
  }
}
Object.defineProperty(LeanGraphics.prototype, "normalizeColor", { value: normalizeColor, writable: true, configurable: true });
