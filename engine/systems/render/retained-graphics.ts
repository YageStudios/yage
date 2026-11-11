import * as PIXI from "pixi.js";
import { isRgb, LeanGeometry, LeanGraphics, premultiplied } from "./lean-graphics";

/**
 * A Graphics drawn again every frame from the same shapes moved about: a herd's legs, a flock's
 * wings, each one a rigid part turned and carried somewhere new. Pixi would tessellate every shape
 * every frame; here each shape is brought to a canonical place (a polygon's first point at the
 * origin and its first edge along +x; a circle, ellipse or rect at the origin) and its
 * tessellation, by Pixi, is kept by that form and its fill and line styles. A frame then only turns
 * and moves the kept triangles into place: a rigid motion, so what is drawn is what Pixi would draw.
 * A mirrored shape (an animal facing the other way) is a different form and kept on its own.
 *
 * Canonical forms are snapped to a 1/1024 px grid, so the same shape always gives the same
 * triangles whatever drew it first.
 *
 * Line width is not part of a form, so a stroke that follows the zoom (a width of so many screen
 * pixels) is not tessellated again as the zoom changes. Every stroke vertex Pixi makes is the
 * path point plus an offset in proportion to the width (offset lines, miter points, the arcs of
 * round caps and joins), so a form keeps its points at one width and how each one moves per unit
 * of width, and a frame sets each vertex for the width drawn. What width changes besides is how
 * many pieces Pixi cuts a round cap or join into (in proportion to the root of the width) and which
 * way a tight inside corner is built: a form keeps the pieces of the middle of its octave of
 * widths (one octave of widths to a form), the same triangles Pixi draws at that width, so a cap
 * may have a piece more or less than Pixi would give it at the edge of the octave. Untextured colour shapes only: textures, holes and
 * setMatrix throw. Drawn with one draw call through `shader` (its own colour shader if none).
 * With `anchor`, each vertex also carries the point last given to `at` (aAnchor), e.g. the foot
 * an animal's depth is taken from.
 */
const GRID = 1024;
const CAPS: Record<string, number> = { butt: 0, round: 1, square: 2 };
const JOINS: Record<string, number> = { miter: 0, round: 1, bevel: 2 };
/** Forms kept at most: past this, the quarter least recently drawn are dropped (built again if drawn). */
const KEEP = 8192;

/** points at width `width`; each vertex moves by `perWidth` per unit of line width (null: no stroke). */
type Form = { used: number; key: Float64Array; points: Float32Array; perWidth: Float32Array | null; width: number; colors: Uint32Array; indices: Uint32Array };

/** Never batched, so the colours are always laid out per vertex (Pixi only does that for direct draws). */
class FormGeometry extends LeanGeometry {
  override isBatchable() {
    return false;
  }
}

const forms = new Map<number, Form[]>();
let formCount = 0;
/** A count of form lookups: each form keeps the one it was last drawn at. */
let uses = 0;
/** Drops the quarter of the kept forms drawn longest ago. */
const evict = () => {
  const ages = new Float64Array(formCount);
  let n = 0;
  for (const bucket of forms.values()) for (const f of bucket) ages[n++] = f.used;
  ages.sort();
  const cut = ages[Math.floor(n / 4)];
  for (const [h, bucket] of forms) {
    let w = 0;
    for (const f of bucket) if (f.used > cut) bucket[w++] = f;
    formCount -= bucket.length - w;
    bucket.length = w;
    if (!w) forms.delete(h);
  }
};
const scratch = new FormGeometry();
/** How many forms were tessellated, since load: tests and probes read it. */
export const retainedStats = { built: 0 };

/** The form key being built (keyN long): kept between draws, so filling it in allocates nothing. */
let key = new Float64Array(256);
let keyN = 0;
/** Room in the key for `n` more values (written straight in: a helper taking each would box its doubles). */
const room = (n: number) => {
  if (keyN + n <= key.length) return;
  const grown = new Float64Array(Math.max(keyN + n, key.length * 2));
  grown.set(key);
  key = grown;
};
const hashKey = () => {
  let h = 0x811c9dc5;
  for (let i = 0; i < keyN; i++) {
    const v = key[i];
    h = Math.imul(h ^ (v | 0), 16777619);
    h = Math.imul(h ^ ((v * 4096) | 0), 16777619);
  }
  return h >>> 0;
};
const same = (a: Float64Array) => {
  if (a.length !== keyN) return false;
  for (let i = 0; i < keyN; i++) if (a[i] !== key[i]) return false;
  return true;
};
const snap = (v: number) => Math.round(v * GRID) / GRID;

