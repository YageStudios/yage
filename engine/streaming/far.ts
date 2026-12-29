/**
 * Far-off static instances as one picture a chunk (ChunkScene's `farBake`).
 *
 * Zoomed far out a city's buildings are thousands of containers and hundreds of thousands of
 * vector shapes, each re-batched every frame for a building a few pixels wide. Below `below` zoom
 * each chunk is rendered once into a texture of its own and drawn as one sprite: exactly the chunk,
 * cut at its edges, with every instance that reaches into it (`pad` past its bounds, for what draws
 * past them) stacked as the scene stacks them, under parts then over parts by depth. Pictures never
 * overlap, so none stacks wrongly against another, and they draw over every static instance: an
 * instance shown as it is under a picture is drawn there by the picture just the same. An instance
 * is hidden (StaticSet.cull) while every chunk it reaches has a picture with it in. A chunk without
 * a picture yet shows its instances as they are, so nothing goes blank while pictures are made:
 * nearest the view's centre first, within the frame's shared budget (yage/game/FrameBudget), at
 * least one a frame. Pictures are made at the screen's density (halving down from `resolution` as the
 * zoom does), all of them within a byte budget, and kept a few seconds after the zoom leaves their range.
 *
 * A chunk's picture is made again when an instance reaching it is added, built or dropped, or when the
 * display tree under one changes (a child added or removed anywhere in it): after the view's missing
 * pictures, and no sooner than REBAKE_MS after it was last made. Light never makes one again: a
 * picture is drawn unlit and takes the scene's tint as it shows, and its night-lit windows
 * (statics.ts nightLit) are a second picture shown at the scene's glow (setGlow) as it is now.
 * Re-made per chunk as the light moved, pictures beside each other held light from moments apart:
 * at dusk the buildings stepped brighter or darker a chunk's square at a time. Until then a chunk an instance built, changed or
 * dropped since reaches keeps showing its picture as it was until the new one is made
 * (a picture on screen is only ever swapped for its next one, never hidden: hidden, the chunk
 * flickered to what is under it); a chunk shows as it is
 * only while an instance's over part in
 * it is faded (a roof someone is inside): the inside stacks with the walls around it as the scene
 * does. Other in-place changes are not seen: from that far they don't show.
 */
import * as PIXI from "pixi.js";
import { frameUs, withinFrameUs } from "../game/FrameBudget";
import { depthMesh, isEmissive, isNightLit, SILHOUETTES, tintTree } from "./statics";
import type { Rect } from "./vector";
import { chunkKey, chunkX, chunkY } from "./coord";
import { ChunkMap } from "./chunk-map";
import { empty } from "yage/utils/empty";

export type FarBakeOptions = {
  /** Zoom (screen px per world unit) under which chunks show their pictures. */
  below: number;
  /**
   * The most texture px per world unit a picture gets (default `below` times the renderer's
   * resolution, at most 0.25). Pictures are made at the screen's own density under it, halving as the
   * zoom does (see `level`), so a wide view holds many small pictures rather than many full ones.
   */
  resolution?: number;
  /** Zoom where fine roof detail reaches full opacity. Below it, plan roofs carry the widest views. */
  roofDetailZoom?: number;
  /** Bytes the pictures may hold in all (default 192 MiB): the view's ring gets coarser to fit, and pictures off it go first. */
  bytes?: number;
  /** World units past its bounds an instance may draw (a shadow, an awning): the chunks that far take it into their pictures (default 160). */
  pad?: number;
  /** Milliseconds a frame may spend making pictures, from the frame's shared budget (default 4). */
  budget?: number;
  /**
   * Milliseconds a frame always gets for pictures while a chunk in view has none, whatever the shared budget has
   * left: such a chunk shows no buildings at all, so a busy frame (a zoom in, a pan) must not leave it bare for seconds.
   */
  holeFloor?: number;
  /** Milliseconds a picture fades in over what showed before it, and the pictures fade out leaving their range (default FADE_MS; 0 swaps at once). */
  fade?: number;
};

/** What a picture is made of: an instance's parts, as StaticSet holds them. */
export type FarInstance = { spec?: { roofInPreview?: boolean }; under: PIXI.Container; over: PIXI.Container; occluder: PIXI.DisplayObject | null; bounds: Rect };

