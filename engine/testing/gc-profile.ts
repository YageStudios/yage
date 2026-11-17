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
  entryMachineryBytes?: number;
};

/**
 * Samples filed at a function's declaration line are V8 interrupt/budget
 * bookkeeping, not app allocations: the entry stack check fires while the frame
 * is on top, and the sampler files the event against the function's start
 * position. With the transformed source available the rule is exact: a line
 * ending in `{` holds only the signature (body statements start on later
 * lines), so any sample on it up to the brace is machinery. Without it (script
 * source unavailable) fall back to a conservative column bound covering the
 * declaration shapes' start positions (arrow paren, `function` keyword, method
 * name); one-liner bodies sit deeper on their line and keep their samples.
 */
function isEntryMachinery(
  frame: SamplingNode["callFrame"],
  firstLine: Map<string, number>,
  sources?: Map<string, string[]>
): boolean {
  const name = frame.functionName;
  if (!name || frame.lineNumber < 0) return false;
  const key = `${name}\n${frame.url}`;
  if (firstLine.get(key) !== frame.lineNumber) return false;
  const lines = sources?.get(frame.url);
  if (!lines) return frame.columnNumber <= name.length + 12;
  const text = (lines[frame.lineNumber] ?? "").trimEnd();
  if (text.endsWith("{")) return frame.columnNumber <= text.lastIndexOf("{");
  return frame.columnNumber <= name.length + 12;
}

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
  // GC_RAW_DUMP=<n> prints the largest raw sampled nodes inside the driver,
  // with their verdicts, for diagnosing filter misses like decl-position sites.
  const rawLimit = Number(process.env.GC_RAW_DUMP ?? 0);
  const raw: string[] = [];
  // driverLevel 0 is runAllocationFrames's own frame: its entry and loop
  // back-edge interrupt bookkeeping, never app allocations. The step arrow's
  // frame (level 1) is NOT excluded — allocations written inside the step body
  // are exactly what the measurements must catch.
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
      const machinery = level === 0 || isEntryMachinery(frame, firstLine, sources);
      if (machinery) entryMachineryBytes += bytes;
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
      `[gc-raw-dump] entryMachineryBytes=${entryMachineryBytes} sitesBytes=${sites.reduce((s, x) => s + x.bytes, 0)}\n${raw.join("\n")}`
    );
  }
  sites.sort((a, b) => b.bytes - a.bytes);
  return {
    bytes: sites.reduce((sum, site) => sum + site.bytes, 0),
    frames,
    sites,
    entryMachineryBytes,
  };
}
