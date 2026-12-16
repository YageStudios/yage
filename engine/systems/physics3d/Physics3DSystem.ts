import type { EventQueue, RigidBody, World } from "@dimforge/rapier3d-deterministic-compat";
import { System, SystemImpl } from "minecs";
import { Base64 } from "js-base64";
import type { GameModel } from "../../game/GameModel";
import {
  Physics3D,
  Transform3D,
  RigidBody3D,
  Collider3D,
  Collisions3D,
  type CollisionEvent3D,
} from "../../schemas/physics3d";
import { makeBody, publishBody, sameShape, updateBody, type BodyRecord } from "./Body3D";
import { Queries3D, rotationOf, type StaticCuboid3D, type Hit3D } from "./Queries3D";
import { RawStep3D } from "./RawStep3D";
import { rapier3D } from "./Rapier3D";

const Physics3DSchema = Physics3D;
const Collisions3DSchema = Collisions3D;
const RigidBody3DSchema = RigidBody3D;
const Transform3DSchema = Transform3D;
const Collider3DSchema = Collider3D;

export interface Physics3DSaveState {
  data: string;
  bodies: [number, Omit<BodyRecord, "body" | "pose" | "motion"> & { handle: number; pose: number[]; motion: number[] }][];
  colliders: Hit3D[];
  dirty: [number, number][];
  pending: CollisionEvent3D[];
}

/** One Rapier world per Yage GameModel. No WASM references are stored in an ECS column. */
@System(Physics3D)
export class Physics3DSystem extends SystemImpl<GameModel> {
  static depth = 70;
  static frameMod = 1;
  private raw: RawStep3D;
  private engine?: World;
  private queue: EventQueue;
  private queries: Queries3D;
  private readonly bodies = new Map<number, BodyRecord>();
  private readonly handles = new Map<number, Set<number>>();
  private eventSources = 0;
  private pending: CollisionEvent3D[] = [];

  get world(): World {
    if (!this.engine) throw new Error("Attach Physics3D to the model's core entity first.");
    return this.engine;
  }

  init = (model: GameModel, entity: number): void => {
    if (model.coreEntity >= 0 && model.coreEntity !== entity) {
      throw new Error("Physics3D belongs on the core entity.");
    }
    if (!model.hasComponent(Collisions3D, entity)) model.addComponent(Collisions3D, entity);
    if (!this.engine) {
      const gravity = model.getTypedUnsafe(Physics3DSchema, entity);
      const R = rapier3D();
      this.allocate(new R.World({ x: gravity.gravityX, y: gravity.gravityY, z: gravity.gravityZ }));
    }
  };

  private allocate(world: World): void {
    this.engine = world;
    this.lastStepMs[0] = NaN;
    this.raw = new RawStep3D(world);
    this.queue = new (rapier3D().EventQueue)(false);
    this.queries = new Queries3D(world);
  }

  getBody(entity: number): RigidBody | undefined {
    return this.bodies.get(entity)?.body;
  }

  getOwner(handle: number): Hit3D | undefined {
    return this.queries.owners.get(handle);
  }

  private track(owner: Hit3D): void {
    const { entity, handle } = owner;
    if (this.world.getCollider(handle).activeEvents()) this.eventSources++;
    let handles = this.handles.get(entity);
    if (!handles) this.handles.set(entity, (handles = new Set()));
    handles.add(handle);
    this.queries.owners.set(handle, owner);
  }

