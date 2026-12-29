import { Component, DrawSystemImpl, Schema, System, SystemImpl, defaultValue, type } from "minecs";
import { describe, expect, test } from "vitest";
import { createLeanGameModel, type LeanGameModel } from "yage/game/LeanGameModel";
import { profileFrames } from "yage/game/FrameProfile";
import { leanWorldType } from "yage/world/lean";

/** A fake clock the systems advance by what they "cost". */
let clock = 0;
let slowCost = 1;

@Component("FpPos")
class FpPos extends Schema {
  @type("number") @defaultValue(0) x: number;
}
@System(FpPos)
class FpCheap extends SystemImpl<LeanGameModel> {
  run = () => { clock += 0.5; };
}
@System(FpPos)
class FpSlow extends DrawSystemImpl<LeanGameModel> {
  run = () => { clock += slowCost; };
}

const model = () => {
  const m = createLeanGameModel({ world: leanWorldType({ components: [FpPos], systems: [FpCheap, FpSlow] }) });
  m.addComponent(FpPos, m.addEntity());
  return m;
};

const frame = (m: LeanGameModel, profile: ReturnType<typeof profileFrames>, gap = 16) => {
  clock += gap;
  profile.begin();
  m.run();
  profile.end({ tick: m.frame });
};

describe("FrameProfile", () => {
  test("ranks step and draw systems by the time they took, and keeps the worst frames with their breakdown", () => {
    clock = 0;
    slowCost = 1;
    const m = model();
    const profile = profileFrames(m, { now: () => clock, worst: 2, windowMs: 1e9 });
    for (let i = 0; i < 10; i++) {
      slowCost = i === 7 ? 40 : 1;
      frame(m, profile);
    }
    const report = profile.report();
    expect(profile.timing()).toEqual({ frame: report.frame, interval: report.interval, worst: report.worst.slice(0, 1) });
    expect(report.frames).toBe(10);
    expect(report.systems.map((s) => [s.name, s.kind, s.calls])).toEqual([["FpSlow", "draw", 10], ["FpCheap", "step", 10]]);
    expect(report.systems[0].total).toBeCloseTo(49);
    expect(report.systems[0].max).toBeCloseTo(40);
    expect(report.systems[1].mean).toBeCloseTo(0.5);
    expect(report.frame.max).toBeCloseTo(40.5);
    expect(report.interval.p50).toBeCloseTo(17.5);
    expect(report.worst).toHaveLength(2);
    expect(report.worst[0].ms).toBeCloseTo(40.5);
    expect(report.worst[0].systems[0][0]).toBe("FpSlow");
    expect(report.worst[0].meta.tick).toBeGreaterThan(0);
    profile.stop();
    m.destroy();
  });

  test("closes a window of the costliest systems and the app's gauges every windowMs", () => {
    clock = 0;
    slowCost = 2;
    const m = model();
    const profile = profileFrames(m, { now: () => clock, windowMs: 100, gauges: () => ({ entities: 1 }) });
    for (let i = 0; i < 12; i++) frame(m, profile);
    const { windows } = profile.report();
    expect(windows.length).toBeGreaterThanOrEqual(1);
    expect(windows[0].systems[0][0]).toBe("FpSlow");
    expect(windows[0].gauges).toEqual({ entities: 1 });
    expect(windows[0].fps).toBeGreaterThan(0);
    profile.reset();
    expect(profile.report().frames).toBe(0);
    profile.stop();
    // Unwrapped: frames no longer counted.
    frame(m, profile);
    expect(profile.report().systems).toEqual([]);
    m.destroy();
  });
});