/** The octave of widths a line width is kept in, by its nearest power of two. */
const octave = (width: number) => Math.round(Math.log2(width));
/** How far apart the two widths a form's stroke is tessellated at are (relative to its octave's middle). */
const STEP = 1 / 256;

const { FILL_COMMANDS, buildLine } = PIXI.graphicsUtils;
/** What Pixi's builders write into (the points and indices of a GraphicsGeometry, nothing else). */
type Sink = PIXI.GraphicsGeometry & { points: number[]; indices: number[] };
const sink = () => ({ points: [], indices: [], closePointEps: 1e-4 }) as unknown as Sink;

/** Through Pixi's own geometry (any shape Pixi's builders do not take straight: native lines, colours that are not plain rgb). */
const tessellate = (shape: PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle, width: number) => {
  scratch.clear();
  const l = line.clone();
  if (l.visible) l.width = width;
  scratch.drawShape(shape, fill.clone(), l);
  scratch.updateBatches();
  const out = { points: scratch.points.slice(), colors: scratch.colors.slice(), indices: scratch.indices.slice() };
  scratch.clear();
  return out;
};
const sameList = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

const pushStyles = (fill: PIXI.FillStyle, line: PIXI.LineStyle) => {
  const k = key;
  if (fill.visible) (k[keyN++] = 1), (k[keyN++] = fill.color), (k[keyN++] = fill.alpha);
  else k[keyN++] = 0;
  if (line.visible) {
    k[keyN++] = 1;
    k[keyN++] = octave(line.width);
    k[keyN++] = line.color;
    k[keyN++] = line.alpha;
    k[keyN++] = line.alignment;
    k[keyN++] = CAPS[line.cap] ?? 0;
    k[keyN++] = JOINS[line.join] ?? 0;
    k[keyN++] = line.miterLimit;
  } else k[keyN++] = 0;
};

/** Pixi's GraphicsGeometry.updateBatches for one shape, without its batching, colour round trips and packed vertex buffer:
 * the shape's points, its fill (triangulated once), then its stroke at `width`, and the stroke again beside it. */
const buildDirect = (make: () => PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle, width: number): Form => {
  const shape = make(), l = line.clone();
  if (l.visible) l.width = width;
  const data = new PIXI.GraphicsData(shape, fill, l), command = FILL_COMMANDS[shape.type];
  command.build(data);
  const at = sink();
  if (fill.visible) command.triangulate(data, at);
  const fillVerts = at.points.length / 2, fillIdx = at.indices.length;
  if (l.visible) buildLine(data, at);
  const n = at.points.length / 2, colors = new Uint32Array(n);
  if (fill.visible) colors.fill(premultiplied(fill.color, fill.alpha), 0, fillVerts);
  if (l.visible) colors.fill(premultiplied(l.color, l.alpha), fillVerts, n);
  const points = new Float32Array(at.points);
  let perWidth: Float32Array | null = null;
  if (l.visible) {
    // The stroke at a second width just beside the first (on whichever side cuts the same pieces) gives each vertex's motion per unit width.
    const lineIdx = at.indices.length - fillIdx;
    for (const dw of [width * STEP, -width * STEP]) {
      l.width = width + dw;
      const by = sink();
      buildLine(data, by);
      if (by.points.length !== at.points.length - fillVerts * 2 || by.indices.length !== lineIdx) continue;
      let same = true;
      for (let i = 0; i < lineIdx && same; i++) same = by.indices[i] + fillVerts === at.indices[fillIdx + i];
      if (!same) continue;
      perWidth = new Float32Array(points.length);
      for (let i = 0, o = fillVerts * 2; i < by.points.length; i++, o++) perWidth[o] = (by.points[i] - at.points[o]) / dw;
      break;
    }
    perWidth ??= new Float32Array(points.length);
  }
  return { used: 0, key: key.slice(0, keyN), points, perWidth, width, colors, indices: new Uint32Array(at.indices) };
};

