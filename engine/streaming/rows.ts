/**
 * Moves whole entities between minecs worlds as flat rows, for chunk hand-offs.
 *
 * Only flat numeric columns (one typed-array value per entity) are carried. That covers the lean
 * components chunk simulations use; components with strings, objects or nested arrays are
 * rejected when the layout is built, so a lossy hand-off can't happen silently.
 */
import { addComponent, addEntity, hasComponent, removeEntity, type Schema, type World } from "minecs";
import { ByteReader, ByteWriter } from "./protocol";

type TypedColumn = Float32Array | Float64Array | Int8Array | Int16Array | Int32Array | Uint8Array | Uint16Array | Uint32Array | Uint8ClampedArray;

/** A column's element type: rows read and write each kind at its own site, so no load or store sees more than one. */
const enum Kind {
  F64,
  F32,
  I8,
  I16,
  I32,
  U8,
  U16,
  U32,
  U8C,
}

type Layout = {
  columns: TypedColumn[][];
  keys: string[][];
  kinds: Uint8Array[];
  /** writeRow's scratch: room for a row with every component, and its views by value count (rowOf). */
  row: Uint8Array;
  rowView: DataView;
  rows: (Uint8Array | undefined)[];
};

const layouts = new WeakMap<World, Layout>();

const isFlatColumn = (value: unknown, size: number): value is TypedColumn =>
  ArrayBuffer.isView(value) && !(value instanceof DataView) && (value as TypedColumn).length >= size;

const kindOf = (column: TypedColumn): Kind =>
  column instanceof Float64Array ? Kind.F64
  : column instanceof Float32Array ? Kind.F32
  : column instanceof Int8Array ? Kind.I8
  : column instanceof Int16Array ? Kind.I16
  : column instanceof Int32Array ? Kind.I32
  : column instanceof Uint8Array ? Kind.U8
  : column instanceof Uint16Array ? Kind.U16
  : column instanceof Uint32Array ? Kind.U32
  : Kind.U8C;

const layoutFor = (world: World, components: readonly (typeof Schema)[]): Layout => {
  let layout = layouts.get(world);
  if (layout) return layout;
  if (components.length > 32) throw new Error("Entity rows support at most 32 components");
  const all: TypedColumn[][] = [];
  const allKeys: string[][] = [];
  const allKinds: Uint8Array[] = [];
  let values = 0;
  for (const component of components) {
    const store = (world as any)(component).store;
    const keys = Object.keys(store).sort();
    const columns: TypedColumn[] = [];
    for (const key of keys) {
      const value = store[key];
      if (!isFlatColumn(value, world.size)) {
        throw new Error(`Component ${component.type}.${key} is not a flat numeric column and can't be handed off`);
      }
      columns.push(value);
    }
    all.push(columns);
    allKeys.push(keys);
    allKinds.push(Uint8Array.from(columns, kindOf));
    values += columns.length;
  }
  const row = new Uint8Array(4 + values * 8);
  layout = { columns: all, keys: allKeys, kinds: allKinds, row, rowView: new DataView(row.buffer), rows: [] };
  layouts.set(world, layout);
  return layout;
};

/** The first `length` bytes of the layout's row scratch (4 + 8 per value), a view made once per length. */
const rowOf = (layout: Layout, length: number) => (layout.rows[length >> 3] ??= layout.row.subarray(0, length));

/**
 * Appends one entity's components to `writer`: a u32 mask of the components it has, then each one's
 * columns (in key order) as little-endian f64. Built in the layout's scratch with one load site per
 * column kind (a typed-array load that sees every kind makes a heap number of each value).
 */
export const writeRow = (world: World, components: readonly (typeof Schema)[], eid: number, writer: ByteWriter) => {
  const layout = layoutFor(world, components);
  let mask = 0;
  for (let i = 0; i < components.length; i++) {
    if (hasComponent(world, components[i] as any, eid)) mask |= 1 << i;
  }
  const view = layout.rowView;
  view.setUint32(0, mask, true);
  let o = 4;
  for (let i = 0; i < components.length; i++) {
    if (!(mask & (1 << i))) continue;
    const columns = layout.columns[i];
    const kinds = layout.kinds[i];
    for (let c = 0; c < columns.length; c++, o += 8) {
      const column = columns[c];
      switch (kinds[c]) {
        case Kind.F64: view.setFloat64(o, (column as Float64Array)[eid], true); break;
        case Kind.F32: view.setFloat64(o, (column as Float32Array)[eid], true); break;
        case Kind.I8: view.setFloat64(o, (column as Int8Array)[eid], true); break;
        case Kind.I16: view.setFloat64(o, (column as Int16Array)[eid], true); break;
        case Kind.I32: view.setFloat64(o, (column as Int32Array)[eid], true); break;
        case Kind.U8: view.setFloat64(o, (column as Uint8Array)[eid], true); break;
        case Kind.U16: view.setFloat64(o, (column as Uint16Array)[eid], true); break;
        case Kind.U32: view.setFloat64(o, (column as Uint32Array)[eid], true); break;
        default: view.setFloat64(o, (column as Uint8ClampedArray)[eid], true);
      }
    }
  }
  writer.raw(rowOf(layout, o));
};

