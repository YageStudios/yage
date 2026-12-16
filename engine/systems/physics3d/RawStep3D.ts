import type { EventQueue, World, VectorOps } from "@dimforge/rapier3d-deterministic-compat";
import { rapier3D, stepClock } from "./Rapier3D";

// Like lean 2D physics, borrow the wasm-bindgen wrapper during synchronous
// body reads only. Each returned WASM value still needs its own free().
type Wrapper = { __wbg_ptr: number };
type RawClass = { prototype: Wrapper; __wrap(ptr: number): Wrapper };
function borrow(value: { free(): void }) {
  const type = value.constructor as unknown as RawClass;
  const wrap = type.__wrap;
  const borrowed: Wrapper = Object.create(type.prototype);
  value.free();
  return {
    begin() { type.__wrap = reuse; },
    end() { type.__wrap = wrap; },
  };
  function reuse(ptr: number) {
    borrowed.__wbg_ptr = ptr >>> 0;
    return borrowed;
  }
}

export class RawStep3D {
  readonly gravity: ReturnType<typeof VectorOps.intoRaw>;
  readonly velocity: ReturnType<typeof VectorOps.intoRaw>;
  readonly vector = borrow(rapier3D().VectorOps.intoRaw({ x: 0, y: 0, z: 0 }));
  readonly rotation = borrow(rapier3D().RotationOps.intoRaw({ x: 0, y: 0, z: 0, w: 1 }));

  constructor(world: World) {
    this.gravity = rapier3D().VectorOps.intoRaw(world.gravity);
    this.velocity = rapier3D().VectorOps.intoRaw({ x: 0, y: 0, z: 0 });
  }

  free() {
    this.gravity.free();
    this.velocity.free();
  }

  setGravity(w: World) {
    const gravity = this.gravity;
    gravity.x = w.gravity.x;
    gravity.y = w.gravity.y;
    gravity.z = w.gravity.z;
  }

  step(w: World, queue?: EventQueue) {
    const gravity = this.gravity;
    stepClock.stepping = true;
    try {
      if (!queue) {
        w.physicsPipeline.raw.step(gravity, w.integrationParameters.raw, w.islands.raw,
          w.broadPhase.raw, w.narrowPhase.raw, w.bodies.raw, w.colliders.raw,
          w.impulseJoints.raw, w.multibodyJoints.raw, w.ccdSolver.raw);
        return;
      }
      w.step(queue);
    } finally {
      stepClock.stepping = false;
    }
  }
}
