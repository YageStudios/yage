/**
 * World-space street-corridor driving mask for `StaticSet` / `SeeThrough`.
 *
 * Represents the active driving corridor as an ordered polyline of ground-level street stations
 * `[x, y, halfRoad, strength]` in world pixels. Inside the ground-level street width
 * (`dist <= halfRoad`), roof pixels take the full per-pixel longitudinal `strength` with zero
 * lateral taper; outside the street edge (`dist > halfRoad`), the mask tapers C1-smoothly to 0
 * over `taper` world pixels, producing a single seamless curtain across adjoining parcels of
 * arbitrary orientation and setback.
 */

/** Maximum corridor polyline points uploaded per building draw call (WebGL1 uniform budget safe). */
export const DRIVING_MASK_MAX_POINTS = 32;
/** Minimum driving mask strength treated as active. */
export const DRIVING_MASK_EPS = 0.004;
/** Default outward taper width (world px) strictly outside the ground-level street edge. */
export const DRIVING_MASK_DEFAULT_TAPER = 24;

const INITIAL_CAPACITY = 128;

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = (x - edge0) / (edge1 - edge0);
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
};

/**
 * Retained zero-GC street-corridor polyline for GPU driving cutouts.
 * Each station occupies 4 floats in `points`: `[cx, cy, halfRoad, strength]`.
 */
export class DrivingCorridorMask {
  points = new Float32Array(INITIAL_CAPACITY * 4);
  count = 0;
  taper = DRIVING_MASK_DEFAULT_TAPER;
  maxReach = 0;
  minX = 0;
  minY = 0;
  maxX = 0;
  maxY = 0;

  clear(): void {
    this.count = 0;
    this.maxReach = 0;
    this.minX = this.minY = this.maxX = this.maxY = 0;
  }

  /**
   * Copies `count` stations (`points[0 .. count*4-1]`, packed as `[x, y, halfRoad, strength]`)
   * and outward `taper` (world px). Returns whether the corridor is active (`count >= 2` and
   * at least one station has strength > `DRIVING_MASK_EPS`).
   */
  set(points: ArrayLike<number>, count: number, taper = DRIVING_MASK_DEFAULT_TAPER): boolean {
    if (count < 2) {
      this.clear();
      return false;
    }
    const needed = count * 4;
    if (this.points.length < needed) {
      let cap = this.points.length;
      while (cap < needed) cap *= 2;
      this.points = new Float32Array(cap);
    }
    const dst = this.points;
    const clampedTaper = taper > 1 ? taper : 1;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxHalfRoad = 0;
    let maxStrength = 0;
    for (let i = 0; i < count; i++) {
      const k = i * 4;
      const x = points[k];
      const y = points[k + 1];
      const r = points[k + 2] > 0 ? points[k + 2] : 0;
      const rawS = points[k + 3];
      const s = rawS > 1 ? 1 : rawS < 0 ? 0 : rawS;
      dst[k] = x;
      dst[k + 1] = y;
      dst[k + 2] = r;
      dst[k + 3] = s;
      const reach = r + clampedTaper;
      if (x - reach < minX) minX = x - reach;
      if (x + reach > maxX) maxX = x + reach;
      if (y - reach < minY) minY = y - reach;
      if (y + reach > maxY) maxY = y + reach;
      if (r > maxHalfRoad) maxHalfRoad = r;
      if (s > maxStrength) maxStrength = s;
    }
    if (maxStrength <= DRIVING_MASK_EPS) {
      this.clear();
      return false;
    }
    this.count = count;
    this.taper = clampedTaper;
    this.maxReach = maxHalfRoad + clampedTaper;
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;
    return true;
  }

