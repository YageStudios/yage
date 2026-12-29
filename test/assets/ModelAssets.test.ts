import { afterEach, expect, test, vi } from "vitest";
import { makeTestGame, setupRealPhysicsGlobals } from "../helpers/realPhysics";
import { assetsFor } from "yage/systems/assets/AssetSystem";
import { AssetRequest } from "yage/schemas/assets/AssetRequest";
import { Camera3D } from "yage/schemas/render3d/Camera3D";
import { Mesh3D } from "yage/schemas/render3d/Mesh3D";
import { Transform3D } from "yage/schemas/physics3d/index";
import { ModelRunner } from "yage/game/ModelRunner";
import { Resource } from "yage/game/Resources";
import { drawFrame3D, attachRenderer3D } from "yage/game/GameModel3D";

setupRealPhysicsGlobals();
const rooms: ReturnType<typeof makeTestGame>[] = [];
function room() {
  const model = makeTestGame("loader-" + rooms.length);
  rooms.push(model);
  return model;
}
afterEach(() => {
  while (rooms.length) rooms.pop()!.destroy();
  vi.restoreAllMocks();
});

test("asset requests deduplicate within a model, update ECS status, and release", async () => {
  const a = room(),
    b = room();
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("sky"));
  const spec = { key: "clouds", url: "./sky", format: "text" };
  const files = assetsFor(a);
  const first = files.request(a, spec);
  const id = files.entity(spec.key)!;
  expect(a.getTypedUnsafe(AssetRequest, id).status).toBe("loading");
  expect(files.request(a, spec)).toBe(first);
  expect(() => files.request(a, { ...spec, url: "other" })).toThrow(/Conflicting/);
  expect(await first).toBe("sky");
  expect(files.read(spec.key)).toBe("sky");
  expect(a.getTypedUnsafe(AssetRequest, id)).toMatchObject({ status: "ready", bytes: 3 });
  expect(assetsFor(b).read(spec.key)).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  files.release(a, spec.key);
  expect(a.isActive(id)).toBe(false);
  expect(files.entity(spec.key)).toBeUndefined();
});

test("failed decodes can be retried and pending work is canceled on removal", async () => {
  const a = room(),
    files = assetsFor(a),
    spec = { key: "wheels", format: "mesh" };
  await expect(files.request(a, spec)).rejects.toThrow(/Unknown asset format/);
  expect(a.getTypedUnsafe(AssetRequest, files.entity("wheels")!).status).toBe("failed");
  files.release(a, "wheels");
  files.register("mesh", () => 37);
  expect(await files.request(a, spec)).toBe(37);
  const pending = files.request(a, { key: "car", format: "mesh" });
  a.removeComponent(AssetRequest, files.entity("car")!);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(files.entity("car")).toBeUndefined();
});

test("model destruction aborts decoders and disposes only its own resources", async () => {
  const a = room(),
    b = room(),
    dispose = vi.fn(),
    key = new Resource<string>("sky", dispose);
  a.resources.set(key, "first");
  b.resources.set(key, "second");
  const files = assetsFor(a);
  files.register(
    "slow",
    (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
  );
  const pending = files.request(a, { key: "catalog", format: "slow" });
  await Promise.resolve();
  a.destroy();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(dispose).toHaveBeenCalledWith("first");
  expect(b.resources.get(key)).toBe("second");
});

test("the draw pass filters meshes independently of fixed updates and pause", () => {
  const a = room(),
    runner = new ModelRunner(a, 10, 30);
  a.addComponent(Camera3D, a.coreEntity);
  const id = a.addEntity(),
    hidden = a.addEntity();
  for (const e of [id, hidden]) {
    a.addComponent(Transform3D, e, { x: 3 });
    a.addComponent(Mesh3D, e, { asset: "cab", visible: e === id });
  }
  expect(runner.advance(16)).toBe(1);
  expect(runner.advance(4)).toBe(1);
  expect(runner.advance(1000)).toBe(3);
  a.paused = true;
  expect(runner.advance(100)).toBe(0);
  const frames: number[][] = [];
  const detach = attachRenderer3D(a, {
    render(_model, camera, items) {
      expect(camera.width).toBe(1200);
      frames.push(items.map((item) => item.entity));
    },
  });
  const camera = { view: "chase", width: 1200, height: 600, dt: 0.01 };
  drawFrame3D(a, camera);
  detach();
  drawFrame3D(a, camera);
  expect(frames).toEqual([[id]]);
  expect(a.frame).toBe(5);
});

test("restoring a model requests asset contents again without serializing cached engine objects", async () => {
  const model = room();
  const spec = { key: "truck", format: "vehicle" };
  let loads = 0;
  const loader = assetsFor(model).register("vehicle", () => ({ geometry: new Float32Array([++loads]) }));
  await loader.request(model, spec);
  const id = loader.entity(spec.key);
  const saved = model.serializeState();
  loader.release(model, spec.key);
  await model.deserializeState(saved);
  const current = assetsFor(model);
  expect(current.entity(spec.key)).toBe(id);
  const truck = await current.request<{ geometry: Float32Array }>(model, spec);
  expect(truck.geometry[0]).toBe(2);
  expect(model.getTypedUnsafe(AssetRequest, id!).status).toBe("ready");
});

test("stopping catch-up drops the remaining time and resources enforce ownership", () => {
  const model = room();
  expect(() => new ModelRunner(model, 0)).toThrow(RangeError);
  const runner = new ModelRunner(model, 10);
  const frame = model.frame;
  expect(runner.advance(35, () => model.frame > frame)).toBe(1);
  expect(runner.advance(5)).toBe(0);

  const key = new Resource<number>("viewport");
  expect(model.resources.has(key)).toBe(false);
  expect(() => model.resources.get(key)).toThrow(/Missing/);
  model.resources.set(key, 1);
  expect(() => model.resources.set(key, 2)).toThrow(/Duplicate/);
  expect(model.resources.get(key)).toBe(1);
});
