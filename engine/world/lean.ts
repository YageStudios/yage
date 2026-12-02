/**
 * Lean worlds: minecs worlds that register only the components and systems you list, instead of
 * every @Component and @System loaded in the process. Meant for workers and chunk simulations
 * that hold thousands of small worlds.
 *
 * Import this module as `yage/world/lean`. It imports only minecs, so a worker that imports it
 * (plus `yage/entity/definitions` and its own schemas and systems) does not load the engine's
 * registry, GameModel, AssetLoader, Pixi or Rapier.
 */
import {
  createWorld,
  deserializeWorld,
  SerialMode,
  getComponentByType,
  type CreateWorldOptions,
  type DrawSystemImpl,
  type Schema,
  type SystemImpl,
  type World,
} from "minecs";

import { assertNoNullableTypedColumns } from "./columns";
import { initializeWorldContext, deleteWorld, type WorldContextSpec } from "./context";
import { saveWorld } from "./save";
export { worldContext, worldContextSlot, type NumberSlot, initializeWorldContext, resetWorldContext, disposeWorldContext, deleteWorld } from "./context";
export type { WorldContextSpec } from "./context";

type AnySystem = typeof SystemImpl<any> | typeof DrawSystemImpl<any>;

export interface LeanWorldSpec {
  /** Schema-backed singleton state, recreated on deserialize; excluded from person rows and saves. */
  context?: WorldContextSpec;
  /** Entity capacity of each world. Default 1000 (minecs' default). */
  size?: number;
  /** Components to register. The components each listed system queries are added for you. */
  components?: readonly (typeof Schema)[];
  /** Systems to create, run in minecs' usual depth/query order whatever order they are listed in. */
  systems?: readonly AnySystem[];
}

/** One column: a component's field. */
export type LeanColumn = { component: typeof Schema; field: string };

export interface LeanWorldType {
  /** The registered components: the listed ones plus every component the systems query. */
  readonly components: readonly (typeof Schema)[];
  readonly systems: readonly AnySystem[];
  /** The options to pass to minecs' createWorld / deserializeWorld yourself. */
  readonly options: CreateWorldOptions;
  /** A new empty world. `size` overrides the spec's size. */
  create(size?: number): World;
  /** Frees the world and its transient companion state. */
  dispose(world: World): void;
  /** A world read from serializeWorld output (binary, base64 or JSON), registering only this spec. */
  deserialize(payload: ArrayBuffer | ArrayBufferView | string | object): World;
}

/** The components a system's query names, resolved to their schemas. */
export const systemComponents = (system: AnySystem): (typeof Schema)[] => {
  const key = (system as unknown as { queryKey?: string }).queryKey ?? "";
  if (!key) return [];
  return key.split("|").map((type) => {
    const schema = getComponentByType(type) as typeof Schema | undefined;
    if (!schema) throw new Error(`yage lean world: system ${system.name} queries component ${type}, which no loaded @Component defines`);
    return schema;
  });
};

/**
 * Resolves a spec once so every world made from it shares the same component and system lists.
 * Use it for chunk worlds: `const Chunk = leanWorldType({ components, systems });` then
 * `Chunk.create()` per chunk and `Chunk.deserialize(bytes)` on load.
 */
export const leanWorldType = (spec: LeanWorldSpec = {}): LeanWorldType => {
  const systems = [...new Set(spec.systems ?? [])];
  const components = [...new Set([...(spec.components ?? []), ...systems.flatMap(systemComponents)])];
  for (const component of components) {
    if (typeof component !== "function" || typeof (component as any).type !== "string") {
      throw new Error(`yage lean world: ${String(component)} is not a @Component schema`);
    }
  }
  assertNoNullableTypedColumns(components, "yage lean world");
  const options: CreateWorldOptions = Object.freeze({ components, systems });
  const attach = (world: World): World => {
    try {
      if (spec.context) initializeWorldContext(world, spec.context);
      return world;
    } catch (error) {
      deleteWorld(world);
      throw error;
    }
  };
  return Object.freeze({
    components,
    systems,
    options,
    create: (size?: number) => attach(createWorld(size ?? spec.size, options)),
    dispose: deleteWorld,
    deserialize: (payload: ArrayBuffer | ArrayBufferView | string | object) => attach(deserializeWorld(payload as any, options) as World),
  });
};

