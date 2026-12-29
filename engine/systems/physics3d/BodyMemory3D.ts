import type { World, Vector, Rotation } from "@dimforge/rapier3d-deterministic-compat";

type RawValue = { free(): void };

/** Rapier 0.19.3 boxes each fractional coordinate returned to JS. Its
 * wasm-bindgen vectors and rotations store f32 components after the borrow
 * counter. Verify both layouts before using a read-only view of those values.
 * Other layouts and locked-down runtimes use the normal getters. */
export function bodyMemory(world: World, vector: RawValue, rotation: RawValue) {
  const prototype = WebAssembly.Memory.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "buffer");
  const read = descriptor?.get;
  if (!descriptor?.configurable || !read) return;
  // The compat package keeps its memory private. The empty debug pass reads
  // its buffer synchronously, before any application callbacks can run.
  const capture: { memory?: WebAssembly.Memory } = {};
  Object.defineProperty(prototype, "buffer", {
    ...descriptor,
    get(this: WebAssembly.Memory) {
      capture.memory = this;
      return read.call(this);
    },
  });
  try {
    world.debugRender();
  } finally {
    Object.defineProperty(prototype, "buffer", descriptor);
  }
  const memory = capture.memory;
  if (!memory) return;
  const floats = new Float32Array(memory.buffer);
  const v = offset(vector);
  const q = offset(rotation);
  if (floats[v] === 1 && floats[v+1] === 2 && floats[v+2] === 3 &&
      floats[q] === 4 && floats[q+1] === 5 && floats[q+2] === 6 && floats[q+3] === 7) {
    heap = memory;
  }
}

function offset(raw: RawValue) {
  return ((raw as RawValue & { __wbg_ptr: number }).__wbg_ptr >>> 2) + 1;
}


let heap: WebAssembly.Memory | undefined;
let view: Float32Array | undefined;
function bodyFloats() {
  if (heap && !view?.length) view = new Float32Array(heap.buffer);
  return view;
}

export function readVector(raw: RawValue & Vector, target: Float64Array, start: number) {
  const buffer = bodyFloats();
  if (buffer) {
    const at = offset(raw);
    target[start] = buffer[at];
    target[start + 1] = buffer[at + 1];
    target[start + 2] = buffer[at + 2];
  } else {
    target[start] = raw.x;
    target[start + 1] = raw.y;
    target[start + 2] = raw.z;
  }
  raw.free();
}

export function readRotation(raw: RawValue & Rotation, pose: Float64Array) {
  const buffer = bodyFloats();
  if (buffer) {
    const at = offset(raw);
    pose[3] = buffer[at];
    pose[4] = buffer[at + 1];
    pose[5] = buffer[at + 2];
    pose[6] = buffer[at + 3];
  } else {
    pose[3] = raw.x;
    pose[4] = raw.y;
    pose[5] = raw.z;
    pose[6] = raw.w;
  }
  raw.free();
}
