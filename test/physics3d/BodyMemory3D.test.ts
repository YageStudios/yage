import { expect, test, vi } from "vitest";
import { readRotation, readVector } from "yage/systems/physics3d/BodyMemory3D";

test("a backend without a verified memory layout reads and frees the public values", () => {
  const pose = new Float64Array(7);
  const free = vi.fn();
  readVector({ x: 1, y: 2, z: 3, free }, pose, 0);
  readRotation({ x: 4, y: 5, z: 6, w: 7, free }, pose);
  expect(Array.from(pose)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(free).toHaveBeenCalledTimes(2);
});