const build = (make: () => PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle): Form => {
  retainedStats.built++;
  const width = line.visible ? 2 ** octave(line.width) : 0;
  if (isRgb(fill.color) && isRgb(line.color) && !(line.visible && line.native)) return buildDirect(make, fill, line, width);
  const at = tessellate(make(), fill, line, width);
  let perWidth: Float32Array | null = null;
  if (line.visible) {
    for (const dw of [width * STEP, -width * STEP]) {
      const by = tessellate(make(), fill, line, width + dw);
      if (!sameList(by.indices, at.indices) || by.points.length !== at.points.length) continue;
      perWidth = new Float32Array(at.points.length);
      for (let i = 0; i < at.points.length; i++) perWidth[i] = (by.points[i] - at.points[i]) / dw;
      break;
    }
    perWidth ??= new Float32Array(at.points.length);
  }
  return { used: 0, key: key.slice(0, keyN), points: Float32Array.from(at.points), perWidth, width, colors: Uint32Array.from(at.colors), indices: Uint32Array.from(at.indices) };
};

/** Where a polygon's canonical points start in the key, and whether it closes. */
let polyStart = 0;
let polyClose = false;
/** The canonical shape the key (as filled in) describes: only made for a form not kept yet. */
const canonical = (): PIXI.IShape => {
  switch (key[0]) {
    case PIXI.SHAPES.POLY: {
      const pts: number[] = [];
      for (let i = polyStart; i < keyN; i++) pts.push(key[i] / GRID);
      const out = new PIXI.Polygon(pts);
      out.closeStroke = polyClose;
      return out;
    }
    case PIXI.SHAPES.CIRC:
      return new PIXI.Circle(0, 0, key[keyN - 1]);
    case PIXI.SHAPES.ELIP:
      return new PIXI.Ellipse(0, 0, key[keyN - 2], key[keyN - 1]);
    case PIXI.SHAPES.RECT:
      return new PIXI.Rectangle(0, 0, key[keyN - 2], key[keyN - 1]);
    default:
      return new PIXI.RoundedRectangle(0, 0, key[keyN - 3], key[keyN - 2], key[keyN - 1]);
  }
};

/** The kept form for `key` (as filled in), built from its canonical shape when there is none. */
const formFor = (fill: PIXI.FillStyle, line: PIXI.LineStyle) => {
  const h = hashKey();
  let bucket = forms.get(h);
  uses++;
  if (bucket)
    for (let i = 0; i < bucket.length; i++)
      if (same(bucket[i].key)) {
        bucket[i].used = uses;
        return bucket[i];
      }
  if (formCount >= KEEP) evict(), (bucket = forms.get(h));
  const form = build(canonical, fill, line);
  form.used = uses;
  if (bucket) bucket.push(form);
  else forms.set(h, [form]);
  formCount++;
  return form;
};

const vertex = `
attribute vec2 aVertexPosition;
attribute vec4 aColor;
uniform mat3 projectionMatrix;
uniform mat3 translationMatrix;
uniform vec4 tint;
varying vec4 vColor;
void main() {
  gl_Position = vec4((projectionMatrix * translationMatrix * vec3(aVertexPosition, 1.0)).xy, 0.0, 1.0);
  vColor = aColor * tint;
}`;
const fragment = `
precision mediump float;
varying vec4 vColor;
void main() { gl_FragColor = vColor; }
`;
let program: PIXI.Program | null = null;

type Internals = { _fillStyle: PIXI.FillStyle; _lineStyle: PIXI.LineStyle; _matrix: PIXI.Matrix | null; _holeMode: boolean; _bounds: PIXI.Bounds; _tintColor: PIXI.Color };

export class RetainedGraphics extends LeanGraphics {
  private positions = new Float32Array(1024);
  private colorStore = new Uint32Array(512);
  private anchors: Float32Array | null;
  private indexStore = new Uint32Array(1024);
  private vertexCount = 0;
  private indexCount = 0;
  private ax = 0;
  private ay = 0;
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;
  private posBuffer = new PIXI.Buffer(new Float32Array(0), false, false);
  private colorBuffer = new PIXI.Buffer(new Uint32Array(0), false, false);
  private anchorBuffer: PIXI.Buffer | null;
  private indexBuffer = new PIXI.Buffer(new Uint32Array(0), false, true);
  readonly mesh = new PIXI.Geometry();

