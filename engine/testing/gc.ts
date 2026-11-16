/** Node-only allocation assertions. Import from yage/testing/gc in colocated *.gc.test.ts files. */
import { Session } from "node:inspector/promises";
import { setTimeout } from "node:timers/promises";
import { allocationsInFrames, assertSamplingProfile } from "./gc-profile";
import type { AllocationReport } from "./gc-profile";
export type { AllocationReport, AllocationSite } from "./gc-profile";

export type GCOptions = { warmup?: number; frames?: number; label?: string };
let measuring = false;

// Keep one named synchronous driver across inspector awaits, so its complete subtree is measured.
function runAllocationFrames(
  step: (frame: number) => unknown,
  first: number,
  count: number
) {
  for (let frame = first; frame < first + count; frame++) {
    const result = step(frame);
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      throw new Error(
        "GC steps must be synchronous; asynchronous work escapes the measured frame"
      );
    }
  }
}

/** Measures garbage too, including objects collected before sampling stops. Setup belongs outside step. */
export async function measureAllocations(
  step: (frame: number) => unknown,
  options: GCOptions = {}
): Promise<AllocationReport> {
  const warmup = options.warmup ?? 5000,
    frames = options.frames ?? 10000;
  if (
    !Number.isSafeInteger(warmup) ||
    warmup < 1 ||
    !Number.isSafeInteger(frames) ||
    frames < 1
  ) {
    throw new Error("GC warmup and frames must be positive safe integers");
  }
  if (measuring)
    throw new Error("GC measurements must run serially; use yage-test-gc");
  measuring = true;
  const session = new Session();
  let sampling = false;
  const samplingOptions = {
    samplingInterval: 256,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  };
  try {
    session.connect();
    await session.post("HeapProfiler.enable");
    await session.post("HeapProfiler.startSampling", samplingOptions);
    sampling = true;
    const batch = Math.max(1, Math.ceil(warmup / 100));
    for (let first = 0; first < warmup; first += batch) {
      runAllocationFrames(step, first, Math.min(batch, warmup - first));
      // Install concurrently compiled code between frames, as in the engine loop.
      await setTimeout(1);
    }
    // The sampler assigns an ordinal when it files a sample — when a GC moves or collects the
    // object — so warmup-era samples drift past any baseline ordinal once the window's first
    // scavenge moves them, and comparing against a baseline snapshot poisons the verdict with
    // phantom warmup sites. Restarting the sampler instead forgets every pre-window sample: the
    // stop profile then holds only allocations made inside the measured window.
    await session.post("HeapProfiler.stopSampling");
    await session.post("HeapProfiler.startSampling", samplingOptions);
    runAllocationFrames(step, warmup, frames);
    const { profile } = await session.post("HeapProfiler.stopSampling");
    sampling = false;
    assertSamplingProfile(profile);
    return allocationsInFrames(profile, 0, frames);
  } finally {
    try {
      if (sampling) await session.post("HeapProfiler.stopSampling");
    } finally {
      session.disconnect();
      measuring = false;
    }
  }
}

/** Literal-zero assertion: no byte allowance, baseline subtraction, rounding or retries. */
export async function expectZeroGC(
  step: (frame: number) => unknown,
  options: GCOptions = {}
): Promise<AllocationReport> {
  const report = await measureAllocations(step, options);
  if (report.bytes !== 0) {
    const sites = report.sites
      .slice(0, 10)
      .map(
        (site) =>
          `  ${site.bytes} bytes: ${site.stack
            .slice(-5)
            .reverse()
            .join(" <- ")}`
      )
      .join("\n");
    throw new Error(
      `${options.label ?? step.name ?? "System"}: ${
        report.bytes
      } sampled bytes over ${report.frames} frames (${
        report.bytes / report.frames
      } bytes/frame)\n${sites}`
    );
  }
  return report;
}
