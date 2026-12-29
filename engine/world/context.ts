/**
 * A lean world's transient singleton state lives in a companion ECS world, outside entity rows
 * that may be serialized or transferred. It uses real schemas/storage, and never changes the
 * simulation world's ids, queries or wire format. Restoring a world initializes fresh context.
 */
import { addComponent, addEntity, createWorld, deleteWorld as deleteEcsWorld, type Constructor, type Schema, type World } from "minecs";
import { assertNoNullableTypedColumns } from "./columns";

export interface WorldContextSpec {
  components: readonly (typeof Schema)[];
  /** Populate object fields and other runtime state after schema defaults have been applied. */
  initialize?(context: World, entity: number): void;
  /** Release borrowed runtime resources before the companion storage is freed. */
  dispose?(context: World, entity: number): void;
}

type Context = { spec: WorldContextSpec; world: World | null; entity: number; accessors: Map<Constructor<Schema>, Schema>; slots: Map<Constructor<Schema>, Record<string, NumberSlot>> };
/** A numeric context field's slot: one element of its column, read and written at [0]. */
export type NumberSlot = { [index: number]: number; readonly length: number };
const CONTEXT = Symbol("yage world context");
const DISPOSED = Symbol("yage disposed world");
type ContextOwner = World & { [CONTEXT]?: Context; [DISPOSED]?: boolean };

/** Attach once; repeated calls preserve this world's state. All context is explicitly transient. */
export const initializeWorldContext = (world: World, spec: WorldContextSpec): void => {
  const owner = world as ContextOwner;
  if (owner[DISPOSED]) throw new Error("yage world context: world is disposed");
  if (owner[CONTEXT]) return;
  assertNoNullableTypedColumns(spec.components, "yage world context");
  const context = createWorld(1, { components: [...spec.components], systems: [] });
  const entity = addEntity(context);
  try {
    for (const schema of spec.components) addComponent(context, schema, entity);
    spec.initialize?.(context, entity);
  } catch (error) {
    try {
      spec.dispose?.(context, entity);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "yage world context: initialization and cleanup failed");
    } finally {
      deleteEcsWorld(context);
    }
    throw error;
  }
  owner[CONTEXT] = { spec, world: context, entity, accessors: new Map(), slots: new Map() };
};

/** Access the actual schema component on the companion singleton entity. */
export const worldContext = <T extends Schema>(world: World, schema: Constructor<T>): T => {
  const context = (world as ContextOwner)[CONTEXT];
  if (!context?.world) throw new Error("yage world context: no live context");
  if (!context.world.componentMap.has(schema as unknown as typeof Schema)) throw new Error(`yage world context: unregistered schema ${schema.name}`);
  const accessor = context.accessors.get(schema) as T | undefined;
  return accessor ?? accessorOf(context, schema);
};

/**
 * A numeric field's slot on the companion entity: a one-element view of its column, read and written at [0].
 *
 * A getter that is not inlined hands its double back boxed, a heap number per read: in a system's big runAll the
 * inlining budget runs out, so `const { t } = step` cost a heap number per read wherever it did. `slot[0]` is a typed
 * array read at the caller and never boxes. Made once per field and context (a reset context makes new ones; a slot
 * of a disposed context reads its last values, so hold one no longer than the step it was asked for).
 */
export const worldContextSlot = <T extends Schema>(world: World, schema: Constructor<T>, field: NumericKeys<T>): NumberSlot => {
  const context = (world as ContextOwner)[CONTEXT];
  if (!context?.world) throw new Error("yage world context: no live context");
  return context.slots.get(schema)?.[field as string] ?? slotOf(context, schema, field as string);
};
type NumericKeys<T> = { [K in keyof T]: T[K] extends number ? K : never }[keyof T] & string;
/** worldContextSlot's view, made on first ask (apart, so the hit path makes nothing). */
const slotOf = (context: Context, schema: Constructor<Schema>, field: string): NumberSlot => {
  const live = context.world!;
  if (!live.componentMap.has(schema as unknown as typeof Schema)) throw new Error(`yage world context: unregistered schema ${schema.name}`);
  const component = live(schema as unknown as typeof Schema) as unknown as FieldSource & { store: Record<string, unknown> };
  const column = component.store[field];
  if (!ArrayBuffer.isView(column) || column instanceof DataView || component.booleanKeys?.has(field))
    throw new Error(`yage world context: ${schema.name}.${field} is not a numeric column`);
  const typed = column as unknown as { subarray(begin: number, end: number): NumberSlot };
  let slots = context.slots.get(schema);
  if (!slots) context.slots.set(schema, (slots = {}));
  return (slots[field] = typed.subarray(context.entity, context.entity + 1));
};