  /**
   * Packs corridor stations relevant to a building's world bounds `[boundsMinX..boundsMaxX] x
   * [boundsMinY..boundsMaxY]` into `out` shifted by `(-originX, -originY)` so the fragment shader
   * operates in high-precision building-relative coordinates. Returns the number of points written
   * (`0` if disjoint, otherwise `2..DRIVING_MASK_MAX_POINTS`).
   */
  upload(
    originX: number,
    originY: number,
    boundsMinX: number,
    boundsMinY: number,
    boundsMaxX: number,
    boundsMaxY: number,
    out: Float32Array,
  ): number {
    const n = this.count;
    if (n < 2) return 0;
    if (
      boundsMaxX < this.minX ||
      boundsMinX > this.maxX ||
      boundsMaxY < this.minY ||
      boundsMinY > this.maxY
    ) {
      return 0;
    }
    const src = this.points;
    const taper = this.taper;
    let first = -1;
    let last = -1;
    for (let i = 0; i < n - 1; i++) {
      const a = i * 4;
      const b = a + 4;
      if (src[a + 3] <= DRIVING_MASK_EPS && src[b + 3] <= DRIVING_MASK_EPS) continue;
      const reach = (src[a + 2] > src[b + 2] ? src[a + 2] : src[b + 2]) + taper;
      const sx0 = (src[a] < src[b] ? src[a] : src[b]) - reach;
      const sx1 = (src[a] > src[b] ? src[a] : src[b]) + reach;
      const sy0 = (src[a + 1] < src[b + 1] ? src[a + 1] : src[b + 1]) - reach;
      const sy1 = (src[a + 1] > src[b + 1] ? src[a + 1] : src[b + 1]) + reach;
      if (boundsMaxX < sx0 || boundsMinX > sx1 || boundsMaxY < sy0 || boundsMinY > sy1) continue;
      if (first < 0) first = i;
      last = i + 1;
    }
    if (first < 0 || last <= first) return 0;
    const span = last - first + 1;
    if (span <= DRIVING_MASK_MAX_POINTS) {
      for (let i = 0; i < span; i++) {
        const sk = (first + i) * 4;
        const dk = i * 4;
        out[dk] = src[sk] - originX;
        out[dk + 1] = src[sk + 1] - originY;
        out[dk + 2] = src[sk + 2];
        out[dk + 3] = src[sk + 3];
      }
      return span;
    }
    const maxSegments = DRIVING_MASK_MAX_POINTS - 1;
    const srcSpan = last - first;
    for (let i = 0; i < DRIVING_MASK_MAX_POINTS; i++) {
      const idx = first + Math.round((i * srcSpan) / maxSegments);
      const sk = idx * 4;
      const dk = i * 4;
      out[dk] = src[sk] - originX;
      out[dk + 1] = src[sk + 1] - originY;
      out[dk + 2] = src[sk + 2];
      out[dk + 3] = src[sk + 3];
    }
    return DRIVING_MASK_MAX_POINTS;
  }
}

/**
 * Exact CPU reference implementation of the GPU driving-corridor fragment mask at world `(wx, wy)`.
 * Returns fade strength in `[0, 1]` (`0` = fully opaque, `1` = fully transparent).
 */
export const evaluateDrivingMask = (mask: DrivingCorridorMask, wx: number, wy: number): number => {
  const n = mask.count;
  if (n < 2) return 0;
  const pts = mask.points;
  const taper = mask.taper > 1 ? mask.taper : 1;
  let fade = 0;
  let nearest = Infinity;
  let px = pts[0];
  let py = pts[1];
  let pr = pts[2];
  let ps = pts[3];
  for (let i = 1; i < n; i++) {
    const k = i * 4;
    const cx = pts[k];
    const cy = pts[k + 1];
    const cr = pts[k + 2];
    const cs = pts[k + 3];
    const abx = cx - px;
    const aby = cy - py;
    const lenSq = abx * abx + aby * aby;
    let t = 0;
    if (lenSq > 1e-4) {
      t = ((wx - px) * abx + (wy - py) * aby) / lenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const dx = wx - (px + abx * t);
    const dy = wy - (py + aby * t);
    const dist = Math.hypot(dx, dy);
    const halfRoad = pr + (cr - pr) * t;
    const strength = ps + (cs - ps) * t;
    const lateral = 1 - smoothstep(0, taper, dist - halfRoad);
    const sample = strength * lateral;
    if (dist < nearest) {
      nearest = dist;
      fade = sample;
    }
    px = cx;
    py = cy;
    pr = cr;
    ps = cs;
  }
  return fade;
};
