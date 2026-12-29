import type { HeapProfiler } from "node:inspector";

// Node 22's inspector declarations omit fields provided by V8's sampling protocol.
export interface SamplingNode extends HeapProfiler.SamplingHeapProfileNode {
  id: number;
  children: SamplingNode[];
}
export interface SamplingProfile extends HeapProfiler.SamplingHeapProfile {
  head: SamplingNode;
  samples: { nodeId: number; size: number; ordinal: number }[];
}
export function assertSamplingProfile(
  profile: HeapProfiler.SamplingHeapProfile
): asserts profile is SamplingProfile {
  if (
    !Array.isArray(Reflect.get(profile, "samples")) ||
    !Number.isInteger(Reflect.get(profile.head, "id"))
  ) {
    throw new Error("V8 sampling profile lacks sample ordinals or node ids");
  }
}

export type AllocationSite = { bytes: number; stack: string[]; nodeId: number };
export type AllocationReport = {
  bytes: number;
  frames: number;
  sites: AllocationSite[];
};

/** Sample ordinals exclude warmup; ancestry excludes inspector traffic outside the synchronous driver. */
export function allocationsInFrames(
  profile: SamplingProfile,
  firstOrdinal: number,
  frames: number,
  sources?: Map<string, string[]>
): AllocationReport {
  const sizes = new Map<number, number>();
  for (const sample of profile.samples) {
    if (sample.ordinal > firstOrdinal)
      sizes.set(sample.nodeId, (sizes.get(sample.nodeId) ?? 0) + sample.size);
  }
  const sites: AllocationSite[] = [];
  let driverBytes = 0;
  // GC_RAW_DUMP=<n> prints the largest raw sampled nodes inside the driver,
  // with their verdicts, for diagnosing filter misses like decl-position sites.
  const rawLimit = Number(process.env.GC_RAW_DUMP ?? 0);
  const raw: string[] = [];
  // Level 0 is runAllocationFrames's own frame: its entry and loop back-edge interrupt
  // bookkeeping, never app allocations. Every frame under it counts. V8 files a sample at its
  // function's start position, not the allocating line, so a function's own allocations all sit
  // on its declaration line: no position inside a measured function may be dropped.
  function visit(node: SamplingNode, inside: boolean, driverLevel: number, stack: string[]) {
    const frame = node.callFrame;
    const isDriver = frame.functionName === "runAllocationFrames";
    inside ||= isDriver;
    const level = inside ? (isDriver ? 0 : driverLevel + 1) : -1;
    const next = [
      ...stack,
      `${frame.functionName || "(anonymous)"} ${frame.url}:${
        frame.lineNumber + 1
      }`,
    ];
    const bytes = sizes.get(node.id) ?? 0;
    sizes.delete(node.id);
    if (inside && bytes) {
      const machinery = level === 0;
      if (machinery) driverBytes += bytes;
      else sites.push({ bytes, stack: next, nodeId: node.id });
      if (rawLimit && raw.length < rawLimit)
        raw.push(
          `  ${bytes}B L${level}${machinery ? " machinery" : ""} ${
            frame.functionName || "(anonymous)"
          } ${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber} kids=${
            node.children.length
          }`
        );
    }
    for (const child of node.children) visit(child, inside, level, next);
  }
  visit(profile.head, false, -2, []);
  if (sizes.size)
    throw new Error("Allocation samples reference missing profile nodes");
  if (raw.length) {
    raw.sort((a, b) => (Number(b.match(/^  (\d+)/)![1]) || 0) - (Number(a.match(/^  (\d+)/)![1]) || 0));
    console.error(
      `[gc-raw-dump] driverBytes=${driverBytes} sitesBytes=${sites.reduce((s, x) => s + x.bytes, 0)}\n${raw.join("\n")}`
    );
  }
  sites.sort((a, b) => b.bytes - a.bytes);
  return {
    bytes: sites.reduce((sum, site) => sum + site.bytes, 0),
    frames,
    sites,
  };
}
