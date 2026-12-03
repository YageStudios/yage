/**
 * Lean physics: Rapier for lean worlds (yage/world/lean), without GameModel, a core entity,
 * AssetLoader or Pixi. Meant for simulations that run in workers or on a server, such as the
 * chunks of a streamed world while a client watches them closely.
 *
 * Import it as `yage/physics/lean`. Rapier's deterministic build inlines its wasm, so
 * `loadRapier()` works in a worker or in node.
 *
 * - LeanBody: a per-entity body (a circle, or a box when radius is 0). Every step the body heads
 *   for the entity's position columns: dynamic bodies at a velocity (capped by maxSpeed), and
 *   kinematic ones exactly. The resolved position is written back. Off bodies only follow along.
 *   Entities keep their own movement logic, and Rapier only resolves contact.
 * - LeanPhysics: the per-world resource (the Rapier world, body handles and fixed colliders). Add
 *   it to the world's context spec (yage/world/lean) and call releaseLeanPhysicsState from the
 *   spec's dispose, so the Rapier world is freed with the lean world.
 * - Guards: a body that becomes dynamic inside a fixed collider (which can stall Rapier's step
 *   for good) is moved to the nearest free spot, or let off walls until clear of them, and a step
 *   over budget is logged; each logged once per process (leanPhysicsGuards counts them).
 * - LeanPhysicsSystem: the system that steps it, subclassed by the game with its position
 *   columns. It only steps on steps the game armed with armLeanPhysics, so other steps of the
 *   same world (cheaper tiers, tests) never touch Rapier.
 */
import RAPIER from "@dimforge/rapier2d-deterministic-compat";
import { Component, defaultValue, nullable, Schema, SystemImpl, type, type World } from "minecs";
import { worldContext, worldContextSlot } from "../world/context";

// -------------------------------------------------------------------------------------------
// Loading

let loading: Promise<typeof RAPIER> | null = null;
let loaded = false;

/** Loads Rapier once per process (safe to call again). Await it before arming any world. */
export const loadRapier = (): Promise<typeof RAPIER> =>
  (loading ??= RAPIER.init().then(() => {
    quietStepClock();
    makeRawScratch();
    loaded = true;
    return RAPIER;
  }));

/**
 * Rapier's step times its stages with performance.now (wasm-bindgen's `now` import), some 26
 * times a step: each a fresh boxed double, the largest garbage of a worker that steps many worlds.
 * Those timings only fill Rapier's profiling counters (never read here, and nothing the
 * deterministic build lets reach the simulation). Rapier takes its performance object once, on its
 * first step: quietStepClock steps a throwaway world while `performance` is STEP_CLOCK, then puts
 * the real one back, so Rapier keeps STEP_CLOCK, which answers 0 (a small integer: nothing boxed)
 * while stepWorld runs and the real clock otherwise. Every other caller keeps the real
 * performance.now untouched. If something stepped a Rapier world first, Rapier kept the real
 * object and this changes nothing.
 */
let stepping = false;
let quieted = false;
const scope = globalThis as { performance?: Performance };
let realClock: Performance | null = null;
const STEP_CLOCK = { now: () => (stepping ? 0 : realClock!.now()) };
const quietStepClock = () => {
  if (quieted || !scope.performance) return;
  quieted = true;
  realClock = scope.performance;
  const own = Object.getOwnPropertyDescriptor(scope, "performance");
  Object.defineProperty(scope, "performance", { configurable: true, enumerable: true, writable: true, value: STEP_CLOCK });
  try {
    const probe = new RAPIER.World({ x: 0, y: 0 });
    probe.step();
    probe.free();
  } finally {
    if (own) Object.defineProperty(scope, "performance", own);
    else delete scope.performance;
  }
};

/** Whether loadRapier has finished. */
export const rapierLoaded = (): boolean => loaded;

// -------------------------------------------------------------------------------------------
// Schemas

/** How a body moves this step. */
export enum LeanBodyKind {
  /** Heads for the entity's position at a velocity and is pushed by contact. */
  Dynamic = 0,
  /** Goes exactly to the entity's position. It pushes others, and nothing pushes it. */
  Kinematic = 1,
  /** No contact at all: the body only follows the entity's position. */
  Off = 2,
}

@Component("LeanBody")
export class LeanBody extends Schema {
  /** Circle radius. 0 makes the body a box of half extents hw × hh. */
  @type("float32")
  @defaultValue(0)
  radius: number;

  @type("float32")
  @defaultValue(0)
  hw: number;

  @type("float32")
  @defaultValue(0)
  hh: number;

  /** LeanBodyKind. The game may change it between steps. */
  @type("uint8")
  @defaultValue(LeanBodyKind.Dynamic)
  kind: number;

  /** Top speed (units per second) a dynamic body heads for its position at. 0 means no cap. */
  @type("float32")
  @defaultValue(0)
  maxSpeed: number;

  /**
   * How far (in units) a dynamic body may fall behind its position before it passes through
   * fixed colliders to catch up. It collides with them again once it is within a quarter of
   * that. 0 means it never passes through.
   */
  @type("float32")
  @defaultValue(0)
  slack: number;

  /**
   * Rapier dominance group (-127..127): a body is never pushed by bodies of a lower group, and
   * pushes them as a kinematic body would. Equal groups push each other.
   */
  @type("int8")
  @defaultValue(0)
  dominance: number;

  /** Output: the share of last step's way to its position the body made (1 when it was already there). */
  @type("float32")
  @defaultValue(1)
  reach: number;
}

/** A body entry's doubles (BodyEntry.at): where a kinematic body was last sent, and where an off body's entity is. */
const KIN_X = 0;
const KIN_Y = 1;
const OFF_X = 2;
const OFF_Y = 3;

type BodyEntry = {
  /**
   * The Rapier body's handle. Bodies and colliders are made and removed through Rapier's raw sets
   * (makeBody, colliderFor): the World wrappers make and register raw vectors, a descriptor and a
   * wrapper object per body and per collider. A handle is a double; this field starts null, so it
   * holds the very heap number Rapier handed back and passing it on boxes nothing.
   */
  body: number;
  /**
   * The body's collider handle, null while the body is off: Rapier keeps even a disabled collider in
   * its query tree, and a crowd of them on one spot (people parked in one room) makes the tree's
   * rebuild take seconds to minutes, a freeze with no error.
   */
  collider: number | null;
  kind: number;
  ghost: boolean;
  dominance: number;
  /** Became dynamic inside fixed colliders with no free spot near: meets bodies only until it is clear of them. */
  stuck: boolean;
  /**
   * KIN_X, KIN_Y: where a kinematic body was last sent (NaN until it is), so one that stays put is not
   * sent again. OFF_X, OFF_Y: while off, where the entity is; the body (no collider, so it meets
   * nothing) is moved there only when it turns back on, not every step, so Rapier is not handed a
   * moved body per step. Doubles in place, so a store boxes nothing.
   */
  at: Float64Array;
};