type Tile = {
  sprite: PIXI.Sprite | null;
  /** The picture it replaces (made at another size), under the new one until that has faded in. */
  prev: PIXI.Sprite | null;
  /** When its picture was made over the instances as they are (it fades in from then); -Infinity, shown at once. */
  fadeFrom: number;
  depth: PIXI.Mesh<PIXI.Shader> | null;
  /** Its night-lit windows over black (what stands in front of them), added over the picture at the glow; null with none. */
  glow: PIXI.Sprite | null;
  onlyPlanRoofs: boolean;
  dirty: boolean;
  /** Texture px per world unit it was made at. */
  res: number;
  /** An instance reaching it was added, built, changed or dropped since its depth mesh (made again only then: a tint or resolution alone leaves it). */
  reshaped: boolean;
  baked: Set<FarInstance>;
  /** Changed instances whose previous appearance is still in this texture. */
  previousAppearance: Set<FarInstance>;
  at: number;
  /** Showing live instances this frame for a faded or masked roof. */
  open: boolean;
  /** An instance in it was seen faded last frame. */
  faded: boolean;
  /** An instance in it was seen faded this frame. */
  opening: boolean;
};

/** Colour, window glow, and the previous colour texture retained during a crossfade. */
const tileBytes = (tile: Tile) => {
  const colour = tile.sprite?.texture;
  const previous = tile.prev?.texture;
  const glow = tile.glow?.texture;
  return 4 * ((colour ? colour.width * colour.height : 0) +
    (previous ? previous.width * previous.height : 0) +
    (glow ? glow.width * glow.height : 0));
};

/**
 * Which of an instance's pieces are hidden: its parts' children and theirs (a built part and what it
 * holds), as one number. A piece the game hides or shows in place (a stall packed away, a lit window,
 * a layer) changes it without adding or removing anything, which no container event reports.
 */
const shownPieces = (item: FarInstance) => {
  let h = 17;
  for (const part of [item.under, item.over])
    for (const child of part.children) {
      h = (Math.imul(h, 31) + (child.visible ? 1 : 2)) | 0;
      if (child instanceof PIXI.Container) for (const piece of child.children) h = (Math.imul(h, 31) + (piece.visible ? 3 : 4)) | 0;
    }
  return h;
};
/** Milliseconds a stale picture keeps showing before it is made again (pictures yet to be made come first). */
const REBAKE_MS = 500;
/** Out of zoom's way: pictures stay on until the zoom passes `below` by this much. */
const HYSTERESIS = 1.1;
/** A picture made at more than this many times the screen's density is made again smaller (one level of zoom out is kept: 2× wouldn't be). */
const OVER_RES = 4;
/**
 * Milliseconds a picture takes to fade in over what showed before it (the instances as they are,
 * or its last picture at another size). The two never match pixel for pixel (a picture is drawn at
 * its own density and resampled), so a swap in one frame shows as a pop; a fade doesn't.
 */
const FADE_MS = 250;
/** How far into its fade a picture made at `from` is at `now` (0 … 1). */
const faded = (now: number, from: number, ms: number) => (ms > 0 ? Math.max(0, Math.min(1, (now - from) / ms)) : 1);
/** Milliseconds pictures are kept (hidden) after the zoom passes out of their range, so wheeling back and forth over it doesn't make them all again. */
const WARM_MS = 4000;

/** A tree's emissives (what tintTree leaves): the night-lit, and the rest. Not inside them. */
const findLights = (object: PIXI.DisplayObject, lit: PIXI.DisplayObject[], other: PIXI.DisplayObject[]) => {
  if (isEmissive(object)) {
    (isNightLit(object) ? lit : other).push(object);
    return;
  }
  if (object instanceof PIXI.Container) for (const child of object.children) findLights(child, lit, other);
};

export class FarBake {
  /** The pictures, where the scene's static roots are. */
  readonly root = new PIXI.Container();
  active = false;
  /**
   * Active at or past `below` (the hysteresis band on the way in): the view is closing on buildings
   * whole-sized, so the instances are built as at any zoom past the pictures', never left to their floor.
   */
  closing = false;
  private readonly tiles = new ChunkMap<Tile>();
  /**
   * The instances not built yet (StaticSet's lazy ones), when there are such. A chunk with one of them
   * in view is held: its built ones stay hidden and its picture waits, so the chunk shows what is under
   * it (the map's footprints, the plan's roofs) until it is whole, then fades in at once; shown as it
   * is meanwhile, its buildings stood in a few at a time.
   */
  unbuilt: ReadonlySet<FarInstance> | null = null;
  /** The chunks held this update (see unbuilt). */
  // The value records whether this particular held chunk has a roof preview.
  private readonly held = new ChunkMap<boolean>();
  private previewAt?: (cx: number, cy: number) => boolean;
  private heldView: Rect | null = null;
  /** Each chunk's instances: those reaching it. */
  private readonly members = new ChunkMap<Set<FarInstance>>();
  /** The chunks each instance reaches. */
  private readonly keys = new Map<FarInstance, number[]>();
  private readonly watched = new WeakSet<PIXI.Container>();
  private tint = 0xffffff;
  private glowLevel = 0;
  /** Each baked instance's hidden pieces when it was last drawn into a picture (shownPieces). */
  private readonly drawnAs = new WeakMap<FarInstance, number>();
  private readonly wanted: number[] = [];
  private readonly gaps: number[] = [];
  /** bake's scratch: the picture's night-lit windows, its other emissives, and how each showed (a window's alpha; -1 hidden). */
  private readonly lit: PIXI.DisplayObject[] = [];
  private readonly other: PIXI.DisplayObject[] = [];
  private readonly litShown: number[] = [];

