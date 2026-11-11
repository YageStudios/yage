import type { World } from "minecs";
import { describe, expect, test } from "vitest";
import { ChunkHost } from "yage/streaming/host";
import { ChunkPool } from "yage/streaming/pool";
import { HostProfiler } from "yage/streaming/profile";
import { decodeMessage, encodeProfile, Op, Tier } from "yage/streaming/protocol";
import { memoryTransportPair } from "yage/streaming/transport";
import { testModule } from "./fixture";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A fake clock the systems advance by what they "cost". */
let clock = 0;
class Pathing {
  runAll() {
    clock += 3;
  }
}
class Infection {
  runAll() {
    clock += 1;
  }
}

describe("HostProfiler", () => {
  test("times each chunk system across worlds, and the costliest chunks, per window", () => {
    clock = 0;
    const profiler = new HostProfiler(100, 1, () => clock);
    const worlds = [0, 1].map(() => ({ systems: [new Pathing(), new Infection()] }) as unknown as World);
    for (let tick = 0; tick < 4; tick++) {
      for (const [i, world] of worlds.entries()) {
        profiler.watch(world);
        profiler.watch(world);
        const start = clock;
        for (const system of world.systems) system.runAll(world);
        profiler.phase("step hot", clock - start);
        profiler.chunk(i, 0, i, 0, clock - start + i, true);
      }
      profiler.tick(8);
    }
    expect(profiler.take()).toBeNull();
    clock = 100;
    const window = profiler.take()!;
    expect(window).toMatchObject({ ms: 100, ticks: 4, busy: 32, maxTick: 8, hot: 8, warm: 0, phases: { "step hot": 32 } });
    expect(window.systems).toEqual([["Pathing", 24, 8], ["Infection", 8, 8]]);
    expect(window.chunks).toEqual([[0, 1, 0, 20, 4]]);
    // The next window starts empty, and the wire carries it whole.
    clock = 200;
    expect(profiler.take()).toMatchObject({ ticks: 0, systems: [], chunks: [] });
    expect(decodeMessage(encodeProfile(window))).toEqual({ op: Op.Profile, profile: window });
  });

  test("a host sends its windows to the pool", async () => {
    const host = new ChunkHost(testModule({ "0,0": [{ x: 10, y: 10, gid: 1 }] }));
    const pool = new ChunkPool(() => 0);
    const [client, hostSide] = memoryTransportPair();
    host.attach(hostSide);
    pool.addHost(client, "local");
    pool.generate(0, 0, 1);
    pool.setTier(0, 0, Tier.Hot);
    await flush();
    host.profiler.windowMs = 0;
    host.tick();
    expect(pool.hosts[0].profile).toMatchObject({ ticks: 1, hot: 1, chunks: [[0, 0, 0, expect.any(Number), 1]] });
    expect(Object.keys(pool.hosts[0].profile!.phases)).toEqual(expect.arrayContaining(["inputs", "step hot", "handOff", "snapshots"]));
  });
});