/** Entries of removed bodies, for the next bodies made (a few thousand at most are kept). */
const spareEntries: BodyEntry[] = [];
const SPARE_ENTRIES = 4096;
const newEntry = (): BodyEntry => ({ body: null as unknown as number, collider: null, kind: 0, ghost: false, dominance: 0, stuck: false, at: new Float64Array(6) });

@Component("LeanPhysics")
export class LeanPhysics extends Schema {
  /** The Rapier world while armed, else null. */
  @nullable()
  @type("object")
  world: RAPIER.World | null;

  /** Bodies by entity. */
  @nullable()
  @type("object")
  bodies: Map<number, BodyEntry> | null;

  /** Fixed colliders added since the world was built. */
  @type("number")
  @defaultValue(0)
  fixed: number;

  /** `fixed` when the query structures last took in the fixed colliders (a step does it). */
  @type("number")
  @defaultValue(0)
  synced: number;

  /** The armed step's length in seconds. 0 means not armed. */
  @type("number")
  @defaultValue(0)
  dt: number;

  /** Longest Rapier substep, in seconds. */
  @type("number")
  @defaultValue(0.1)
  maxStep: number;

  /** The armed step's ground speed: a factor on a dynamic body's speed where it stands (ArmOptions.speedAt). */
  @nullable()
  @type("object")
  speedAt: ((x: number, y: number) => number) | null;
}

// -------------------------------------------------------------------------------------------
// Resource lifecycle

/** Membership and filter bits: fixed colliders, then bodies. */
const FIXED = 0x0001;
const BODY = 0x0002;
const groups = (membership: number, filter: number) => (membership << 16) | filter;
const SOLID_BODY = groups(BODY, FIXED | BODY);
const GHOST_BODY = groups(BODY, BODY);
const FIXED_GROUPS = groups(FIXED, BODY);
/** A query that meets fixed colliders (walls) only, never bodies. */
const WALLS_ONLY = groups(BODY, FIXED);

let live = 0;

/** Rapier worlds made by lean physics and not freed yet (for leak checks). */
export const liveLeanPhysicsWorlds = (): number => live;

/** The world's lean physics resource. The world's context spec must list LeanPhysics. */
export const leanPhysicsOf = (world: World): LeanPhysics => worldContext(world, LeanPhysics);

export type ArmOptions = {
  /** Seconds this step covers. */
  dt: number;
  /** Adds the fixed colliders (addFixedBox) when the Rapier world is first made. */
  build?: (state: LeanPhysics) => void;
  /** Longest Rapier substep, in seconds. Default 0.1. */
  maxStep?: number;
  /**
   * Ground speed: a factor (1 full speed, 0.5 half) on how fast a dynamic body may go where it
   * stands at the start of the step, per tile or per anything else the game keeps (wading, mud,
   * snow). It scales the body's capped speed, so a slowed body falls behind its position (its
   * `reach` says by how much). Kinematic bodies are not slowed. Default: none (always 1).
   */
  speedAt?: (x: number, y: number) => number;
};

/**
 * A ground speed over a tile grid (ArmOptions.speedAt): `tiles` row-major, `columns` wide, each
 * tile `size` units square with its top-left at (`x0`, `y0`); `speed[tile]` the factor for that
 * tile value (missing values, and points off the grid, go at full speed). `speed` is read once, here.
 */
export const tileSpeed = (tiles: ArrayLike<number>, columns: number, size: number, speed: ArrayLike<number | undefined>, x0 = 0, y0 = 0) => {
  const rows = Math.floor(tiles.length / columns);
  // The factors as doubles (a sparse array's holes read as 1): a hole read from the array boxes a number per body.
  const factors = new Float64Array(speed.length);
  for (let k = 0; k < speed.length; k++) factors[k] = speed[k] ?? 1;
  const lookup = (x: number, y: number): number => {
    const i = Math.floor((x - x0) / size), j = Math.floor((y - y0) / size);
    if (i < 0 || j < 0 || i >= columns || j >= rows) return 1;
    const t = tiles[j * columns + i];
    return t < factors.length ? factors[t] : 1;
  };
  tileSpeeds.set(lookup, { tiles, columns, rows, size, factors, x0, y0 });
  return lookup;
};
/** tileSpeed's lookups by function: stepLeanPhysics reads one in place, so no position crosses a call per body. */
type TileSpeed = { tiles: ArrayLike<number>; columns: number; rows: number; size: number; factors: Float64Array; x0: number; y0: number };
const tileSpeeds = new WeakMap<(x: number, y: number) => number, TileSpeed>();

/**
 * Arms the next run of the world's lean physics system for a step of `dt` seconds, making the
 * Rapier world (and calling `build`) on first use. Returns false, arming nothing, until
 * loadRapier has finished.
 */
export const armLeanPhysics = (world: World, options: ArmOptions): boolean => {
  if (!loaded) return false;
  const state = leanPhysicsOf(world);
  if (!state.world) {
    state.world = new RAPIER.World({ x: 0, y: 0 });
    state.bodies = new Map();
    state.fixed = 0;
    state.synced = 0;
    live++;
    try {
      wallQueries.set(state.world, { world: new RAPIER.World({ x: 0, y: 0 }), dirty: false });
      options.build?.(state);
      flushFixed(state.world);
      queryWorld(state.world);
    } catch (error) {
      releaseLeanPhysicsState(state);
      throw error;
    }
  }
  // Through the columns: the accessor's setters, when not inlined, take each double boxed.
  worldContextSlot(world, LeanPhysics, "dt")[0] = options.dt;
  worldContextSlot(world, LeanPhysics, "maxStep")[0] = options.maxStep ?? 0.1;
  state.speedAt = options.speedAt ?? null;
  return true;
};

/** Whether the world has a live Rapier world. */
export const leanPhysicsLive = (world: World): boolean => !!leanPhysicsOf(world).world;

/** Frees the resource's Rapier world and forgets its bodies. Safe to call when nothing is live. */
export const releaseLeanPhysicsState = (state: LeanPhysics): void => {
  const physics = state.world;
  state.world = null;
  state.bodies = null;
  state.fixed = 0;
  state.synced = 0;
  state.dt = 0;
  state.speedAt = null;
  if (physics) {
    live--;
    if (!live) {
      for (const ball of balls.values()) ball.free();
      balls.clear();
      for (const shape of rawCores.values()) shape.free();
      rawCores.clear();
      cores.length = 0;
      nextCore = 0;
    }
    wallQueries.get(physics)?.world.free();
    wallQueries.delete(physics);
    physics.free();
  }
};

/** Frees the world's Rapier world (for example when its tier no longer simulates contact). */
export const releaseLeanPhysics = (world: World): void => releaseLeanPhysicsState(leanPhysicsOf(world));

/** Adds a fixed box centred at (x, y), turned by `angle` radians. Only while building or armed. */
export const addFixedBox = (state: LeanPhysics, x: number, y: number, hw: number, hh: number, angle = 0): void => {
  addFixedShape(state, x, y, hw, hh, angle, false);
};

