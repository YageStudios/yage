import { bodyMemory } from "./BodyMemory3D";
import { createStepClock } from "../../physics/step-clock";
import type RAPIER from "@dimforge/rapier3d-deterministic-compat";

export let stepClock: ReturnType<typeof createStepClock>;
let api: typeof RAPIER | undefined;
let pending: Promise<void> | undefined;

/** Called before creating the first 3D game model. 2D games never load this WASM. */
export function initPhysics3D(): Promise<void> {
  return (pending ??= import("@dimforge/rapier3d-deterministic-compat")
    .then(async ({ default: rapier }) => {
      await rapier.init();
      stepClock = createStepClock(() => {
        const probe = new rapier.World({ x: 0, y: 0, z: 0 });
        const v = rapier.VectorOps.intoRaw({ x: 1, y: 2, z: 3 });
        const q = rapier.RotationOps.intoRaw({ x: 4, y: 5, z: 6, w: 7 });
        try {
          probe.step();
          bodyMemory(probe, v, q);
        } finally {
          q.free();
          v.free();
          probe.free();
        }
      });
      api = rapier;
    })
    .catch((error) => {
      pending = undefined;
      throw error;
    }));
}

export function rapier3D(): typeof RAPIER {
  if (!api) throw new Error("Await initPhysics3D() before adding Physics3D to a game model.");
  return api;
}