  constructor(
    private readonly chunkSize: number,
    private readonly options: FarBakeOptions,
  ) {
    this.root.eventMode = "none";
    this.root.visible = false;
  }

  /** The chunks `item` reaches, `pad` past its bounds. */
  private keysOf(b: Rect) {
    const size = this.chunkSize;
    const pad = this.options.pad ?? 160;
    const keys: number[] = [];
    for (let cy = Math.floor((b.minY - pad) / size); cy <= Math.floor((b.maxY + pad) / size); cy++) {
      for (let cx = Math.floor((b.minX - pad) / size); cx <= Math.floor((b.maxX + pad) / size); cx++) keys.push(chunkKey(cx, cy));
    }
    return keys;
  }

  /** `item` is in no picture as it is now: the chunks it reaches are stale, and show as they are until made again. */
  private stale(item: FarInstance, keys: number[]) {
    for (const key of keys) {
      const tile = this.tiles.get(key);
      if (!tile) continue;
      tile.dirty = true;
      tile.reshaped = true;
      if (tile.baked.delete(item)) tile.previousAppearance.add(item);
    }
  }

  /** An instance listed: the pictures of the chunks it reaches are stale. */
  add(item: FarInstance) {
    const keys = this.keysOf(item.bounds);
    this.keys.set(item, keys);
    for (const key of keys) {
      let set = this.members.get(key);
      if (!set) this.members.set(key, (set = new Set()));
      set.add(item);
    }
    this.stale(item, keys);
  }

  /** An instance dropped. */
  remove(item: FarInstance) {
    const keys = this.keys.get(item);
    if (!keys) return;
    this.keys.delete(item);
    this.stale(item, keys);
    for (const key of keys) {
      const set = this.members.get(key);
      set?.delete(item);
      if (set && !set.size) {
        this.members.delete(key);
        this.drop(key);
      }
    }
  }

  /** An instance built (or changed): the pictures it reaches are stale, and so they will be at every later change under it. */
  changed(item: FarInstance) {
    const keys = this.keys.get(item);
    if (keys) this.stale(item, keys);
    this.watch(item.under, item);
    this.watch(item.over, item);
  }

  private watch(object: PIXI.Container, item: FarInstance) {
    if (this.watched.has(object)) return;
    this.watched.add(object);
    const touched = (child: PIXI.DisplayObject) => {
      this.changed(item);
      if (child instanceof PIXI.Container) this.watch(child, item);
    };
    object.on("childAdded", touched);
    object.on("childRemoved", () => this.changed(item));
    for (const child of object.children) if (child instanceof PIXI.Container) this.watch(child, item);
  }

  /** The light tint the instances carry now (StaticSet.setTint). */
  setTint(rgb: number) {
    this.tint = rgb;
  }

  /** How lit the night-lit windows are now (0 … 1): their pictures show at it. */
  setGlow(level: number) {
    this.glowLevel = level;
  }

  /** Whether an instance is drawn by its chunk's picture (and so hidden itself). */
  covers(item: FarInstance, masked = false) {
    if (!this.active) return false;
    const keys = this.keys.get(item);
    if (!keys) return false;
    // Hidden or shown in place since its picture: in no picture as it is, so it shows itself until they are made again.
    const drawn = this.drawnAs.get(item);
    if (drawn !== undefined && drawn !== shownPieces(item)) {
      this.drawnAs.delete(item);
      this.changed(item);
    }
    let covered = true;
    for (const key of keys) {
      const tile = this.tiles.get(key);
      // Faded, the chunks it reaches show as they are (from the next frame), so its inside stacks with its walls.
      if (tile && (masked || item.over.alpha < 1)) tile.opening = true;
      // Fading in, it covers only over its last picture: over the instances they show until it is whole.
      if (this.held.get(key) && !masked && !tile?.open && item.over.alpha >= 1) continue;
      if (!masked && item.over.alpha >= 1 && !tile?.open &&
          (item.spec?.roofInPreview || (tile?.sprite?.visible && tile.previousAppearance.has(item))) &&
          this.previewAt?.(chunkX(key), chunkY(key))) continue;
      if (!tile?.sprite || !tile.sprite.visible || !tile.baked.has(item)) covered = false;
      else if (tile.sprite.alpha < 1 && !tile.prev) {
        // A live opaque roof would appear at full strength under the first fading picture.
        if (masked || item.over.alpha < 1 || !this.previewAt?.(chunkX(key), chunkY(key))) covered = false;
      }
    }
    return covered;
  }

