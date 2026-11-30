import * as PIXI from "pixi.js";

type Row = { values: Float64Array; length: number; fill: PIXI.Texture; line: PIXI.Texture; cap: PIXI.LINE_CAP; join: PIXI.LINE_JOIN };

/** Exact command comparison for an explicitly bracketed redraw. It retains no caller shapes or
 * matrices: those are often mutated in place. Oversized drawings simply rebuild as usual. */
export class GraphicsRedraw {
  private readonly rows: Row[] = [];
  private readonly key = new Float64Array(320);
  private previous = 0;
  count = 0;
  active = false;
  private changed = true;
  private valid = false;
  private untracked = false;
  private readonly settings = new Float64Array(2);

  reset() { this.valid = false; this.changed = true; this.untracked = true; }

  begin(closePointEps = 1e-4) {
    if (this.active) throw new Error("A retained redraw is already open");
    this.count = 0; this.untracked = false;
    this.changed = !this.valid || this.settings[0] !== closePointEps || this.settings[1] !== PIXI.curves.epsilon;
    this.settings[0] = closePointEps; this.settings[1] = PIXI.curves.epsilon;
    this.active = true;
  }

  record(shape: PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle, matrix: PIXI.Matrix) {
    const at = this.count++;
    if (at >= 1024 || (shape instanceof PIXI.Polygon && shape.points.length > 256)) { this.changed = true; return; }
    const key = this.key;
    key[0] = shape.type;
    let n = 1;
    if (shape instanceof PIXI.Polygon) {
      key[n++] = Number(shape.closeStroke);
      for (let i = 0; i < shape.points.length; i++) key[n++] = shape.points[i];
    } else if (shape instanceof PIXI.Circle) n = circle(shape, key);
    else if (shape instanceof PIXI.Rectangle) n = rectangle(shape, key);
    else if (shape instanceof PIXI.Ellipse) n = ellipse(shape, key);
    else if (shape instanceof PIXI.RoundedRectangle) n = roundedRectangle(shape, key);
    else { this.changed = true; return; }
    key[n++] = fill.color; key[n++] = fill.alpha; key[n++] = Number(fill.visible);
    key[n++] = line.color; key[n++] = line.alpha; key[n++] = Number(line.visible);
    key[n++] = line.width; key[n++] = line.alignment; key[n++] = line.miterLimit; key[n++] = Number(line.native);
    // Matrix presence matters too: a white texture with an identity fill matrix takes Pixi's UV path.
    for (let i = 0; i < 3; i++) {
      const m = i === 0 ? matrix : i === 1 ? fill.matrix : line.matrix;
      key[n++] = Number(!!m);
      if (m) { key[n++] = m.a; key[n++] = m.b; key[n++] = m.c; key[n++] = m.d; key[n++] = m.tx; key[n++] = m.ty; }
    }
    for (let i = 0; i < 2; i++) {
      const texture = i ? line.texture : fill.texture, frame = texture.frame, base = texture.baseTexture;
      key[n++] = frame.x; key[n++] = frame.y; key[n++] = frame.width; key[n++] = frame.height;
      key[n++] = base.width; key[n++] = base.height; key[n++] = base.uid;
    }
    let row = this.rows[at];
    if (!row || row.values.length < n) {
      row = { values: new Float64Array(n), length: n, fill: fill.texture, line: line.texture, cap: line.cap, join: line.join };
      this.rows[at] = row; this.changed = true;
    }
    if (row.length !== n) {
      row.length = n;
      this.changed = true;
    }
    if (row.fill !== fill.texture || row.line !== line.texture || row.cap !== line.cap || row.join !== line.join) this.changed = true;
    row.fill = fill.texture; row.line = line.texture; row.cap = line.cap; row.join = line.join;
    for (let i = 0; i < n; i++) {
      if (row.values[i] !== key[i]) this.changed = true;
      row.values[i] = key[i];
    }
  }

  finish() {
    this.active = false;
    const changed = this.changed || this.count !== this.previous;
    this.previous = this.count; this.valid = !this.untracked;
    return changed;
  }
}

// Separate shape readers keep V8's field loads monomorphic; mixed double fields otherwise box.
function circle(shape: PIXI.Circle, key: Float64Array) {
  key[1] = shape.x; key[2] = shape.y; key[3] = shape.radius;
  return 4;
}
function rectangle(shape: PIXI.Rectangle, key: Float64Array) {
  key[1] = shape.x; key[2] = shape.y; key[3] = shape.width; key[4] = shape.height;
  return 5;
}
function ellipse(shape: PIXI.Ellipse, key: Float64Array) {
  key[1] = shape.x; key[2] = shape.y; key[3] = shape.width; key[4] = shape.height;
  return 5;
}
function roundedRectangle(shape: PIXI.RoundedRectangle, key: Float64Array) {
  key[1] = shape.x; key[2] = shape.y; key[3] = shape.width; key[4] = shape.height; key[5] = shape.radius;
  return 6;
}