export const addFixedShape = (state: LeanPhysics, x: number, y: number, hw: number, hh: number, angle: number, round = false): void => {
  const physics = state.world;
  if (!physics) throw new Error("yage lean physics: addFixedBox needs a live world (armLeanPhysics)");
  if (![x, y, hw, hh, angle].every(Number.isFinite) || hw <= 0 || hh <= 0) {
    guards.badBoxes++;
    if (!warnedBadBox) {
      warnedBadBox = true;
      console.warn(`yage lean physics: fixed box (${x}, ${y}) half ${hw} × ${hh} angle ${angle} skipped: not a finite box with positive extents. Logged once.`);
    }
    return;
  }
  state.fixed++;
  const query = wallQueries.get(physics);
  const desc = round ? RAPIER.ColliderDesc.ball(hw) : RAPIER.ColliderDesc.cuboid(hw, hh);
  desc.setTranslation(x, y).setRotation(angle).setCollisionGroups(FIXED_GROUPS).setFriction(0);
  // Standalone probes only query. Simulated worlds also need the original solids for casts
  // starting inside a box, where a triangle mesh would expose its internal diagonal.
  (query?.world ?? physics).createCollider(desc);
  if (!query) return;
  query.dirty = true;
  if (round) {
    physics.createCollider(desc);
    return;
  }
  // Boxes wait to be merged into one triangle mesh (flushFixed): a chunk's thousands of overlapping
  // boxes as separate colliders cost Rapier every overlapping fixed pair, every step.
  let pending = pendingBoxes.get(physics);
  if (!pending) pendingBoxes.set(physics, (pending = []));
  pending.push(x, y, hw, hh, angle);
};

const wallQueries = new WeakMap<RAPIER.World, { world: RAPIER.World; dirty: boolean }>();

const queryWorld = (physics: RAPIER.World): RAPIER.World => {
  const query = wallQueries.get(physics);
  if (!query) return physics;
  if (query.dirty) {
    query.world.timestep = 0;
    stepWorld(query.world);
    query.dirty = false;
  }
  return query.world;
};

/** Fixed boxes added but not yet in the world (x, y, hw, hh, angle each), by Rapier world. */
const pendingBoxes = new WeakMap<RAPIER.World, number[]>();
const CORNERS = [-1, -1, 1, -1, 1, 1, -1, 1];

/**
 * Adds the fixed boxes waiting since the last flush as one static triangle mesh (two filled triangles
 * a box). Colliders that never move need no pairs among themselves, and a mesh has one BVH over its
 * triangles instead of a broad-phase entry per box: stepping 2,000 boxes went from 0.15 ms to 0.004 ms.
 */
const flushFixed = (physics: RAPIER.World) => {
  const pending = pendingBoxes.get(physics);
  if (!pending || pending.length === 0) return;
  const count = pending.length / 5;
  const vertices = new Float32Array(count * 8);
  const indices = new Uint32Array(count * 6);
  for (let i = 0; i < count; i++) {
    const x = pending[i * 5], y = pending[i * 5 + 1], hw = pending[i * 5 + 2], hh = pending[i * 5 + 3], angle = pending[i * 5 + 4];
    const cos = Math.cos(angle), sin = Math.sin(angle);
    for (let j = 0; j < 4; j++) {
      const lx = CORNERS[j * 2] * hw, ly = CORNERS[j * 2 + 1] * hh;
      vertices[i * 8 + j * 2] = x + cos * lx - sin * ly;
      vertices[i * 8 + j * 2 + 1] = y + sin * lx + cos * ly;
    }
    const v = i * 4;
    indices[i * 6] = v; indices[i * 6 + 1] = v + 1; indices[i * 6 + 2] = v + 2;
    indices[i * 6 + 3] = v; indices[i * 6 + 4] = v + 2; indices[i * 6 + 5] = v + 3;
  }
  pending.length = 0;
  physics.createCollider(RAPIER.ColliderDesc.trimesh(vertices, indices).setCollisionGroups(FIXED_GROUPS).setFriction(0));
};

// -------------------------------------------------------------------------------------------
// Casting

/** Casts share native shapes across worlds. Continuously varying radii must not grow the WASM heap. */
const MAX_CAST_RADII = 16;
const balls = new Map<number, any>();
/**
 * The raw query arguments inWall and castBall hand Rapier, made once: World.intersectionWithShape and
 * World.castShape make (and register for finalization) raw vectors, a rotation and a shape, and a
 * predicate closure, per call.
 */
let queryAt: any = null;
let queryTurn: any = null;
let queryWay: any = null;
/**
 * No predicate. The World queries pass Colliders.castClosure(undefined), a function answering
 * undefined, which Rapier calls back per candidate collider (a wasm-to-JS call and a handle each);
 * undefined itself is no filter at all, so nothing is called back: the same colliders pass.
 */
const noPredicate = undefined;

/**
 * The share (0…1) of the move (dx, dy) a ball of `radius` at (x, y) makes straight before it meets
 * a fixed collider; bodies are not met, and 1 means nothing is in the way. A ball already touching
 * a wall and moving off or along it is not stopped by it.
 */
export const castBall = (physics: RAPIER.World, x: number, y: number, radius: number, dx: number, dy: number): number => {
  // World.castShape's query through reused raw arguments (it makes and registers three raw vectors, a raw
  // ball and a predicate closure a cast, and a hit's witnesses and normals); only a hit's raw answer is made.
  let ball = balls.get(radius);
  if (!ball) {
    if (balls.size === MAX_CAST_RADII) {
      const oldest = balls.keys().next().value!;
      balls.get(oldest).free();
      balls.delete(oldest);
    }
    ball = (new RAPIER.Ball(radius) as any).intoRaw();
    balls.set(radius, ball);
  }
  queryAt ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  queryTurn ??= RAPIER.RotationOps.intoRaw(0);
  queryWay ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  queryAt.x = x;
  queryAt.y = y;
  queryWay.x = dx;
  queryWay.y = dy;
  const w = queryWorld(physics) as any;
  const hit = w.broadPhase.raw.castShape(w.narrowPhase.raw, w.bodies.raw, w.colliders.raw, queryAt, queryTurn, queryWay, ball, 0, 1, false, undefined, WALLS_ONLY, null, null, noPredicate);
  if (!hit) return 1;
  const toi = hit.time_of_impact();
  hit.free();
  return Math.max(0, Math.min(1, toi));
};

/** castBall in the world's armed Rapier world; 1 (nothing in the way) while it has none. */
export const leanCast = (world: World, x: number, y: number, radius: number, dx: number, dy: number): number => {
  const physics = leanPhysicsOf(world).world;
  return physics ? castBall(physics, x, y, radius, dx, dy) : 1;
};

// -------------------------------------------------------------------------------------------
// Stepping

/** Where an entity's position lives: its component and its x and y fields. */
export type LeanPosition = { component: typeof Schema; x: string; y: string };