  /** Which chunks in and round the view hold (see unbuilt): one of their unbuilt instances is in view. */
  private hold(view: Rect, x0: number, x1: number, y0: number, y1: number, previewed: boolean | ((cx: number, cy: number) => boolean)) {
    const held = this.held, unbuilt = this.unbuilt;
    held.clear();
    if (!unbuilt?.size) return;
    this.heldView = view;
    for (let y = y0 - 1; y <= y1 + 1; y++) {
      for (let x = x0 - 1; x <= x1 + 1; x++) {
        const items = this.members.getAt(x, y);
        if (!items) continue;
        for (const item of items) if (unbuilt.has(item) && this.inView(item)) {
          held.setAt(x, y, typeof previewed === "function" ? previewed(x, y) : previewed);
          break;
        }
      }
    }
    this.heldView = null;
  }
  private inView(item: FarInstance) {
    const b = item.bounds, v = this.heldView!;
    return b.maxX >= v.minX && b.minX <= v.maxX && b.maxY >= v.minY && b.minY <= v.maxY;
  }

  private drop(key: number) {
    const tile = this.tiles.get(key);
    if (!tile) return;
    if (tile.sprite) tile.sprite.destroy({ texture: true, baseTexture: true });
    if (tile.prev) tile.prev.destroy({ texture: true, baseTexture: true });
    if (tile.glow) tile.glow.destroy({ texture: true, baseTexture: true });
    tile.depth?.destroy();
    this.tiles.delete(key);
  }

  /** The strategic map no longer passes a renderer. Keep the same expiry
   * as a zoom back to street level, without enumerating a continent. */
  rest(now: number) {
    if (this.active) {
      this.active = false;
      this.held.clear();
      this.offAt = now;
    }
    this.closing = false;
    const out = faded(now, this.offAt, this.fadeMs);
    this.root.visible = out < 1;
    this.root.alpha = 1 - out;
    if (this.tiles.size && now - this.offAt >= WARM_MS) {
      for (const key of [...this.tiles.keys()]) this.drop(key);
    }
  }

