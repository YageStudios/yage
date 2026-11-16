# Zero-GC system tests

New systems must allocate zero bytes during steady execution, including drawing and worker steps. Keep `MySystem.gc.test.ts` beside `MySystem.ts`. Yage packages the Node-only assertion as `yage/testing/gc` and the runner as `yage-test-gc`.

In Yage:

```sh
npm run test:gc
npm run test:gc -- engine/systems/render/runner-add.gc.test.ts
```

In a consuming game with Vitest 4 installed as a development dependency:

```json
{ "scripts": { "test:gc": "yage-test-gc" } }
```

Then run `npm run test:gc -- src/systems/MySystem.gc.test.ts`. The runner uses the project's Vite configuration for transforms and aliases. It discovers `*.gc.test.ts` in any source folder, runs one Node fork at a time, and runs every selected test in both default V8 and `--max-opt=2` modes. Missing tests and failed assertions return a nonzero exit code. Yage's `npm run check` includes this gate.

## Writing a test

```ts
import { expect, it } from "vitest";
import { expectZeroGC } from "yage/testing/gc";
import { createMovementFixture } from "./movement-fixture";

it("moves active entities without allocating", async () => {
  const { system, model, entity, positions } = createMovementFixture();
  await expectZeroGC(function movementFrame(frame) {
    model.frame = frame;
    system.run(model, entity);
  }, { label: "MovementSystem" });
  expect(positions[0]).toBeGreaterThan(0);
});
```

Build the real fixture, register entities and reserve bounded buffers before measuring. Put the actual system call and its synchronous hot callees inside the callback. Exercise populated states, fractional coordinates, changing inputs, scheduled active frames and each relevant branch; an empty query proves only the empty case. Keep assertions outside the measured callback. Assert the resulting state or drawing digest so an accidentally skipped system cannot pass.

The callback receives consecutive integer frame indices across warmup and measurement. Defaults are 5,000 warmup frames and 10,000 measured frames; `warmup` and `frames` can select positive counts appropriate to the fixture. Warmup yields between batches so concurrent compilation can install. Async callbacks and overlapping measurements fail because they cannot be attributed to a synchronous frame.

If your game registers systems with `import.meta.glob`, exclude `*.test.ts` and `*.spec.ts` from that glob. Yage’s system registry already does this, so colocated tests stay out of runtime registration and package builds.

The runner disables shared test setup and coverage instrumentation: the ordinary suite's mocked Pixi classes would hide real allocations, and coverage instrumentation changes execution. Import fixture-specific setup in the test itself. Use real implementations for the path being measured. See the complete, colocated [runner-add test](../engine/systems/render/runner-add.gc.test.ts).

## What the assertion establishes

`expectZeroGC` fails on **any nonzero sampled allocation**, with no allowance, subtraction, rounding or retry. Failure messages show bytes, bytes/frame and the ten largest allocating stacks. `measureAllocations` returns the same report without asserting; its `sites` contain every measured stack for diagnosis. Inspector sampling includes objects collected by minor or major GC, so stable retained heap alone cannot make allocating code pass. Sample ordinals exclude warmup and the named synchronous driver excludes inspector protocol traffic.

Sampling interval is fixed at 256 bytes. A zero sample is evidence for the exercised workload in these Node/V8 modes, not a mathematical proof that no byte can ever allocate. Pair this gate with behavior tests, positive allocation controls (included in Yage's rig tests), representative workloads, and whole-page/worker Chromium profiles for browser systems. This runner does not measure GPU memory or allocations in other workers; put a worker's synchronous simulation path in its own fixture and validate the actual worker/browser runtime separately.

Run behavior coverage separately from GC sampling. GC test files are excluded from the engine library and declarations, and from Yage's ordinary Vitest run; `npm run test:gc` is their dedicated runner. Import the assertion from `yage/testing/gc`, rather than the browser-facing `yage/testing` entry.

Keep invariant fixture work outside the measured callback. For example, compute a fixed mode such as
`const shutterMode = SHUTTER | SHOP | TEXT` during setup, then pass that local value each frame.
Repeated reads through the source runner's live module exports can otherwise appear in the sampled
callback. Do not filter those samples out or raise the allowance: remove unnecessary fixture work,
and continue measuring the real populated system. If production itself performs the work, its
system gate must still include it. Keep varying positions, counts and behavior inputs when those
belong to the tested hot path.

### Retain identical immediate redraws

`LeanGraphics.beginRedraw()` / `endRedraw()` bracket a **complete** redraw. They compare
shape coordinates, fill/stroke styles, texture frames and matrices by value. Identical
commands keep Pixi's tessellated mesh, UVs, colours and indices. Changed commands rebuild
through the ordinary Pixi path. Finish the bracket before rendering or querying bounds.
An ordinary `clear()` still clears immediately.

```ts
layer.beginRedraw();
drawAllCurrentShapes(layer);
layer.endRedraw();
```

This is useful for an existing immediate drawing layer whose static outlines accompany
animated effects. It still executes the drawing calls; it does not make temporary caller
objects free. Measure the **populated system**, including tessellation, with its colocated
GC test. The comparator itself has a literal-zero gate in
`engine/systems/render/graphics-redraw.gc.test.ts`, covering mixed circles, ellipses,
rectangles, rounded rectangles and polygons.

Comparison storage is bounded to 1,024 commands and 256 polygon coordinates per command.
Larger or holed drawings rebuild conservatively. Differential tests cover style and
matrix mutation, command removal, ordinary clears, holes, overflow and returning from
empty to populated drawing.
