import { readVector, readRotation } from "./BodyMemory3D";
import type { RigidBody, World, VectorOps } from "@dimforge/rapier3d-deterministic-compat";
import type { Collider3D, RigidBody3D, Transform3D } from "../../schemas/physics3d";
import { rapier3D } from "./Rapier3D";

import type { WorldComponent } from "minecs";

type Kind = RigidBody3D["kind"];

export interface BodyRecord {
  body: RigidBody;
  kind: Kind;
  collider: number;
  shape: Collider3D;
  ccd: boolean;
  // Comparisons use the last ECS values, not rounded Rapier float32 results.
  // This also lets callers apply impulses without the next sync undoing them.
  pose: Float64Array;
  motion: Float64Array;
}

// Check configuration without allocating arrays or strings in the hot path.
export function sameShape(a: Collider3D, b: WorldComponent<Collider3D>["store"], id: number): boolean {
  return (
    a.shape === b.shape[id] &&
    a.hx === b.hx[id] &&
    a.hy === b.hy[id] &&
    a.hz === b.hz[id] &&
    a.radius === b.radius[id] &&
    a.offsetX === b.offsetX[id] &&
    a.offsetY === b.offsetY[id] &&
    a.offsetZ === b.offsetZ[id] &&
    a.enabled === !!b.enabled[id] &&
    a.groups === b.groups[id] &&
    a.sensor === !!b.sensor[id] &&
    a.events === !!b.events[id] &&
    a.friction === b.friction[id] &&
    a.restitution === b.restitution[id] &&
    a.density === b.density[id]
  );
}

export function makeBody(world: World, entity: number, t: Transform3D, b: RigidBody3D, c: Collider3D): BodyRecord {
  const R = rapier3D();
  const desc =
    b.kind === "fixed"
      ? R.RigidBodyDesc.fixed()
      : b.kind === "kinematic"
      ? R.RigidBodyDesc.kinematicPositionBased()
      : R.RigidBodyDesc.dynamic();
  desc
    .setTranslation(t.x, t.y, t.z)
    .setRotation({ x: t.qx, y: t.qy, z: t.qz, w: t.qw })
    .setCcdEnabled(b.ccd)
    .setUserData({ entity });
  if (b.kind === "dynamic") {
    desc.setLinvel(b.vx, b.vy, b.vz).setAngvel({ x: b.wx, y: b.wy, z: b.wz });
  }
  const body = world.createRigidBody(desc);
  const shape = c.shape === "ball" ? R.ColliderDesc.ball(c.radius) : R.ColliderDesc.cuboid(c.hx, c.hy, c.hz);
  shape
    .setTranslation(c.offsetX, c.offsetY, c.offsetZ)
    .setEnabled(c.enabled)
    .setSensor(c.sensor)
    .setCollisionGroups(c.groups >>> 0)
    .setFriction(c.friction)
    .setRestitution(c.restitution)
    .setDensity(c.density);
  if (c.events) {
    shape.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
    // Rapier skips kinematic/static contacts by default.
    shape.setActiveCollisionTypes(R.ActiveCollisionTypes.ALL);
  }
  const collider = world.createCollider(shape, body);
  return {
    body,
    kind: b.kind,
    collider: collider.handle,
    shape: { ...c },
    ccd: b.ccd,
    pose: new Float64Array([t.x, t.y, t.z, t.qx, t.qy, t.qz, t.qw]),
    motion: new Float64Array([b.vx, b.vy, b.vz, b.wx, b.wy, b.wz]),
  };
}

export function updateBody(raw: World["bodies"]["raw"], velocity: ReturnType<typeof VectorOps.intoRaw>, entry: BodyRecord, id: number, t: WorldComponent<Transform3D>["store"], b: WorldComponent<RigidBody3D>["store"], immediate: boolean): boolean {
  const { body, pose: p, motion: m } = entry;
  if (entry.ccd !== !!b.ccd[id]) {
    entry.ccd = !!b.ccd[id];
    body.enableCcd(!!b.ccd[id]);
  }
  if (entry.kind === "dynamic") {
    if (b.vx[id] !== m[0] || b.vy[id] !== m[1] || b.vz[id] !== m[2]) {
      velocity.x = b.vx[id];
      velocity.y = b.vy[id];
      velocity.z = b.vz[id];
      raw.rbSetLinvel(body.handle, velocity, true);
      m[0] = b.vx[id];
      m[1] = b.vy[id];
      m[2] = b.vz[id];
    }
    if (b.wx[id] !== m[3] || b.wy[id] !== m[4] || b.wz[id] !== m[5]) {
      velocity.x = b.wx[id];
      velocity.y = b.wy[id];
      velocity.z = b.wz[id];
      raw.rbSetAngvel(body.handle, velocity, true);
      m[3] = b.wx[id];
      m[4] = b.wy[id];
      m[5] = b.wz[id];
    }
  }
  const next = !immediate && entry.kind === "kinematic";
  let moved = false;
  if (t.x[id] !== p[0] || t.y[id] !== p[1] || t.z[id] !== p[2]) {
    if (next) raw.rbSetNextKinematicTranslation(body.handle, t.x[id], t.y[id], t.z[id]);
    else raw.rbSetTranslation(body.handle, t.x[id], t.y[id], t.z[id], true);
    p[0] = t.x[id];
    p[1] = t.y[id];
    p[2] = t.z[id];
    moved = true;
  }
  if (t.qx[id] !== p[3] || t.qy[id] !== p[4] || t.qz[id] !== p[5] || t.qw[id] !== p[6]) {
    if (next) raw.rbSetNextKinematicRotation(body.handle, t.qx[id], t.qy[id], t.qz[id], t.qw[id]);
    else raw.rbSetRotation(body.handle, t.qx[id], t.qy[id], t.qz[id], t.qw[id], true);
    p[3] = t.qx[id];
    p[4] = t.qy[id];
    p[5] = t.qz[id];
    p[6] = t.qw[id];
    moved = true;
  }
  return moved && !next;
}

export function publishBody(raw: World["bodies"]["raw"], entry: BodyRecord, id: number, t: WorldComponent<Transform3D>["store"], b: WorldComponent<RigidBody3D>["store"]): void {
  const { body, pose: p, motion: m } = entry;
  readVector(raw.rbTranslation(body.handle), p, 0);
  readRotation(raw.rbRotation(body.handle), p);
  readVector(raw.rbLinvel(body.handle), m, 0);
  readVector(raw.rbAngvel(body.handle), m, 3);
  t.x[id] = p[0];
  t.y[id] = p[1];
  t.z[id] = p[2];
  t.qx[id] = p[3];
  t.qy[id] = p[4];
  t.qz[id] = p[5];
  t.qw[id] = p[6];
  b.vx[id] = m[0];
  b.vy[id] = m[1];
  b.vz[id] = m[2];
  b.wx[id] = m[3];
  b.wy[id] = m[4];
  b.wz[id] = m[5];
}