const bodyTypeOf = (kind: number) => (kind === LeanBodyKind.Dynamic ? RAPIER.RigidBodyType.Dynamic : RAPIER.RigidBodyType.KinematicPositionBased);

/**
 * Rapier's raw arguments for making bodies and colliders and for queries, made once (loadRapier):
 * World.createRigidBody and createCollider make and register a descriptor, raw vectors, a raw
 * rotation and shape and a wrapper per call. The descriptors stand for their defaults; only the
 * fields set here (type, translation, dominance; shape, groups) change per body.
 */
let rawZero: any = null;
let rawTurn: any = null;
let bodyDesc: RAPIER.RigidBodyDesc | null = null;
let colliderDesc: RAPIER.ColliderDesc | null = null;
/** colliderDesc's solver groups (0xffffffff), held once: read off the descriptor it would box per collider. */
let solverGroups = 0;
const makeRawScratch = () => {
  if (rawZero) return;
  rawZero = RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  rawTurn = RAPIER.RotationOps.intoRaw(0);
  queryAt ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  queryTurn ??= RAPIER.RotationOps.intoRaw(0);
  queryWay ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  noGravity ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  linvel ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  // As createBody's desc was: a body of any type with rotations locked (type, translation and dominance set per body).
  bodyDesc = new RAPIER.RigidBodyDesc(RAPIER.RigidBodyType.Dynamic).lockRotations();
  // As colliderFor's desc was: frictionless (shape and groups set per collider).
  colliderDesc = RAPIER.ColliderDesc.ball(1).setFriction(0);
  solverGroups = colliderDesc.solverGroups;
};

/**
 * Raw shapes for bodies' colliders by size (radius, or half extents for a box), made once each: a
 * bounded LRU (a few sizes in practice). A collider keeps its own copy of the shape, so an evicted
 * raw shape is freed at once.
 */
type BodyShape = { radius: number; hw: number; hh: number; raw: any; used: number };
const bodyShapes: BodyShape[] = [];
const BODY_SHAPES = 32;
let shapeUse = 0;
const bodyShapeOf = (shape: any, eid: number): any => {
  const radius = shape.radius[eid];
  const ball = radius > 0;
  const hw = ball ? 0 : Math.max(shape.hw[eid], 1e-3);
  const hh = ball ? 0 : Math.max(shape.hh[eid], 1e-3);
  shapeUse = (shapeUse + 1) & 0x3fffffff;
  for (let i = 0; i < bodyShapes.length; i++) {
    const c = bodyShapes[i];
    if (ball ? c.radius === radius : c.radius <= 0 && c.hw === hw && c.hh === hh) {
      c.used = shapeUse;
      return c.raw;
    }
  }
  const raw = ((ball ? new RAPIER.Ball(radius) : new RAPIER.Cuboid(hw, hh)) as any).intoRaw();
  if (bodyShapes.length < BODY_SHAPES) bodyShapes.push({ radius: ball ? radius : 0, hw, hh, raw, used: shapeUse });
  else {
    let old = 0;
    for (let i = 1; i < bodyShapes.length; i++) if (((shapeUse - bodyShapes[i].used) & 0x3fffffff) > ((shapeUse - bodyShapes[old].used) & 0x3fffffff)) old = i;
    const c = bodyShapes[old];
    c.raw.free();
    c.radius = ball ? radius : 0;
    c.hw = hw;
    c.hh = hh;
    c.raw = raw;
    c.used = shapeUse;
  }
  return raw;
};

/** Gives the entry's body its collider (World.createCollider's raw call, with the same arguments). */
const colliderFor = (physics: RAPIER.World, shape: any, eid: number, entry: BodyEntry, groups: number): void => {
  const w = physics as any;
  const d = colliderDesc as any;
  entry.collider = w.colliders.raw.createCollider(d.enabled, bodyShapeOf(shape, eid), rawZero, rawTurn, d.massPropsMode, d.mass, rawZero, d.principalAngularInertia,
    d.density, d.friction, d.restitution, d.frictionCombineRule, d.restitutionCombineRule, d.isSensor, groups, solverGroups, d.activeCollisionTypes,
    d.activeHooks, d.activeEvents, d.contactForceEventThreshold, d.contactSkin, true, entry.body, w.bodies.raw);
};

/** Removes the entry's collider (World.removeCollider's raw call). */
const dropCollider = (physics: RAPIER.World, entry: BodyEntry) => {
  const w = physics as any;
  w.colliders.raw.remove(entry.collider, w.islands.raw, w.bodies.raw, false);
  entry.collider = null;
};

const setGroups = (physics: RAPIER.World, entry: BodyEntry, groups: number) => {
  (physics as any).colliders.raw.coSetCollisionGroups(entry.collider, groups);
};

/** A body (World.createRigidBody's raw call, with the same arguments) at (AT[0], AT[1]), and its collider unless off. */
const createBody = (physics: RAPIER.World, shape: any, eid: number): BodyEntry => {
  const kind = shape.kind[eid];
  const dominance = shape.dominance[eid];
  const w = physics as any;
  const d = bodyDesc as any;
  queryAt.x = AT[0];
  queryAt.y = AT[1];
  const entry = spareEntries.pop() ?? newEntry();
  entry.body = w.bodies.raw.createRigidBody(d.enabled, queryAt, rawTurn, d.gravityScale, d.mass, d.massOnly, rawZero, rawZero, d.angvel, d.principalAngularInertia,
    d.translationsEnabledX, d.translationsEnabledY, d.rotationsEnabled, d.linearDamping, d.angularDamping, bodyTypeOf(kind), d.canSleep, d.sleeping,
    d.softCcdPrediction, d.ccdEnabled, dominance, d.additionalSolverIterations);
  entry.collider = null;
  if (kind !== LeanBodyKind.Off) colliderFor(physics, shape, eid, entry, SOLID_BODY);
  entry.kind = kind;
  entry.ghost = false;
  entry.dominance = dominance;
  entry.stuck = false;
  const at = entry.at;
  at[OFF_X] = AT[0];
  at[OFF_Y] = AT[1];
  at[KIN_X] = NaN;
  at[KIN_Y] = NaN;
  return entry;
};

// -------------------------------------------------------------------------------------------
// Guards

/**
 * A dynamic body that starts inside fixed colliders can stall Rapier's step for good (pressed
 * between walls it never resolves), freezing the thread with no error. So a body that becomes
 * dynamic inside a wall is moved to the nearest free spot first, searched in rings outward in a
 * fixed order (runs repeat exactly); with none near, it is let off walls (it meets bodies only)
 * until it is clear of them. Each is logged once per process.
 */
const guards = { nudged: 0, stuck: 0, slowSteps: 0, badBoxes: 0 };
let warnedBadBox = false;
let warnedNudge = false;
let warnedStuck = false;
let warnedSlow = false;
let stepBudgetMs = 100;

/** How often the guards fired in this process: bodies moved out of walls, bodies let off walls, steps over budget. */
export const leanPhysicsGuards = (): Readonly<typeof guards> => ({ ...guards });

