import { addComponent, addEntity, getSystem, removeEntity, System, SystemImpl, type World } from "minecs";
import { AssetRequest } from "../../schemas/assets/AssetRequest";

export type AssetSpec = { key: string; url?: string; format?: string };
export type AssetDecoder<T = unknown> = (
  data: ArrayBuffer,
  signal: AbortSignal,
  spec: AssetSpec
) => T | Promise<T>;
type Job = {
  controller: AbortController;
  promise: Promise<unknown>;
  entity: number;
  spec: Required<AssetSpec>;
  value?: unknown;
};

/** Manual system: component insertion starts I/O, even with simulation paused.
 * Component removal cancels its job. Each world owns its decoders and cache. */
@System(AssetRequest)
export class AssetSystem extends SystemImpl<World> {
  static depth = -1;
  private jobs = new Map<number, Job>();
  private keys = new Map<string, Job>();
  private decoders = new Map<string, AssetDecoder>([
    ["binary", (bytes) => bytes],
    ["text", (bytes) => new TextDecoder().decode(bytes)],
    ["json", (bytes) => JSON.parse(new TextDecoder().decode(bytes))],
  ]);

  register(format: string, decoder: AssetDecoder) {
    this.decoders.set(format, decoder);
    return this;
  }

  request<T>(world: World, { key, url = "", format = "binary" }: AssetSpec): Promise<T> {
    const cached = this.keys.get(key);
    if (cached) {
      if (cached.spec.url !== url || cached.spec.format !== format) {
        throw new Error("Conflicting asset definition for " + key);
      }
      return cached.promise as Promise<T>;
    }
    const entity = addEntity(world);
    try {
      addComponent(world, AssetRequest, entity, { key, url, format });
      const job = this.jobs.get(entity);
      if (!job) throw new Error("AssetRequest did not start a job");
      return job.promise as Promise<T>;
    } catch (e) {
      removeEntity(world, entity);
      throw e;
    }
  }

  init(world: World, entity: number) {
    const request = world(AssetRequest, entity);
    const { key, url, format } = request;
    if (!key || this.keys.has(key)) throw new Error("Missing or duplicate asset key: " + key);
    const controller = new AbortController();
    const spec = { key, url, format };
    const decoder = this.decoders.get(format);
    request.status = "loading";
    request.error = "";
    request.bytes = 0;
    const job: Job = {
      entity,
      controller,
      spec,
      promise: Promise.resolve()
        .then(async () => {
          const { signal } = controller;
          signal.throwIfAborted();
          if (!decoder) throw new Error("Unknown asset format: " + format);
          let data = new ArrayBuffer(0);
          if (url) {
            const response = await fetch(url, { signal });
            if (!response.ok) throw new Error("Could not load " + url + " (" + response.status + ")");
            data = await response.arrayBuffer();
          }
          signal.throwIfAborted();
          const size = data.byteLength;
          const value = await decoder(data, signal, spec);
          signal.throwIfAborted();
          if (this.jobs.get(entity) !== job) throw new Error("Asset request was superseded");
          request.bytes = size;
          request.status = "ready";
          job.value = value;
          return value;
        })
        .catch((error) => {
          if (this.jobs.get(entity) === job) {
            request.status = "failed";
            request.error = error instanceof Error ? error.message : String(error);
          }
          throw error;
        }),
    };
    this.jobs.set(entity, job);
    this.keys.set(key, job);
    // Requests created from a template can have no immediate awaiter.
    void job.promise.catch(() => undefined);
  }

  entity(key: string) {
    return this.keys.get(key)?.entity;
  }
  read<T>(key: string) {
    return this.keys.get(key)?.value as T | undefined;
  }
  release(world: World, key: string) {
    const job = this.keys.get(key);
    if (job) removeEntity(world, job.entity);
  }
  cleanup(_world: World, entity: number) {
    const job = this.jobs.get(entity);
    if (!job) return;
    this.jobs.delete(entity);
    this.keys.delete(job.spec.key);
    job.controller.abort();
  }
  reload(world: World) {
    for (const entity of this.query(world)) if (!this.jobs.has(entity)) this.init(world, entity);
  }
  clear(world: World) {
    for (const id of this.jobs.keys()) this.cleanup(world, id);
  }
}

export function assetsFor(world: World): AssetSystem {
  return getSystem(world, AssetSystem);
}
