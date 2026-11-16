import RAPIER from "@dimforge/rapier2d-deterministic-compat";
import type { LeanPhysics } from "./lean";

let velocity: ReturnType<typeof RAPIER.VectorOps.intoRaw> | null = null;

/** Bounded external kinematic boxes. They participate in body contact, including bodies catching up through walls. */
export class LeanObstacleBoxes {
  readonly pose = new Float64Array(7);
  readonly velocities: Float64Array;
  readonly colliders: (number | null)[];
  private readonly handles: (number | null)[];
  private readonly sizes: Float64Array;
  private readonly enabled: Uint8Array;
  private count = 0;
  constructor(
    private readonly physics: NonNullable<LeanPhysics["world"]>,
    capacity: number
  ) {
    this.velocities = new Float64Array(capacity * 2);
    this.colliders = new Array<number | null>(capacity).fill(null);
    this.handles = new Array<number | null>(capacity).fill(null);
    this.sizes = new Float64Array(capacity * 2);
    this.enabled = new Uint8Array(capacity);
    velocity ??= RAPIER.VectorOps.intoRaw({ x: 0, y: 0 });
  }
  begin() {
    this.count = 0;
  }
  /** pose: x, y, angle, half length, half width, velocity x, velocity y (world units). */
  append() {
    const i = this.count++;
    if (i >= this.handles.length)
      throw new Error("Lean obstacle capacity exceeded");
    const p = this.pose,
      w = this.physics as any,
      raw = w.bodies.raw;
    let handle = this.handles[i];
    if (
      handle === null ||
      this.sizes[i * 2] !== p[3] ||
      this.sizes[i * 2 + 1] !== p[4]
    ) {
      this.create(i);
      handle = this.handles[i];
    }
    if (!this.enabled[i]) {
      raw.rbSetEnabled(handle, true);
      this.enabled[i] = 1;
    }
    this.velocities[i * 2] = p[5];
    this.velocities[i * 2 + 1] = p[6];
    raw.rbSetTranslation(handle, p[0], p[1], true);
    raw.rbSetRotation(handle, p[2], true);
    velocity!.x = p[5];
    velocity!.y = p[6];
    raw.rbSetLinvel(handle, velocity, true);
  }

  private create(i: number) {
    const w = this.physics,
      p = this.pose,
      handle = this.handles[i];
    if (handle !== null) w.removeRigidBody(w.getRigidBody(handle));
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicVelocityBased()
        .setDominanceGroup(127)
        .setTranslation(p[0], p[1])
        .setRotation(p[2])
        .setCcdEnabled(true)
    );
    this.colliders[i] = w.createCollider(
      RAPIER.ColliderDesc.cuboid(p[3], p[4])
        .setCollisionGroups(0x00020002)
        .setFriction(0),
      body
    ).handle;
    this.handles[i] = body.handle;
    this.sizes[i * 2] = p[3];
    this.sizes[i * 2 + 1] = p[4];
    this.enabled[i] = 1;
  }
  get length() {
    return this.count;
  }
  end() {
    const raw = (this.physics as any).bodies.raw;
    for (let i = this.count; i < this.handles.length; i++)
      if (this.enabled[i]) {
        raw.rbSetEnabled(this.handles[i], false);
        this.enabled[i] = 0;
      }
  }
}
