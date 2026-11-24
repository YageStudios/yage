import type { Opening } from "./statics";
import type { Point } from "./vector";

/** One outer ring followed by courtyard rings, in a static's local world units. */
export type StaticFootprint = readonly (readonly Point[])[];
export type DepthSlab = { corners: Point[]; near: Point[] };
const EPS = 1e-7;

/** Whether the footprint is just the w × h rectangle from the origin (one ring, its four corners), so the rectangle's own paths, overhang and all, stand for it. */
export const footprintIsRectangle = (rings: StaticFootprint, w: number, h: number) => {
  if (rings.length !== 1 || rings[0].length !== 4) return false;
  const corners = [[0, 0], [w, 0], [w, h], [0, h]];
  return corners.every(([x, y]) => rings[0].some((p) => Math.abs(p.x - x) <= 1e-4 && Math.abs(p.y - y) <= 1e-4));
};

/** Even-odd containment includes the perimeter, so a point on a wall belongs to its building. */
export const footprintContains = (rings: StaticFootprint, point: Point) => {
  const p = POINTS;
  (p[0] = point.x), (p[1] = point.y);
  return footprintContainsAt(rings, p, 0);
};

/** Points handed to the array variants by the Point ones. */
const POINTS = new Float64Array(4);

/**
 * footprintContains for the point (p[i], p[i + 1]): read from a scratch array, so a point worked out
 * per frame crosses no call as a boxed number (yage AGENTS.md, zero GC).
 */
export const footprintContainsAt = (rings: StaticFootprint, p: Float64Array, i0: number) => {
  const px = p[i0],
    py = p[i0 + 1];
  let inside = false;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[j],
        b = ring[i];
      const cross = (px - a.x) * (b.y - a.y) - (py - a.y) * (b.x - a.x);
      if (
        Math.abs(cross) <= EPS &&
        px >= Math.min(a.x, b.x) - EPS &&
        px <= Math.max(a.x, b.x) + EPS &&
        py >= Math.min(a.y, b.y) - EPS &&
        py <= Math.max(a.y, b.y) + EPS
      )
        return true;
      if (a.y > py !== b.y > py && px < a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y)) inside = !inside;
    }
  }
  return inside;
};

/** Whether the screen-down segment meets the footprint, including concave edges and holes. */
export const footprintCovers = (rings: StaticFootprint, from: Point, to: Point) => {
  const p = POINTS;
  (p[0] = from.x), (p[1] = from.y), (p[2] = to.x), (p[3] = to.y);
  return footprintCoversAt(rings, p, 0, 2);
};

/** footprintCovers for the segment from (p[i], p[i + 1]) to (p[j], p[j + 1]); see footprintContainsAt. */
export const footprintCoversAt = (rings: StaticFootprint, p: Float64Array, i0: number, j0: number) => {
  if (footprintContainsAt(rings, p, i0) || footprintContainsAt(rings, p, j0)) return true;
  const fx = p[i0],
    fy = p[i0 + 1];
  const dx = p[j0] - fx,
    dy = p[j0 + 1] - fy;
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i],
        b = ring[(i + 1) % ring.length];
      const ex = b.x - a.x,
        ey = b.y - a.y,
        det = dx * ey - dy * ex;
      if (Math.abs(det) <= EPS) continue;
      const ax = a.x - fx,
        ay = a.y - fy;
      const t = (ax * ey - ay * ex) / det,
        u = (ax * dy - ay * dx) / det;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return true;
    }
  }
  return false;
};

/**
 * Exact vertical silhouette strips of a polygon extruded screen-up by rise. Each disconnected
 * column keeps its own near edge: a courtyard or alley must not inherit the enclosing box's depth.
 * Cuts include where the rising roof bridges a gap, since the silhouette changes topology there.
 */
export const footprintSlabs = (rings: StaticFootprint, angle: number, rise = 0, reach = 0, openings: readonly Opening[] = []) => {
  const c = Math.cos(angle),
    s = Math.sin(angle);
  const rotated = rings.map((ring) => ring.map(({ x, y }) => ({ x: x * c - y * s, y: x * s + y * c })));
  const ways = openings.map(o => ({ x: o.x * c - o.y * s, y: o.x * s + o.y * c, half: o.half + reach }));
  const edges: { x0: number; x1: number; m: number; b: number }[] = [];
  const cuts: number[] = ways.flatMap(o => [o.x - o.half, o.x + o.half]);
  for (const ring of rotated)
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i],
        b = ring[(i + 1) % ring.length];
      cuts.push(a.x);
      if (Math.abs(a.x - b.x) <= EPS) continue;
      const m = (b.y - a.y) / (b.x - a.x);
      edges.push({ x0: Math.min(a.x, b.x), x1: Math.max(a.x, b.x), m, b: a.y - m * a.x });
    }
  if (rise > 0)
    for (const a of edges)
      for (const b of edges) {
        if (Math.abs(a.m - b.m) <= EPS) continue;
        const x = (b.b - a.b + rise) / (a.m - b.m);
        if (x > Math.max(a.x0, b.x0) + EPS && x < Math.min(a.x1, b.x1) - EPS) cuts.push(x);
      }
  cuts.sort((a, b) => a - b);
  const xs = cuts.filter((x, i) => !i || x - cuts[i - 1] > EPS);
  const local = ({ x, y }: Point): Point => ({ x: x * c + y * s, y: -x * s + y * c });
  const slabs: (DepthSlab & { left: number; right: number })[] = [];
  for (let i = 0; i + 1 < xs.length; i++) {
    const x0 = xs[i],
      x1 = xs[i + 1],
      mid = (x0 + x1) / 2;
    const crossing = edges.filter((e) => mid > e.x0 && mid < e.x1).sort((a, b) => a.m * mid + a.b - b.m * mid - b.b);
    for (let j = 0; j + 1 < crossing.length; j += 2) {
      const top = crossing[j];
      let bottom = crossing[j + 1];
      while (j + 3 < crossing.length && crossing[j + 2].m * mid + crossing[j + 2].b - rise <= bottom.m * mid + bottom.b + EPS) {
        j += 2;
        bottom = crossing[j + 1];
      }
      const y = (edge: typeof top, x: number) => edge.m * x + edge.b;
      // A sprite's feet have one depth; use the shallower end of its width on this column's edge.
      // A doorway changes only the occupied column containing its threshold, never a courtyard gap.
      const opening = ways.find(o => Math.abs(mid - o.x) < o.half && o.y >= y(top, mid) - EPS && o.y <= y(bottom, mid) + EPS);
      const near = (x: number) => opening?.y ?? Math.min(y(bottom, Math.max(x0, x - reach)), y(bottom, Math.min(x1, x + reach)));
      const a = { x: x0, y: near(x0) },
        b = { x: x1, y: near(x1) };
      slabs.push({
        left: top.x0, right: top.x1,
        corners: [
          { x: x0, y: y(top, x0) - rise },
          { x: x1, y: y(top, x1) - rise },
          { x: x1, y: y(bottom, x1) },
          { x: x0, y: y(bottom, x0) },
        ].map(local),
        near: [a, b, b, a].map(local),
      });
    }
  }
  return slabs;
};