/**
 * Sets the time (ms) a world's step may take before it is logged (once per process). Default 100.
 * The clock only decides the log; it never changes what the step does.
 */
export const setLeanStepBudget = (ms: number): void => {
  stepBudgetMs = ms;
  warnedSlow = false;
};

const RINGS = 16;

/** Overlap a body's step resolves on its own (a share of its size): only deeper counts as inside a wall. */
const SHALLOW = 0.01;
/** The cores made so far, by size (radius, or half extents for a box with no radius): a few sizes, scanned. */
const MAX_BODY_CORES = 32;
let nextCore = 0;
const cores: { radius: number; hw: number; hh: number; core: RAPIER.Shape }[] = [];

/** The body's shape less the shallow overlap: touching a wall, or just into it, is not inside it. */
const coreOf = (shape: any, eid: number): RAPIER.Shape => {
  const radius = shape.radius[eid];
  const ball = radius > 0;
  const hw = ball ? 0 : shape.hw[eid];
  const hh = ball ? 0 : shape.hh[eid];
  for (let i = 0; i < cores.length; i++) {
    const c = cores[i];
    if (ball ? c.radius === radius : c.radius <= 0 && c.hw === hw && c.hh === hh) return c.core;
  }
  const keep = 1 - SHALLOW;
  const core = ball ? new RAPIER.Ball(radius * keep) : new RAPIER.Cuboid(Math.max(hw, 1e-3) * keep, Math.max(hh, 1e-3) * keep);
  const entry = { radius: ball ? radius : 0, hw, hh, core };
  if (cores.length < MAX_BODY_CORES) cores.push(entry);
  else {
    const expired = cores[nextCore].core;
    rawCores.get(expired)?.free();
    rawCores.delete(expired);
    cores[nextCore] = entry;
    nextCore = (nextCore + 1) % MAX_BODY_CORES;
  }
  return core;
};

/** The cores' raw shapes, made once each (a few sizes, kept as long as the cores are). */
const rawCores = new Map<RAPIER.Shape, any>();

/**
 * The shape at (at[0], at[1]) is inside a fixed collider (World.intersectionWithShape's query, through
 * reused raw arguments). The point comes in a scratch array, so no double crosses the call.
 */
const inWall = (physics: RAPIER.World, core: RAPIER.Shape, at: Float64Array): boolean => {
  let shape = rawCores.get(core);
  if (!shape) rawCores.set(core, (shape = (core as any).intoRaw()));
  queryAt.x = at[0];
  queryAt.y = at[1];
  const w = queryWorld(physics) as any;
  return w.broadPhase.raw.intersectionWithShape(w.narrowPhase.raw, w.bodies.raw, w.colliders.raw, queryAt, queryTurn, shape, undefined, WALLS_ONLY, null, null, noPredicate) != null;
};

/**
 * World.step through the raw pipeline with one raw gravity made once (World.step makes and registers
 * a raw gravity vector a step). Lean worlds have no gravity; a world with some steps as Rapier does.
 */
let noGravity: any = null;
const stepWorld = (physics: RAPIER.World) => {
  const w = physics as any;
  stepping = true;
  try {
    if (w.gravity.x !== 0 || w.gravity.y !== 0) physics.step();
    else {
      w.physicsPipeline.raw.step(noGravity, w.integrationParameters.raw, w.islands.raw, w.broadPhase.raw, w.narrowPhase.raw, w.bodies.raw, w.colliders.raw, w.impulseJoints.raw, w.multibodyJoints.raw, w.ccdSolver.raw);
    }
  } finally {
    stepping = false;
  }
};

/** freeSpot's candidate spot. */
const PROBE = new Float64Array(2);

/** The nearest spot clear of fixed colliders around (AT[0], AT[1]), rings outward in a fixed order, into AT; false when none is near. */
const freeSpot = (physics: RAPIER.World, core: RAPIER.Shape, size: number): boolean => {
  const gap = Math.max(size, 0.05) * 0.5;
  for (let ring = 1; ring <= RINGS; ring++) {
    const r = ring * gap;
    const around = 8 * ring;
    for (let k = 0; k < around; k++) {
      const a = (k / around) * Math.PI * 2;
      PROBE[0] = AT[0] + Math.cos(a) * r;
      PROBE[1] = AT[1] + Math.sin(a) * r;
      if (!inWall(physics, core, PROBE)) {
        AT[0] = PROBE[0];
        AT[1] = PROBE[1];
        return true;
      }
    }
  }
  return false;
};

/** A body just made dynamic, at (AT[0], AT[1]): out of any wall it is in (see guards above), its position left in AT. */
const clearOfWalls = (physics: RAPIER.World, entry: BodyEntry, shape: any, eid: number): void => {
  const core = coreOf(shape, eid);
  if (entry.collider === null || !inWall(physics, core, AT)) return;
  const size = shape.radius[eid] > 0 ? shape.radius[eid] : Math.max(shape.hw[eid], shape.hh[eid]);
  const x = AT[0];
  const y = AT[1];
  if (freeSpot(physics, core, size)) {
    (physics as any).bodies.raw.rbSetTranslation(entry.body, AT[0], AT[1], false);
    guards.nudged++;
    if (!warnedNudge) {
      warnedNudge = true;
      console.warn(`yage lean physics: entity ${eid} became dynamic inside a fixed collider at (${x.toFixed(2)}, ${y.toFixed(2)}); moved to the nearest free spot (${AT[0].toFixed(2)}, ${AT[1].toFixed(2)}). Logged once.`);
    }
    readAt(physics, entry);
    return;
  }
  entry.stuck = true;
  setGroups(physics, entry, GHOST_BODY);
  guards.stuck++;
  if (!warnedStuck) {
    warnedStuck = true;
    console.warn(`yage lean physics: entity ${eid} became dynamic inside fixed colliders at (${x.toFixed(2)}, ${y.toFixed(2)}) with no free spot within ${RINGS} rings; it passes through walls until it is clear of them. Logged once.`);
  }
};

/** Puts fixed colliders added since the last step into the query structures: a step of no time, which moves nothing. */
const syncQueries = (state: LeanPhysics, physics: RAPIER.World) => {
  if (state.synced === state.fixed) return;
  flushFixed(physics);
  queryWorld(physics);
  physics.timestep = 0;
  stepWorld(physics);
  state.synced = state.fixed;
};

const setKind = (physics: RAPIER.World, shape: any, eid: number, entry: BodyEntry, kind: number) => {
  if (entry.kind === kind) return;
  const wasDynamic = entry.kind === LeanBodyKind.Dynamic;
  if (wasDynamic !== (kind === LeanBodyKind.Dynamic)) (physics as any).bodies.raw.rbSetBodyType(entry.body, bodyTypeOf(kind), true);
  if (kind === LeanBodyKind.Off && entry.collider !== null) dropCollider(physics, entry);
  else if (kind !== LeanBodyKind.Off && entry.collider === null) colliderFor(physics, shape, eid, entry, entry.ghost || entry.stuck ? GHOST_BODY : SOLID_BODY);
  if (kind !== LeanBodyKind.Dynamic) stopBody(physics, entry, false);
  entry.at[KIN_X] = NaN;
  entry.at[KIN_Y] = NaN;
  entry.kind = kind;
};

