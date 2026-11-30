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
  private readonly polygons: PIXI.Polygon[] = [];

  private readonly roundedRects: PIXI.RoundedRectangle[] = [];

  private readonly rectangles: PIXI.Rectangle[] = [];

  private readonly circles: PIXI.Circle[] = [];
  circleSnapshot(x: number, y: number, radius: number) {
    const slot = this.redraw?.active ? this.redraw.count : -1;
    if (slot < 0 || slot >= 1024) return new PIXI.Circle(x, y, radius);
    const shape = this.circles[slot] ??= new PIXI.Circle();
    shape.x = x; shape.y = y; shape.radius = radius;
    return shape;
  }

  private readonly ellipses: PIXI.Ellipse[] = [];
  ellipseSnapshot(x: number, y: number, width: number, height: number) {
    const slot = this.redraw?.active ? this.redraw.count : -1;
    if (slot < 0 || slot >= 1024) return new PIXI.Ellipse(x, y, width, height);
    const shape = this.ellipses[slot] ??= new PIXI.Ellipse();
    shape.x = x; shape.y = y; shape.width = width; shape.height = height;
    return shape;
  }

  rectangleSnapshot(x: number, y: number, width: number, height: number) {
    const slot = this.redraw?.active ? this.redraw.count : -1;
    if (slot < 0 || slot >= 1024) return new PIXI.Rectangle(x, y, width, height);
    const rect = this.rectangles[slot] ??= new PIXI.Rectangle();
    rect.x = x; rect.y = y; rect.width = width; rect.height = height;
    return rect;
  }

  roundedRectSnapshot(x: number, y: number, width: number, height: number, radius: number) {
    const slot = this.redraw?.active ? this.redraw.count : -1;
    if (slot < 0 || slot >= 1024) return new PIXI.RoundedRectangle(x, y, width, height, radius);
    const rect = this.roundedRects[slot] ??= new PIXI.RoundedRectangle();
    rect.x = x; rect.y = y; rect.width = width; rect.height = height; rect.radius = radius;
    return rect;
  }

  polygonSnapshot(points: ArrayLike<number>, length: number) {
    // Every active command owns its points until tessellation, even when callers share scratch storage.
    const slot = this.redraw?.active ? this.redraw.count : -1;
    const shape = slot < 0 || slot >= 1024 ? new PIXI.Polygon() : this.polygons[slot] ??= new PIXI.Polygon();
    for (let i = 0; i < length; i++) shape.points[i] = points[i];
    shape.points.length = length;
    return shape;
  }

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

  protected override packBatches() {
    this.batchDirty++;
    if (this.uvsFloat32?.length === this.uvs.length) this.uvsFloat32.set(this.uvs);
    else this.uvsFloat32 = new Float32Array(this.uvs);
    // Pixi's batch elements address vertices relative to the start of their own batch.
    for (let i = 0; i < this.batches.length; i++) {
      const batch = this.batches[i];
      for (let j = batch.start, end = j + batch.size; j < end; j++) this.indicesUint16[j] -= batch.attribStart;
    }
  }

  protected override packAttributes() {
    this._buffer.update(this.upload.write(this.points, this.uvs, this.colors, this.textureIds));
    this._indexBuffer.update(this.indicesUint16);
  }

  protected override processFill(data: PIXI.GraphicsData) {
    const p = data.points;
    if (!data.holes.length && (data.type === PIXI.SHAPES.CIRC || data.type === PIXI.SHAPES.ELIP || data.type === PIXI.SHAPES.RREC)) {
      if (!p.length) return;
      const shape = data.shape as PIXI.Circle | PIXI.Ellipse | PIXI.RoundedRectangle;
      const x = shape.x + (shape instanceof PIXI.RoundedRectangle ? shape.width / 2 : 0);
      const y = shape.y + (shape instanceof PIXI.RoundedRectangle ? shape.height / 2 : 0);
      const verts = this.points, indices = this.indices, matrix = data.matrix;
      const offset = verts.length, center = offset / 2;
      // Pixi transforms the perimeter before triangulation. Only the fan centre still needs its matrix.
      verts[offset] = matrix ? matrix.a * x + matrix.c * y + matrix.tx : x;
      verts[offset + 1] = matrix ? matrix.b * x + matrix.d * y + matrix.ty : y;
      for (let i = 0; i < p.length; i++) verts[offset + 2 + i] = p[i];
      let index = indices.length;
      for (let i = 2; i < p.length; i += 2) {
        indices[index++] = center + i / 2;
        indices[index++] = center;
        indices[index++] = center + i / 2 + 1;
      }
      indices[index++] = center + 1;
      indices[index++] = center;
      indices[index] = center + p.length / 2;
      return;
    }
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
  private readonly paths: PIXI.Polygon[] = [];
  private pathIndex = -1;

  protected override startPoly() {
    if (this.pathIndex < 0 || this.pathIndex >= 1024 || this._holeMode) return super.startPoly();
    const previous = this.currentPath;
    if (previous && previous.points.length <= 2) return;
    if (previous) this.drawShape(previous);
    const slot = this.pathIndex++;
    const next = this.paths[slot] ??= new PIXI.Polygon();
    next.closeStroke = false;
    const points = next.points;
    if (previous) {
      const end = previous.points.length;
      points[0] = previous.points[end - 2];
      points[1] = previous.points[end - 1];
      points.length = 2;
    } else points.length = 0;
    this.currentPath = next;
  }

  /** Draw-command transforms are baked into geometry, independently of child display objects. */
  get drawingMatrix(): PIXI.Matrix | null { return this._matrix; }

  /** Bracket a complete redraw whose commands often remain identical, preserving Pixi's mesh. */
  beginRedraw() {
    if (!(this.geometry instanceof LeanGeometry)) throw new Error("Redraw requires LeanGeometry");
    this.geometry.beginRedraw();
    this.pathIndex = 0;
    return this.clear();
  }

  endRedraw() {
    this.finishPoly();
    this.pathIndex = -1;
    if (this.geometry instanceof LeanGeometry) this.geometry.endRedraw();
    return this;
  }

  polygon(points: ArrayLike<number>, length = points.length) {
    if (!this._holeMode && this.geometry instanceof LeanGeometry)
      return this.drawShape(this.geometry.polygonSnapshot(points, length));
    const shape = new PIXI.Polygon();
    for (let i = 0; i < length; i++) shape.points[i] = points[i];
    return this.drawShape(shape);
  }

  override drawCircle(x: number, y: number, radius: number) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) return super.drawCircle(x, y, radius);
    return this.drawShape(this.geometry.circleSnapshot(x, y, radius));
  }

  override drawEllipse(x: number, y: number, width: number, height: number) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) return super.drawEllipse(x, y, width, height);
    return this.drawShape(this.geometry.ellipseSnapshot(x, y, width, height));
  }

  override drawRect(x: number, y: number, width: number, height: number) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) return super.drawRect(x, y, width, height);
    return this.drawShape(this.geometry.rectangleSnapshot(x, y, width, height));
  }

  override drawRoundedRect(x: number, y: number, width: number, height: number, radius = 20) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) return super.drawRoundedRect(x, y, width, height, radius);
    return this.drawShape(this.geometry.roundedRectSnapshot(x, y, width, height, radius));
  }

  override drawShape(shape: PIXI.IShape) {
    if (this._holeMode || !(this.geometry instanceof LeanGeometry)) {
      if (this.geometry instanceof LeanGeometry) this.geometry.invalidateRedraw();
      return super.drawShape(shape);
    }
    this.geometry.drawSnapshot(shape, this._fillStyle, this._lineStyle, this._matrix);
    return this;
  }

  override lineStyle(options?: PIXI.ILineStyleOptions | number, color: PIXI.ColorSource = 0, alpha?: number, alignment = 0.5, native = false) {
    if (typeof options !== "number") return super.lineStyle(options);
    if (!isRgb(color)) return super.lineStyle(options, color, alpha, alignment, native);
    if (this.currentPath) this.startPoly();
    const line = this._lineStyle;
    line.reset();
    if (options > 0 && (alpha === undefined || alpha > 0)) {
      line.visible = true;
      line.width = options;
      line.color = color;
      line.alpha = alpha ?? 1;
      line.alignment = alignment;
      line.native = native;
    }
    return this;
  }

  override lineTextureStyle(options?: PIXI.ILineStyleOptions) {
    if ((options?.width ?? 0) <= 0 && (options?.color === undefined || isRgb(options.color))) {
      if (this.currentPath) this.startPoly();
      this._lineStyle.reset();
      return this;
    }
    if (options && isRgb(options.color) && typeof options.width === "number" && typeof options.alpha === "number"
      && !("texture" in options || "matrix" in options || "cap" in options || "join" in options || "miterLimit" in options || "alignment" in options || "native" in options)) {
      if (this.currentPath) this.startPoly();
      const line = this._lineStyle;
      line.reset();
      if (options.width > 0 && options.alpha > 0) {
        line.visible = true;
        line.width = options.width;
        line.color = options.color;
        line.alpha = options.alpha;
      }
      return this;
    }
    return super.lineTextureStyle(options);
  }

  override beginFill(color: PIXI.ColorSource = 0, alpha?: number) {
    if (!isRgb(color)) return super.beginFill(color, alpha);
    if (this.currentPath) this.startPoly();
    const fill = this._fillStyle;
    fill.reset();
    if (alpha === undefined || alpha > 0) {
      fill.visible = true;
      fill.color = color;
      fill.alpha = alpha ?? 1;
    }
    return this;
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
