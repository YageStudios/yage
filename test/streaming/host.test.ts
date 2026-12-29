import { describe, expect, test } from "vitest";
import { addComponent, addEntity } from "minecs";
import { ChunkHost, type ChunkModule } from "yage/streaming/host";
import { leanWorldType } from "yage/world/lean";
import {
  decodeMessage,
  encodeConfig,
  encodeGenerate,
  encodeHello,
  encodeLimit,
  encodeRestore,
  PostKind,
  encodeCommand,
  encodeInput,
  encodeLoad,
  encodeRoute,
  encodeTier,
  encodeTrack,
  encodeTransfer,
  encodeUnload,
  EMPTY_SLOT,
  NO_HOST,
  Op,
  POSITION_SCALE,
  Tier,
  type Message,
} from "yage/streaming/protocol";
import { takeRows } from "yage/streaming/rows";
import { spaceChunkKey } from "yage/streaming/coord";
import { memoryTransportPair } from "yage/streaming/transport";
import { SIZE, testModule, TestGid, TestPos, TestVel, type Walker } from "./fixture";

const connect = (host: ChunkHost) => {
  const [client, hostSide] = memoryTransportPair();
  host.attach(hostSide);
  const messages: Message[] = [];
  client.onMessage((bytes) => messages.push(decodeMessage(bytes)));
  client.send(encodeHello());
  return {
    send: (bytes: Uint8Array) => client.send(bytes),
    messages,
    last<T extends Message["op"]>(op: T) {
      return [...messages].reverse().find((m) => m.op === op) as Extract<Message, { op: T }> | undefined;
    },
    all<T extends Message["op"]>(op: T) {
      return messages.filter((m) => m.op === op) as Extract<Message, { op: T }>[];
    },
  };
};

const gidsIn = (host: ChunkHost, cx: number, cy: number) => {
  const chunk = [...host.chunks.values()].find((c) => c.cx === cx && c.cy === cy)!;
  return chunk.world.entitySparseSet.dense.map((eid: number) => chunk.world(TestGid).store.id[eid]).sort();
};

const positionOf = (host: ChunkHost, gid: number) => {
  for (const chunk of host.chunks.values()) {
    for (const eid of chunk.world.entitySparseSet.dense) {
      if (chunk.world(TestGid).store.id[eid] === gid) {
        return { cx: chunk.cx, cy: chunk.cy, x: chunk.world(TestPos).store.x[eid], y: chunk.world(TestPos).store.y[eid] };
      }
    }
  }
  return null;
};