  constructor(options: { anchor?: boolean } = {}) {
    super();
    this.anchors = options.anchor ? new Float32Array(1024) : null;
    this.mesh.addAttribute("aVertexPosition", this.posBuffer, 2, false, PIXI.TYPES.FLOAT);
    this.mesh.addAttribute("aColor", this.colorBuffer, 4, true, PIXI.TYPES.UNSIGNED_BYTE);
    this.anchorBuffer = this.anchors ? new PIXI.Buffer(new Float32Array(0), false, false) : null;
    if (this.anchorBuffer) this.mesh.addAttribute("aAnchor", this.anchorBuffer, 2, false, PIXI.TYPES.FLOAT);
    this.mesh.addIndex(this.indexBuffer);
  }

  /** The anchor of what is drawn next (finishing the open path at the old one). */
  at(x: number, y: number) {
    this.finishPoly();
    this.ax = x;
    this.ay = y;
    return this;
  }

  /** Vertices drawn since the last clear. */
  get vertices() {
    return this.vertexCount;
  }

  override clear() {
    super.clear();
    this.pathOpen = false;
    this.pathN = 0;
    this.vertexCount = this.indexCount = 0;
    this.minX = this.minY = Infinity;
    this.maxX = this.maxY = -Infinity;
    return this;
  }

  /** Shapes handed to drawShape, set again for every draw (drawShape keeps none of them). */
  private readonly circ = new PIXI.Circle();
  private readonly elip = new PIXI.Ellipse();
  private readonly rect = new PIXI.Rectangle();
  private readonly rrec = new PIXI.RoundedRectangle();
  /** The open path (Pixi's currentPath, which moveTo and every style change would make anew), flat points. */
  private path = new Float64Array(256);
  private pathN = 0;
  private pathOpen = false;
  private pathClosed = false;

  /** Starts the key with the shape's type and styles; false when nothing would be drawn. */
  private styled(type: number) {
    const self = this as unknown as Internals;
    const fill = self._fillStyle, line = self._lineStyle;
    if (self._holeMode || self._matrix) throw new Error("RetainedGraphics: holes and setMatrix are not supported");
    if (!fill.visible && !line.visible) return false;
    if ((fill.visible && (fill.texture !== PIXI.Texture.WHITE || fill.matrix)) || (line.visible && (line.texture !== PIXI.Texture.WHITE || line.matrix || line.native)))
      throw new Error("RetainedGraphics: untextured, non-native shapes only");
    keyN = 0;
    room(16);
    key[keyN++] = type;
    pushStyles(fill, line);
    return true;
  }

  private placeKept(cos: number, sin: number, tx: number, ty: number) {
    const self = this as unknown as Internals;
    const line = self._lineStyle;
    this.place(formFor(self._fillStyle, line), line.visible ? line.width : 0, cos, sin, tx, ty);
  }

  /** A polygon through flat points p[0, n) (closed unless `close` is false), read now and not kept: a scratch buffer will do. */
  polygon(p: ArrayLike<number>, n = p.length, close = true) {
    if (n < 2 || !this.styled(PIXI.SHAPES.POLY)) return this;
    const tx = p[0], ty = p[1];
    let cos = 1, sin = 0;
    for (let i = 2; i + 1 < n; i += 2) {
      const dx = p[i] - tx, dy = p[i + 1] - ty, d = Math.sqrt(dx * dx + dy * dy);
      if (d > 1e-6) {
        cos = dx / d, sin = dy / d;
        break;
      }
    }
    room(n + 1);
    const k = key;
    k[keyN++] = close ? 1 : 0;
    polyStart = keyN;
    polyClose = close;
    for (let i = 0; i + 1 < n; i += 2) {
      const dx = p[i] - tx, dy = p[i + 1] - ty;
      k[keyN++] = Math.round((cos * dx + sin * dy) * GRID);
      k[keyN++] = Math.round((-sin * dx + cos * dy) * GRID);
    }
    this.placeKept(cos, sin, tx, ty);
    return this;
  }

