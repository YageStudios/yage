import { sin, cos } from "yage/utils/deterministicMath";
import type { Collider, Rotation, Vector, World } from "@dimforge/rapier3d-deterministic-compat";
import { rapier3D } from "./Rapier3D";

export interface Cuboid3D extends Vector {
  hx: number;
  hy: number;
  hz: number;
  yaw?: number;
  rotation?: Rotation;
}

export interface StaticCuboid3D extends Cuboid3D {
  sensor?: boolean;
  groups?: number;
  tag?: number;
  events?: boolean;
  friction?: number;
  restitution?: number;
}

export interface Hit3D {
  entity: number;
  handle: number;
  tag?: number;
}

export type Filter3D = (hit: Readonly<Hit3D>) => boolean;
export interface RayHit3D extends Hit3D {
  distance: number;
}
export interface SweepHit3D extends Hit3D {
  toi: number;
}

const stationary = { x: 0, y: 0, z: 0 };

export function rotationOf(box: Cuboid3D): Rotation {
  if (box.rotation) return box.rotation;
  const half = (box.yaw ?? 0) / 2;
  return { x: 0, y: sin(half), z: 0, w: cos(half) };
}

/** Rapier updates its broad phase at step boundaries. Bodies moved by systems
 * earlier in the same tick also need narrow-phase checks at their current pose.
 * Exclude those handles from the tree lookup so each hit is returned once. */
export class Queries3D {
  readonly owners = new Map<number, Hit3D>();
  // Handle -> groups. Reject unrelated layers before crossing the WASM boundary.
  readonly dirty = new Map<number, number>();

  constructor(private readonly world: World) {}

  private owner(handle: number): Hit3D {
    const hit = this.owners.get(handle);
    if (!hit) throw new Error("Missing 3D collider owner");
    return hit;
  }

  private accept(collider: Collider, filter?: Filter3D): boolean {
    const owner = this.owners.get(collider.handle);
    return !!owner && !this.dirty.has(collider.handle) && (!filter || filter(owner));
  }

  private visitDirty(
    groups: number | undefined,
    filter: Filter3D | undefined,
    visit: (collider: Collider, hit: Hit3D) => void
  ) {
    for (const [handle, mask] of this.dirty) {
      if (groups !== undefined && (!((mask >>> 16) & groups) || !((groups >>> 16) & mask))) continue;
      const hit = this.owners.get(handle);
      if (!hit || (filter && !filter(hit))) continue;
      const collider = this.world.getCollider(handle);
      if (!collider?.isEnabled()) continue;
      visit(collider, hit);
    }
  }

  queryCuboid(box: Cuboid3D, filter?: Filter3D, groups?: number): Hit3D[] {
    const shape = new (rapier3D().Cuboid)(box.hx, box.hy, box.hz);
    const rot = rotationOf(box);
    const hits: Hit3D[] = [];
    this.world.intersectionsWithShape(
      box,
      rot,
      shape,
      (collider) => {
        if (this.accept(collider, filter)) hits.push(this.owner(collider.handle));
        return true;
      },
      undefined,
      groups
    );
    this.visitDirty(groups, filter, (c, hit) => {
      if (c.intersectsShape(shape, box, rot)) hits.push(hit);
    });
    return hits;
  }

  /** Distances in metres, independent of input direction magnitude. */
  raycast(
    origin: Vector,
    direction: Vector,
    maxDistance: number,
    filter?: Filter3D,
    groups?: number
  ): RayHit3D | null {
    const length = Math.sqrt(direction.x ** 2 + direction.y ** 2 + direction.z ** 2);
    if (!length || maxDistance < 0) return null;
    const ray = new (rapier3D().Ray)(origin, {
      x: direction.x / length,
      y: direction.y / length,
      z: direction.z / length,
    });
    const cast = this.world.castRay(ray, maxDistance, true, undefined, groups, undefined, undefined, (c) =>
      this.accept(c, filter)
    );
    let best: RayHit3D | null = cast
      ? {
          ...this.owner(cast.collider.handle),
          distance: cast.timeOfImpact,
        }
      : null;
    this.visitDirty(groups, filter, (c, hit) => {
      const distance = c.castRay(ray, best?.distance ?? maxDistance, true);
      if (distance >= 0 && distance <= (best?.distance ?? maxDistance)) best = { ...hit, distance };
    });
    return best;
  }

  /** Sweep the full displacement delta. Time of impact is a fraction in [0,1]. */
  castCuboid(box: Cuboid3D, delta: Vector, filter?: Filter3D, groups?: number): SweepHit3D | null {
    const shape = new (rapier3D().Cuboid)(box.hx, box.hy, box.hz);
    const rot = rotationOf(box);
    const cast = this.world.castShape(
      box,
      rot,
      delta,
      shape,
      0,
      1,
      true,
      undefined,
      groups,
      undefined,
      undefined,
      (c) => this.accept(c, filter)
    );
    let best: SweepHit3D | null = cast
      ? {
          ...this.owner(cast.collider.handle),
          toi: cast.time_of_impact,
        }
      : null;
    this.visitDirty(groups, filter, (c, hit) => {
      const sweep = c.castShape(stationary, shape, box, rot, delta, 0, best?.toi ?? 1, true);
      if (sweep) best = { ...hit, toi: sweep.time_of_impact };
    });
    return best;
  }
}