  /**
   * Turns the pictures on or off for `zoom`, culls them to `view`, drops those well out of it and
   * makes the view's missing or stale ones within the budget (`budget` ms, the options' by default).
   * Returns whether they are on.
   */
  update(renderer: PIXI.Renderer, zoom: number, view: Rect, now = performance.now(), budget = this.options.budget ?? 4, previewed: boolean | ((cx: number, cy: number) => boolean) = true) {
    this.previewAt = typeof previewed === "function" ? previewed : undefined;
    const { below } = this.options;
    const on = this.active ? zoom < below * HYSTERESIS : zoom < below;
    this.closing = on && zoom >= below;
    if (!on) {
      this.rest(now);
      return false;
    }
    if (!this.active) {
      // Back in range: the pictures kept warm fade in over the instances (shown until they are whole),
      // from where the fade out had got to.
      const from = now - this.fadeMs * (this.root.visible ? this.root.alpha : 0);
      this.tiles.forEach((tile) => {
        tile.fadeFrom = from;
        if (tile.prev) tile.prev.destroy({ texture: true, baseTexture: true });
        tile.prev = null;
      });
    }
    this.active = true;
    const detailZoom = this.options.roofDetailZoom;
    this.detailOpacity = detailZoom ? Math.max(0, Math.min(1, (zoom / detailZoom - 0.75) * 4)) : 1;
    this.root.visible = true;
    this.root.alpha = 1;
    const size = this.chunkSize;
    const x0 = Math.floor(view.minX / size), x1 = Math.floor(view.maxX / size);
    const y0 = Math.floor(view.minY / size), y1 = Math.floor(view.maxY / size);
    const cx = (view.minX + view.maxX) / 2 / size - 0.5;
    const cy = (view.minY + view.maxY) / 2 / size - 0.5;
    const res = (this.res = this.level(renderer, zoom, (x1 - x0 + 3) * (y1 - y0 + 3)));
    // The frame's numbers in fields, for the bound per-tile callbacks (a closure per frame, and a point per tile, were garbage).
    const at = this.at;
    (at[0] = x0), (at[1] = x1), (at[2] = y0), (at[3] = y1), (at[4] = cx), (at[5] = cy), (at[6] = res), (at[7] = zoom * renderer.resolution), (at[8] = now);
    this.hold(view, x0, x1, y0, y1, previewed);
    this.tiles.forEach(this.cullTile);
    this.evict();
    const wanted = this.wanted;
    empty(wanted);
    // A ring past the view too: a chunk's instances overhang it (a tall building rises up the
    // screen into the next), and left as they are they would stack out of order with the pictures.
    const gaps = this.gaps;
    empty(gaps);
    for (let y = y0 - 1; y <= y1 + 1; y++) {
      for (let x = x0 - 1; x <= x1 + 1; x++) {
        const members = this.members.getAt(x, y);
        if (!members || this.held.hasAt(x, y)) continue;
        const tile = this.tiles.getAt(x, y);
        if (tile && (!tile.dirty || now - tile.at < REBAKE_MS)) continue;
        const key = chunkKey(x, y);
        // A stale picture still shows until replaced. Opening a cutaway intentionally shows live instances.
        if (!tile?.sprite && x >= x0 && x <= x1 && y >= y0 && y <= y1) {
          if (this.detailOpacity === 0 && this.glowLevel <= 0.02 && this.previewAt?.(x, y)) {
            // The colour pass is invisible here. Trees and other non-previewed objects still need it.
            let roofsOnly = true;
            for (const item of members) if (!item.spec?.roofInPreview) { roofsOnly = false; break; }
            if (roofsOnly) {
              wanted.push(key);
              continue;
            }
          }
          gaps.push(key);
        } else wanted.push(key);
      }
    }
    if (!gaps.length && !wanted.length) return true;
    gaps.sort(this.byNear);
    // Missing pictures first (their buildings are live vector art, the costly kind), then stale ones.
    wanted.sort(this.byWant);
    // Shared with the frame's other deferrable work; with nothing left, a bake waits for the frame's
    // one floor (FrameBudget.frameFloor) rather than always taking a picture's worth.
    this.bakeRenderer = renderer;
    this.floorUs = gaps.length ? frameUs(this.options.holeFloor ?? 0) : 0;
    withinFrameUs(frameUs(budget), this.bakeWithin, "far-bake", 1);
    this.bakeRenderer = null;
    return true;
  }

  /** The bake's comparator and budgeted step, bound once (a closure a frame with pictures pending was garbage). */
  private readonly byNear = (a: number, b: number) => this.distance(a) - this.distance(b);
  private readonly byWant = (a: number, b: number) => this.missing(a) - this.missing(b) || this.distance(a) - this.distance(b);
  private missing(key: number) { return this.tiles.get(key)?.sprite ? 1 : 0; }
  private bakeRenderer: PIXI.Renderer | null = null;
  /** This frame's holeFloor (µs), while a chunk in view has no picture. */
  private floorUs = 0;
  private readonly bakeWithin = (givenUs: number) => {
    const renderer = this.bakeRenderer, allowedUs = Math.max(givenUs, this.floorUs);
    if (allowedUs <= 0 || !renderer) return;
    const now = this.at[8], started = performance.now();
    for (let i = 0; i < this.gaps.length; i++) {
      if (i > 0 && performance.now() - started >= allowedUs / 1000) return;
      this.bake(renderer, this.gaps[i], now);
    }
    for (let i = 0; i < this.wanted.length; i++) {
      if ((this.gaps.length || i > 0) && performance.now() - started >= givenUs / 1000) break;
      this.bake(renderer, this.wanted[i], now);
    }
  };

  private get fadeMs() {
    return this.options.fade ?? FADE_MS;
  }

  /** The resolution pictures are made at now. */
  private res = 0;
  private detailOpacity = 1;
  /** When the pictures were last turned off (they go WARM_MS after). */
  private offAt = 0;

  /**
   * Texture px per world unit for pictures at `zoom`: the top resolution halved while half still
   * meets the screen's density, and coarser again until `ring` chunks' pictures fit the byte budget.
   */
  private level(renderer: PIXI.Renderer, zoom: number, ring: number) {
    const top = this.options.resolution ?? Math.min(0.25, this.options.below * renderer.resolution);
    const want = zoom * renderer.resolution;
    const fits = Math.sqrt((this.options.bytes ?? 192 * 1048576) / (ring * 4)) / this.chunkSize;
    let res = top;
    while ((res / 2 >= want || res > fits) && res * this.chunkSize >= 32) res /= 2;
    return res;
  }