  override drawShape(shape: PIXI.IShape): this {
    switch (shape.type) {
      case PIXI.SHAPES.POLY: {
        const poly = shape as PIXI.Polygon;
        return this.polygon(poly.points, poly.points.length, poly.closeStroke);
      }
      case PIXI.SHAPES.CIRC: {
        const c = shape as PIXI.Circle;
        if (!this.styled(shape.type)) return this;
        key[keyN++] = snap(c.radius);
        this.placeKept(1, 0, c.x, c.y);
        return this;
      }
      case PIXI.SHAPES.ELIP: {
        const e = shape as PIXI.Ellipse;
        if (!this.styled(shape.type)) return this;
        (key[keyN++] = snap(e.width)), (key[keyN++] = snap(e.height));
        this.placeKept(1, 0, e.x, e.y);
        return this;
      }
      case PIXI.SHAPES.RECT: {
        const r = shape as PIXI.Rectangle;
        if (!this.styled(shape.type)) return this;
        (key[keyN++] = snap(r.width)), (key[keyN++] = snap(r.height));
        this.placeKept(1, 0, r.x, r.y);
        return this;
      }
      case PIXI.SHAPES.RREC: {
        const r = shape as PIXI.RoundedRectangle;
        if (!this.styled(shape.type)) return this;
        (key[keyN++] = snap(r.width)), (key[keyN++] = snap(r.height)), (key[keyN++] = snap(r.radius));
        this.placeKept(1, 0, r.x, r.y);
        return this;
      }
      default:
        throw new Error(`RetainedGraphics: shape type ${(shape as PIXI.IShape).type}`);
    }
  }

  override drawCircle(x: number, y: number, radius: number) {
    const c = this.circ;
    c.x = x, c.y = y, c.radius = radius;
    return this.drawShape(c);
  }

  override drawEllipse(x: number, y: number, width: number, height: number) {
    const e = this.elip;
    e.x = x, e.y = y, e.width = width, e.height = height;
    return this.drawShape(e);
  }

  override drawRect(x: number, y: number, width: number, height: number) {
    const r = this.rect;
    r.x = x, r.y = y, r.width = width, r.height = height;
    return this.drawShape(r);
  }

  override drawRoundedRect(x: number, y: number, width: number, height: number, radius: number) {
    const r = this.rrec;
    r.x = x, r.y = y, r.width = width, r.height = height, r.radius = radius;
    return this.drawShape(r);
  }

  override drawPolygon(...path: Array<number> | Array<PIXI.IPointData>): this;
  override drawPolygon(path: Array<number> | Array<PIXI.IPointData> | PIXI.Polygon): this;
  override drawPolygon(...path: unknown[]): this {
    const first = path[0];
    if (first instanceof PIXI.Polygon) return this.polygon(first.points, first.points.length, first.closeStroke);
    if (Array.isArray(first) && (!first.length || typeof first[0] === "number")) return this.polygon(first as number[]);
    if (typeof first === "number") return this.polygon(path as number[]);
    return super.drawPolygon(...(path as PIXI.IPointData[]));
  }

  // The open path, as Pixi keeps it (a style change or moveTo draws what is open and carries on from its
  // last point; finishPoly draws it), in this.path instead of a new Polygon each time.
  override startPoly() {
    if (!this.pathOpen) {
      this.pathOpen = true;
      this.pathN = 0;
      this.pathClosed = false;
    } else if (this.pathN > 2) {
      const n = this.pathN, path = this.path;
      this.polygon(path, n, this.pathClosed);
      path[0] = path[n - 2], path[1] = path[n - 1];
      this.pathN = 2;
      this.pathClosed = false;
    }
  }

  override finishPoly() {
    if (!this.pathOpen) return;
    if (this.pathN > 2) {
      this.polygon(this.path, this.pathN, this.pathClosed);
      this.pathOpen = false;
    }
    this.pathN = 0;
  }

  override moveTo(x: number, y: number) {
    this.startPoly();
    this.path[0] = x, this.path[1] = y;
    this.pathN = 2;
    return this;
  }

