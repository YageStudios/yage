# LeanGraphics allocation regression gate

The existing immediate renderer now avoids general earcut allocation for strictly convex, counterclockwise quads, writes textured UVs directly, and avoids temporary option merges for complete numeric fills and disabled strokes. Other polygon shapes and windings use Pixi. Numerically ambiguous signed areas also use Pixi: differential tests found cancellation at large world coordinates, now guarded.

The colocated engine/systems/render/lean-graphics.gc.test.ts exercises 32 animated, textured quads and includes actual geometry tessellation. It runs in both default and mid-tier V8 modes through the normal npm run test:gc command. The before implementation sampled 89,371.84 / 97,458.048 bytes/frame; the optimized version samples about 47,000 / 56,000. The 60,000-byte ceiling rejects the original code in both modes. This is an existing immediate-renderer pressure gate, not a zero-allocation claim; new systems still require expectZeroGC.

```sh
npm run test:gc -- engine/systems/render/lean-graphics.gc.test.ts

# Deliberate regression control: must fail in both modes
npm run test:gc -- --config test/lean-graphics-control.config.mjs engine/systems/render/lean-graphics.gc.test.ts
```

The archived before implementation lives alongside this report. The control transforms only the renderer module and never modifies runtime source. It covers the same real renderer test with the same fixture and warmup.

Validation: five exact differential tests cover colors, vertices, indices, UVs, atlas regions, matrices, winding, stroke/path boundaries, holes, concavity, degeneracy, large coordinates and caller-option ownership. LeanGraphics has 100% line/function coverage, 97.87% statement coverage and 88.70% branch coverage. Type checking passes. The full functional suite passes 655 tests (3 existing skips), and all 6 tests in the full GC suite pass in both V8 modes.

Infected's populated UnrestView and MilitaryView now use this backend and have colocated allocation ceilings that reject the original Graphics backend. Its actual GPU renderer matches Pixi across 168 cases with zero differing channels. Those game-specific measurements and concise raw evidence live in Infected's docs/validation/2026-11-13-lean-gc/. No whole-hour savings or elimination of GC pauses is inferred from these fixtures.