  /** Past the byte budget, drops the pictures furthest from the view's centre that are off its ring. */
  private evict() {
    const budget = this.options.bytes ?? 192 * 1048576;
    const off = this.off;
    empty(off);
    this.evictBytes = 0;
    this.tiles.forEach(this.measureTile);
    let bytes = this.evictBytes;
    if (bytes <= budget) return;
    off.sort(this.byFar);
    for (const key of off) {
      if (bytes <= budget) break;
      const tile = this.tiles.get(key)!;
      bytes -= tileBytes(tile);
      this.drop(key);
    }
  }

  /** The frame's view (chunks x0, x1, y0, y1), its centre (cx, cy, in chunks), `res` and the wanted density: update's, for its callbacks. */
  private readonly at = new Float64Array(9);
  private readonly byFar = (a: number, b: number) => this.distance(b) - this.distance(a);
  /** Squared distance of chunk `key` from the view's centre (update's). */
  private distance(key: number) {
    const dx = chunkX(key) - this.at[4], dy = chunkY(key) - this.at[5];
    return dx * dx + dy * dy;
  }
  /** Culls one picture to the view (update, over the tiles): drops it well out of it, marks it stale for this zoom or tint. */
  private readonly cullTile = (tile: Tile, key: number) => {
    const at = this.at;
    const x = chunkX(key), y = chunkY(key);
    const x0 = at[0], x1 = at[1], y0 = at[2], y1 = at[3];
    if (x < x0 - 2 || x > x1 + 2 || y < y0 - 2 || y > y1 + 2) {
      this.drop(key);
      return;
    }
    const res = at[6], want = at[7];
    // Blurry for this zoom, or far finer than it needs (and the budget allows): made again at `res`, shown as it is meanwhile.
    if (!tile.dirty && tile.res !== res && (tile.res < Math.min(res, want / HYSTERESIS) || tile.res > Math.max(res, want * OVER_RES))) tile.dirty = true;
    const near = x >= x0 - 1 && x <= x1 + 1 && y >= y0 - 1 && y <= y1 + 1;
    tile.faded = tile.opening;
    // A picture on screen never goes for a change under it: it shows as it was until its new one is
    // made and swapped in. Hidden, the chunk flickered to what is under it (the map's footprints).
    tile.open = tile.faded;
    tile.opening = false;
    const detail = tile.onlyPlanRoofs && this.detailOpacity < 1 && this.previewAt?.(x, y) ? this.detailOpacity : 1;
    let fade = 1;
    if (tile.sprite) {
      tile.sprite.visible = near && !tile.open;
      fade = faded(at[8], tile.fadeFrom, this.fadeMs);
      tile.sprite.alpha = fade * detail;
      if (tile.sprite.tint !== this.tint) tile.sprite.tint = this.tint;
      if (fade >= 1 && tile.prev) {
        tile.prev.destroy({ texture: true, baseTexture: true });
        tile.prev = null;
      }
    }
    if (tile.prev) {
      tile.prev.alpha = detail;
      tile.prev.visible = near && !tile.open;
      if (tile.prev.tint !== this.tint) tile.prev.tint = this.tint;
    }
    if (tile.glow) {
      tile.glow.visible = near && !tile.open && this.glowLevel > 0.02;
      tile.glow.alpha = this.glowLevel * fade;
    }
    if (tile.depth) tile.depth.visible = near && !tile.open;
  };
  /** evict's tally over the tiles: the pictures' bytes, and those off the view's ring. */
  private evictBytes = 0;
  private readonly off: number[] = [];
  private readonly measureTile = (tile: Tile, key: number) => {
    if (!tile.sprite) return;
    this.evictBytes += tileBytes(tile);
    const at = this.at, x = chunkX(key), y = chunkY(key);
    if (x < at[0] - 1 || x > at[1] + 1 || y < at[2] - 1 || y > at[3] + 1) this.off.push(key);
  };

  get bytes() {
    let bytes = 0;
    for (const tile of this.tiles.values()) bytes += tileBytes(tile);
    return bytes;
  }