  /** Synchronize a pose immediately for queries in the same tick. The step
   * uses continuous kinematic motion for later changes before the step. */
  sync(model: GameModel, entity: number, immediate = true): void {
    if (!this.engine) return;
    const t = model.getTyped(Transform3DSchema, entity);
    const b = model.getTyped(RigidBody3DSchema, entity);
    const c = model.getTyped(Collider3DSchema, entity);
    if (!t || !b || !c) {
      this.removeBody(entity);
      return;
    }
    const entry = this.bodies.get(entity);
    if (!entry || entry.kind !== b.kind || !sameShape(entry.shape, model(Collider3DSchema).store, entity)) {
      if (entry) this.removeBody(entity);
      const created = makeBody(this.engine, entity, t, b, c);
      this.bodies.set(entity, created);
      this.track({ entity, handle: created.collider });
      this.queries.dirty.set(created.collider, c.groups);
    } else if (immediate && updateBody(this.world.bodies.raw, this.raw.velocity, entry, entity, model(Transform3DSchema).store, model(RigidBody3DSchema).store, true)) {
      this.engine.propagateModifiedBodyPositionsToColliders();
      this.queries.dirty.set(entry.collider, c.groups);
    }
  }

  /** Attach many independently removable, world-space fixtures to one ECS
   * entity. Tags are application IDs, preserved by snapshots and ray queries. */
  addStaticCuboids(entity: number, boxes: readonly StaticCuboid3D[]): number[] {
    const R = rapier3D();
    return boxes.map((box) => {
      const desc = R.ColliderDesc.cuboid(box.hx, box.hy, box.hz)
        .setTranslation(box.x, box.y, box.z)
        .setRotation(rotationOf(box))
        .setCollisionGroups((box.groups ?? 0xffffffff) >>> 0)
        .setSensor(box.sensor ?? false);
      if (box.friction !== undefined) desc.setFriction(box.friction);
      if (box.restitution !== undefined) desc.setRestitution(box.restitution);
      if (box.events) {
        desc.setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);
        desc.setActiveCollisionTypes(R.ActiveCollisionTypes.DEFAULT | R.ActiveCollisionTypes.KINEMATIC_FIXED);
      }
      const { handle } = this.world.createCollider(desc);
      this.track({ entity, handle, tag: box.tag });
      this.queries.dirty.set(handle, box.groups ?? 0xffffffff);
      return handle;
    });
  }

  private forget(handle: number): void {
    const hit = this.queries.owners.get(handle);
    if (!hit) return;
    if (this.world.getCollider(handle).activeEvents()) this.eventSources--;
    this.queries.dirty.delete(handle);
    this.queries.owners.delete(handle);
    const handles = this.handles.get(hit.entity);
    if (!handles) throw new Error("Missing 3D collider handles");
    handles.delete(handle);
    if (!handles.size) this.handles.delete(hit.entity);
  }

  removeCollider(handle: number): void {
    if (!this.engine) return;
    const hit = this.queries.owners.get(handle);
    if (!hit) return;
    if (this.bodies.get(hit.entity)?.collider === handle) return this.removeBody(hit.entity);
    this.forget(handle);
    this.engine.removeCollider(this.engine.getCollider(handle), true);
  }

  removeBody(entity: number): void {
    const entry = this.bodies.get(entity);
    if (!this.engine || !entry) return;
    this.forget(entry.collider);
    this.bodies.delete(entity);
    this.engine.removeRigidBody(entry.body);
  }

  removeEntity(entity: number): void {
    this.removeBody(entity);
    const handles = this.handles.get(entity);
    if (handles) for (const handle of handles) this.removeCollider(handle);
  }

  queryCuboid(...args: Parameters<Queries3D["queryCuboid"]>) {
    return this.queries.queryCuboid(...args);
  }

  raycast(...args: Parameters<Queries3D["raycast"]>) {
    return this.queries.raycast(...args);
  }

  castCuboid(...args: Parameters<Queries3D["castCuboid"]>) {
    return this.queries.castCuboid(...args);
  }

  private lastStepMs = new Float64Array([NaN]);

  private simulate(dtMs: number): void {
    if (dtMs !== this.lastStepMs[0]) {
      this.world.timestep = dtMs / 1000;
      this.lastStepMs[0] = dtMs;
    }
    this.raw.step(this.world, this.eventSources ? this.queue : undefined);
    if (this.queries.dirty.size) this.queries.dirty.clear();
    if (this.eventSources) this.queue.drainCollisionEvents(this.onCollision);
  }

  private onCollision = (handleA: number, handleB: number, started: boolean) => {
    const first = this.queries.owners.get(handleA);
    const second = this.queries.owners.get(handleB);
    if (first && second) this.pending.push({ a: first.entity, b: second.entity, handleA, handleB, started });
  };

  /** Refresh Rapier's broad phase once after streaming a batch. No game time
   * elapses, and transitions remain queued for the next normal ECS tick. */
  flush(): void {
    const previous = this.world.timestep;
    try {
      this.simulate(0);
    } finally {
      this.world.timestep = previous;
      this.lastStepMs[0] = NaN;
    }
  }

  run = (model: GameModel, entity: number): void => {
    if (!this.engine) this.init(model, entity);
    const gravity = model(Physics3DSchema).store;
    const current = this.world.gravity;
    if (current.x !== gravity.gravityX[entity] || current.y !== gravity.gravityY[entity] || current.z !== gravity.gravityZ[entity]) {
      current.x = gravity.gravityX[entity];
      current.y = gravity.gravityY[entity];
      current.z = gravity.gravityZ[entity];
      this.raw.setGravity(this.world);
    }
    // Gameplay may issue a pose or velocity command after the shape sync.
    this.model = model;
    this.bodies.forEach(this.applyCommands);
    this.simulate(model.frameDt);
    const collisions = model.getTypedUnsafe(Collisions3DSchema, entity);
    const previous = collisions.events;
    while (previous.length) previous.pop();
    collisions.events = this.pending;
    this.pending = previous;
    this.raw.vector.begin();
    this.raw.rotation.begin();
    try {
      this.bodies.forEach(this.publish);
    } finally {
      this.raw.vector.end();
      this.raw.rotation.end();
    }
  };

  private model: GameModel;
  private applyCommands = (entry: BodyRecord, id: number) => {
    updateBody(this.world.bodies.raw, this.raw.velocity, entry, id, this.model(Transform3DSchema).store, this.model(RigidBody3DSchema).store, false);
  };
  private publish = (entry: BodyRecord, id: number) => {
    if (entry.kind === "dynamic") {
      publishBody(this.world.bodies.raw, entry, id, this.model(Transform3DSchema).store, this.model(RigidBody3DSchema).store);
    }
  };

  save(): Physics3DSaveState {
    return {
      data: Base64.fromUint8Array(this.world.takeSnapshot()),
      bodies: Array.from(this.bodies, ([id, record]) => [
        id,
        {
          handle: record.body.handle,
          kind: record.kind,
          collider: record.collider,
          shape: { ...record.shape },
          ccd: record.ccd,
          pose: Array.from(record.pose),
          motion: Array.from(record.motion),
        },
      ]),
      colliders: Array.from(this.queries.owners.values(), (hit) => ({ ...hit })),
      dirty: Array.from(this.queries.dirty),
      pending: this.pending.map((event) => ({ ...event })),
    };
  }

  restore(state: Physics3DSaveState): void {
    const world = rapier3D().World.restoreSnapshot(Base64.toUint8Array(state.data));
    this.cleanup();
    this.allocate(world);
    for (const [entity, record] of state.bodies) {
      const { handle, pose, motion, ...rest } = record;
      const body = world.getRigidBody(handle);
      body.userData = { entity };
      this.bodies.set(entity, { ...rest, body, pose: new Float64Array(pose), motion: new Float64Array(motion) });
    }
    for (const hit of state.colliders) this.track({ ...hit });
    for (const [handle, groups] of state.dirty) this.queries.dirty.set(handle, groups);
    this.pending = state.pending.map((event) => ({ ...event }));
  }

  cleanup = (): void => {
    if (!this.engine) return;
    this.raw.free();
    this.queue.free();
    this.engine.free();
    this.eventSources = 0;
    this.engine = undefined;
    this.bodies.clear();
    this.handles.clear();
    this.queries.owners.clear();
    this.queries.dirty.clear();
    this.pending = [];
  };

  destroy = this.cleanup;
}

export function getPhysics3D(model: GameModel): Physics3DSystem {
  return model.getSystem(Physics3DSystem);
}
