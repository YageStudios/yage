/**
 * Binary chunk-host protocol.
 *
 * Every message is one byte array whose first byte is the op. The same bytes travel over a worker
 * MessagePort, a WebSocket or a peer DataChannel, so a chunk behaves the same wherever it runs.
 * All numbers are little-endian. Chunk coordinates are int16; every chunk is addressed by a u16
 * space id plus its coordinates (space 0 is the default space, see coord.ts).
 *
 * Version 2 added spaces, the Hello handshake, the campaign Commit clock and cross-space trips
 * (Depart / Arrive / Arrived). ChunkPool sends Hello first; a host on another version answers
 * with its own Hello and an error Log and ignores everything else from that client, and the pool
 * reports a host whose Hello names another version, so mismatched builds fail clearly instead of
 * misreading each other's bytes. A client that never sends Hello (an in-process client of the
 * same build, e.g. a test) is trusted.
 *
 * Version 3 added Overlay: game-defined bytes sent with a hot chunk's snapshot.
 * Version 4 widened snapshot sprite ids to u16 (65535 sprites per style: items, vehicles, cultures).
 * Version 6 added lockstep (Lockstep / Limit / At / Post / Done): see ChunkHost's lockstep notes.
 * Version 7 added Save / Saved: chunks' worlds serialized where they run, without unloading them.
 * Version 8 added Resume: a lockstep host that hasn't run a tick starts its clock at a checkpoint's tick.
 * Version 9 added Generate's init bytes: the game's own payload for the chunk it generates (empty: none).
 * Version 10 added Exited / Enter / Command: in lockstep, people handed off into a chunk the module
 * simulates that no host has go to the client, which can put people into a loaded chunk on a tick
 * (Enter) and send a chunk the game's own bytes on a tick (Command); and Survey / Surveyed: what the
 * game knows of a chunk without making it (ChunkModule.survey), e.g. its residents as counts.
 * Version 11 added Saved's shared state and pending posts, and Restore: in lockstep a checkpoint keeps
 * what every host holds alike from posts (ChunkModule.saveShared) and the posts still to land, and a
 * load gives them back before the first tick.
 * Version 14 added Profile: where a host's ticks went over a window (its phases, systems and chunks).
 * Version 15 made Profile binary (profile.ts writeTotals), written by the host into a reused writer.
 */

import { spaceChunkKey, type ChunkAddress } from "./coord";
import { readHostProfile, writeHostProfile, type HostProfile } from "./profile";

/** Wire format version. Bump on any layout change. */
export const PROTOCOL_VERSION = 15;

export enum Op {
  // client -> host
  Generate = 1,
  Load = 2,
  Unload = 3,
  Tier = 4,
  Config = 5,
  Input = 6,
  Track = 7,
  Route = 8,
  // host <-> host, or host -> client -> host when no direct link exists
  Transfer = 9,
  /** client -> host: protocol version handshake; host -> client: the host's version. */
  Hello = 10,
  /** client -> host: the committed campaign tick and how far ahead of it a host may run. */
  Commit = 11,
  /** client -> host: entity rows of a trip arriving in a chunk (possibly in another space). */
  Arrive = 12,
  /** client -> host: how fast the host's clock runs against wall time (0 pauses it). Added in v5. */
  Speed = 13,
  /** client -> host: lockstep on, with hand-offs and posts applying `lead` ticks after they're made. Added in v6. */
  Lockstep = 14,
  /** client -> host: in lockstep, the first tick the host may not run yet. Added in v6. */
  Limit = 15,
  /** client -> host: in lockstep, a client message to apply at the start of `tick` (in arrival order). Added in v6. */
  At = 16,
  /** host -> host: in lockstep, a hand-off or module post made by chunk `source`, applied at the start of `tick`. Added in v6. */
  Post = 17,
  /** host -> host: in lockstep, the sender finished `tick` and has sent every post it made then. Added in v6. */
  Done = 18,
  /** client -> host: serialize these chunks as Unload would, keeping them loaded (stamped in lockstep). Added in v7. */
  Save = 19,
  // host -> client
  Snapshot = 20,
  Stats = 21,
  Unloaded = 22,
  Locate = 23,
  Static = 24,
  Log = 25,
  Ready = 26,
  /** host -> client: rows of entities that left their chunk on a trip, held by the client. */
  Depart = 27,
  /** host -> client: a trip's arrival was applied (sent again for a repeated Arrive). */
  Arrived = 28,
  /**
   * host -> client: game-defined bytes sent with a hot chunk's snapshot, for whatever rides along
   * with the entities (load fields, effect events, extra per-slot values…). See ChunkModule.overlay.
   */
  Overlay = 29,
  /** host -> client: the chunks a Save asked for, and the tick they were taken at the start of. Added in v7. */
  Saved = 30,
  /** client -> host: in lockstep, before the host has run a tick, start its clock at `tick` (a checkpoint's). Added in v8. */
  Resume = 31,
  /** host -> client: in lockstep, people handed off on `tick` into chunk (cx, cy) that no host has, from (fx, fy). Added in v10. */
  Exited = 32,
  /** client -> host (stamped): people put into loaded chunk (cx, cy), their positions relative to (fx, fy). Added in v10. */
  Enter = 33,
  /** client -> host (stamped): the game's own bytes for loaded chunk (cx, cy) (ChunkModule.command). Added in v10. */
  Command = 34,
  /** client -> host: what the game knows of chunk (cx, cy) without making it (ChunkModule.survey). Added in v10. */
  Survey = 35,
  /** host -> client: a Survey's answer. Added in v10. */
  Surveyed = 36,
  /** client -> host: in lockstep, before the first tick, a checkpoint's shared state and the posts still to land here. Added in v11. */
  Restore = 37,
  /** host -> client: where the host's ticks went over its last window (profile.ts), as JSON. Added in v14. */
  Profile = 38,
}

/** Positions in snapshots are int16 fixed point: world units × POSITION_SCALE. */
export const POSITION_SCALE = 8;
/** Snapshot tint value for an empty entity slot. */
export const EMPTY_SLOT = 255;
/** `Route` host index meaning the chunk is not loaded anywhere. */
export const NO_HOST = -1;

export enum Tier {
  /** Loaded and simulated at the slow rate; no snapshots. */
  Warm = 0,
  /** Simulated every tick; snapshots every `snapshotEvery` ticks. */
  Hot = 1,
}

export class ByteWriter {
  private buffer: ArrayBuffer;
  private view: DataView;
  private bytes: Uint8Array;
  offset = 0;

  constructor(capacity = 256) {
    this.buffer = new ArrayBuffer(capacity);
    this.view = new DataView(this.buffer);
    this.bytes = new Uint8Array(this.buffer);
  }

  private ensure(extra: number) {
    const needed = this.offset + extra;
    if (needed <= this.buffer.byteLength) return;
    let capacity = this.buffer.byteLength * 2;
    while (capacity < needed) capacity *= 2;
    const next = new ArrayBuffer(capacity);
    new Uint8Array(next).set(this.bytes.subarray(0, this.offset));
    this.buffer = next;
    this.view = new DataView(next);
    this.bytes = new Uint8Array(next);
  }