  override lineTo(x: number, y: number) {
    if (!this.pathOpen) this.moveTo(0, 0);
    const n = this.pathN;
    if (n >= 2 && this.path[n - 2] === x && this.path[n - 1] === y) return this;
    if (n + 2 > this.path.length) {
      const grown = new Float64Array(this.path.length * 2);
      grown.set(this.path);
      this.path = grown;
    }
    this.path[n] = x, this.path[n + 1] = y;
    this.pathN = n + 2;
    return this;
  }

  override closePath() {
    if (this.pathOpen) {
      this.pathClosed = true;
      this.finishPoly();
    }
    return this;
  }

  override arc(): this {
    throw new Error("RetainedGraphics: curves are not supported");
  }
  override arcTo(): this {
    throw new Error("RetainedGraphics: curves are not supported");
  }
  override bezierCurveTo(): this {
    throw new Error("RetainedGraphics: curves are not supported");
  }
  override quadraticCurveTo(): this {
    throw new Error("RetainedGraphics: curves are not supported");
  }

  // Styles set field by field: Pixi's merge their options over a fresh defaults object each call.
  override lineStyle(width: number, color?: PIXI.ColorSource, alpha?: number, alignment?: number, native?: boolean): this;
  override lineStyle(options?: PIXI.ILineStyleOptions): this;
  override lineStyle(options: number | PIXI.ILineStyleOptions | null = null, color: PIXI.ColorSource = 0, alpha?: number, alignment = 0.5, native = false): this {
    if (options !== null && typeof options === "object") {
      if (options.texture || options.matrix) throw new Error("RetainedGraphics: untextured, non-native shapes only");
      return this.stroke(options.width ?? 0, options.color ?? 0, options.alpha, options.alignment ?? 0.5, options.native ?? false, options.cap ?? PIXI.LINE_CAP.BUTT, options.join ?? PIXI.LINE_JOIN.MITER, options.miterLimit ?? 10);
    }
    return this.stroke(options ?? 0, color, alpha, alignment, native, PIXI.LINE_CAP.BUTT, PIXI.LINE_JOIN.MITER, 10);
  }

  override lineTextureStyle(options?: PIXI.ILineStyleOptions) {
    return this.lineStyle(options);
  }

  private stroke(width: number, color: PIXI.ColorSource, alpha: number | undefined, alignment: number, native: boolean, cap: PIXI.LINE_CAP, join: PIXI.LINE_JOIN, miterLimit: number) {
    let c: number;
    if (isRgb(color)) (c = color), (alpha ??= 1);
    else {
      const temp = PIXI.Color.shared.setValue(color);
      c = temp.toNumber();
      alpha ??= temp.alpha;
    }
    if (this.pathOpen) this.startPoly();
    const l = (this as unknown as Internals)._lineStyle;
    if (!(width > 0 && alpha > 0)) {
      l.reset();
      return this;
    }
    l.visible = true;
    l.width = width, l.color = c, l.alpha = alpha, l.alignment = alignment, l.native = native;
    l.cap = cap, l.join = join, l.miterLimit = miterLimit;
    l.texture = PIXI.Texture.WHITE, (l.matrix = null as unknown as PIXI.Matrix);
    return this;
  }

  override beginFill(color: PIXI.ColorSource = 0, alpha?: number) {
    let c: number;
    if (isRgb(color)) (c = color), (alpha ??= 1);
    else {
      const temp = PIXI.Color.shared.setValue(color);
      c = temp.toNumber();
      alpha ??= temp.alpha;
    }
    if (this.pathOpen) this.startPoly();
    const f = (this as unknown as Internals)._fillStyle;
    if (!(alpha > 0)) {
      f.reset();
      return this;
    }
    f.visible = true;
    f.color = c, f.alpha = alpha;
    f.texture = PIXI.Texture.WHITE, (f.matrix = null as unknown as PIXI.Matrix);
    return this;
  }

  override beginTextureFill(options?: PIXI.IFillStyleOptions) {
    if (options?.texture && options.texture !== PIXI.Texture.WHITE) throw new Error("RetainedGraphics: untextured, non-native shapes only");
    if (options?.matrix) throw new Error("RetainedGraphics: untextured, non-native shapes only");
    return this.beginFill(options?.color ?? 0xffffff, options?.alpha);
  }

  override endFill() {
    this.finishPoly();
    (this as unknown as Internals)._fillStyle.reset();
    return this;
  }

