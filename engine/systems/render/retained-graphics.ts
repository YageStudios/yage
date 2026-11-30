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
 * a setMatrix other than a shift (ChunkScene.anchor's) throw. Drawn with one draw call through `shader` (its own colour shader if none).
 * With `anchor`, each vertex also carries the point last given to `at` (aAnchor), e.g. the foot
 * an animal's depth is taken from.
 */
const GRID = 1024;
const CAPS: Record<string, number> = { butt: 0, round: 1, square: 2 };
const JOINS: Record<string, number> = { miter: 0, round: 1, bevel: 2 };
/** Forms kept at most: past this, the quarter least recently drawn are dropped (built again if drawn). */
const KEEP = 8192;

/**
 * points at width `width`; each vertex moves by `perWidth` per unit of line width (null: no stroke). A form
 * built directly (plain rgb colours) has no colours: its first `fillVerts` vertices take the fill's colour
 * and the rest the line's, as drawn, so a shape whose colour or alpha changes (a lamp brightening as a car
 * brakes) is the same form, not a new one tessellated every frame.
 */
type Form = { used: number; key: Float64Array; points: Float32Array; perWidth: Float32Array | null; width: number; colors: Uint32Array | null; fillVerts: number; indices: Uint32Array };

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
  // Within V8's small-integer range (31 bits): a larger key would be boxed for every Map lookup.
  return h & 0x3fffffff;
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

/**
 * A fill or line style, its fractions in a Float64Array: V8 keeps object fields tagged, so a width or
 * alpha set on a field (Pixi's own styles, or any object) allocates a number each time.
 */
class Style {
  /** Alpha, width, alignment, miter limit: read straight from here in the draw path (a getter not inlined returns its double boxed). */
  readonly n = new Float64Array([1, 0, 0.5, 10]);
  visible = false;
  color = 0;
  native = false;
  cap = PIXI.LINE_CAP.BUTT;
  join = PIXI.LINE_JOIN.MITER;
  get alpha() {
    return this.n[0];
  }
  set alpha(v: number) {
    this.n[0] = v;
  }
  get width() {
    return this.n[1];
  }
  set width(v: number) {
    this.n[1] = v;
  }
  get alignment() {
    return this.n[2];
  }
  set alignment(v: number) {
    this.n[2] = v;
  }
  get miterLimit() {
    return this.n[3];
  }
  set miterLimit(v: number) {
    this.n[3] = v;
  }
  /** Width, alpha, alignment and miter limit, as a pen holds them. */
  set(pen: Float64Array) {
    const n = this.n;
    (n[1] = pen[0]), (n[0] = pen[1]), (n[2] = pen[2]), (n[3] = pen[3]);
  }
  reset() {
    this.visible = false;
    this.color = 0;
    this.native = false;
    this.cap = PIXI.LINE_CAP.BUTT;
    this.join = PIXI.LINE_JOIN.MITER;
    const n = this.n;
    (n[0] = 1), (n[1] = 0), (n[2] = 0.5), (n[3] = 10);
  }
}
/** Pixi's fill and line styles for a Style (made only to tessellate a new form, or when asked for). */
const intoFill = (s: Style, f = new PIXI.FillStyle()) => {
  f.reset();
  if (s.visible) (f.visible = true), (f.color = s.color), (f.alpha = s.alpha);
  return f;
};
const intoLine = (s: Style, l = new PIXI.LineStyle()) => {
  l.reset();
  if (!s.visible) return l;
  l.visible = true;
  l.width = s.width, l.color = s.color, l.alpha = s.alpha, l.alignment = s.alignment, l.native = s.native;
  l.cap = s.cap, l.join = s.join, l.miterLimit = s.miterLimit;
  return l;
};

const { FILL_COMMANDS, buildLine } = PIXI.graphicsUtils;
/** What Pixi's builders write into (the points and indices of a GraphicsGeometry, nothing else). */
type Sink = PIXI.GraphicsGeometry & { points: number[]; indices: number[] };
const sink = () => ({ points: [], indices: [], closePointEps: 1e-4 }) as unknown as Sink;

/** Through Pixi's own geometry (any shape Pixi's builders do not take straight: native lines, colours that are not plain rgb). */
const tessellate = (shape: PIXI.IShape, fill: Style, line: Style, width: number) => {
  scratch.clear();
  const l = intoLine(line);
  if (l.visible) l.width = width;
  scratch.drawShape(shape, intoFill(fill), l);
  scratch.updateBatches();
  const out = { points: scratch.points.slice(), colors: scratch.colors.slice(), indices: scratch.indices.slice() };
  scratch.clear();
  return out;
};
const sameList = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Whether a form for these styles is built directly, its colours set as it is placed (build). */
const direct = (fill: Style, line: Style) => isRgb(fill.color) && isRgb(line.color) && !(line.visible && line.native);

const pushStyles = (fill: Style, line: Style) => {
  const k = key;
  // A direct form's colours are set as it is placed: colour and alpha are not part of its key.
  const colored = !direct(fill, line);
  k[keyN++] = colored ? 1 : 0;
  if (fill.visible) {
    k[keyN++] = 1;
    if (colored) (k[keyN++] = fill.color), (k[keyN++] = fill.n[0]);
  } else k[keyN++] = 0;
  if (line.visible) {
    const n = line.n;
    k[keyN++] = 1;
    // octave(width), written out: a call not inlined would box the width passed and the octave returned.
    k[keyN++] = Math.round(Math.log2(n[1]));
    if (colored) (k[keyN++] = line.color), (k[keyN++] = n[0]);
    k[keyN++] = n[2];
    k[keyN++] = CAPS[line.cap] ?? 0;
    k[keyN++] = JOINS[line.join] ?? 0;
    k[keyN++] = n[3];
  } else k[keyN++] = 0;
};

/** Pixi's GraphicsGeometry.updateBatches for one shape, without its batching, colour round trips and packed vertex buffer:
 * the shape's points, its fill (triangulated once), then its stroke at `width`, and the stroke again beside it. */
const buildDirect = (make: () => PIXI.IShape, fill: Style, line: Style, width: number): Form => {
  const shape = make(), l = intoLine(line);
  if (l.visible) l.width = width;
  const data = new PIXI.GraphicsData(shape, intoFill(fill), l), command = FILL_COMMANDS[shape.type];
  command.build(data);
  const at = sink();
  if (fill.visible) command.triangulate(data, at);
  const fillVerts = at.points.length / 2, fillIdx = at.indices.length;
  if (l.visible) buildLine(data, at);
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
  return { used: 0, key: key.slice(0, keyN), points, perWidth, width, colors: null, fillVerts, indices: new Uint32Array(at.indices) };
};

const build = (make: () => PIXI.IShape, fill: Style, line: Style): Form => {
  retainedStats.built++;
  const width = line.visible ? 2 ** octave(line.width) : 0;
  if (direct(fill, line)) return buildDirect(make, fill, line, width);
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
  return { used: 0, key: key.slice(0, keyN), points: Float32Array.from(at.points), perWidth, width, colors: Uint32Array.from(at.colors), fillVerts: 0, indices: Uint32Array.from(at.indices) };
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
const formFor = (fill: Style, line: Style) => {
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

/**
 * Where the shape being drawn goes (its turn as cos and sin, its offset) and its line width, handed to
 * placeKept and place through here: a call that is not inlined would box each double passed to it.
 */
const motion = new Float64Array(5);

type Internals = { _fillStyle: PIXI.FillStyle; _lineStyle: PIXI.LineStyle; _matrix: PIXI.Matrix | null; _holeMode: boolean; _bounds: PIXI.Bounds; _tintColor: PIXI.Color };

type Store = Float32Array | Uint32Array;
/** Each store's views from its start, one per power-of-two length: kept so an upload needs no new view. */
const spans = new WeakMap<Store, Store[]>();
/**
 * The first `n` (or up to twice as many) of a store, as a view kept from frame to frame: a fresh subarray
 * every upload is garbage every frame. What lies past `n` is uploaded but never indexed.
 */
const span = (store: Store, n: number): Store => {
  const k = n <= 1 ? 0 : 32 - Math.clz32(n - 1);
  if (1 << k >= store.length) return store;
  let views = spans.get(store);
  if (!views) spans.set(store, (views = []));
  return (views[k] ??= store.subarray(0, 1 << k));
};

export class RetainedGraphics extends LeanGraphics {
  private positions = new Float32Array(1024);
  private colorStore = new Uint32Array(512);
  private anchors: Float32Array | null;
  private indexStore = new Uint32Array(1024);
  private vertexCount = 0;
  private indexCount = 0;
  /** The anchor (x, y), then the bounds drawn (min x, min y, max x, max y): V8 keeps object fields tagged, so doubles set there each draw would allocate. */
  private readonly box = new Float64Array([0, 0, Infinity, Infinity, -Infinity, -Infinity]);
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
    this.box[0] = x;
    this.box[1] = y;
    return this;
  }

  /** at(shape[0], shape[1]), for a caller that computes the point (a double passed to a call that is not inlined is boxed). */
  atShape() {
    this.finishPoly();
    this.box[0] = this.shape[0];
    this.box[1] = this.shape[1];
    return this;
  }

  /** Vertices drawn since the last clear. */
  get vertices() {
    return this.vertexCount;
  }

  override clear() {
    super.clear();
    this.fillNow?.reset();
    this.lineNow?.reset();
    this.pathOpen = false;
    this.pathN = 0;
    this.vertexCount = this.indexCount = 0;
    const box = this.box;
    (box[2] = box[3] = Infinity), (box[4] = box[5] = -Infinity);
    return this;
  }

  /** Shapes handed to drawShape, set again for every draw (drawShape keeps none of them). */
  private readonly rect = new PIXI.Rectangle();
  private readonly rrec = new PIXI.RoundedRectangle();
  /** The open path (Pixi's currentPath, which moveTo and every style change would make anew), flat points. */
  private path = new Float64Array(256);
  private pathN = 0;
  private pathOpen = false;
  private pathClosed = false;

  /** The fill and line drawn with (Pixi's own, the fill and line getters, are set from them when read). */
  private readonly fillNow = new Style();
  private readonly lineNow = new Style();

  override get fill() {
    return intoFill(this.fillNow, (this as unknown as Internals)._fillStyle);
  }

  override get line() {
    return intoLine(this.lineNow, (this as unknown as Internals)._lineStyle);
  }

  /** Starts the key with the shape's type and styles; false when nothing would be drawn. */
  private styled(type: number) {
    const self = this as unknown as Internals;
    const fill = this.fillNow, line = this.lineNow;
    const m = self._matrix;
    if (self._holeMode || (m && (m.a !== 1 || m.b !== 0 || m.c !== 0 || m.d !== 1))) throw new Error("RetainedGraphics: holes and setMatrix (but a shift) are not supported");
    if (!fill.visible && !line.visible) return false;
    if (line.visible && line.native) throw new Error("RetainedGraphics: untextured, non-native shapes only");
    keyN = 0;
    room(16);
    key[keyN++] = type;
    pushStyles(fill, line);
    return true;
  }

  /** Places the kept form for the key at `motion` (its first four values, as set by the caller). */
  private placeKept() {
    const line = this.lineNow;
    motion[4] = line.visible ? line.n[1] : 0;
    this.place(formFor(this.fillNow, line));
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
    (motion[0] = cos), (motion[1] = sin), (motion[2] = tx), (motion[3] = ty);
    this.placeKept();
    return this;
  }

  override drawShape(shape: PIXI.IShape): this {
    switch (shape.type) {
      case PIXI.SHAPES.POLY: {
        const poly = shape as PIXI.Polygon;
        return this.polygon(poly.points, poly.points.length, poly.closeStroke);
      }
      case PIXI.SHAPES.CIRC: {
        const c = shape as PIXI.Circle, at = this.shape;
        (at[0] = c.x), (at[1] = c.y), (at[2] = c.radius);
        return this.circleAt();
      }
      case PIXI.SHAPES.ELIP: {
        const e = shape as PIXI.Ellipse, at = this.shape;
        (at[0] = e.x), (at[1] = e.y), (at[2] = e.width), (at[3] = e.height);
        return this.ellipseAt();
      }
      case PIXI.SHAPES.RECT: {
        const r = shape as PIXI.Rectangle;
        if (!this.styled(shape.type)) return this;
        (key[keyN++] = snap(r.width)), (key[keyN++] = snap(r.height));
        (motion[0] = 1), (motion[1] = 0), (motion[2] = r.x), (motion[3] = r.y);
        this.placeKept();
        return this;
      }
      case PIXI.SHAPES.RREC: {
        const r = shape as PIXI.RoundedRectangle;
        if (!this.styled(shape.type)) return this;
        (key[keyN++] = snap(r.width)), (key[keyN++] = snap(r.height)), (key[keyN++] = snap(r.radius));
        (motion[0] = 1), (motion[1] = 0), (motion[2] = r.x), (motion[3] = r.y);
        this.placeKept();
        return this;
      }
      default:
        throw new Error(`RetainedGraphics: shape type ${(shape as PIXI.IShape).type}`);
    }
  }

  override drawCircle(x: number, y: number, radius: number) {
    const at = this.shape;
    (at[0] = x), (at[1] = y), (at[2] = radius);
    return this.circleAt();
  }

  override drawEllipse(x: number, y: number, width: number, height: number) {
    const at = this.shape;
    (at[0] = x), (at[1] = y), (at[2] = width), (at[3] = height);
    return this.ellipseAt();
  }

  /**
   * Where circleAt and ellipseAt draw: x, y, then the radius (or the half width and half height). A
   * caller computing them writes them here: a double passed to a call that is not inlined is boxed.
   */
  readonly shape = new Float64Array(4);

  /** drawCircle at shape[0, 3): x, y, radius. */
  circleAt() {
    if (!this.styled(PIXI.SHAPES.CIRC)) return this;
    const at = this.shape;
    // snap, written out (a call not inlined returns its double boxed).
    key[keyN++] = Math.round(at[2] * GRID) / GRID;
    (motion[0] = 1), (motion[1] = 0), (motion[2] = at[0]), (motion[3] = at[1]);
    this.placeKept();
    return this;
  }

  /** drawEllipse at shape[0, 4): x, y, half width, half height. */
  ellipseAt() {
    if (!this.styled(PIXI.SHAPES.ELIP)) return this;
    const at = this.shape;
    (key[keyN++] = Math.round(at[2] * GRID) / GRID), (key[keyN++] = Math.round(at[3] * GRID) / GRID);
    (motion[0] = 1), (motion[1] = 0), (motion[2] = at[0]), (motion[3] = at[1]);
    this.placeKept();
    return this;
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
    const pen = this.pen;
    if (options !== null && typeof options === "object") {
      if (options.texture || options.matrix) throw new Error("RetainedGraphics: untextured, non-native shapes only");
      (pen[0] = options.width ?? 0), (pen[1] = options.alpha ?? NaN), (pen[2] = options.alignment ?? 0.5), (pen[3] = options.miterLimit ?? 10);
      return this.lineOf(options.color ?? 0, options.native ?? false, options.cap ?? PIXI.LINE_CAP.BUTT, options.join ?? PIXI.LINE_JOIN.MITER);
    }
    (pen[0] = options ?? 0), (pen[1] = alpha ?? NaN), (pen[2] = alignment), (pen[3] = 10);
    return this.lineOf(color, native, PIXI.LINE_CAP.BUTT, PIXI.LINE_JOIN.MITER);
  }

  override lineTextureStyle(options?: PIXI.ILineStyleOptions) {
    return this.lineStyle(options);
  }

  /**
   * lineStyle({ width, color, alpha, cap, join }) without the options object (a draw a frame makes
   * thousands). Small enough to be inlined, it hands its numbers on through `pen`: a computed width
   * passed to a call that is not inlined would be boxed.
   */
  stroke(width: number, color: PIXI.ColorSource, alpha = 1, cap = PIXI.LINE_CAP.BUTT, join = PIXI.LINE_JOIN.MITER) {
    this.pen[0] = width;
    return this.strokePen(color, alpha, cap, join);
  }

  /** stroke at the width in pen[0], for a caller that computes widths in a hot loop (it would box each one passed). */
  strokePen(color: PIXI.ColorSource, alpha = 1, cap = PIXI.LINE_CAP.BUTT, join = PIXI.LINE_JOIN.MITER) {
    const pen = this.pen;
    (pen[1] = alpha), (pen[2] = 0.5), (pen[3] = 10);
    return this.lineOf(color, false, cap, join);
  }

  /** The line being set: width, alpha (NaN: the colour's own), alignment, miter limit. */
  readonly pen = new Float64Array(4);

  private lineOf(color: PIXI.ColorSource, native: boolean, cap: PIXI.LINE_CAP, join: PIXI.LINE_JOIN) {
    const pen = this.pen;
    let c: number;
    if (isRgb(color)) {
      c = color;
      if (pen[1] !== pen[1]) pen[1] = 1;
    } else {
      const temp = PIXI.Color.shared.setValue(color);
      c = temp.toNumber();
      if (pen[1] !== pen[1]) pen[1] = temp.alpha;
    }
    if (this.pathOpen) this.startPoly();
    const l = this.lineNow;
    if (!(pen[0] > 0 && pen[1] > 0)) {
      l.reset();
      return this;
    }
    l.visible = true;
    l.set(pen);
    l.color = c, l.native = native, l.cap = cap, l.join = join;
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
    const f = this.fillNow;
    if (!(alpha > 0)) {
      f.reset();
      return this;
    }
    f.visible = true;
    f.color = c, f.alpha = alpha;
    return this;
  }

  /** beginFill in a plain rgb `color` at the alpha in fillPen[0], for a caller that computes the alpha (a double passed to a call that is not inlined is boxed). */
  beginFillPen(color: number) {
    const alpha = this.fillPen[0];
    if (this.pathOpen) this.startPoly();
    const f = this.fillNow;
    if (!(alpha > 0)) {
      f.reset();
      return this;
    }
    f.visible = true;
    (f.color = color), (f.n[0] = alpha);
    return this;
  }

  /** The fill being set by beginFillPen: its alpha. */
  readonly fillPen = new Float64Array(1);

  override beginTextureFill(options?: PIXI.IFillStyleOptions) {
    if (options?.texture && options.texture !== PIXI.Texture.WHITE) throw new Error("RetainedGraphics: untextured, non-native shapes only");
    if (options?.matrix) throw new Error("RetainedGraphics: untextured, non-native shapes only");
    return this.beginFill(options?.color ?? 0xffffff, options?.alpha);
  }

  override endFill() {
    this.finishPoly();
    this.fillNow.reset();
    return this;
  }

  /** Puts a kept form's triangles at `motion` (turn, offset, line width). */
  private place(form: Form) {
    // A shift set with setMatrix (ChunkScene.anchor: world px about a near origin) moves what is placed, and its anchor.
    const shift = (this as unknown as Internals)._matrix, sx = shift ? shift.tx : 0, sy = shift ? shift.ty : 0;
    const cos = motion[0], sin = motion[1], tx = motion[2] + sx, ty = motion[3] + sy, width = motion[4];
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
    const box = this.box, ax = box[0] + sx, ay = box[1] + sy;
    let minX = box[2], minY = box[3], maxX = box[4], maxY = box[5];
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
      if (an) (an[o] = ax), (an[o + 1] = ay);
    }
    (box[2] = minX), (box[3] = minY), (box[4] = maxX), (box[5] = maxY);
    if (form.colors) this.colorStore.set(form.colors, base);
    else {
      // buildDirect's colours: the fill's on its vertices, the line's on the rest.
      const fill = this.fillNow, line = this.lineNow, colors = this.colorStore, fillEnd = base + form.fillVerts;
      if (form.fillVerts) colors.fill(premultiplied(fill.color, fill.n[0]), base, fillEnd);
      if (fillEnd < need) colors.fill(line.visible ? premultiplied(line.color, line.n[0]) : 0, fillEnd, need);
    }
    const idx = this.indexStore, fi = form.indices;
    for (let i = 0, o = this.indexCount; i < fi.length; i++, o++) idx[o] = fi[i] + base;
    this.vertexCount = need;
    this.indexCount = needIdx;
  }

  protected ownedShader: PIXI.Shader | undefined;

  override _render(renderer: PIXI.Renderer) {
    this.finishPoly();
    if (!this.indexCount) return;
    this.posBuffer.update(span(this.positions, this.vertexCount * 2));
    this.colorBuffer.update(span(this.colorStore, this.vertexCount));
    if (this.anchorBuffer && this.anchors) this.anchorBuffer.update(span(this.anchors, this.vertexCount * 2));
    this.indexBuffer.update(span(this.indexStore, this.indexCount));
    renderer.batch.flush();
    program ??= PIXI.Program.from(vertex, fragment, "yage-retained-graphics");
    this.shader ??= this.ownedShader ??= new PIXI.Shader(program, { tint: new Float32Array([1, 1, 1, 1]) });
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
    if (this.vertexCount) (this as unknown as Internals)._bounds.addFrame(this.transform, this.box[2], this.box[3], this.box[4], this.box[5]);
  }

  /** The drawn triangles since the last clear: positions, packed colours, indices (views, valid until the next draw). */
  triangles() {
    this.finishPoly();
    return { positions: this.positions.subarray(0, this.vertexCount * 2), colors: this.colorStore.subarray(0, this.vertexCount), indices: this.indexStore.subarray(0, this.indexCount), anchors: this.anchors?.subarray(0, this.vertexCount * 2) ?? null };
  }

  override destroy(options?: PIXI.IDestroyOptions | boolean) {
    this.ownedShader?.destroy();
    this.ownedShader = undefined;
    this.mesh.destroy();
    super.destroy(options);
  }
}