/**
 * Per world, kept between steps: the membership last stepped (as the query handed it over), the same
 * entities in ascending order, and the bodies' start/way scratch. A step whose membership is unchanged
 * reuses the order instead of copying and sorting it again; the arrays grow, never shrink.
 */
type StepScratch = {
  members: number[];
  sorted: number[];
  count: number;
  from: Float64Array;
  /** The Rapier world `timestep` was last set on, and to what: an unchanged timestep is not set again (the setter takes its double boxed). */
  physics: RAPIER.World | null;
  timestep: Float64Array;
};
const byNumber = (a: number, b: number) => a - b;
const scratchOf = new WeakMap<World, StepScratch>();

/** The step's entities in ascending (numeric) order, from the scratch when the membership is the one last stepped. */
const sortedMembers = (world: World, entities: readonly number[]): StepScratch => {
  const n = entities.length;
  let scratch = scratchOf.get(world);
  if (!scratch) scratchOf.set(world, (scratch = { members: [], sorted: [], count: -1, from: new Float64Array(0), physics: null, timestep: new Float64Array(1) }));
  let same = scratch.count === n;
  for (let i = 0; same && i < n; i++) same = scratch.members[i] === entities[i];
  if (same) return scratch;
  if (scratch.from.length < n * 4) scratch.from = new Float64Array(Math.max(n, (scratch.from.length / 4) * 2, 16) * 4);
  const members = scratch.members;
  const sorted = scratch.sorted;
  members.length = sorted.length = n;
  let top = 0;
  for (let i = 0; i < n; i++) {
    const eid = (members[i] = entities[i]);
    if (eid > top) top = eid;
  }
  scratch.count = n;
  // Numeric ascending: the order the bodies are made and stepped in. Entity ids are small and distinct,
  // so they are marked and read back in order (no sort, which copies the array); far-flung ids are sorted.
  if (top > n * 64 + 4096) {
    for (let i = 0; i < n; i++) sorted[i] = members[i];
    sorted.sort(byNumber);
    return scratch;
  }
  if (marks.length <= top) marks = new Uint8Array(Math.max(top + 1, marks.length * 2));
  for (let i = 0; i < n; i++) marks[members[i]] = 1;
  let k = 0;
  for (let eid = 0; k < n && eid <= top; eid++) {
    if (marks[eid] === 0) continue;
    marks[eid] = 0;
    sorted[k++] = eid;
  }
  return scratch;
};
/** sortedMembers' marks by entity id: all clear between calls. */
let marks = new Uint8Array(1024);

/**
 * Sets a body's velocity through one reused raw vector: RigidBody.setLinvel makes and frees a
 * wasm vector per call, which at a few hundred calls a step costs more than the call itself.
 */
let linvel: ReturnType<typeof RAPIER.VectorOps.intoRaw> | null = null;
/**
 * A body's translation, read into AT (x, y). `translation()` wraps Rapier's raw vector (an object
 * and a finalizer registration) and copies it into a Vector, per body per step; this has Rapier's
 * raw read hand back one borrowed wrapper instead (RawVector.__wrap answers with it while
 * borrowing), reads it and frees the raw vector at once. Same values, nothing built.
 */
const AT = new Float64Array(2);
let borrowed: any = null;
let borrowing = false;
const readAt = (physics: RAPIER.World, entry: BodyEntry) => {
  if (!borrowed) {
    const RawVector = linvel!.constructor as any;
    const wrap = RawVector.__wrap;
    borrowed = Object.create(RawVector.prototype);
    RawVector.__wrap = function (this: unknown, ptr: number) {
      if (!borrowing) return wrap.call(this, ptr);
      borrowed.__wbg_ptr = ptr >>> 0;
      return borrowed;
    };
  }
  borrowing = true;
  let raw: any;
  try {
    raw = (physics as any).bodies.raw.rbTranslation(entry.body);
  } finally {
    borrowing = false;
  }
  AT[0] = raw.x;
  AT[1] = raw.y;
  raw.free();
};

/** Sends a kinematic body to its entry's KIN_X, KIN_Y (read here, so no double crosses a call). */
const kinematicTo = (physics: RAPIER.World, entry: BodyEntry) => {
  (physics as any).bodies.raw.rbSetNextKinematicTranslation(entry.body, entry.at[KIN_X], entry.at[KIN_Y]);
};

/** Moves an off body that turns back on to where its entity is (OFF_X, OFF_Y). */
const placeOff = (physics: RAPIER.World, entry: BodyEntry) => {
  (physics as any).bodies.raw.rbSetTranslation(entry.body, entry.at[OFF_X], entry.at[OFF_Y], false);
};

/** A dynamic body's velocity (HEAD[0], HEAD[1]) and soft CCD distance (HEAD[2]), passed in scratch so no double is boxed at the call. */
const HEAD = new Float64Array(3);
const headBody = (physics: RAPIER.World, entry: BodyEntry) => {
  const v = linvel!;
  v.x = HEAD[0];
  v.y = HEAD[1];
  const rawSet = (physics as any).bodies.raw;
  rawSet.rbSetLinvel(entry.body, v, true);
  rawSet.rbSetSoftCcdPrediction(entry.body, HEAD[2]);
};

/** Stops a body (velocity zero, through a raw zero vector kept as it is). */
const stopBody = (physics: RAPIER.World, entry: BodyEntry, wake: boolean) => {
  (physics as any).bodies.raw.rbSetLinvel(entry.body, rawZero, wake);
};

/**
 * The step budget's clock is read on one armed step in STEP_CLOCK_EVERY (process-wide): each read
 * hands back a fresh boxed double, two a step per world. A world whose steps run long (the freeze the
 * budget watches for) is still caught within a few steps.
 */
const STEP_CLOCK_EVERY = 16;
let clockTick = 0;

/**
 * Steps the world's bodies once: creates the missing ones (in entity order, so runs repeat
 * exactly), heads each for its entity's position, runs Rapier, and writes the resolved
 * positions back. Called by the game's LeanPhysicsSystem on armed steps.
 */