  u8(value: number) {
    this.ensure(1);
    this.view.setUint8(this.offset, value);
    this.offset += 1;
    return this;
  }
  i16(value: number) {
    this.ensure(2);
    this.view.setInt16(this.offset, value, true);
    this.offset += 2;
    return this;
  }
  u16(value: number) {
    this.ensure(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
    return this;
  }
  i32(value: number) {
    this.ensure(4);
    this.view.setInt32(this.offset, value, true);
    this.offset += 4;
    return this;
  }
  u32(value: number) {
    this.ensure(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
    return this;
  }
  f32(value: number) {
    this.ensure(4);
    this.view.setFloat32(this.offset, value, true);
    this.offset += 4;
    return this;
  }
  f64(value: number) {
    this.ensure(8);
    this.view.setFloat64(this.offset, value, true);
    this.offset += 8;
    return this;
  }
  /** Length-prefixed (u32) bytes. */
  block(data: Uint8Array) {
    this.u32(data.byteLength);
    this.raw(data);
    return this;
  }
  raw(data: Uint8Array) {
    this.ensure(data.byteLength);
    this.bytes.set(data, this.offset);
    this.offset += data.byteLength;
    return this;
  }
  /** Overwrites the u32 at `at` (written before), e.g. a count known only at the end. */
  setU32(at: number, value: number) {
    this.view.setUint32(at, value, true);
    return this;
  }
  /** The writer's own buffer: its first `offset` bytes are what is written (rewritten after `reset`). */
  get written(): Uint8Array {
    return this.bytes;
  }
  /** A copy of the written bytes in a buffer of exactly that size (safe to transfer). */
  finish(): Uint8Array {
    return this.bytes.slice(0, this.offset);
  }
  reset() {
    this.offset = 0;
    return this;
  }
}

/**
 * Reads a message front to back. Little-endian byte reads at any offset (no DataView), so one
 * reader can be pointed at message after message (`reset`) without allocating.
 */
export class ByteReader {
  offset = 0;

  constructor(public bytes: Uint8Array) {}

  /** Reads `bytes` from the start, from now on. */
  reset(bytes: Uint8Array) {
    this.bytes = bytes;
    this.offset = 0;
    return this;
  }

  private check(size: number) {
    if (this.offset + size > this.bytes.byteLength) throw new RangeError("Offset is outside the bounds of the DataView");
  }

  get remaining() {
    return this.bytes.byteLength - this.offset;
  }
  u8() {
    this.check(1);
    return this.bytes[this.offset++];
  }
  i16() {
    this.check(2);
    const value = i16At(this.bytes, this.offset);
    this.offset += 2;
    return value;
  }
  u16() {
    this.check(2);
    const value = u16At(this.bytes, this.offset);
    this.offset += 2;
    return value;
  }
  i32() {
    this.check(4);
    const value = i32At(this.bytes, this.offset);
    this.offset += 4;
    return value;
  }
  u32() {
    this.check(4);
    const value = u32At(this.bytes, this.offset);
    this.offset += 4;
    return value;
  }
  f32() {
    this.check(4);
    const value = f32At(this.bytes, this.offset);
    this.offset += 4;
    return value;
  }
  f64() {
    this.check(8);
    const value = f64At(this.bytes, this.offset);
    this.offset += 8;
    return value;
  }
  block(): Uint8Array {
    const length = this.u32();
    return this.raw(length);
  }
  raw(length: number): Uint8Array {
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  rest(): Uint8Array {
    return this.raw(this.remaining);
  }
}

// ---------------------------------------------------------------------------------------------
// Client -> host messages

export const encodeHello = (version = PROTOCOL_VERSION) => new ByteWriter(4).u8(Op.Hello).u8(0).u16(version).finish();

export const encodeGenerate = (cx: number, cy: number, seed: number, space = 0, init?: Uint8Array) =>
  new ByteWriter(16 + (init?.byteLength ?? 0)).u8(Op.Generate).u8(0).u16(space).i32(cx).i32(cy).u32(seed >>> 0).raw(init ?? new Uint8Array(0)).finish();

export const encodeLoad = (cx: number, cy: number, bytes: Uint8Array, space = 0) =>
  new ByteWriter(bytes.byteLength + 12).u8(Op.Load).u8(0).u16(space).i32(cx).i32(cy).raw(bytes).finish();

export const encodeUnload = (cx: number, cy: number, space = 0, summary = false) =>
  new ByteWriter(12).u8(Op.Unload).u8(+summary).u16(space).i32(cx).i32(cy).finish();

export const encodeTier = (cx: number, cy: number, tier: Tier, snapshotEvery: number, space = 0) =>
  new ByteWriter(16).u8(Op.Tier).u8(0).u16(space).i32(cx).i32(cy).u8(tier).u8(snapshotEvery).finish();

export const encodeConfig = (bytes: Uint8Array) => new ByteWriter(bytes.byteLength + 4).u8(Op.Config).raw(bytes).finish();

export const encodeInput = (gid: number, bytes: Uint8Array) =>
  new ByteWriter(bytes.byteLength + 8).u8(Op.Input).u32(gid).raw(bytes).finish();

export const encodeTrack = (gids: readonly number[]) => {
  const writer = new ByteWriter(8 + gids.length * 4).u8(Op.Track).u32(gids.length);
  for (const gid of gids) writer.u32(gid);
  return writer.finish();
};

export type RouteEntry = { cx: number; cy: number; host: number; space?: number };

export const encodeRoute = (self: number, entries: readonly RouteEntry[]) => {
  const writer = new ByteWriter(16 + entries.length * 12).u8(Op.Route).i16(self).u32(entries.length);
  for (const entry of entries) writer.u16(entry.space ?? 0).i32(entry.cx).i32(entry.cy).i16(entry.host);
  return writer.finish();
};

/**
 * The campaign clock: every host has completed at least `tick`. A host may run at most `maxLead`
 * ticks past it (0: unbounded), so a slow host holds the others back instead of them racing
 * ahead and committing trips or totals against a timeline the slow host hasn't reached.
 */
/** Clock speed for a host: 1 is real time, 2 twice as fast, 0 paused (hundredths, up to 655). */
export const encodeSpeed = (speed: number) =>
  new ByteWriter(4).u8(Op.Speed).u8(0).u16(Math.max(0, Math.min(65535, Math.round(speed * 100)))).finish();

export const encodeCommit = (tick: number, maxLead: number) =>
  new ByteWriter(8).u8(Op.Commit).u8(0).u16(maxLead).u32(tick).finish();

// ---------------------------------------------------------------------------------------------
// Lockstep (v6). The client holds every host to a tick limit, stamps what it sends with the tick
// it applies at, and hosts post hand-offs and module posts to each other to apply `lead` ticks
// later, each closing a tick with Done: so when anything arrives never changes what happens.

export const encodeLockstep = (lead: number) => new ByteWriter(4).u8(Op.Lockstep).u8(0).u16(lead).finish();

export const encodeLimit = (tick: number) => TICK_WRITER.reset().u8(Op.Limit).u8(0).u16(0).u32(tick).finish();

/** `bytes` (a client -> host message) applied at the start of `tick`. */
export const encodeAt = (tick: number, bytes: Uint8Array) => new ByteWriter(bytes.byteLength + 8).u8(Op.At).u8(0).u16(0).u32(tick).raw(bytes).finish();

/** What a Post carries: a hand-off (Transfer bytes) or the module's own bytes (ChunkModule.post). */
export enum PostKind {
  Transfer = 0,
  Module = 1,
}

/** Post `seq` of chunk `source` (a space chunk key) made on its tick, applied at the start of `tick`. */
export const encodePost = (tick: number, kind: PostKind, source: number, seq: number, bytes: Uint8Array) =>
  encodePostInto(new ByteWriter(bytes.byteLength + 24), tick, kind, source, seq, bytes).finish();
/** encodePost into `writer` (reset by the caller), for a sender that copies `writer.written` out. */
export const encodePostInto = (writer: ByteWriter, tick: number, kind: PostKind, source: number, seq: number, bytes: Uint8Array) =>
  writer.u8(Op.Post).u8(kind).u16(0).u32(tick).f64(source).u32(seq).raw(bytes);

export const encodeDone = (tick: number) => encodeDoneInto(TICK_WRITER.reset(), tick).finish();
/** encodeDone into `writer` (reset by the caller), for a sender that copies `writer.written` out. */
export const encodeDoneInto = (writer: ByteWriter, tick: number) => writer.u8(Op.Done).u8(0).u16(0).u32(tick);
/** encodeDone and encodeLimit write here, then copy out exactly what they wrote. */
const TICK_WRITER = new ByteWriter(8);

/** A host that hasn't run a tick runs `tick` next, as if every tick before it had run (v8). */
export const encodeResume = (tick: number) => new ByteWriter(8).u8(Op.Resume).u8(0).u16(0).u32(tick).finish();

/**
 * The per-tick control messages (Limit, Resume, Commit) and Speed, read in place at `base`: the fields
 * decodeMessage gives for them, without a message object. The tick of Limit, Resume or Commit.
 */
export const controlTickAt = (bytes: Uint8Array, base: number) => u32At(bytes, base + 4);
/** A Post read in place at `base` (its fixed head is 20 bytes): the fields decodeMessage gives, into `out`, and its bytes copied. */
export const POST_HEAD = 20;
export const postAt = (bytes: Uint8Array, base: number, length: number, out: { kind: PostKind; tick: number; source: number; seq: number }) => {
  out.kind = bytes[base + 1] as PostKind;
  out.tick = u32At(bytes, base + 4);
  out.source = f64At(bytes, base + 8);
  out.seq = u32At(bytes, base + 16);
  return bytes.slice(base + POST_HEAD, base + length);
};
/** Commit's maxLead, or Speed's hundredths. */
export const controlU16At = (bytes: Uint8Array, base: number) => u16At(bytes, base + 2);
/** Whether `length` bytes at `base` are a whole Limit, Resume, Commit or Speed (read with controlTickAt/controlU16At). */
export const isControlAt = (bytes: Uint8Array, base: number, length: number) => {
  const op = bytes[base];
  if (op === Op.Speed) return length >= 4;
  return (op === Op.Limit || op === Op.Resume || op === Op.Commit) && length >= 8;
};

// ---------------------------------------------------------------------------------------------
// Save (v7): a checkpoint's chunks, taken where they run without unloading them. Each chunk's
// bytes are exactly what Unload gives (and Load takes). In lockstep the client stamps Save for a
// tick no host has run, so every host takes its chunks at the start of that tick, before stepping it.

/** A chunk to save; the space defaults to 0. */
export type SaveAddress = Omit<ChunkAddress, "space"> & { space?: number };
export type SavedChunk = ChunkAddress & { bytes: Uint8Array };

/** Request `id`: the chunks to serialize; the host skips any it doesn't have. */
export const encodeSave = (id: number, chunks: readonly SaveAddress[]) => {
  const writer = new ByteWriter(12 + chunks.length * 6).u8(Op.Save).u8(0).u16(0).u32(id).u32(chunks.length);
  for (const chunk of chunks) writer.u16(chunk.space ?? 0).i32(chunk.cx).i32(chunk.cy);
  return writer.finish();
};

/**
 * A post made before a save that lands on or after its tick: kept with the checkpoint and queued
 * again on a load (Restore), so a run continued from it lands everything the straight run did.
 */
export type PendingPost = { tick: number; kind: PostKind; source: number; seq: number; bytes: Uint8Array };

const postsSize = (posts: readonly PendingPost[]) => posts.reduce((n, post) => n + 21 + post.bytes.byteLength, 4);
const writePosts = (writer: ByteWriter, posts: readonly PendingPost[]) => {
  writer.u32(posts.length);
  for (const post of posts) writer.u32(post.tick).u8(post.kind).f64(post.source).u32(post.seq).block(post.bytes);
  return writer;
};
const readPosts = (reader: ByteReader) => {
  const posts: PendingPost[] = [];
  const count = reader.u32();
  for (let i = 0; i < count; i++) posts.push({ tick: reader.u32(), kind: reader.u8() as PostKind, source: reader.f64(), seq: reader.u32(), bytes: reader.block() });
  return posts;
};

/**
 * The answer to Save `id`: taken at the start of `tick` (every tick before it had run), with the
 * module's shared state (ChunkModule.saveShared; empty: none) and the posts queued here then (v11).
 */
export const encodeSaved = (id: number, tick: number, chunks: readonly SavedChunk[], shared: Uint8Array = new Uint8Array(0), posts: readonly PendingPost[] = []) => {
  let size = 20 + shared.byteLength + postsSize(posts);
  for (const chunk of chunks) size += 10 + chunk.bytes.byteLength;
  const writer = new ByteWriter(size).u8(Op.Saved).u8(0).u16(0).u32(id).u32(tick).u32(chunks.length);
  for (const chunk of chunks) writer.u16(chunk.space).i32(chunk.cx).i32(chunk.cy).block(chunk.bytes);
  return writePosts(writer.block(shared), posts).finish();
};

/** A checkpoint's shared state (empty: none) and the posts to queue on this host (v11). */
export const encodeRestore = (shared: Uint8Array, posts: readonly PendingPost[]) =>
  writePosts(new ByteWriter(12 + shared.byteLength + postsSize(posts)).u8(Op.Restore).u8(0).u16(0).block(shared), posts).finish();

// ---------------------------------------------------------------------------------------------
// Transfer: entity rows walking into chunk (cx, cy) of `space`. Row positions are local to chunk
// (fx, fy) of the same space, so the receiver shifts them by (fx - cx, fy - cy) chunks.
// `returned` marks rows sent back to the chunk they left because the destination could not take
// them. Walking never crosses spaces: that is a trip (Depart / Arrive).

export const encodeTransfer = (
  cx: number,
  cy: number,
  fx: number,
  fy: number,
  returned: boolean,
  count: number,
  rows: Uint8Array,
  space = 0
) =>
  new ByteWriter(rows.byteLength + 28)
    .u8(Op.Transfer)
    .u8(returned ? 1 : 0)
    .u16(space)
    .i32(cx)
    .i32(cy)
    .i32(fx)
    .i32(fy)
    .u32(count)
    .raw(rows)
    .finish();

/** A Transfer message's size before its rows (encodeTransfer's header). */
export const TRANSFER_HEAD = 28;
/** A Transfer message's fields, read in place (no decode): its space, destination, origin and returned flag. */
export const transferSpace = (b: Uint8Array) => u16At(b, 2);
export const transferCx = (b: Uint8Array) => i32At(b, 4);
export const transferCy = (b: Uint8Array) => i32At(b, 8);
export const transferFx = (b: Uint8Array) => i32At(b, 12);
export const transferFy = (b: Uint8Array) => i32At(b, 16);
export const transferReturned = (b: Uint8Array) => b[1] === 1;
/**
 * The Transfer sending a hand-off's rows back to the chunk they left, returned: the bytes
 * encodeTransfer(fx, fy, fx, fy, true, count, rows, space) makes, as one copy of the message.
 */
export const returnTransfer = (b: Uint8Array) => {
  const out = b.slice();
  out[1] = 1;
  for (let k = 0; k < 8; k++) out[4 + k] = b[12 + k];
  return out;
};

/** People that left chunk (fx, fy) on `tick` for chunk (cx, cy), which no host has. */
export type ExitedMessage = { tick: number; space: number; cx: number; cy: number; fx: number; fy: number; count: number; rows: Uint8Array };

export const encodeExited = ({ tick, space, cx, cy, fx, fy, count, rows }: ExitedMessage) =>
  new ByteWriter(rows.byteLength + 32).u8(Op.Exited).u8(0).u16(space).u32(tick).i32(cx).i32(cy).i32(fx).i32(fy).u32(count).raw(rows).finish();

export const encodeEnter = (space: number, cx: number, cy: number, fx: number, fy: number, count: number, rows: Uint8Array) =>
  new ByteWriter(rows.byteLength + 28).u8(Op.Enter).u8(0).u16(space).i32(cx).i32(cy).i32(fx).i32(fy).u32(count).raw(rows).finish();

export const encodeCommand = (space: number, cx: number, cy: number, bytes: Uint8Array) =>
  new ByteWriter(bytes.byteLength + 12).u8(Op.Command).u8(0).u16(space).i32(cx).i32(cy).raw(bytes).finish();

export const encodeSurvey = (space: number, cx: number, cy: number, seed: number) =>
  new ByteWriter(16).u8(Op.Survey).u8(0).u16(space).i32(cx).i32(cy).u32(seed >>> 0).finish();

export const encodeSurveyed = (space: number, cx: number, cy: number, bytes: Uint8Array) =>
  new ByteWriter(bytes.byteLength + 12).u8(Op.Surveyed).u8(0).u16(space).i32(cx).i32(cy).raw(bytes).finish();

export type TransferMessage = {
  space: number;
  cx: number;
  cy: number;
  fx: number;
  fy: number;
  returned: boolean;
  count: number;
  rows: Uint8Array;
};

// ---------------------------------------------------------------------------------------------
// Trips: a stable transaction id `txn` names one group of travellers. Depart moves their rows out
// of a chunk to the client (the campaign owns them while in transit); Arrive puts them into the
// destination chunk at chunk-local (x, y), in any space. A host applies each Arrive txn once and
// answers Arrived, also for repeats, so retries cannot create extra passengers.

export const encodeDepart = (txn: number, space: number, cx: number, cy: number, count: number, rows: Uint8Array) =>
  new ByteWriter(rows.byteLength + 24).u8(Op.Depart).u8(0).u16(space).u32(txn).i32(cx).i32(cy).u32(count).raw(rows).finish();

export const encodeArrive = (
  txn: number,
  space: number,
  cx: number,
  cy: number,
  x: number,
  y: number,
  count: number,
  rows: Uint8Array
) =>
  new ByteWriter(rows.byteLength + 32)
    .u8(Op.Arrive)
    .u8(0)
    .u16(space)
    .u32(txn)
    .i32(cx)
    .i32(cy)
    .f32(x)
    .f32(y)
    .u32(count)
    .raw(rows)
    .finish();

export const encodeArrived = (txn: number, space: number, cx: number, cy: number, count: number) =>
  new ByteWriter(20).u8(Op.Arrived).u8(0).u16(space).u32(txn).i32(cx).i32(cy).u32(count).finish();

export type DepartMessage = { txn: number; space: number; cx: number; cy: number; count: number; rows: Uint8Array };
export type ArriveMessage = DepartMessage & { x: number; y: number };

// ---------------------------------------------------------------------------------------------
// Snapshot: header (20 bytes: op u8, format u8, space u16, cx i32, cy i32, tick u32, count u32).
// Dense (format 0): gid u32[count], x i16[count], y i16[count], sprite u16[count], tint u8[count].
// Arrays are indexed by entity slot, so an entity keeps its index from one snapshot to the next.
// Sparse (format 1, packSnapshot): filled u32, a bitmap of the filled slots (ceil(count / 8) bytes,
// padded to 4), then the same five arrays holding only the filled slots, in slot order. A slot is
// empty when it holds exactly what createSnapshot + `tint.fill(EMPTY_SLOT)` left there; decoding
// puts the empties back, so a decoded sparse snapshot is the dense one, byte for byte.

export const SNAPSHOT_HEADER = 20;
export const snapshotBytes = (count: number) => SNAPSHOT_HEADER + count * 11;
/** Largest snapshot sprite id. */
export const MAX_SPRITE = 65535;

export type Snapshot = {
  space: number;
  cx: number;
  cy: number;
  tick: number;
  count: number;
  gid: Uint32Array;
  x: Int16Array;
  y: Int16Array;
  /** Sprite id: an index into the drawing style's atlas (u16). */
  sprite: Uint16Array;
  tint: Uint8Array;
  /** The whole message, e.g. to forward or transfer it (always dense, decodable by decodeSnapshot). */
  bytes: Uint8Array;
  /** Bytes the message took on the wire when it was decoded (sparse ones are smaller than `bytes`). */
  wire?: number;
};

/**
 * Empties a built snapshot for another tick, as createSnapshot left it (its slots, chunk and space
 * stay): every slot zeroed, the header's tick and format the new message's.
 */
export const clearSnapshot = (s: Snapshot, tick: number) => {
  s.tick = tick;
  s.bytes.fill(0, SNAPSHOT_HEADER);
  s.bytes[1] = SnapshotFormat.Dense;
  putLE(s.bytes, 12, tick, 4);
};

/** Little-endian `value`'s low `size` bytes at `at` (no views). */
const putLE = (b: Uint8Array, at: number, value: number, size: number) => {
  for (let k = 0; k < size; k++) b[at + k] = (value >>> (k << 3)) & 255;
};

/** Allocates a snapshot message and returns writable views into it. */
export const createSnapshot = (cx: number, cy: number, tick: number, count: number, space = 0): Snapshot => {
  const buffer = new ArrayBuffer(snapshotBytes(count));
  const view = new DataView(buffer);
  view.setUint8(0, Op.Snapshot);
  view.setUint16(2, space, true);
  view.setInt32(4, cx, true);
  view.setInt32(8, cy, true);
  view.setUint32(12, tick, true);
  view.setUint32(16, count, true);
  return snapshotViews(new Uint8Array(buffer), space, cx, cy, tick, count);
};

const snapshotViews = (bytes: Uint8Array, space: number, cx: number, cy: number, tick: number, count: number): Snapshot => {
  const base = bytes.byteOffset;
  const buffer = bytes.buffer as ArrayBuffer;
  let offset = base + SNAPSHOT_HEADER;
  const gid = new Uint32Array(buffer, offset, count);
  offset += count * 4;
  const x = new Int16Array(buffer, offset, count);
  offset += count * 2;
  const y = new Int16Array(buffer, offset, count);
  offset += count * 2;
  const sprite = new Uint16Array(buffer, offset, count);
  offset += count * 2;
  const tint = new Uint8Array(buffer, offset, count);
  return { space, cx, cy, tick, count, gid, x, y, sprite, tint, bytes };
};

/**
 * What a newer message replaces before it is sent: a snapshot is the whole of its chunk's state at
 * its tick, so an unsent one is superseded by the next of the same chunk (its `spaceChunkKey`).
 * Every other message (commands, stats, hand-offs, overlays with their events, …) is reliable: null.
 */
export const replaceableKey = (bytes: Uint8Array): number | null => {
  if (bytes.byteLength < SNAPSHOT_HEADER || bytes[0] !== Op.Snapshot) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, SNAPSHOT_HEADER);
  return spaceChunkKey(view.getUint16(2, true), view.getInt32(4, true), view.getInt32(8, true));
};

/** Snapshots a second a remote client is sent by default (`remoteSnapshotEvery`): presentation only, the simulation steps at its own rate. */
export const REMOTE_SNAPSHOT_HZ = 15;

/**
 * The `snapshotEvery` (ticks) that sends a chunk's snapshots at most `hz` times a wall second while
 * its host runs `ticksPerSecond` ticks a second at `speed`: game speed doesn't multiply the network
 * rate. Paused (speed 0) keeps real time's. At least 1, at most a Tier message's u8.
 */
export const remoteSnapshotEvery = (ticksPerSecond: number, speed = 1, hz = REMOTE_SNAPSHOT_HZ) =>
  Math.min(255, Math.max(1, Math.ceil((ticksPerSecond * (speed > 0 ? speed : 1)) / Math.max(1e-3, hz) - 1e-9)));

/** Snapshot header format byte: every slot in place, or only the filled ones (packSnapshot). */
export enum SnapshotFormat {
  Dense = 0,
  Sparse = 1,
}

const SPARSE_HEAD = SNAPSHOT_HEADER + 4;
const bitmapBytes = (count: number) => ((count + 31) >>> 5) << 2;
/** Size of a sparse snapshot of `count` slots, `filled` of them filled. */
export const sparseSnapshotBytes = (count: number, filled: number) => SPARSE_HEAD + bitmapBytes(count) + filled * 11;

const isEmpty = (s: Snapshot, i: number) => s.tint[i] === EMPTY_SLOT && s.gid[i] === 0 && s.x[i] === 0 && s.y[i] === 0 && s.sprite[i] === 0;

/**
 * The bytes to send for a built snapshot: its dense message, or a sparse one carrying only the
 * filled slots when that is smaller (holes from removed, hidden or upstairs entities). Slots keep
 * their entity ids either way; decodeSnapshot turns a sparse message back into the dense snapshot.
 */
export const packSnapshot = (s: Snapshot): Uint8Array => {
  const size = packedSnapshotBytes(s);
  if (size >= s.bytes.byteLength) return s.bytes;
  const out = new Uint8Array(size);
  packSnapshotInto(s, out);
  return out;
};

/** How many bytes packSnapshot's message for `s` takes (dense or sparse, whichever is smaller). */
export const packedSnapshotBytes = (s: Snapshot): number => {
  const count = s.count;
  let filled = 0;
  for (let i = 0; i < count; i++) if (!isEmpty(s, i)) filled++;
  return Math.min(s.bytes.byteLength, sparseSnapshotBytes(count, filled));
};

/**
 * packSnapshot's message written into `out` from its start (at least packedSnapshotBytes long; the
 * rest is left as it was): returns its length. Nothing is allocated, so a sender can reuse `out`.
 */
export const packSnapshotInto = (s: Snapshot, out: Uint8Array): number => {
  const count = s.count;
  let filled = 0;
  for (let i = 0; i < count; i++) if (!isEmpty(s, i)) filled++;
  const size = sparseSnapshotBytes(count, filled);
  if (size >= s.bytes.byteLength) {
    out.set(s.bytes);
    return s.bytes.byteLength;
  }
  for (let k = 0; k < SNAPSHOT_HEADER; k++) out[k] = s.bytes[k];
  for (let k = SPARSE_HEAD; k < SPARSE_HEAD + bitmapBytes(count); k++) out[k] = 0;
  out[1] = SnapshotFormat.Sparse;
  putLE(out, SNAPSHOT_HEADER, filled, 4);
  // Written byte by byte, little-endian (as decodeSnapshot reads them): no views to allocate.
  const gidAt = SPARSE_HEAD + bitmapBytes(count);
  const xAt = gidAt + filled * 4;
  const yAt = xAt + filled * 2;
  const spriteAt = yAt + filled * 2;
  const tintAt = spriteAt + filled * 2;
  let j = 0;
  for (let i = 0; i < count; i++) {
    if (isEmpty(s, i)) continue;
    out[SPARSE_HEAD + (i >>> 3)] |= 1 << (i & 7);
    putLE(out, gidAt + j * 4, s.gid[i], 4);
    putLE(out, xAt + j * 2, s.x[i], 2);
    putLE(out, yAt + j * 2, s.y[i], 2);
    putLE(out, spriteAt + j * 2, s.sprite[i], 2);
    out[tintAt + j] = s.tint[i];
    j++;
  }
  return size;
};

/** Little-endian reads at any offset (socket frames may arrive unaligned): no views, no slice. */
function u16At(b: Uint8Array, o: number) {
  return b[o] | (b[o + 1] << 8);
}
function i16At(b: Uint8Array, o: number) {
  return ((b[o] | (b[o + 1] << 8)) << 16) >> 16;
}
function i32At(b: Uint8Array, o: number) {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
}
function u32At(b: Uint8Array, o: number) {
  return i32At(b, o) >>> 0;
}

/** Writes a snapshot's header into its dense `bytes` (dense format). */
const writeHeader = (b: Uint8Array, space: number, cx: number, cy: number, tick: number, count: number) => {
  b[0] = Op.Snapshot;
  b[1] = SnapshotFormat.Dense;
  b[2] = space & 255;
  b[3] = (space >>> 8) & 255;
  for (let k = 0; k < 4; k++) {
    const shift = k << 3;
    b[4 + k] = (cx >>> shift) & 255;
    b[8 + k] = (cy >>> shift) & 255;
    b[12 + k] = (tick >>> shift) & 255;
    b[16 + k] = (count >>> shift) & 255;
  }
};

/** Puts a sparse message's filled slots into `out` (count slots, every slot already empty). */
const unpackSparse = (bytes: Uint8Array, count: number, out: Snapshot, base = 0, length = bytes.byteLength - base) => {
  const filled = length >= SPARSE_HEAD ? u32At(bytes, base + SNAPSHOT_HEADER) : 0;
  if (length < sparseSnapshotBytes(count, filled)) throw new Error("Truncated chunk snapshot");
  const bitsAt = base + SPARSE_HEAD;
  const bitsEnd = bitsAt + bitmapBytes(count);
  const gidAt = bitsEnd;
  const xAt = gidAt + filled * 4;
  const yAt = xAt + filled * 2;
  const spriteAt = yAt + filled * 2;
  const tintAt = spriteAt + filled * 2;
  const { gid, x, y, sprite, tint } = out;
  let j = 0;
  for (let byte = bitsAt; byte < bitsEnd; byte++) {
    let word = bytes[byte];
    while (word) {
      const bit = 31 - Math.clz32(word & -word);
      word &= word - 1;
      const i = ((byte - bitsAt) << 3) | bit;
      if (i >= count || j >= filled) throw new Error("Corrupt sparse chunk snapshot");
      gid[i] = u32At(bytes, gidAt + j * 4);
      x[i] = i16At(bytes, xAt + j * 2);
      y[i] = i16At(bytes, yAt + j * 2);
      sprite[i] = u16At(bytes, spriteAt + j * 2);
      tint[i] = bytes[tintAt + j];
      j++;
    }
  }
  if (j !== filled) throw new Error("Corrupt sparse chunk snapshot");
};

export const decodeSnapshot = (input: Uint8Array): Snapshot => {
  if (input[1] === SnapshotFormat.Sparse) return decodeSnapshotInto(input, null);
  // Dense: views straight onto the message (typed views need aligned offsets; socket frames may arrive at any offset).
  const bytes = input.byteOffset % 4 === 0 ? input : input.slice();
  const count = u32At(bytes, 16);
  if (bytes.byteLength < snapshotBytes(count)) throw new Error("Truncated chunk snapshot");
  const snapshot = snapshotViews(bytes, u16At(bytes, 2), i32At(bytes, 4), i32At(bytes, 8), u32At(bytes, 12), count);
  snapshot.wire = input.byteLength;
  return snapshot;
};

/** The chunk (space, cx, cy) a snapshot message is for, as `spaceChunkKey` would key it (without decoding it). */
export const snapshotSpace = (input: Uint8Array, base = 0) => u16At(input, base + 2);
export const snapshotCx = (input: Uint8Array, base = 0) => i32At(input, base + 4);
export const snapshotCy = (input: Uint8Array, base = 0) => i32At(input, base + 8);

/**
 * Decodes a snapshot message into `into`, a snapshot of its own (dense, never views onto the
 * message), when it has the message's slot count; else into a new one. Returns the one written:
 * a receiver keeps that per chunk and decodes nothing new while the chunk's count holds.
 */
export const decodeSnapshotInto = (input: Uint8Array, into: Snapshot | null, base = 0, length = input.byteLength - base): Snapshot => {
  const space = u16At(input, base + 2);
  const cx = i32At(input, base + 4);
  const cy = i32At(input, base + 8);
  const tick = u32At(input, base + 12);
  const count = u32At(input, base + 16);
  const sparse = input[base + 1] === SnapshotFormat.Sparse;
  if (!sparse && length < snapshotBytes(count)) throw new Error("Truncated chunk snapshot");
  const out = into && into.count === count && into.bytes.byteLength === snapshotBytes(count) ? into : createSnapshot(cx, cy, tick, count, space);
  out.space = space;
  out.cx = cx;
  out.cy = cy;
  out.tick = tick;
  const b = out.bytes;
  if (sparse) {
    if (out === into) {
      out.gid.fill(0);
      out.x.fill(0);
      out.y.fill(0);
      out.sprite.fill(0);
    }
    out.tint.fill(EMPTY_SLOT);
    unpackSparse(input, count, out, base, length);
    writeHeader(b, space, cx, cy, tick, count);
  } else if (base === 0 && input.byteLength === b.byteLength) b.set(input);
  else for (let i = 0; i < b.byteLength; i++) b[i] = input[base + i];
  out.wire = length;
  return out;
};

/**
 * Copies `from` into `into` when it has the same slot count (else into a new snapshot) and returns
 * the copy: a snapshot of its own, whoever goes on to reuse `from`.
 */
export const copySnapshot = (from: Snapshot, into: Snapshot | null): Snapshot => {
  const count = from.count;
  const out = into && into.count === count && into.bytes.byteLength === snapshotBytes(count) ? into : createSnapshot(from.cx, from.cy, from.tick, count, from.space);
  out.space = from.space;
  out.cx = from.cx;
  out.cy = from.cy;
  out.tick = from.tick;
  writeHeader(out.bytes, from.space, from.cx, from.cy, from.tick, count);
  copyArray(out.gid, from.gid, count);
  copyArray(out.x, from.x, count);
  copyArray(out.y, from.y, count);
  copyArray(out.sprite, from.sprite, count);
  copyArray(out.tint, from.tint, count);
  out.wire = from.wire;
  return out;
};

type Slots = Uint32Array | Int16Array | Uint16Array | Uint8Array;
const copyArray = <T extends Slots>(to: T, from: T, count: number) => {
  if (from.length === count) to.set(from as any);
  else for (let i = 0; i < count; i++) to[i] = from[i];
};

/** A little-endian f32 / f64 at any offset, through module registers (no view per read). */
const F32 = new Float32Array(1);
const F32_BYTES = new Uint8Array(F32.buffer);
const F64 = new Float64Array(1);
const F64_BYTES = new Uint8Array(F64.buffer);
function f32At(b: Uint8Array, o: number) {
  F32_BYTES[0] = b[o];
  F32_BYTES[1] = b[o + 1];
  F32_BYTES[2] = b[o + 2];
  F32_BYTES[3] = b[o + 3];
  return F32[0];
}
function f64At(b: Uint8Array, o: number) {
  for (let k = 0; k < 8; k++) F64_BYTES[k] = b[o + k];
  return F64[0];
}

/**
 * Stats and Locate messages decoded into objects of its own, reused message after message (what
 * decodeMessage gives as new ones): a receiver lends them to listeners for the call only.
 */
export class HostReportReader {
  tick = 0;
  busyMs = 0;
  /** The last Stats message's entries (an array of exactly their number, one per count seen). */
  entries: StatsEntry[] = NO_STATS;
  /** The Locate entry `locateAt` last read. */
  readonly located: LocateEntry = { gid: 0, space: 0, cx: 0, cy: 0, x: 0, y: 0, tint: 0 };
  private readonly slots: StatsEntry[] = [];
  private readonly byCount: StatsEntry[][] = [];

  /** Reads a Stats message into `entries`; each entry's bytes are its own (kept while their length holds). */
  stats(b: Uint8Array, base = 0, end = b.byteLength) {
    this.tick = u32At(b, base + 1);
    this.busyMs = f32At(b, base + 5);
    const count = u32At(b, base + 9);
    const slots = this.slots;
    let entries = this.byCount[count];
    if (!entries) {
      while (slots.length < count) slots.push({ space: 0, cx: 0, cy: 0, bytes: NO_BYTES });
      entries = this.byCount[count] = slots.slice(0, count);
    }
    let at = base + 13;
    for (let i = 0; i < count; i++) {
      const entry = entries[i];
      entry.space = u16At(b, at);
      entry.cx = i32At(b, at + 2);
      entry.cy = i32At(b, at + 6);
      at += 12;
      if (at > end) throw new RangeError("Truncated stats message");
      const length = Math.min(u16At(b, at - 2), end - at);
      let bytes = entry.bytes;
      if (bytes.byteLength !== length) entry.bytes = bytes = new Uint8Array(length);
      for (let k = 0; k < length; k++) bytes[k] = b[at + k];
      at += length;
    }
    this.entries = entries;
    return entries;
  }

  /** How many entries a Locate message holds (its tick into `tick`). */
  locateCount(b: Uint8Array, base = 0) {
    this.tick = u32At(b, base + 1);
    return u32At(b, base + 5);
  }

  /** Reads a Locate message's entry `i` into `located`. */
  locateAt(b: Uint8Array, i: number, base = 0, end = b.byteLength) {
    const at = base + 9 + i * 23;
    if (at + 23 > end) throw new RangeError("Truncated locate message");
    const e = this.located;
    e.gid = u32At(b, at);
    e.space = u16At(b, at + 4);
    e.cx = i32At(b, at + 6);
    e.cy = i32At(b, at + 10);
    e.x = f32At(b, at + 14);
    e.y = f32At(b, at + 18);
    e.tint = b[at + 22];
    return e;
  }
}
const NO_STATS: StatsEntry[] = [];
const NO_BYTES = new Uint8Array(0);

// ---------------------------------------------------------------------------------------------
// Host -> client

export type StatsEntry = { cx: number; cy: number; bytes: Uint8Array; space?: number };

/**
 * Per-tick heartbeat: the tick the host just completed, how long it spent on it, and stats of the
 * chunks it stepped.
 */
/** The first `count` entries (all by default). */
export const encodeStats = (tick: number, busyMs: number, entries: readonly StatsEntry[], count = entries.length) =>
  encodeStatsInto(STATS_WRITER.reset(), tick, busyMs, entries, count).finish();

/** encodeStats's message written on to `writer` (returned): a sender that keeps a writer allocates nothing. */
export const encodeStatsInto = (writer: ByteWriter, tick: number, busyMs: number, entries: readonly StatsEntry[], count = entries.length) => {
  STATS_BUSY[0] = busyMs;
  return encodeStatsAt(writer, tick, STATS_BUSY, entries, count);
};
const STATS_BUSY = new Float64Array(1);
/** encodeStatsInto with the busy ms in busy[0] (a double argument would be boxed, every tick). */
export const encodeStatsAt = (writer: ByteWriter, tick: number, busy: Float64Array, entries: readonly StatsEntry[], count = entries.length) => {
  writer.u8(Op.Stats).u32(tick).f32(busy[0]).u32(count);
  for (let i = 0; i < count; i++) {
    const entry = entries[i];
    writer.u16(entry.space ?? 0).i32(entry.cx).i32(entry.cy).u16(entry.bytes.byteLength).raw(entry.bytes);
  }
  return writer;
};
/** encodeStats writes here, then copies out exactly what it wrote. */
const STATS_WRITER = new ByteWriter(1024);

export const encodeUnloaded = (cx: number, cy: number, bytes: Uint8Array, space = 0, summary?: Uint8Array) => {
  const writer = new ByteWriter(12 + bytes.length + (summary ? 4 + summary.length : 0));
  writer.u8(Op.Unloaded).u8(summary ? 1 : 0).u16(space).i32(cx).i32(cy);
  if (summary) writer.block(summary);
  return writer.raw(bytes).finish();
};

export type LocateEntry = { gid: number; cx: number; cy: number; x: number; y: number; tint: number; space?: number };

export const encodeLocate = (tick: number, entries: readonly LocateEntry[]) => {
  const writer = new ByteWriter(16 + entries.length * 19).u8(Op.Locate).u32(tick).u32(entries.length);
  for (const entry of entries) {
    writer.u32(entry.gid).u16(entry.space ?? 0).i32(entry.cx).i32(entry.cy).f32(entry.x).f32(entry.y).u8(entry.tint);
  }
  return writer.finish();
};

export const encodeStatic = (cx: number, cy: number, bytes: Uint8Array, space = 0) =>
  new ByteWriter(bytes.byteLength + 12).u8(Op.Static).u8(0).u16(space).i32(cx).i32(cy).raw(bytes).finish();

export const encodeLog = (level: number, text: string) => {
  const utf8 = new TextEncoder().encode(text);
  return new ByteWriter(utf8.byteLength + 4).u8(Op.Log).u8(level).raw(utf8).finish();
};

export const encodeProfile = (profile: HostProfile) => writeHostProfile(new ByteWriter(256).u8(Op.Profile), profile).finish();

/** Overlay header: op u8, pad u8, space u16, cx i32, cy i32, tick u32; then the game's bytes. */
export const encodeOverlay = (cx: number, cy: number, tick: number, bytes: Uint8Array, space = 0) => {
  const out = new Uint8Array(bytes.byteLength + 16);
  encodeOverlayInto(out, cx, cy, tick, bytes, space);
  return out;
};

/** encodeOverlay's message written into `out` from its start (at least the game's bytes + 16 long): returns its length. */
export const encodeOverlayInto = (out: Uint8Array, cx: number, cy: number, tick: number, bytes: Uint8Array, space = 0) => {
  out[0] = Op.Overlay;
  out[1] = 0;
  putLE(out, 2, space, 2);
  putLE(out, 4, cx, 4);
  putLE(out, 8, cy, 4);
  putLE(out, 12, tick, 4);
  out.set(bytes, 16);
  return bytes.byteLength + 16;
};

export type OverlayMessage = { space: number; cx: number; cy: number; tick: number; bytes: Uint8Array };

/**
 * An Overlay message as the pool lends it to its listener: the game's bytes in place, `size` bytes
 * of `data` from `at` (good only for the call: copy what is kept), and `bytes`, made on first use
 * (a copy when the message is lent, else a view onto it), for listeners that keep them whole.
 */
export class LentOverlay implements OverlayMessage {
  space = 0;
  cx = 0;
  cy = 0;
  tick = 0;
  data: Uint8Array = new Uint8Array(0);
  at = 0;
  size = 0;
  /** Whether `data` is rewritten after the call (bytes must be a copy). */
  lent = false;
  private made: Uint8Array | null = null;
  get bytes(): Uint8Array {
    return (this.made ??= this.lent ? this.data.slice(this.at, this.at + this.size) : this.data.subarray(this.at, this.at + this.size));
  }
}

/** Reads an Overlay message (`length` bytes of `input` from `base`) into `into` without copying or viewing its bytes. */
export const lendOverlayInto = (input: Uint8Array, into: LentOverlay, base = 0, length = input.byteLength - base, lent = false): LentOverlay => {
  if (length < 16) throw new RangeError("Truncated overlay message");
  into.space = u16At(input, base + 2);
  into.cx = i32At(input, base + 4);
  into.cy = i32At(input, base + 8);
  into.tick = u32At(input, base + 12);
  into.data = input;
  into.at = base + 16;
  into.size = length - 16;
  into.lent = lent;
  (into as unknown as { made: Uint8Array | null }).made = null;
  return into;
};

/**
 * Reads an Overlay message (`length` bytes of `input` from `base`) into `into`, as decodeMessage would
 * give it: its bytes a view onto the message, or with `copy` (the message is lent) a copy of them.
 */
export const decodeOverlayInto = (input: Uint8Array, into: OverlayMessage, base = 0, length = input.byteLength - base, copy = false): OverlayMessage => {
  if (length < 16) throw new RangeError("Truncated overlay message");
  into.space = u16At(input, base + 2);
  into.cx = i32At(input, base + 4);
  into.cy = i32At(input, base + 8);
  into.tick = u32At(input, base + 12);
  // A lent message (copy) is rewritten after the call: the game's bytes, which a listener may keep, are copied out.
  into.bytes = copy ? input.slice(base + 16, base + length) : input.subarray(base + 16, base + length);
  return into;
};

export const encodeReady = (cx: number, cy: number, population: number, space = 0) =>
  new ByteWriter(16).u8(Op.Ready).u8(0).u16(space).i32(cx).i32(cy).u32(population).finish();

// ---------------------------------------------------------------------------------------------
// Decoding

export type Message =
  | { op: Op.Hello; version: number }
  | { op: Op.Generate; space: number; cx: number; cy: number; seed: number; init: Uint8Array }
  | { op: Op.Load; space: number; cx: number; cy: number; bytes: Uint8Array }
  | { op: Op.Unload; summary?: boolean; space: number; cx: number; cy: number }
  | { op: Op.Tier; space: number; cx: number; cy: number; tier: Tier; snapshotEvery: number }
  | { op: Op.Config; bytes: Uint8Array }
  | { op: Op.Input; gid: number; bytes: Uint8Array }
  | { op: Op.Track; gids: number[] }
  | { op: Op.Route; self: number; entries: RouteEntry[] }
  | { op: Op.Commit; tick: number; maxLead: number }
  | { op: Op.Speed; speed: number }
  | { op: Op.Lockstep; lead: number }
  | { op: Op.Limit; tick: number }
  | { op: Op.Resume; tick: number }
  | { op: Op.At; tick: number; bytes: Uint8Array }
  | { op: Op.Post; tick: number; kind: PostKind; source: number; seq: number; bytes: Uint8Array }
  | { op: Op.Done; tick: number }
  | { op: Op.Save; id: number; chunks: ChunkAddress[] }
  | { op: Op.Saved; id: number; tick: number; chunks: SavedChunk[]; shared: Uint8Array; posts: PendingPost[] }
  | { op: Op.Restore; shared: Uint8Array; posts: PendingPost[] }
  | ({ op: Op.Transfer } & TransferMessage)
  | ({ op: Op.Depart } & DepartMessage)
  | ({ op: Op.Arrive } & ArriveMessage)
  | { op: Op.Arrived; txn: number; space: number; cx: number; cy: number; count: number }
  | { op: Op.Snapshot; snapshot: Snapshot }
  | { op: Op.Stats; tick: number; busyMs: number; entries: StatsEntry[] }
  | { op: Op.Unloaded; summary?: Uint8Array; space: number; cx: number; cy: number; bytes: Uint8Array }
  | { op: Op.Locate; tick: number; entries: LocateEntry[] }
  | { op: Op.Static; space: number; cx: number; cy: number; bytes: Uint8Array }
  | { op: Op.Log; level: number; text: string }
  | { op: Op.Profile; profile: HostProfile }
  | { op: Op.Ready; space: number; cx: number; cy: number; population: number }
  | ({ op: Op.Overlay } & OverlayMessage)
  | ({ op: Op.Exited } & ExitedMessage)
  | { op: Op.Enter; space: number; cx: number; cy: number; fx: number; fy: number; count: number; rows: Uint8Array }
  | { op: Op.Command; space: number; cx: number; cy: number; bytes: Uint8Array }
  | { op: Op.Survey; space: number; cx: number; cy: number; seed: number }
  | { op: Op.Surveyed; space: number; cx: number; cy: number; bytes: Uint8Array };

/** The (space, cx, cy) `address` last read. */
let atSpace = 0;
let atCx = 0;
let atCy = 0;
/** Reads the (pad, space, cx, cy) prefix shared by chunk-addressed messages into atSpace, atCx, atCy. */
const address = (reader: ByteReader) => {
  reader.u8();
  atSpace = reader.u16();
  atCx = reader.i32();
  atCy = reader.i32();
};
const UTF8 = new TextDecoder();
/** decodeMessage's reader, pointed at each message in turn. */
const READER = new ByteReader(new Uint8Array(0));

export const decodeMessage = (bytes: Uint8Array): Message => {
  const op = bytes[0] as Op;
  if (op === Op.Snapshot) return { op, snapshot: decodeSnapshot(bytes) };
  const reader = READER.reset(bytes);
  reader.u8();
  switch (op) {
    case Op.Hello:
      reader.u8();
      return { op, version: reader.u16() };
    case Op.Generate:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, seed: reader.u32(), init: reader.rest() };
    case Op.Load:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, bytes: reader.rest() };
    case Op.Unload:
      address(reader);
      return { op, ...(bytes[1] ? { summary: true } : {}), space: atSpace, cx: atCx, cy: atCy };
    case Op.Tier:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, tier: reader.u8() as Tier, snapshotEvery: reader.u8() };
    case Op.Config:
      return { op, bytes: reader.rest() };
    case Op.Input:
      return { op, gid: reader.u32(), bytes: reader.rest() };
    case Op.Track: {
      const count = reader.u32();
      const gids: number[] = [];
      for (let i = 0; i < count; i++) gids.push(reader.u32());
      return { op, gids };
    }
    case Op.Route: {
      const self = reader.i16();
      const count = reader.u32();
      const entries: RouteEntry[] = [];
      for (let i = 0; i < count; i++) entries.push({ space: reader.u16(), cx: reader.i32(), cy: reader.i32(), host: reader.i16() });
      return { op, self, entries };
    }
    case Op.Speed: {
      reader.u8();
      return { op, speed: reader.u16() / 100 };
    }
    case Op.Lockstep:
      reader.u8();
      return { op, lead: reader.u16() };
    case Op.Limit:
    case Op.Resume:
      reader.u8();
      reader.u16();
      return { op, tick: reader.u32() };
    case Op.At: {
      reader.u8();
      reader.u16();
      return { op, tick: reader.u32(), bytes: reader.rest() };
    }
    case Op.Post: {
      const kind = reader.u8() as PostKind;
      reader.u16();
      return { op, kind, tick: reader.u32(), source: reader.f64(), seq: reader.u32(), bytes: reader.rest() };
    }
    case Op.Done:
      reader.u8();
      reader.u16();
      return { op, tick: reader.u32() };
    case Op.Save: {
      reader.u8();
      reader.u16();
      const id = reader.u32();
      const count = reader.u32();
      const chunks: ChunkAddress[] = [];
      for (let i = 0; i < count; i++) chunks.push({ space: reader.u16(), cx: reader.i32(), cy: reader.i32() });
      return { op, id, chunks };
    }
    case Op.Saved: {
      reader.u8();
      reader.u16();
      const id = reader.u32();
      const tick = reader.u32();
      const count = reader.u32();
      const chunks: SavedChunk[] = [];
      for (let i = 0; i < count; i++) chunks.push({ space: reader.u16(), cx: reader.i32(), cy: reader.i32(), bytes: reader.block() });
      const shared = reader.block();
      return { op, id, tick, chunks, shared, posts: readPosts(reader) };
    }
    case Op.Restore: {
      reader.u8();
      reader.u16();
      const shared = reader.block();
      return { op, shared, posts: readPosts(reader) };
    }
    case Op.Commit: {
      reader.u8();
      const maxLead = reader.u16();
      return { op, maxLead, tick: reader.u32() };
    }
    case Op.Transfer: {
      const returned = reader.u8() === 1;
      return {
        op,
        returned,
        space: reader.u16(),
        cx: reader.i32(),
        cy: reader.i32(),
        fx: reader.i32(),
        fy: reader.i32(),
        count: reader.u32(),
        rows: reader.rest(),
      };
    }
    case Op.Depart: {
      reader.u8();
      const space = reader.u16();
      const txn = reader.u32();
      return { op, space, txn, cx: reader.i32(), cy: reader.i32(), count: reader.u32(), rows: reader.rest() };
    }
    case Op.Arrive: {
      reader.u8();
      const space = reader.u16();
      const txn = reader.u32();
      const cx = reader.i32();
      const cy = reader.i32();
      return { op, space, txn, cx, cy, x: reader.f32(), y: reader.f32(), count: reader.u32(), rows: reader.rest() };
    }
    case Op.Arrived: {
      reader.u8();
      const space = reader.u16();
      const txn = reader.u32();
      return { op, space, txn, cx: reader.i32(), cy: reader.i32(), count: reader.u32() };
    }
    case Op.Stats: {
      const tick = reader.u32();
      const busyMs = reader.f32();
      const count = reader.u32();
      const entries: StatsEntry[] = [];
      for (let i = 0; i < count; i++) {
        const space = reader.u16();
        const cx = reader.i32();
        const cy = reader.i32();
        entries.push({ space, cx, cy, bytes: reader.raw(reader.u16()) });
      }
      return { op, tick, busyMs, entries };
    }
    case Op.Unloaded:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, ...(bytes[1] ? { summary: reader.block() } : {}), bytes: reader.rest() };
    case Op.Exited: {
      reader.u8();
      const space = reader.u16();
      const tick = reader.u32();
      return { op, tick, space, cx: reader.i32(), cy: reader.i32(), fx: reader.i32(), fy: reader.i32(), count: reader.u32(), rows: reader.rest() };
    }
    case Op.Enter:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, fx: reader.i32(), fy: reader.i32(), count: reader.u32(), rows: reader.rest() };
    case Op.Command:
    case Op.Surveyed:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, bytes: reader.rest() };
    case Op.Survey:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, seed: reader.u32() };
    case Op.Locate: {
      const tick = reader.u32();
      const count = reader.u32();
      const entries: LocateEntry[] = [];
      for (let i = 0; i < count; i++) {
        entries.push({
          gid: reader.u32(),
          space: reader.u16(),
          cx: reader.i32(),
          cy: reader.i32(),
          x: reader.f32(),
          y: reader.f32(),
          tint: reader.u8(),
        });
      }
      return { op, tick, entries };
    }
    case Op.Static:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, bytes: reader.rest() };
    case Op.Log:
      return { op, level: reader.u8(), text: UTF8.decode(reader.rest()) };
    case Op.Profile:
      return { op, profile: readHostProfile(reader) };
    case Op.Ready:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, population: reader.u32() };
    case Op.Overlay:
      address(reader);
      return { op, space: atSpace, cx: atCx, cy: atCy, tick: reader.u32(), bytes: reader.rest() };
    default:
      throw new Error(`Unknown chunk protocol op ${op}`);
  }
};