/**
 * A schema's accessor on the companion entity, made once. Apart from worldContext so its closures
 * are made only here: a function holding captured variables allocates their context on every call,
 * whether or not it makes a closure that call.
 *
 * Plain getters and setters per field, not a Proxy: a Proxy's get trap hands every number back boxed
 * (a heap number per read of a double), and systems read these fields every step. The getters and
 * setters are made once per schema and shared by every world's accessor of it (each reads its own
 * context off `this`), so all those accessors share one hidden class and a read site sees one shape:
 * the getter inlines, and a double it reads stays unboxed. A numeric field reads and writes its
 * column directly; the rest (booleans, objects) go through minecs' own accessor. Every access still
 * throws once the context is disposed.
 */
const accessorOf = <T extends Schema>(context: Context, schema: Constructor<T>): T => {
  const live = context.world!;
  const component = live(schema as unknown as typeof Schema);
  const store = component.store as unknown as Record<string, unknown[]>;
  const target = live(schema as unknown as typeof Schema, context.entity) as unknown as Record<string, unknown>;
  const fields = fieldsOf(schema, component as unknown as FieldSource, store);
  const accessor = {} as Accessor;
  Object.defineProperty(accessor, OWN, { value: { context, store, target } satisfies Own });
  for (let i = 0; i < fields.length; i++) Object.defineProperty(accessor, fields[i].name, fields[i].descriptor);
  Object.preventExtensions(accessor);
  context.accessors.set(schema, accessor as unknown as Schema);
  return accessor as unknown as T;
};
/** An accessor's own: its context, the component's columns and minecs' entity accessor. */
type Own = { context: Context; store: Record<string, unknown[]>; target: Record<string, unknown> };
const OWN = Symbol("yage world context accessor");
type Accessor = { [OWN]: Own };
type FieldSource = { schema: { schema: { properties: Record<string, { type?: unknown } | undefined> } }; booleanKeys?: Set<string> };
type Field = { name: string; descriptor: PropertyDescriptor };
/** Each schema's fields and their shared descriptors (made from the first world's component; every world's is alike). */
const FIELDS = new WeakMap<Constructor<Schema>, Field[]>();
const fieldsOf = (schema: Constructor<Schema>, component: FieldSource, store: Record<string, unknown[]>) => {
  let fields = FIELDS.get(schema);
  if (fields) return fields;
  fields = [];
  const metadata = component.schema.schema.properties;
  for (const name of Object.keys(store)) {
    if (name === "type") continue;
    const column = store[name];
    const descriptor = (ArrayBuffer.isView(column) && !component.booleanKeys?.has(name))
      ? numericField(name)
      : metadata[name]?.type === "object"
        ? objectField(name)
        : delegatedField(name);
    fields.push({ name, descriptor });
  }
  FIELDS.set(schema, fields);
  return fields;
};
const disposed = (): never => {
  throw new Error("yage world context: accessor belongs to a disposed context");
};
const numericField = (field: string): PropertyDescriptor => ({
  enumerable: true,
  get(this: Accessor) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    return (own.store[field] as unknown as Record<number, number>)[own.context.entity];
  },
  set(this: Accessor, value: number) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    (own.store[field] as unknown as Record<number, number>)[own.context.entity] = value;
  },
});
/** minECS copies typed-array assignments for ordinary entity accessors. Context object fields own replaceable buffers (and nullable terrain), so they replace the slot instead. */
const objectField = (field: string): PropertyDescriptor => ({
  enumerable: true,
  get(this: Accessor) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    return own.target[field];
  },
  set(this: Accessor, value: unknown) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    own.store[field][own.context.entity] = value;
  },
});
const delegatedField = (field: string): PropertyDescriptor => ({
  enumerable: true,
  get(this: Accessor) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    return own.target[field];
  },
  set(this: Accessor, value: unknown) {
    const own = this[OWN];
    if (!own.context.world) disposed();
    own.target[field] = value;
  },
});

/** Dispose context storage once, retaining its declaration so it may be reset explicitly. */
export const disposeWorldContext = (world: World): void => {
  const context = (world as ContextOwner)[CONTEXT];
  if (!context?.world) return;
  const storage = context.world;
  context.world = null;
  context.accessors.clear();
  context.slots.clear();
  try { context.spec.dispose?.(storage, context.entity); } finally { deleteEcsWorld(storage); }
};

/** Fresh schema defaults and initialization; old transient state is discarded. */
export const resetWorldContext = (world: World): void => {
  const owner = world as ContextOwner;
  const context = owner[CONTEXT];
  if (!context) throw new Error("yage world context: no declaration to reset");
  disposeWorldContext(world);
  delete owner[CONTEXT];
  initializeWorldContext(world, context.spec);
};

/** Lean deletion frees both ECS worlds and is safe when lifecycle paths meet twice. */
export const deleteWorld = (world: World): void => {
  const owner = world as ContextOwner;
  if (owner[DISPOSED]) return;
  owner[DISPOSED] = true;
  try { disposeWorldContext(world); } finally { deleteEcsWorld(world); }
};
