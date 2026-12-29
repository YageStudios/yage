import * as PIXI from "pixi.js";

const LIMIT = 1024;

/** Draw records belong to one geometry. Reusing them preserves each shape's style snapshot and
 * perimeter scratch across clears; the cap prevents a transient huge graphic retaining every row. */
export class GraphicsRows {
  private readonly rows: PIXI.GraphicsData[] = [];
  private next = 0;

  clear() { this.next = 0; }

  take(shape: PIXI.IShape, fill: PIXI.FillStyle, line: PIXI.LineStyle, matrix: PIXI.Matrix) {
    const at = this.next++;
    let row = this.rows[at];
    if (!row) {
      row = new PIXI.GraphicsData(shape, new PIXI.FillStyle(), new PIXI.LineStyle(), matrix);
      if (at < LIMIT) this.rows[at] = row;
    }
    row.shape = shape; row.type = shape.type; row.matrix = matrix;
    if (row.holes.length) row.holes.length = 0;
    copyFill(row.fillStyle, fill);
    copyFill(row.lineStyle, line);
    const to = row.lineStyle;
    to.width = line.width; to.alignment = line.alignment; to.native = line.native;
    to.cap = line.cap; to.join = line.join; to.miterLimit = line.miterLimit;
    return row;
  }
}

function copyFill(to: PIXI.FillStyle, from: PIXI.FillStyle) {
  to.color = from.color; to.alpha = from.alpha; to.texture = from.texture;
  to.matrix = from.matrix; to.visible = from.visible;
}