export const stepLeanPhysics = (world: World, position: LeanPosition, entities: readonly number[]): void => {
  const state = leanPhysicsOf(world);
  const physics = state.world;
  // The doubles through their columns (the accessor's getters, when not inlined, box what they read).
  const dtSlot = worldContextSlot(world, LeanPhysics, "dt");
  const dt = dtSlot[0];
  const maxStep = worldContextSlot(world, LeanPhysics, "maxStep")[0];
  const speedAt = state.speedAt;
  const tile = speedAt ? tileSpeeds.get(speedAt) : undefined;
  dtSlot[0] = 0;
  state.speedAt = null;
  if (!physics || !(dt > 0)) return;
  const bodies = state.bodies!;
  const shape = world(LeanBody).store as any;
  const store = (world as any)(position.component).store;
  const xs: Float32Array | Float64Array = store[position.x];
  const ys: Float32Array | Float64Array = store[position.y];

  const substeps = Math.max(1, Math.ceil(dt / maxStep - 1e-9));
  const scratch = sortedMembers(world, entities);
  const sorted = scratch.sorted;
  // syncQueries steps with timestep 0 when there are fixed colliders to take in.
  if (state.synced !== state.fixed || scratch.physics !== physics) scratch.timestep[0] = NaN;
  scratch.physics = physics;
  syncQueries(state, physics);
  const n = entities.length;
  // Where each body started this step, and its way to the entity's position (written, and read, for dynamic bodies only).
  const from = scratch.from;
  for (let i = 0; i < n; i++) {
    const eid = sorted[i];
    const x = xs[eid];
    const y = ys[eid];
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Invalid physics position for entity ${eid}: ${x}, ${y} (kind ${shape.kind[eid]})`);
    let entry = bodies.get(eid);
    const kind = shape.kind[eid];
    let becameDynamic = kind === LeanBodyKind.Dynamic;
    if (!entry) {
      AT[0] = x;
      AT[1] = y;
      entry = createBody(physics, shape, eid);
      bodies.set(eid, entry);
    } else becameDynamic &&= entry.kind !== LeanBodyKind.Dynamic;
    if (entry.kind === LeanBodyKind.Off && kind !== LeanBodyKind.Off) placeOff(physics, entry);
    setKind(physics, shape, eid, entry, kind);
    // Where a dynamic body is now, in AT (read once: each read crosses into wasm). `has` says AT holds it.
    let has = false;
    if (entry.stuck) {
      let clear = kind !== LeanBodyKind.Dynamic;
      if (!clear) {
        readAt(physics, entry);
        has = true;
        clear = !inWall(physics, coreOf(shape, eid), AT);
      }
      if (clear) {
        entry.stuck = false;
        if (entry.collider !== null) setGroups(physics, entry, entry.ghost ? GHOST_BODY : SOLID_BODY);
      }
    }
    const dominance = shape.dominance[eid];
    if (entry.dominance !== dominance) {
      (physics as any).bodies.raw.rbSetDominanceGroup(entry.body, dominance);
      entry.dominance = dominance;
    }
    if (kind === LeanBodyKind.Dynamic && !entry.stuck) {
      // Passing through walls past its slack, or back on them (maybe inside one).
      const was = entry.ghost;
      const slack = shape.slack[eid];
      if (slack > 0) {
        if (!has) readAt(physics, entry), (has = true);
        const far = Math.sqrt((x - AT[0]) * (x - AT[0]) + (y - AT[1]) * (y - AT[1]));
        entry.ghost = entry.ghost ? far > slack * 0.25 : far > slack;
      } else entry.ghost = false;
      if (entry.ghost !== was) setGroups(physics, entry, entry.ghost ? GHOST_BODY : SOLID_BODY);
      if (!entry.ghost && (becameDynamic || was)) {
        if (!has) readAt(physics, entry);
        clearOfWalls(physics, entry, shape, eid);
        has = true;
      }
    }
    // Off and kinematic bodies go straight to the entity's position (their start is never read).
    if (kind === LeanBodyKind.Off) {
      entry.at[OFF_X] = x;
      entry.at[OFF_Y] = y;
      continue;
    }
    if (kind === LeanBodyKind.Kinematic) {
      // One that stays put is left alone: Rapier then treats it as still and wakes nothing round it.
      const at = entry.at;
      if (x !== at[KIN_X] || y !== at[KIN_Y]) {
        at[KIN_X] = x;
        at[KIN_Y] = y;
        kinematicTo(physics, entry);
      }
      continue;
    }
    if (!has) readAt(physics, entry);
    from[i * 4] = AT[0];
    from[i * 4 + 1] = AT[1];
    const dx = x - AT[0];
    const dy = y - AT[1];
    from[i * 4 + 2] = dx;
    from[i * 4 + 3] = dy;
    const distance = Math.sqrt(dx * dx + dy * dy);
    let speed = distance / dt;
    const cap = shape.maxSpeed[eid];
    if (cap > 0 && speed > cap) speed = cap;
    if (tile) {
      // tileSpeed's lookup, in place (the same sums).
      const ti = Math.floor((AT[0] - tile.x0) / tile.size), tj = Math.floor((AT[1] - tile.y0) / tile.size);
      if (ti >= 0 && tj >= 0 && ti < tile.columns && tj < tile.rows) {
        const t = tile.tiles[tj * tile.columns + ti];
        if (t < tile.factors.length) speed *= Math.max(0, tile.factors[t]);
      }
    } else if (speedAt) speed *= Math.max(0, speedAt(AT[0], AT[1]));
    const scale = distance > 0 ? speed / distance : 0;
    // Rapier wakes a body only when its velocity changes: one with nowhere to go (zero, as left after
    // the last step) is not woken, and sleeps once still a while, until a new way to go or a touch wakes it.
    // Contact is predicted as far as the body goes in a substep, so a quick body stops at a wall
    // instead of sinking into it and being pushed back out over the next steps.
    HEAD[0] = dx * scale;
    HEAD[1] = dy * scale;
    HEAD[2] = (speed * dt) / substeps;
    entry.at[4] = HEAD[0];
    entry.at[5] = HEAD[1];
    headBody(physics, entry);
  }

  const timestep = dt / substeps;
  if (timestep !== scratch.timestep[0]) {
    scratch.timestep[0] = timestep;
    physics.timestep = scratch.timestep[0];
  }
  // The clock only decides the log below; the step is the same either way.
  clockTick = (clockTick + 1) % STEP_CLOCK_EVERY;
  const timed = clockTick === 0;
  const started = timed ? performance.now() : 0;
  for (let s = 0; s < substeps; s++) stepWorld(physics);
  state.synced = state.fixed;
  const took = timed ? performance.now() - started : 0;
  if (took > stepBudgetMs) {
    guards.slowSteps++;
    if (!warnedSlow) {
      warnedSlow = true;
      console.warn(`yage lean physics: a step took ${took.toFixed(0)} ms (budget ${stepBudgetMs} ms): ${n} bodies, ${state.fixed} fixed colliders, ${substeps} substeps. Logged once.`);
    }
  }

  for (let i = 0; i < n; i++) {
    const eid = sorted[i];
    const entry = bodies.get(eid)!;
    if (entry.kind !== LeanBodyKind.Dynamic) {
      shape.reach[eid] = 1;
      continue;
    }
    readAt(physics, entry);
    stopBody(physics, entry, false);
    const dx = from[i * 4 + 2];
    const dy = from[i * 4 + 3];
    const want = dx * dx + dy * dy;
    shape.reach[eid] = want > 1e-12 ? ((AT[0] - from[i * 4]) * dx + (AT[1] - from[i * 4 + 1]) * dy) / want : 1;
    xs[eid] = AT[0];
    ys[eid] = AT[1];
  }
};

/** Removes an entity's body, if it has one (LeanPhysicsSystem does it when the entity goes). */
export const removeLeanBody = (world: World, eid: number): void => {
  let state: LeanPhysics;
  try {
    state = leanPhysicsOf(world);
  } catch {
    // The world's context is already gone (the world is being deleted); its Rapier world with it.
    return;
  }
  const entry = state.bodies?.get(eid);
  if (!entry || !state.world) return;
  // World.removeRigidBody's raw call (its colliders go with it).
  const w = state.world as any;
  w.bodies.raw.remove(entry.body, w.islands.raw, w.colliders.raw, w.impulseJoints.raw, w.multibodyJoints.raw);
  state.bodies!.delete(eid);
  entry.body = null as unknown as number;
  entry.collider = null;
  if (spareEntries.length < SPARE_ENTRIES) spareEntries.push(entry);
};

/**
 * Gives an entity its body at (x, y) now, if the world is armed and it has none yet: for one
 * handed in from another world, whose position the game may point ahead of where it stands
 * (a body made on the next step starts there, and jumps). An existing body is left alone.
 */
export const seatLeanBody = (world: World, eid: number, x: number, y: number): void => {
  const state = leanPhysicsOf(world);
  const physics = state.world;
  if (!physics || !state.bodies || state.bodies.has(eid) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  AT[0] = x;
  AT[1] = y;
  state.bodies.set(eid, createBody(physics, world(LeanBody).store as any, eid));
};

/** Moves an entity's body to (x, y) at once, waking it (for tests and teleports; the entity's position is the game's to set). */
export const placeLeanBody = (world: World, eid: number, x: number, y: number): void => {
  const state = leanPhysicsOf(world);
  const entry = state.bodies?.get(eid);
  if (!entry || !state.world) return;
  (state.world as any).bodies.raw.rbSetTranslation(entry.body, x, y, true);
};

/**
 * The system that steps a world's lean physics. A game subclasses it once, bound to its own
 * position component, and lists it with the world's systems:
 *
 *   @System(LeanBody, Pos)
 *   export class MyPhysicsSystem extends LeanPhysicsSystem {
 *     static depth = 90;
 *     static position = { component: Pos, x: "x", y: "y" };
 *   }
 */
export class LeanPhysicsSystem extends SystemImpl<World> {
  /** The position columns bodies head for and are written back to. */
  static position: LeanPosition;
  static runEmpty = true;
  cleanup(world: World, eid: number) {
    removeLeanBody(world, eid);
  }
  runAll(world: World) {
    const position = (this.constructor as typeof LeanPhysicsSystem).position;
    if (!position) throw new Error(`yage lean physics: ${this.constructor.name} has no static position`);
    stepLeanPhysics(world, position, this.query(world));
  }
}

// -------------------------------------------------------------------------------------------
// Probing

/**
 * A ball swept through fixed colliders without stepping a world: for a client that draws an
 * entity ahead of the simulation (its own steering) and wants it to meet the same walls the
 * simulation's bodies do. `build` adds the fixed colliders (addFixedBox), as for armLeanPhysics.
 * Null until loadRapier has finished. Free it with `free()`.
 */
export type LeanProbe = {
  /** How far a ball of `radius` at (x, y) gets of the move (dx, dy): blocked part dropped, the rest slid along what it meets. */
  slide(x: number, y: number, radius: number, dx: number, dy: number): { x: number; y: number };
  /** castBall in the probe's walls. */
  cast(x: number, y: number, radius: number, dx: number, dy: number): number;
  /** Whether a ball of `radius` at (x, y) is clear of the probe's walls (touching one, or just into it, is clear: inWall's core). */
  clear(x: number, y: number, radius: number): boolean;
  free(): void;
};

/** LeanProbe.clear's point, handed inWall without a double crossing the call. */
const CLEAR_AT = new Float64Array(2);

export const createLeanProbe = (build: (state: LeanPhysics) => void): LeanProbe | null => {
  if (!loaded) return null;
  const physics = new RAPIER.World({ x: 0, y: 0 });
  const state = { world: physics, bodies: null, fixed: 0, synced: 0, dt: 0, maxStep: 0.1, speedAt: null } as LeanPhysics;
  live++;
  try {
    build(state);
  } catch (error) {
    releaseLeanPhysicsState(state);
    throw error;
  }
  // The fixed colliders into the query structures once.
  physics.timestep = 0;
  stepWorld(physics);
  // Top-down: no ground and no slopes, every surface met is slid along.
  const controller = physics.createCharacterController(0.01);
  controller.setSlideEnabled(true);
  controller.setMaxSlopeClimbAngle(Math.PI);
  controller.setMinSlopeSlideAngle(Math.PI);
  controller.disableSnapToGround();
  controller.disableAutostep();
  let ball: RAPIER.Collider | null = null;
  let ballRadius = -1;
  let clearRadius = -1, clearCore: RAPIER.Ball | undefined;
  // A caller may vary its radius continuously. Retain one native query shape per probe.
  const releaseCore = () => {
    if (clearCore) {
      rawCores.get(clearCore)?.free();
      rawCores.delete(clearCore);
    }
  };
  return {
    slide(x, y, radius, dx, dy) {
      if (ballRadius !== radius) {
        if (ball) physics.removeCollider(ball, false);
        ball = physics.createCollider(RAPIER.ColliderDesc.ball(radius).setCollisionGroups(SOLID_BODY));
        ballRadius = radius;
      }
      ball!.setTranslation({ x, y });
      controller.computeColliderMovement(ball!, { x: dx, y: dy }, undefined, SOLID_BODY);
      const moved = controller.computedMovement();
      return { x: moved.x, y: moved.y };
    },
    cast: (x, y, radius, dx, dy) => castBall(physics, x, y, radius, dx, dy),
    clear(x, y, radius) {
      if (!clearCore || clearRadius !== radius) {
        releaseCore();
        clearRadius = radius;
        clearCore = new RAPIER.Ball(radius * (1 - SHALLOW));
      }
      queryAt ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
      queryTurn ??= RAPIER.RotationOps.intoRaw(0);
      CLEAR_AT[0] = x;
      CLEAR_AT[1] = y;
      return !inWall(physics, clearCore, CLEAR_AT);
    },
    free() {
      releaseCore();
      controller.free();
      releaseLeanPhysicsState(state);
    },
  };
};

export { LeanObstacleBoxes } from "./obstacles";

/** Incoming body velocity before this step's contact impulses, written into out[0..1]. */
export const leanIncomingVelocity = (world: World, eid: number, out: Float64Array): void => {
  const entry = leanPhysicsOf(world).bodies?.get(eid);
  out[0] = entry?.kind === LeanBodyKind.Dynamic ? entry.at[4] : 0;
  out[1] = entry?.kind === LeanBodyKind.Dynamic ? entry.at[5] : 0;
};
