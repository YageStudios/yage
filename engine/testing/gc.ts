/** Node-only allocation assertions. Import from yage/testing/gc in colocated *.gc.test.ts files. */
import { Session } from "node:inspector/promises";
import { setTimeout } from "node:timers/promises";
import { allocationsInFrames, assertSamplingProfile } from "./gc-profile";
import type { AllocationReport, SamplingNode } from "./gc-profile";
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
    // GC_INTERVAL=<bytes> samples more densely when hunting a rare allocation (32 finds one-off
    // bursts that 2048 catches only now and then).
    samplingInterval: Number(process.env.GC_INTERVAL ?? 2048),
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  };
  try {
    session.connect();
    await session.post("HeapProfiler.enable");
    // Debugger is enabled (breakpoints never set, so nothing deoptimizes) to
    // learn the transformed text of the sampled scripts: entry-machinery
    // detection needs each function's declaration line. Scripts parsed before
    // this point are re-reported on enable.
    const scriptIds = new Map<string, string>();
    // node's inspector delivers raw notifications: the payload sits under `.params`.
    session.on("Debugger.scriptParsed", (event: { params?: { scriptId: string; url: string }; scriptId?: string; url?: string }) => {
      const p = event.params ?? event;
      if (!p.url || !p.scriptId) return;
      if (!scriptIds.has(p.url)) scriptIds.set(p.url, p.scriptId);
      // Sampling-profile callFrames report bare paths where scriptParsed says `file://`.
      if (p.url.startsWith("file://") && !scriptIds.has(p.url.slice(7))) scriptIds.set(p.url.slice(7), p.scriptId);
    });
    await session.post("Debugger.enable");
    const batch = Math.max(1, Math.ceil(warmup / 100));
    for (let first = 0; first < warmup; first += batch) {
      runAllocationFrames(step, first, Math.min(batch, warmup - first));
      // Install concurrently compiled code between frames, as in the engine loop.
      await setTimeout(1);
    }
    // V8 files a sampling-profile entry only when it moves or collects the sampled object, and it
    // files it with the allocation-time stack. Three consequences shape this harness. A window
    // that never triggers a collection would stay blind to real allocations; a collection inside
    // the window files every allocation made since the previous one (true sites, complete set);
    // and warmup-era garbage left uncollected when the window starts is filed inside the window,
    // poisoning it with phantom warmup sites. So: burst two scavenges after the warmup, which
    // collect warmup garbage and promote warmup survivors out of the nursery; then run the window
    // in segments with a scavenge burst between segments, so each window allocation is collected
    // and filed exactly once. Bursts allocate outside the measured subtree and are excluded by
    // ancestry, and scavenges — unlike full collections — deoptimize nothing. The sampler is
    // deliberately not started until the bursts finish: a restart after the warmup would have to
    // deliver the discarded pre-window profile, and at a 256-byte sampling interval a long warmup
    // makes that response exceed node's max string length (0x1fffffe8); starting fresh forgets
    // the warmup by construction.
    const burst = () => { for (let i = 0; i < 3000; i++) void new Array(2048); };
    const seg = Math.max(1, Math.min(2000, Math.ceil(frames / 10)));
    await setTimeout(1); burst();
    await setTimeout(1); burst();
    await session.post("HeapProfiler.startSampling", samplingOptions);
    sampling = true;
    for (let done = 0; done < frames; done += seg) {
      runAllocationFrames(step, warmup + done, Math.min(seg, frames - done));
      burst();
    }
    const { profile } = await session.post("HeapProfiler.stopSampling");
    sampling = false;
    assertSamplingProfile(profile);
    const sources = new Map<string, string[]>();
    const urls = new Set<string>();
    const collectUrls = (node: SamplingNode): void => {
      urls.add(node.callFrame.url);
      for (const child of node.children) collectUrls(child);
    };
    collectUrls(profile.head);
    for (const url of urls) {
      const scriptId = scriptIds.get(url) ?? scriptIds.get(`file://${url}`);
      if (scriptId === undefined) {
        if (process.env.GC_SOURCES) console.error(`[gc-sources] no scriptId for ${url}`);
        continue;
      }
      try {
        sources.set(url, (await session.post("Debugger.getScriptSource", { scriptId })).scriptSource.split("\n"));
      } catch {
        if (process.env.GC_SOURCES) console.error(`[gc-sources] getScriptSource failed for ${url}`);
        // Script source went missing; machinery detection falls back to columns.
      }
    }
    if (process.env.GC_SOURCES) console.error(`[gc-sources] scripts=${scriptIds.size} urls=${urls.size} sources=${sources.size}`);
    const report = allocationsInFrames(profile, 0, frames, sources);
    // GC_OBJ_DUMP=<n> materializes the n biggest sampled allocations by heap id so the
    // allocated object's class is known, not just its site.
    const objLimit = Number(process.env.GC_OBJ_DUMP ?? 0);
    if (objLimit) {
      for (const site of report.sites.slice(0, objLimit)) {
        try {
          const { result } = await session.post("HeapProfiler.getObjectByHeapObjectId", {
            objectId: String(site.nodeId),
            objectGroup: "gc-diag",
          });
          console.error(`[gc-obj] ${site.bytes}B ${result?.className ?? "?"}${result?.description ? ` ${result.description.slice(0, 60)}` : ""} <- ${site.stack[0]}`);
        } catch {
          console.error(`[gc-obj] ${site.bytes}B (collected before dump) <- ${site.stack[0]}`);
        }
      }
    }
    return report;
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