  private bake(renderer: PIXI.Renderer, key: number, now: number) {
    const items = this.members.get(key);
    if (!items) return;
    const size = this.chunkSize;
    const res = this.res || this.level(renderer, this.options.below, 9);
    const { x, y } = { x: chunkX(key), y: chunkY(key) };
    // Exactly the chunk: what reaches past it is drawn by the next chunk's picture, stacked there with what is in front of it.
    const left = x * size, top = y * size;
    const width = Math.ceil(size * res), height = width;
    let tile = this.tiles.get(key);
    if (!tile) this.tiles.set(key, (tile = { onlyPlanRoofs: false, sprite: null, prev: null, fadeFrom: -Infinity, depth: null, glow: null, dirty: true, res, reshaped: true, baked: new Set(), previousAppearance: new Set(), at: 0, open: false, faded: false, opening: false }));
    // What shows there now: its picture, or (none yet, or hidden while stale) the instances as they are.
    const showing = !!tile.sprite && tile.sprite.visible && !tile.open;
    // A preview may already have a partial bake over it. When more roofs finish, replacing
    // that bake in place reveals a whole square of detail in one frame.
    const refined = showing && tile.reshaped && this.fadeMs > 0 && this.previewAt?.(x, y);
    if (tile.sprite && (refined || tile.sprite.texture.width !== width || tile.sprite.texture.height !== height)) {
      if (tile.prev) tile.prev.destroy({ texture: true, baseTexture: true });
      tile.prev = null;
      if (showing && tile.sprite.alpha >= 1 && this.fadeMs > 0) {
        tile.prev = tile.sprite;
        tile.prev.eventMode = "none";
      } else tile.sprite.destroy({ texture: true, baseTexture: true });
      tile.sprite = null;
    }
    // A picture over the instances as they are (or over its last one) fades in; over itself it is a repaint in place.
    if (!showing || !tile.sprite) tile.fadeFrom = now;
    if (!tile.sprite) {
      const texture = PIXI.RenderTexture.create({ width, height, resolution: 1 });
      tile.sprite = new PIXI.Sprite(texture);
      tile.sprite.eventMode = "none";
      this.root.addChild(tile.sprite);
    }
    tile.sprite.scale.set(size / width);
    tile.sprite.position.set(left, top);
    const transform = new PIXI.Matrix(res, 0, 0, res, 0, 0);
    const renderTexture = tile.sprite.texture as PIXI.RenderTexture;
    // One submission keeps adjacent pieces in the same Pixi batch. Each piece still starts from
    // its own local transform, exactly as a standalone renderer.render(part) did.
    const picture = new PIXI.Container();
    const draw = (part: PIXI.Container, item: FarInstance) => {
      if (!part.children.length) return;
      const positionX = part.x, positionY = part.y;
      const shown = part.visible;
      const alpha = part.alpha;
      const occluded = item.occluder?.visible ?? false;
      part.visible = true;
      part.alpha = 1;
      if (item.occluder) item.occluder.visible = false;
      try {
        // Pixi packs batched world vertices into Float32 before applying the render projection.
        // Move into the tile first so distant geographic frames retain small facade/roof details.
        part.position.set(positionX - left, positionY - top);
        const parent = part.enableTempParent();
        try {
          part.updateTransform();
        } finally {
          part.disableTempParent(parent);
        }
        part.render(renderer);
      } finally {
        part.position.set(positionX, positionY);
        part.visible = shown;
        part.alpha = alpha;
        if (item.occluder) item.occluder.visible = occluded;
      }
    };
    // In the scene's order: under parts as listed, over parts by depth (ties as listed).
    const listed = [...items];
    const ordered = listed.slice().sort((a, b) => a.over.zIndex - b.over.zIndex);
    picture.render = () => {
      for (const item of listed) draw(item.under, item);
      for (const item of ordered) draw(item.over, item);
    };
    // Unlit (the sprite takes the tint as it shows) and with the night-lit windows out (their own picture).
    const lit = this.lit, other = this.other;
    empty(lit);
    empty(other);
    for (const item of listed) {
      // Compare against the live scene, before either light pass overrides visibility.
      this.drawnAs.set(item, shownPieces(item));
      findLights(item.under, lit, other);
      findLights(item.over, lit, other);
    }
    const shown = this.litShown;
    empty(shown);
    for (const light of lit) shown.push(light.visible ? light.alpha : -1);
    for (const light of other) shown.push(light.visible ? 1 : -1);
    try {
      for (const item of listed) {
        tintTree(item.under, 0xffffff);
        tintTree(item.over, 0xffffff);
      }
      for (const light of lit) light.visible = false;
      renderer.render(picture, { renderTexture, clear: true, transform });
      if (lit.length) {
        // The windows at full over black: what stands in front of one hides it, and adds nothing itself.
        if (!tile.glow || tile.glow.texture.width !== width || tile.glow.texture.height !== height) {
          tile.glow?.destroy({ texture: true, baseTexture: true });
          tile.glow = new PIXI.Sprite(PIXI.RenderTexture.create({ width, height, resolution: 1 }));
          tile.glow.eventMode = "none";
          tile.glow.blendMode = PIXI.BLEND_MODES.ADD;
        }
        this.root.addChildAt(tile.glow, this.root.getChildIndex(tile.sprite) + 1);
        tile.glow.scale.set(size / width);
        tile.glow.position.set(left, top);
        for (const item of listed) {
          tintTree(item.under, 0);
          tintTree(item.over, 0);
        }
        for (const light of other) light.visible = false;
        for (const light of lit) (light.visible = true), (light.alpha = 1);
        renderer.render(picture, { renderTexture: tile.glow.texture as PIXI.RenderTexture, clear: true, transform });
      } else if (tile.glow) {
        tile.glow.destroy({ texture: true, baseTexture: true });
        tile.glow = null;
      }
    } finally {
      for (let i = 0; i < lit.length; i++) {
        lit[i].visible = shown[i] >= 0;
        if (shown[i] >= 0) lit[i].alpha = shown[i];
      }
      for (let i = 0; i < other.length; i++) other[i].visible = shown[lit.length + i] >= 0;
      for (const item of listed) {
        tintTree(item.under, this.tint);
        tintTree(item.over, this.tint);
      }
      empty(lit);
      empty(other);
      picture.destroy();
    }
    // Each instance's occluder once, with the chunk it stands in (its bounds' centre).
    const home = (item: FarInstance) => Math.floor((item.bounds.minX + item.bounds.maxX) / 2 / size) === x && Math.floor((item.bounds.minY + item.bounds.maxY) / 2 / size) === y;
    if (tile.reshaped) this.bakeDepth(tile, ordered.filter(home));
    tile.reshaped = false;
    tile.dirty = false;
    // Shown from this frame (it is in the view's ring), unless faded.
    tile.open = tile.faded;
    tile.sprite.visible = !tile.open;
    tile.onlyPlanRoofs = ordered.every(item => item.spec?.roofInPreview);
    const fade = faded(now, tile.fadeFrom, this.fadeMs);
    const detail = tile.onlyPlanRoofs && this.detailOpacity < 1 && this.previewAt?.(x, y) ? this.detailOpacity : 1;
    tile.sprite.alpha = fade * detail;
    if (tile.prev) tile.prev.alpha = detail;
    tile.sprite.tint = this.tint;
    if (tile.glow) {
      tile.glow.visible = !tile.open && this.glowLevel > 0.02;
      tile.glow.alpha = this.glowLevel * fade;
    }
    if (tile.depth) tile.depth.visible = !tile.open;
    tile.res = res;
    tile.at = now;
    // An instance with nothing built yet isn't in the picture: built, it shows as it is until the next.
    tile.previousAppearance.clear();
    tile.baked = new Set(ordered.filter((item) => item.under.children.length || item.over.children.length));
  }