  private place(form: Form, width: number, cos: number, sin: number, tx: number, ty: number) {
    const n = form.points.length / 2;
    if (!n) return;
    const base = this.vertexCount, need = base + n, needIdx = this.indexCount + form.indices.length;
    if (need * 2 > this.positions.length) {
      const size = Math.max(need * 2, this.positions.length * 2);
      const pos = new Float32Array(size);
      pos.set(this.positions.subarray(0, base * 2));
      this.positions = pos;
      const col = new Uint32Array(size / 2);
      col.set(this.colorStore.subarray(0, base));
      this.colorStore = col;
      if (this.anchors) {
        const an = new Float32Array(size);
        an.set(this.anchors.subarray(0, base * 2));
        this.anchors = an;
      }
    }
    if (needIdx > this.indexStore.length) {
      const idx = new Uint32Array(Math.max(needIdx, this.indexStore.length * 2));
      idx.set(this.indexStore.subarray(0, this.indexCount));
      this.indexStore = idx;
    }
    const src = form.points, per = form.perWidth, dw = width - form.width, pos = this.positions, an = this.anchors;
    let minX = this.minX, minY = this.minY, maxX = this.maxX, maxY = this.maxY;
    for (let i = 0, o = base * 2; i < src.length; i += 2, o += 2) {
      let x = src[i], y = src[i + 1];
      if (per) (x += per[i] * dw), (y += per[i + 1] * dw);
      const X = cos * x - sin * y + tx, Y = sin * x + cos * y + ty;
      pos[o] = X;
      pos[o + 1] = Y;
      if (X < minX) minX = X;
      if (X > maxX) maxX = X;
      if (Y < minY) minY = Y;
      if (Y > maxY) maxY = Y;
      if (an) (an[o] = this.ax), (an[o + 1] = this.ay);
    }
    this.minX = minX, this.minY = minY, this.maxX = maxX, this.maxY = maxY;
    this.colorStore.set(form.colors, base);
    const idx = this.indexStore, fi = form.indices;
    for (let i = 0, o = this.indexCount; i < fi.length; i++, o++) idx[o] = fi[i] + base;
    this.vertexCount = need;
    this.indexCount = needIdx;
  }

  override _render(renderer: PIXI.Renderer) {
    this.finishPoly();
    if (!this.indexCount) return;
    this.posBuffer.update(this.positions.subarray(0, this.vertexCount * 2));
    this.colorBuffer.update(this.colorStore.subarray(0, this.vertexCount));
    if (this.anchorBuffer && this.anchors) this.anchorBuffer.update(this.anchors.subarray(0, this.vertexCount * 2));
    this.indexBuffer.update(this.indexStore.subarray(0, this.indexCount));
    renderer.batch.flush();
    program ??= PIXI.Program.from(vertex, fragment, "yage-retained-graphics");
    this.shader ??= new PIXI.Shader(program, { tint: new Float32Array([1, 1, 1, 1]) });
    const shader = this.shader;
    shader.uniforms.translationMatrix = this.transform.worldTransform;
    PIXI.Color.shared.setValue((this as unknown as Internals)._tintColor).premultiply(this.worldAlpha).toArray(shader.uniforms.tint);
    renderer.shader.bind(shader);
    renderer.geometry.bind(this.mesh, shader);
    renderer.state.set((this as unknown as { state: PIXI.State }).state);
    renderer.geometry.draw(PIXI.DRAW_MODES.TRIANGLES, this.indexCount, 0);
  }

  override _calculateBounds() {
    this.finishPoly();
    if (this.vertexCount) (this as unknown as Internals)._bounds.addFrame(this.transform, this.minX, this.minY, this.maxX, this.maxY);
  }

  /** The drawn triangles since the last clear: positions, packed colours, indices (views, valid until the next draw). */
  triangles() {
    this.finishPoly();
    return { positions: this.positions.subarray(0, this.vertexCount * 2), colors: this.colorStore.subarray(0, this.vertexCount), indices: this.indexStore.subarray(0, this.indexCount), anchors: this.anchors?.subarray(0, this.vertexCount * 2) ?? null };
  }

  override destroy(options?: PIXI.IDestroyOptions | boolean) {
    this.mesh.destroy();
    super.destroy(options);
  }
}
