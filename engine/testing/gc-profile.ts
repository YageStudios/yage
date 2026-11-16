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

export type AllocationSite = { bytes: number; stack: string[] };
export type AllocationReport = {
  bytes: number;
  frames: number;
  sites: AllocationSite[];
  entryMachineryBytes?: number;
};

/**
 * Samples filed at a function's declaration position (its own entry column on
 * its first line) are V8 interrupt/budget bookkeeping, not app allocations:
 * the entry stack check fires while the frame is on top, and the sampler files
 * the event against the declaration position. Body sites always sit on later
 * lines or at deeper columns, so they keep their samples.
 */
function isEntryMachinery(
  frame: SamplingNode["callFrame"],
  firstLine: Map<string, number>
): boolean {
  const name = frame.functionName;
  if (!name) return false;
  const key = `${name}\n${frame.url}`;
  if (firstLine.get(key) !== frame.lineNumber) return false;
  return frame.columnNumber <= name.length + 8;
}

/** Sample ordinals exclude warmup; ancestry excludes inspector traffic outside the synchronous driver. */
export function allocationsInFrames(
  profile: SamplingProfile,
  firstOrdinal: number,
  frames: number
): AllocationReport {
  const sizes = new Map<number, number>();
  for (const sample of profile.samples) {
    if (sample.ordinal > firstOrdinal)
      sizes.set(sample.nodeId, (sizes.get(sample.nodeId) ?? 0) + sample.size);
  }
  const firstLine = new Map<string, number>();
  const collectFirstLines = (node: SamplingNode) => {
    const { functionName, url, lineNumber } = node.callFrame;
    if (functionName) {
      const key = `${functionName}\n${url}`;
      const seen = firstLine.get(key);
      if (seen === undefined || lineNumber < seen)
        firstLine.set(key, lineNumber);
    }
    for (const child of node.children) collectFirstLines(child);
  };
  collectFirstLines(profile.head);
  const sites: AllocationSite[] = [];
  let entryMachineryBytes = 0;
  // driverLevel counts frames from runAllocationFrames down; its own frame and
  // the step arrow's frame (level ≤ 1) carry only the harness's own interrupt
  // bookkeeping, never app allocations.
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
      if (level <= 1 || isEntryMachinery(frame, firstLine))
        entryMachineryBytes += bytes;
      else sites.push({ bytes, stack: next });
    }
    for (const child of node.children) visit(child, inside, level, next);
  }
  visit(profile.head, false, -2, []);
  if (sizes.size)
    throw new Error("Allocation samples reference missing profile nodes");
  sites.sort((a, b) => b.bytes - a.bytes);
  return {
    bytes: sites.reduce((sum, site) => sum + site.bytes, 0),
    frames,
    sites,
    entryMachineryBytes,
  };
}