/**
 * Reads bytes that may predate columns added since, for upgrading saves (not for the hot path).
 * minecs numbers columns by position, so bytes written before a field was added misread from it on,
 * usually with an error but not always. `layouts` are the older layouts, newest first: each lists the
 * columns added since; the added fields take their defaults. Candidates are today's layout (unless
 * `current` is false, for bytes known to be older) and then each older one. The first whose saveWorld
 * write-back gives the input bytes again wins; that check only holds when the bytes register the same
 * components the world type does, so when no candidate passes it, the first that read without an error
 * does. Throws the first error when none reads.
 */
export const deserializeLegacy = (
  type: LeanWorldType,
  payload: ArrayBuffer | ArrayBufferView,
  layouts: readonly (readonly LeanColumn[])[],
  { current = true }: { current?: boolean } = {},
): World => {
  const input = payload instanceof ArrayBuffer ? new Uint8Array(payload) : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  let first: unknown = null;
  let read: World | null = null;
  for (let i = current ? -1 : 0; i < layouts.length; i++) {
    let world: World | null = null;
    try {
      world = type.create(payloadSize(input) ?? undefined);
      const w = world;
      const same = withoutColumns(w, i < 0 ? [] : layouts[i], () => {
        deserializeWorld(input, w);
        return sameBytes(new Uint8Array(saveWorld(SerialMode.BINARY, w)), input);
      });
      if (same) {
        if (read) type.dispose(read);
        return w;
      }
      if (!read) {
        read = w;
        world = null;
      }
    } catch (error) {
      first ??= error;
    }
    if (world) type.dispose(world);
  }
  if (read) return read;
  throw first ?? new Error("yage lean world: no layout to read the bytes with");
};

const sameBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const SERIAL_PLAN = "serialPlan";
const STORE_FLATTENED = "storeFlattened";
const symbolOf = (target: object, name: string): symbol => {
  const found = Object.getOwnPropertySymbols(target).find((s) => s.description === name);
  if (!found) throw new Error(`yage lean world: minecs no longer keeps ${name}`);
  return found;
};

/**
 * Runs `read` while `world` lays its columns out without `absent`, as bytes written before those
 * columns existed number them. The columns come back, and the world's column plan is rebuilt, after.
 */
export const withoutColumns = <T>(world: World, absent: readonly LeanColumn[], read: () => T): T => {
  const removed: { list: unknown[]; index: number; column: unknown }[] = [];
  const plan = symbolOf(world, SERIAL_PLAN);
  try {
    for (const { component, field } of absent) {
      const store = world.componentMap.get(component)?.store as Record<string | symbol, any> | undefined;
      if (!store || !(field in store)) throw new Error(`yage lean world: no column ${component.type}.${field}`);
      const list = store[symbolOf(store, STORE_FLATTENED)] as unknown[];
      const index = list.indexOf(store[field]);
      if (index < 0) throw new Error(`yage lean world: ${component.type}.${field} is not a saved column`);
      list.splice(index, 1);
      removed.push({ list, index, column: store[field] });
    }
    (world as any)[plan] = undefined;
    return read();
  } finally {
    for (let i = removed.length - 1; i >= 0; i--) removed[i].list.splice(removed[i].index, 0, removed[i].column);
    (world as any)[plan] = undefined;
  }
};

/** The entity capacity a minecs binary payload was written with (minecs' header), or null. */
const payloadSize = (payload: ArrayBuffer | ArrayBufferView): number | null => {
  const view = payload instanceof ArrayBuffer ? new DataView(payload) : new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.byteLength < 4) return null;
  const version = view.getUint16(0);
  let where = 3;
  const wide = version >= 5 ? view.getUint8(where++) === 4 : false;
  const step = wide ? 4 : 2;
  const read = () => { const v = wide ? view.getUint32(where) : view.getUint16(where); where += step; return v; };
  const dense = read(); where += dense * step;
  const removed = read(); where += removed * step;
  read(); // entity cursor
  return read();
};

/** One lean world. For many worlds of the same shape, make a `leanWorldType` once instead. */
export const createLeanWorld = (spec: LeanWorldSpec = {}): World => leanWorldType(spec).create();

/** Reads serializeWorld output into a lean world registering only `spec`'s components and systems. */
export const deserializeLeanWorld = (payload: ArrayBuffer | ArrayBufferView | string | object, spec: LeanWorldSpec = {}): World =>
  leanWorldType(spec).deserialize(payload);

export { isComponentRegistered, serializeWorld, SerialMode, stepWorld, stepWorldDraw } from "minecs";
export { saveWorld, savedQueryKeys } from "./save";
export type { CreateWorldOptions };
