import { expect, it } from "vitest";
import { expectZeroGC, measureAllocations } from "../../engine/testing/gc";

const small = { warmup: 1000, frames: 2000 };
it("accepts reusable typed storage and executes every warm and measured frame", async () => {
  const values = new Int32Array(4);
  const report = await expectZeroGC(function buffered(frame) {
    values[0]++;
    values[1] = frame;
  }, small);
  expect(values[0]).toBe(3000);
  expect(values[1]).toBe(2999);
  expect(report).toEqual({ bytes: 0, frames: 2000, sites: [] });
});
it("detects both retained and disposable allocations and reports the allocating stack", async () => {
  const retained: number[][] = [];
  const report = await measureAllocations(function allocating() {
    retained.push(new Array(128).fill(1));
  }, small);
  expect(report.bytes).toBeGreaterThan(0);
  expect(
    report.sites.some((site) =>
      site.stack.some((frame) => frame.includes("allocating"))
    )
  ).toBe(true);
  let last: number[] | undefined;
  await expect(
    expectZeroGC(
      function disposable() {
        last = new Array(256).fill(2);
      },
      { ...small, label: "AllocatingSystem" }
    )
  ).rejects.toThrow(/AllocatingSystem: [1-9]\d* sampled bytes.*bytes\/frame/);
  expect(last?.length).toBe(256);
});
it("excludes warmup allocations and keeps the same frame sequence", async () => {
  const retained: number[][] = [];
  const output = new Int32Array(1);
  const report = await expectZeroGC(function warmOnly(frame) {
    if (frame < 1000) retained.push(new Array(128).fill(1));
    else output[0]++;
  }, small);
  expect(retained.length).toBe(1000);
  expect(output[0]).toBe(2000);
  expect(report.bytes).toBe(0);
});
it("rejects invalid sizes, asynchronous steps and concurrent measurements; releases the profiler after errors", async () => {
  for (const options of [
    { frames: 0 },
    { warmup: -1 },
    { frames: 1.5 },
    { warmup: Infinity },
  ]) {
    await expect(measureAllocations(() => {}, options)).rejects.toThrow(
      "positive safe integers"
    );
  }
  await expect(
    measureAllocations(() => Promise.resolve(), small)
  ).rejects.toThrow("synchronous");
  await expect(
    measureAllocations(() => {
      throw new Error("fixture failed");
    }, small)
  ).rejects.toThrow("fixture failed");
  const ongoing = measureAllocations(() => {}, small);
  await expect(measureAllocations(() => {}, small)).rejects.toThrow("serially");
  expect((await ongoing).bytes).toBe(0);
});

it("counts allocations on the very first measured frame", async () => {
  let firstMeasured: number[] | undefined;
  const report = await measureAllocations(function firstMeasuredAllocation(frame) {
    if (frame === small.warmup) firstMeasured = new Array(128 * 1024).fill(7);
  }, small);
  expect(firstMeasured?.length).toBe(128 * 1024);
  expect(report.bytes).toBeGreaterThan(512 * 1024);
  expect(report.sites.some(site => site.stack.some(frame => frame.includes("firstMeasuredAllocation")))).toBe(true);
});
