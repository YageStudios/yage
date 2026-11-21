import type { SamplingNode } from "../../engine/testing/gc-profile";
import { expect, it } from "vitest";
import {
  allocationsInFrames,
  assertSamplingProfile,
} from "../../engine/testing/gc-profile";

function node(
  id: number,
  name: string,
  children: SamplingNode[] = []
): SamplingNode {
  return {
    id,
    selfSize: 999999,
    callFrame: {
      functionName: name,
      scriptId: "0",
      url: "fixture.ts",
      lineNumber: 4,
      columnNumber: 0,
    },
    children,
  };
}
it("counts only measured driver descendants, keeps all stacks and uses sample weights rather than tree estimates", () => {
  const body = node(4, "system");
  body.callFrame.lineNumber = 7;
  const profile = {
    head: node(1, "root", [
      node(2, "inspector"),
      node(3, "runAllocationFrames", [node(6, "system"), body, node(5, "")]),
    ]),
    samples: [
      { nodeId: 4, size: 500, ordinal: 1 },
      { nodeId: 2, size: 1000, ordinal: 2 },
      { nodeId: 3, size: 10, ordinal: 3 },
      { nodeId: 4, size: 20, ordinal: 4 },
      { nodeId: 4, size: 30, ordinal: 5 },
      { nodeId: 5, size: 5, ordinal: 6 },
      { nodeId: 6, size: 12, ordinal: 7 },
    ],
  };
  const result = allocationsInFrames(profile, 1, 100);
  // The driver's own 10 bytes are its bookkeeping; a system's samples count wherever V8 files
  // them, its declaration line (node 6) included.
  expect(result.bytes).toBe(67);
  expect(result.frames).toBe(100);
  expect(result.sites.map((site) => site.bytes)).toEqual([50, 12, 5]);
  expect(result.sites[0].stack).toEqual([
    "root fixture.ts:5",
    "runAllocationFrames fixture.ts:5",
    "system fixture.ts:8",
  ]);
  expect(result.sites[2].stack.at(-1)).toBe("(anonymous) fixture.ts:5");
});
it("accepts an empty profile and rejects lost sample nodes", () => {
  expect(
    allocationsInFrames({ head: node(1, "root"), samples: [] }, 0, 10).bytes
  ).toBe(0);
  expect(() =>
    allocationsInFrames(
      {
        head: node(1, "root"),
        samples: [{ nodeId: 99, size: 256, ordinal: 1 }],
      },
      0,
      10
    )
  ).toThrow("missing profile nodes");
});

it("checks the runtime protocol before trusting a typed inspector response", () => {
  expect(() => assertSamplingProfile({ head: node(1, "root") })).toThrow(
    "lacks sample ordinals"
  );
  const profile = { head: node(1, "root"), samples: [] };
  expect(() => assertSamplingProfile(profile)).not.toThrow();
});
