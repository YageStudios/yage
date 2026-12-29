import { afterEach, describe, expect, test, vi } from "vitest";
import { ChunkHost } from "yage/streaming/host";
import { decodeMessage, encodeDone, encodeLimit, encodeLockstep, encodeSpeed, Op } from "yage/streaming/protocol";
import { memoryTransportPair } from "yage/streaming/transport";
import { testModule } from "./fixture";

describe("host clock speed", () => {
  afterEach(() => vi.useRealTimers());

  test("encodes speed in hundredths, 0 for paused", () => {
    expect(decodeMessage(encodeSpeed(4))).toEqual({ op: Op.Speed, speed: 4 });
    expect(decodeMessage(encodeSpeed(0))).toEqual({ op: Op.Speed, speed: 0 });
    expect(decodeMessage(encodeSpeed(-2))).toEqual({ op: Op.Speed, speed: 0 });
  });

  test("runs ticks at the set multiple of the tick rate, and none while paused", () => {
    vi.useFakeTimers();
    const host = new ChunkHost(testModule({ "0,0": [] })); // 10 ticks a second
    const [client, side] = memoryTransportPair();
    host.attach(side);
    host.start();
    vi.advanceTimersByTime(1000);
    const real = host.tickCount;
    expect(real).toBeGreaterThanOrEqual(9);
    expect(real).toBeLessThanOrEqual(11);
    client.send(encodeSpeed(0));
    vi.advanceTimersByTime(1);
    const paused = host.tickCount;
    vi.advanceTimersByTime(2000);
    expect(host.tickCount).toBe(paused);
    client.send(encodeSpeed(4));
    vi.advanceTimersByTime(1000);
    const fast = host.tickCount - paused;
    expect(fast).toBeGreaterThanOrEqual(38);
    expect(fast).toBeLessThanOrEqual(42);
    host.stop();
  });

  test("a late normal-speed timer plays every due tick within the authority limit", () => {
    vi.useFakeTimers();
    const host = new ChunkHost({ ...testModule({}), tickRate: 60, lockstep: 1 });
    const [client, side] = memoryTransportPair();
    host.attach(side);
    client.send(encodeLimit(4));
    const wall = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      host.start();
      vi.advanceTimersToNextTimer();
      expect(host.tickCount).toBe(1);
      wall.mockReturnValue(75);
      vi.advanceTimersToNextTimer();
      expect(host.tickCount).toBe(4);
      vi.advanceTimersByTime(200);
      expect(host.tickCount).toBe(4);
    } finally { host.stop(); wall.mockRestore(); }
  });

  test("a short authority stall wakes the parked ring and recovers every due tick", () => {
    vi.useFakeTimers();
    const host = new ChunkHost({ ...testModule({}), tickRate: 60, lockstep: 1 });
    const [client, side] = memoryTransportPair();
    const poll = vi.fn();
    host.attach({ ...side, poll });
    client.send(encodeLimit(1));
    const wall = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      host.start();
      vi.advanceTimersToNextTimer();
      wall.mockReturnValue(18);
      vi.advanceTimersToNextTimer();
      expect(poll).toHaveBeenLastCalledWith(true);
      wall.mockReturnValue(75);
      client.send(encodeLimit(6));
      vi.advanceTimersToNextTimer();
      expect(host.tickCount).toBe(5);
    } finally { host.stop(); wall.mockRestore(); }
  });

  test("a fast host parks until its stalled peer reports the next tick", () => {
    vi.useFakeTimers();
    const host = new ChunkHost(testModule({ "0,0": [] }));
    const [client, side] = memoryTransportPair();
    const [peer, link] = memoryTransportPair();
    host.attach(side);
    host.addPeer(1, link);
    client.send(encodeLockstep(1));
    client.send(encodeLimit(100));
    client.send(encodeSpeed(400));
    const tick = vi.spyOn(host, "tick");
    host.start();
    try {
      vi.advanceTimersByTime(2);
      expect(host.tickCount).toBe(1);
      expect(tick).toHaveBeenCalledTimes(2);
      peer.send(encodeDone(0));
      vi.advanceTimersByTime(2);
      expect(host.tickCount).toBe(2);
    } finally { host.stop(); }
  });

  test("in lockstep a fast clock (above ×16) runs its due ticks back to back, never past the limit", () => {
    vi.useFakeTimers();
    const host = new ChunkHost(testModule({ "0,0": [] })); // 10 ticks a second
    const [client, side] = memoryTransportPair();
    host.attach(side);
    client.send(encodeLockstep(1));
    client.send(encodeLimit(5000));
    client.send(encodeSpeed(400));
    host.start();
    // 4000 ticks due in a second: far more than one a timer callback could run.
    vi.advanceTimersByTime(1000);
    expect(host.tickCount).toBeGreaterThanOrEqual(3900);
    expect(host.tickCount).toBeLessThanOrEqual(4001);
    vi.advanceTimersByTime(1000);
    expect(host.tickCount).toBe(5000);
    host.stop();
  });
});