  /**
   * The picture's instances' depth occluders as one mesh, over the picture: someone inside a
   * pictured building stays hidden under its roof, as with the instances themselves.
   */
  private bakeDepth(tile: Tile, items: FarInstance[]) {
    tile.depth?.destroy();
    tile.depth = null;
    const positions: number[] = [];
    const near: number[] = [];
    const indices: number[] = [];
    const top = this.root.parent;
    const originX = tile.sprite!.x, originY = tile.sprite!.y;
    for (const item of items) {
      const occluder = item.occluder as PIXI.Mesh | null;
      if (!occluder?.geometry || SILHOUETTES.has(occluder)) continue;
      // The occluder's frame in the scene's (where the pictures are).
      const m = new PIXI.Matrix();
      for (let o: PIXI.DisplayObject | null = occluder; o && o !== top; o = o.parent) {
        o.transform.updateLocalTransform();
        m.prepend(o.transform.localTransform);
      }
      const p = occluder.geometry.getBuffer("aVertexPosition").data as Float32Array;
      const n = occluder.geometry.getBuffer("aNear").data as Float32Array;
      const base = positions.length / 2;
      for (let i = 0; i < p.length; i += 2) {
        positions.push(m.a * p[i] + m.c * p[i + 1] + m.tx - originX, m.b * p[i] + m.d * p[i + 1] + m.ty - originY);
        near.push(m.a * n[i] + m.c * n[i + 1] + m.tx - originX, m.b * n[i] + m.d * n[i + 1] + m.ty - originY);
      }
      const index = occluder.geometry.getIndex().data as Uint16Array;
      for (let i = 0; i < index.length; i++) indices.push(base + index[i]);
    }
    if (!positions.length) return;
    const depth = depthMesh(positions, near, indices);
    depth.position.set(originX, originY);
    tile.depth = depth;
    this.root.addChild(depth);
  }

  clear() {
    for (const key of [...this.tiles.keys()]) this.drop(key);
    this.members.clear();
    this.keys.clear();
    this.held.clear();
  }
}