/** readRow's view of the bytes it reads (made once per buffer read, not per value). */
let readBytes: Uint8Array | null = null;
let readView: DataView | null = null;
const viewOf = (bytes: Uint8Array) => {
  if (bytes !== readBytes || !readView) {
    readBytes = bytes;
    readView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return readView;
};

/**
 * Reads one row from `reader` into a new entity, or returns -1 (and skips the row) when the world
 * is full. `shift` adjusts a position after the row is written, e.g. into the new chunk's frame.
 */
export const readRow = (
  world: World,
  components: readonly (typeof Schema)[],
  reader: ByteReader,
  shift?: (world: World, eid: number) => void
): number => {
  const layout = layoutFor(world, components);
  const mask = reader.u32();
  const full = world.entitySparseSet.dense.length >= world.size;
  if (full) {
    for (let i = 0; i < components.length; i++) {
      if (mask & (1 << i)) reader.offset += layout.columns[i].length * 8;
    }
    return -1;
  }
  const eid = addEntity(world);
  const view = viewOf(reader.bytes);
  for (let i = 0; i < components.length; i++) {
    if (!(mask & (1 << i))) continue;
    addComponent(world, components[i] as any, eid);
    const columns = layout.columns[i];
    const kinds = layout.kinds[i];
    for (let c = 0; c < columns.length; c++) {
      const o = reader.offset;
      reader.offset = o + 8;
      const column = columns[c];
      switch (kinds[c]) {
        case Kind.F64: (column as Float64Array)[eid] = view.getFloat64(o, true); break;
        case Kind.F32: (column as Float32Array)[eid] = view.getFloat64(o, true); break;
        case Kind.I8: (column as Int8Array)[eid] = view.getFloat64(o, true); break;
        case Kind.I16: (column as Int16Array)[eid] = view.getFloat64(o, true); break;
        case Kind.I32: (column as Int32Array)[eid] = view.getFloat64(o, true); break;
        case Kind.U8: (column as Uint8Array)[eid] = view.getFloat64(o, true); break;
        case Kind.U16: (column as Uint16Array)[eid] = view.getFloat64(o, true); break;
        case Kind.U32: (column as Uint32Array)[eid] = view.getFloat64(o, true); break;
        default: (column as Uint8ClampedArray)[eid] = view.getFloat64(o, true);
      }
    }
  }
  shift?.(world, eid);
  return eid;
};

/** takeRows' writer, reused (what it returns is a copy). */
const TAKE = new ByteWriter(4096);

/** Writes `eids` as rows and removes them from `world`. */
export const takeRows = (world: World, components: readonly (typeof Schema)[], eids: readonly number[]) => {
  const writer = TAKE.reset();
  for (let i = 0; i < eids.length; i++) {
    const eid = eids[i];
    writeRow(world, components, eid, writer);
    removeEntity(world, eid);
  }
  return writer.finish();
};

/** putRows' writer of the rows that didn't fit, reused (what it returns is a copy). */
const REJECT = new ByteWriter(64);

/** Reads `count` rows. Returns the new entity ids and the bytes of rows that didn't fit. */
export const putRows = (
  world: World,
  components: readonly (typeof Schema)[],
  rows: Uint8Array,
  count: number,
  shift?: (world: World, eid: number) => void
): { added: number[]; rejected: Uint8Array; rejectedCount: number } => {
  const reader = new ByteReader(rows);
  const added: number[] = [];
  const rejectedWriter = REJECT.reset();
  let rejectedCount = 0;
  for (let i = 0; i < count; i++) {
    const start = reader.offset;
    const eid = readRow(world, components, reader, shift);
    if (eid === -1) {
      rejectedWriter.raw(rows.subarray(start, reader.offset));
      rejectedCount++;
    } else {
      added.push(eid);
    }
  }
  // The rows' view goes with them (not kept past the call).
  readBytes = null;
  readView = null;
  return { added, rejected: rejectedWriter.finish(), rejectedCount };
};