describe("ChunkHost", () => {
  test.each([false, true])("returns an in-flight walker to cold ownership when both chunks unload before arrival (returned=%s)", (returned) => {
    const module = { ...testModule({ "0,0": [{ x: 108, y: 30, gid: 41 }] }), lockstep: 1, exits: true };
    const world = module.generate(1, 0, 0, 0);
    const rows = takeRows(world, module.components, [...world.entitySparseSet.dense]);
    const host = new ChunkHost(module), client = connect(host);
    client.send(encodeRestore(new Uint8Array(0), [{ tick: 0, kind: PostKind.Transfer, source: spaceChunkKey(0, 0, 0), seq: 0,
      bytes: encodeTransfer(returned ? 0 : 1, 0, 0, 0, returned, 1, rows) }]));
    client.send(encodeLimit(1));
    expect(host.tick()).toBe(true);
    expect(client.last(Op.Exited)).toMatchObject({ tick: 0, space: 0, cx: 0, cy: 0, fx: 0, fy: 0, count: 1, rows });
    expect(client.all(Op.Log)).toEqual([]);
    expect(host.dropped).toBe(0);
  });

  test.each([[true, 1], [true, 2], [false, 1]] as const)("lockstep hand-off stays visible (extrapolate=%s, snapshotEvery=%i)", (extrapolate, every) => {
    // A hand-off lands `lead` ticks on; meanwhile the walker is in neither chunk's world, and both
    // chunks' snapshots left them out, so they blinked out for those ticks at every chunk edge.
    const module = { ...testModule({ "0,0": [{ x: 53, y: 30, vx: 2, gid: 41 }, { x: 20, y: 20, gid: 7 }] }), extrapolateHandoffs: extrapolate, lockstep: 3, warmEvery: 1 };
    // Like a game's walkers that keep to their route's timing: one landing a hand-off late is where
    // they would have walked to meanwhile (it left after its step, and lands before this tick's).
    if (extrapolate) module.arrived = (world, eid) => void (world(TestPos).store.x[eid] += world(TestVel).store.vx[eid] * (module.lockstep - 1));
    const host = new ChunkHost(module), client = connect(host);
    for (const cx of [0, 1]) client.send(encodeGenerate(cx, 0, 1)), client.send(encodeTier(cx, 0, Tier.Hot, every));
    client.send(encodeLimit(80));
    for (let i = 0; i < 40; i++) host.tick();
    const shown = new Map<number, number[]>();
    for (const { snapshot } of client.all(Op.Snapshot))
      for (let i = 0; i < snapshot.count; i++)
        if (snapshot.gid[i] === 41 && snapshot.tint[i] !== EMPTY_SLOT) {
          const list = shown.get(snapshot.tick) ?? [];
          list.push(snapshot.cx * SIZE + snapshot.x[i] / POSITION_SCALE);
          shown.set(snapshot.tick, list);
        }
    const ticks = [...new Set(client.all(Op.Snapshot).map((m) => m.snapshot.tick))].sort((a, b) => a - b);
    expect(ticks.length).toBeGreaterThan(25 / every);
    // Drawn on every tick, by one chunk at a time, walking on two units a tick through the crossing:
    // neither held (a stutter) nor jumping while the hand-off is in flight.
    for (const tick of ticks) expect(shown.get(tick), `tick ${tick}`).toHaveLength(1);
    const xs = ticks.map((t) => shown.get(t)![0]);
    const deltas = xs.slice(1).map((x, i) => x - xs[i]);
    expect(deltas.filter(dx => dx === 0)).toHaveLength(extrapolate ? 0 : module.lockstep - 1);
    for (const dx of deltas) expect(extrapolate ? [2 * every] : [0, 2]).toContain(dx);
    expect(gidsIn(host, 1, 0)).toEqual([41]);
  });

  test("a missed snapshot leaves an in-flight ghost at its departure point", () => {
    const module = { ...testModule({ "0,0": [{ x: 99, y: 30, vx: 2, gid: 41 }] }), extrapolateHandoffs: true, lockstep: 3, warmEvery: 1 };
    const host = new ChunkHost(module), client = connect(host);
    for (const cx of [0, 1]) client.send(encodeGenerate(cx, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    client.send(encodeLimit(10));
    host.tick(); // Last observed at 101.
    client.send(encodeTier(0, 0, Tier.Hot, 0));
    host.tick();
    host.tick(); // Leaves at 105.
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    const snapshot = client.last(Op.Snapshot)!.snapshot;
    expect(Array.from(snapshot.gid)).toContain(41);
    expect(snapshot.x[snapshot.gid.indexOf(41)] / POSITION_SCALE).toBe(105);
  });

  test("a live arrival can reuse an in-flight walker's slot without hiding either", () => {
    const module = { ...testModule({
      "0,0": [{ gid: 41, x: 100, y: 10, vx: 2 }],
      "1,0": [{ gid: 42, x: -3, y: 10, vx: -2 }],
    }, 1), lockstep: 3, warmEvery: 1 };
    const host = new ChunkHost(module), client = connect(host);
    for (const cx of [0, 1]) {
      client.send(encodeGenerate(cx, 0, 1));
      client.send(encodeTier(cx, 0, Tier.Hot, 1));
    }
    client.send(encodeLimit(10));
    for (let i = 0; i < 8; i++) host.tick();
    const at = client.all(Op.Snapshot).find(({ snapshot }) => snapshot.cx === 0 && snapshot.tick === 4)!.snapshot;
    expect([...at.gid]).toEqual([42, 41]);
    expect([...at.tint]).toEqual([1, 1]);
  });

  test("a leaver with a different gid from the last drawn slot never ghosts its predecessor", () => {
    const module = { ...testModule({ "0,0": [{ gid: 41, x: 102, y: 10, vx: 2 }] }), lockstep: 3, warmEvery: 1 };
    const host = new ChunkHost(module), client = connect(host);
    for (const cx of [0, 1]) {
      client.send(encodeGenerate(cx, 0, 1));
      client.send(encodeTier(cx, 0, Tier.Hot, 1));
    }
    client.send(encodeLimit(10));
    host.tick();
    const source = host.chunks.get(spaceChunkKey(0, 0, 0))!;
    source.world(TestGid).store.id[0] = 42;
    host.tick();
    const at = client.all(Op.Snapshot).find(({ snapshot }) => snapshot.cx === 0 && snapshot.tick === 1)!.snapshot;
    expect([...at.gid]).not.toContain(41);
  });

  test("generates a chunk, reports Ready, and snapshots it while hot", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 10, y: 20, vx: 1, gid: 41 }] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    expect(client.last(Op.Ready)).toMatchObject({ cx: 0, cy: 0, population: 1 });

    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    const snapshot = client.last(Op.Snapshot)!.snapshot;
    expect(snapshot).toMatchObject({ cx: 0, cy: 0, tick: 0, count: 1 });
    expect(snapshot.x[0]).toBe(11 * POSITION_SCALE);
    expect(snapshot.y[0]).toBe(20 * POSITION_SCALE);
    expect(snapshot.gid[0]).toBe(41);
    expect(client.last(Op.Stats)!.entries).toEqual([{ space: 0, cx: 0, cy: 0, bytes: new Uint8Array([1]) }]);
  });

  test("steps warm chunks every warmEvery ticks with the whole interval, and sends no snapshots", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 10, y: 10, vx: 1, gid: 1 }] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    for (let i = 0; i < 8; i++) host.tick();
    expect(positionOf(host, 1)!.x).toBe(18);
    expect(client.all(Op.Stats).filter((s) => s.entries.length).length).toBe(2);
    expect(client.all(Op.Snapshot)).toHaveLength(0);
  });

  test("empty slots are marked so the client can skip them", () => {
    const walkers: Walker[] = [
      { x: 98, y: 50, vx: 10, gid: 1 },
      { x: 50, y: 50, gid: 2 },
    ];
    const host = new ChunkHost(testModule({ "0,0": walkers }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick(); // gid 1 leaves into an unloaded chunk and bounces
    host.tick();
    const snapshot = client.last(Op.Snapshot)!.snapshot;
    expect(snapshot.count).toBe(2);
    expect([...snapshot.tint]).not.toContain(EMPTY_SLOT);
  });

  test("a snapshot ends at the highest living entity: the dead tail is left out, holes keep their slots", () => {
    const host = new ChunkHost(
      testModule({
        "0,0": [
          { x: 50, y: 50, gid: 1 },
          { x: 98, y: 50, vx: 10, gid: 2 },
          { x: 50, y: 60, gid: 3 },
          { x: 98, y: 60, vx: 10, gid: 4 },
        ],
        "1,0": [],
      })
    );
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    const chunk = [...host.chunks.values()].find((c) => c.cx === 0 && c.cy === 0)!;
    // Gids 2 and 4 walked into chunk 1,0; the cursor still covers all four slots.
    expect(gidsIn(host, 0, 0)).toEqual([1, 3]);
    expect(chunk.world.entityCursor).toBe(4);
    const snapshot = client.last(Op.Snapshot)!.snapshot;
    const top = Math.max(...chunk.world.entitySparseSet.dense);
    expect(snapshot.count).toBe(top + 1);
    for (const eid of chunk.world.entitySparseSet.dense) expect(snapshot.gid[eid]).toBe(chunk.world(TestGid).store.id[eid]);
    for (let slot = 0; slot < snapshot.count; slot++) if (!chunk.world.entitySparseSet.dense.includes(slot)) expect(snapshot.tint[slot]).toBe(EMPTY_SLOT);
    expect(snapshot.count).toBeLessThan(4);
  });

  test("hands an entity to a neighbouring chunk on the same host, shifting its position", () => {
    const host = new ChunkHost(
      testModule({
        "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }],
        "1,0": [],
      })
    );
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    client.send(encodeTier(1, 0, Tier.Hot, 1));
    host.tick();
    expect(positionOf(host, 7)).toEqual({ cx: 1, cy: 0, x: 8, y: 50 });
    expect(gidsIn(host, 0, 0)).toEqual([]);
  });

  test("with deferred generates, runs hot chunks first, ticks between, and generates a queued chunk an entity walks into", () => {
    const generated: string[] = [];
    const module = testModule({ "0,0": [], "1,0": [{ x: 1, y: 50, vx: -10, gid: 7 }], "2,0": [] });
    const generate = module.generate.bind(module);
    module.generate = (seed, cx, cy, space) => {
      generated.push(`${cx},${cy}`);
      return generate(seed, cx, cy, space);
    };
    module.staticData = (_world, cx, cy) => new Uint8Array([cx, cy]);
    const host = new ChunkHost(module, { deferGenerates: true });
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeGenerate(2, 0, 1));
    client.send(encodeTier(1, 0, Tier.Hot, 1));
    expect(generated).toEqual([]);
    expect(client.all(Op.Ready)).toEqual([]);
    expect(host.generateNext()).toBe(2);
    expect(generated).toEqual(["1,0"]);
    expect(client.last(Op.Ready)).toMatchObject({ cx: 1, cy: 0 });
    // Watched hot before it existed: its static data goes out once it does.
    expect(client.all(Op.Static).map((m) => [m.cx, m.cy])).toEqual([[1, 0]]);
    host.tick();
    expect(generated).toEqual(["1,0", "0,0"]);
    expect(positionOf(host, 7)).toMatchObject({ cx: 0, cy: 0 });
    expect(host.generateNext()).toBe(0);
    expect(generated).toEqual(["1,0", "0,0", "2,0"]);
    host.stop();
  });

  test("an entity inside the overlap margin stays in its chunk", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 99, y: 50, vx: 3, gid: 7 }], "1,0": [] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    expect(positionOf(host, 7)).toEqual({ cx: 0, cy: 0, x: 102, y: 50 });
  });

  test("bounces an entity back inside when the neighbour is not loaded", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    const position = positionOf(host, 7)!;
    expect(position.cx).toBe(0);
    expect(position.x).toBeLessThan(SIZE);
  });

  test("bounces an entity back when the neighbour is full", () => {
    const full: Walker[] = [1, 2].map((gid) => ({ x: 50, y: 50, gid: 100 + gid }));
    const host = new ChunkHost(testModule({ "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }], "1,0": full }, 2));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    const position = positionOf(host, 7)!;
    expect(position.cx).toBe(0);
    expect(position.x).toBeLessThan(SIZE);
    expect(gidsIn(host, 1, 0)).toEqual([101, 102]);
    expect(host.dropped).toBe(0);
  });

  test("hands an entity to a chunk on another host through a peer link", () => {
    const layout = { "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }], "1,0": [] };
    const a = new ChunkHost(testModule(layout));
    const b = new ChunkHost(testModule(layout));
    const [ab, ba] = memoryTransportPair();
    a.addPeer(1, ab);
    b.addPeer(0, ba);
    const clientA = connect(a);
    const clientB = connect(b);
    clientA.send(encodeRoute(0, [{ cx: 1, cy: 0, host: 1 }]));
    clientB.send(encodeRoute(1, [{ cx: 0, cy: 0, host: 0 }]));
    clientA.send(encodeGenerate(0, 0, 1));
    clientB.send(encodeGenerate(1, 0, 1));
    clientA.send(encodeTier(0, 0, Tier.Hot, 1));
    a.tick();
    expect(positionOf(a, 7)).toBeNull();
    expect(positionOf(b, 7)).toEqual({ cx: 1, cy: 0, x: 8, y: 50 });
  });

  test("a full chunk on another host returns the rows to their origin", () => {
    const layout = {
      "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }],
      "1,0": [1, 2].map((gid) => ({ x: 50, y: 50, gid: 100 + gid })),
    };
    const a = new ChunkHost(testModule(layout, 2));
    const b = new ChunkHost(testModule(layout, 2));
    const [ab, ba] = memoryTransportPair();
    a.addPeer(1, ab);
    b.addPeer(0, ba);
    const clientA = connect(a);
    const clientB = connect(b);
    clientA.send(encodeRoute(0, [{ cx: 1, cy: 0, host: 1 }]));
    clientB.send(encodeRoute(1, [{ cx: 0, cy: 0, host: 0 }]));
    clientA.send(encodeGenerate(0, 0, 1));
    clientB.send(encodeGenerate(1, 0, 1));
    clientA.send(encodeTier(0, 0, Tier.Hot, 1));
    a.tick();
    const position = positionOf(a, 7)!;
    expect(position.cx).toBe(0);
    expect(position.x).toBeLessThan(SIZE);
    expect(a.dropped + b.dropped).toBe(0);
  });

  test("forwards a transfer through the client when there is no peer link", () => {
    const layout = { "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }], "1,0": [] };
    const a = new ChunkHost(testModule(layout));
    const b = new ChunkHost(testModule(layout));
    const clientA = connect(a);
    const clientB = connect(b);
    clientA.send(encodeRoute(0, [{ cx: 1, cy: 0, host: 1 }]));
    clientA.send(encodeGenerate(0, 0, 1));
    clientB.send(encodeGenerate(1, 0, 1));
    clientA.send(encodeTier(0, 0, Tier.Hot, 1));
    a.tick();
    const transfer = clientA.last(Op.Transfer)!;
    expect(transfer).toMatchObject({ cx: 1, cy: 0, fx: 0, fy: 0, count: 1 });
    // What a pool does: pass the bytes on to the owning host unchanged.
    const { cx, cy, fx, fy, returned, count, rows } = transfer;
    clientB.send(encodeTransfer(cx, cy, fx, fy, returned, count, rows));
    expect(positionOf(b, 7)).toEqual({ cx: 1, cy: 0, x: 8, y: 50 });
  });

  test("unload returns bytes that load back into the same chunk", () => {
    const host = new ChunkHost(testModule({ "2,3": [{ x: 10, y: 20, vx: 1, gid: 5 }] }));
    const client = connect(host);
    client.send(encodeGenerate(2, 3, 1));
    client.send(encodeUnload(2, 3));
    const unloaded = client.last(Op.Unloaded)!;
    expect(host.chunks.size).toBe(0);

    const other = new ChunkHost(testModule({}));
    const otherClient = connect(other);
    otherClient.send(encodeLoad(2, 3, unloaded.bytes));
    expect(otherClient.last(Op.Ready)).toMatchObject({ cx: 2, cy: 3, population: 1 });
    expect(positionOf(other, 5)).toEqual({ cx: 2, cy: 3, x: 10, y: 20 });
  });

  test("a module's lean world type shapes loaded chunks, and deserialize overrides it", () => {
    const Chunk = leanWorldType({ size: 16, components: [TestPos, TestVel, TestGid] });
    const leanModule = (): ChunkModule => {
      const base = testModule({});
      return {
        ...base,
        world: Chunk,
        generate(_seed, cx, cy) {
          const world = Chunk.create();
          if (cx === 2 && cy === 3) {
            const eid = addEntity(world);
            addComponent(world, TestPos, eid, { x: 10, y: 20 });
            addComponent(world, TestVel, eid);
            addComponent(world, TestGid, eid, { id: 5 });
          }
          return world;
        },
      };
    };
    const host = new ChunkHost(leanModule());
    const client = connect(host);
    client.send(encodeGenerate(2, 3, 1));
    expect([...host.chunks.values()][0].world.componentMap.size).toBe(3);
    client.send(encodeUnload(2, 3));
    const bytes = client.last(Op.Unloaded)!.bytes;

    const other = new ChunkHost(leanModule());
    connect(other).send(encodeLoad(2, 3, bytes));
    const loaded = [...other.chunks.values()][0].world;
    expect(new Set(loaded.componentMap.keys())).toEqual(new Set([TestPos, TestVel, TestGid]));
    expect(positionOf(other, 5)).toEqual({ cx: 2, cy: 3, x: 10, y: 20 });

    const calls: number[][] = [];
    const custom = new ChunkHost({ ...leanModule(), deserialize: (b, cx, cy, space) => (calls.push([cx, cy, space]), Chunk.deserialize(b.slice().buffer)) });
    connect(custom).send(encodeLoad(2, 3, bytes));
    expect(calls).toEqual([[2, 3, 0]]);
    expect(positionOf(custom, 5)).toEqual({ cx: 2, cy: 3, x: 10, y: 20 });
  });

  test("tracks an entity across a hand-off and routes its input to the right chunk", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 90, y: 50, gid: 9 }], "1,0": [] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    client.send(encodeTier(1, 0, Tier.Hot, 1));
    client.send(encodeTrack([9]));
    client.send(encodeInput(9, new Uint8Array([128 + 20])));
    host.tick();
    expect(client.last(Op.Locate)!.entries).toEqual([{ gid: 9, space: 0, cx: 1, cy: 0, x: 10, y: 50, tint: 7 }]);
    host.tick();
    expect(client.last(Op.Locate)!.entries[0]).toMatchObject({ cx: 1, x: 30 });
  });

  test("a gid missing from this host is looked for again only in chunks touched since, and found once a command adds it", () => {
    const layout: Record<string, Walker[]> = {};
    for (let cx = 0; cx < 4; cx++) layout[`${cx},0`] = Array.from({ length: 10 }, (_, i) => ({ x: 10 + i, y: 50, gid: 100 + cx * 10 + i }));
    const base = testModule(layout);
    const module: ChunkModule = {
      ...base,
      // A command spawns gid bytes[0] + 500 at (50, 50).
      command(world, bytes) {
        const eid = addEntity(world);
        addComponent(world, TestPos, eid);
        addComponent(world, TestVel, eid);
        addComponent(world, TestGid, eid);
        world(TestPos).store.x[eid] = 50;
        world(TestPos).store.y[eid] = 50;
        world(TestGid).store.id[eid] = 500 + bytes[0];
      },
    };
    const host = new ChunkHost(module);
    const client = connect(host);
    for (let cx = 0; cx < 4; cx++) {
      client.send(encodeGenerate(cx, 0, 1));
      client.send(encodeTier(cx, 0, Tier.Hot, 1));
    }
    // Controlled and tracked here but owned by another host: every tick a Track keeps the lookup live.
    client.send(encodeInput(501, new Uint8Array([128 + 3])));
    const visits: number[] = [];
    for (let t = 0; t < 4; t++) {
      client.send(encodeTrack([500]));
      const before = host.locateVisits;
      host.tick();
      visits.push(host.locateVisits - before);
    }
    // A full scan per stepped chunk per miss would visit 4 chunks x 40 + 2 x 40 = 240 a tick.
    expect(visits.slice(1)).toEqual([70, 70, 70]);
    expect(client.all(Op.Locate)).toHaveLength(0);
    // Added by a command in chunk 2: found there, its input applied from the next step.
    client.send(encodeCommand(0, 2, 0, new Uint8Array([1])));
    client.send(encodeTrack([500, 501]));
    host.tick();
    expect(client.last(Op.Locate)!.entries).toEqual([{ gid: 501, space: 0, cx: 2, cy: 0, x: 53, y: 50, tint: 7 }]);
    host.tick();
    expect(client.last(Op.Locate)!.entries[0]).toMatchObject({ gid: 501, cx: 2, x: 56 });
  });

  test("empty input releases a controlled entity", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 10, y: 50, gid: 4 }] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    client.send(encodeInput(4, new Uint8Array([128 + 5])));
    host.tick();
    // Controlled entities are located even when nobody tracks them.
    const located = client.all(Op.Locate).length;
    expect(located).toBe(1);
    client.send(encodeInput(4, new Uint8Array(0)));
    host.tick();
    host.tick();
    expect(client.all(Op.Locate)).toHaveLength(located);
  });

  test("configuration reaches the module", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 10, y: 10, vx: 1, gid: 1 }] }));
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    client.send(encodeConfig(new Uint8Array([3])));
    host.tick();
    expect(positionOf(host, 1)!.x).toBe(13);
  });

  test("a route entry of NO_HOST forgets the chunk's owner", () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }] }));
    const client = connect(host);
    client.send(encodeRoute(0, [{ cx: 1, cy: 0, host: 1 }]));
    client.send(encodeRoute(0, [{ cx: 1, cy: 0, host: NO_HOST }]));
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    expect(client.all(Op.Transfer)).toHaveLength(0);
    expect(positionOf(host, 7)!.cx).toBe(0);
  });

  test("tells the module the current tick when a chunk is generated or loaded", () => {
    const seen: string[] = [];
    const module = testModule({ "0,0": [{ x: 10, y: 20, gid: 5 }] });
    module.restored = (world, ctx) => seen.push(`${ctx.cx},${ctx.cy}@${ctx.tick}:${ctx.generated}:${world.entitySparseSet.dense.length}`);
    const host = new ChunkHost(module);
    const client = connect(host);
    for (let i = 0; i < 3; i++) host.tick();
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeUnload(0, 0));
    host.tick();
    client.send(encodeLoad(0, 0, client.last(Op.Unloaded)!.bytes));
    expect(seen).toEqual(["0,0@3:true:1", "0,0@4:false:1"]);
  });

  test("lets the module shift chunk-local fields of entities that arrive from a neighbour", () => {
    const module = testModule({ "0,0": [{ x: 98, y: 50, vx: 10, gid: 7 }], "1,0": [] });
    const shifts: number[][] = [];
    module.arrived = (world, eid, dx, dy) => shifts.push([world(TestGid).store.id[eid], dx, dy]);
    const host = new ChunkHost(module);
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeGenerate(1, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    expect(shifts).toEqual([[7, -SIZE, 0]]);
  });

  test("a step covers ticks the clock skipped", () => {
    const module = testModule({ "0,0": [{ x: 10, y: 10, vx: 1, gid: 1 }] });
    const ticks: number[] = [];
    const step = module.step;
    module.step = (world, ctx) => {
      ticks.push(ctx.ticks);
      step(world, ctx);
    };
    const host = new ChunkHost(module);
    const client = connect(host);
    client.send(encodeGenerate(0, 0, 1));
    client.send(encodeTier(0, 0, Tier.Hot, 1));
    host.tick();
    host.tick();
    // What the tick loop does when it falls behind: skip tick numbers rather than drift.
    host.tickCount += 5;
    host.tick();
    expect(ticks).toEqual([1, 1, 6]);
    expect(positionOf(host, 1)!.x).toBe(18);
  });
});
