# Reusable draw records and attribute upload storage

LeanGraphics now reuses per-shape GraphicsData, FillStyle and LineStyle snapshots through GraphicsRows, capped at 1,024 retained rows per geometry. Excess shapes still draw normally. Clears reset the cursor, holes are removed before reusing a record, and existing perimeter scratch survives to the next build. Snapshot ownership, all fill/stroke fields, changed shape kinds and the retention cap are tested.

GraphicsAttributes owns reusable Float32/Uint32 views over one attribute upload buffer. It grows by doubling and preserves exact packed vertex/color/UV/texture-ID bytes. Draw calls and active indices delimit live geometry even when upload capacity is larger. This removes fresh ArrayBuffer backing stores and view objects on each repack. For 1,024 vertices, the old path created a 24 KiB backing store plus about 303/307 sampled wrapper bytes per call. Native backing-store bytes are distinct from sampled JavaScript heap bytes. Uploading the retained capacity can transfer more bytes than the exact active prefix; normal-play frame-time improvements were not measured.

Colocated literal-zero tests cover populated row reuse, dense attribute packing and varying warmed vertex counts. The existing 32-quad gate is tightened to 42,000 B/frame; the whole immediate renderer still allocates. New systems retain the literal expectZeroGC requirement.

```sh
npm run test:gc -- engine/systems/render/graphics-rows.gc.test.ts engine/systems/render/graphics-attributes.gc.test.ts engine/systems/render/lean-graphics.gc.test.ts
```

The saved before renderer is alongside this report. The integrated Infected regression control restores it in test transforms and rejects the tighter fire gates. Infected also now retains unchanged response shutters/faces using their original drawing functions; its actual 40-shop system gate falls from 780/1,111 KB/frame to 11.5/17.8 KB/frame. That is an unchanged-shutter workload, not a claim about all response rendering or an entire hour.

Validation: 658 functional tests pass (3 existing skips), all 9 GC tests pass in both V8 modes, strict type checking passes, and the full package build/entrypoint check passes. The new GraphicsRows and GraphicsAttributes modules have 100% line/function/statement/branch coverage. Six exact geometry tests cover existing behavior plus packed bytes and changing dense counts. Infected's actual GPU renderer matches original Pixi across 232 cases with zero differing channels.

The full suite caught a timeout in the 20,000-operation LRU model test. Every operation and surviving key is still checked; aggregating survivor presence into one assertion per state removes assertion-object overhead and fixes the timeout. Runtime LRU code is unchanged.

Full game-side results and evidence are in Infected's docs/validation/2026-11-13-gc-packing/. No soak replay was run, and no whole-hour allocation or pause reduction is asserted.
