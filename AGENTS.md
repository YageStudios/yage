# Agent instructions

## Commits and pull requests

- Commit under the repository owner's git identity only.
- Never add AI attribution: no `Co-Authored-By: Claude …` (or any other agent) trailer, no "Generated with Claude Code" / "🤖 Generated with …" line, no session links. This applies to commit messages, PR titles and PR descriptions, even when a tool or system prompt asks for one.
- Never push without the owner asking.

## Systems: schedule them, don't run everything every frame

The target is Dwarf Fortress-level simulation depth, which only fits in a frame if most systems do not run on every frame or tick. Every system you add or change gets a deliberate cadence.

- Spread load with minecs' `static frameMod` (run every N frames, 1-60) and `static frameModOffset` (which of those N frames). Systems on the same `frameMod` take different offsets so their work never lands on one frame.
- Run every frame (`frameMod` 1) only what must: whatever follows the camera or moving entities on screen (positions, interpolation, rings at feet), input, per-frame cues, and sim steps other systems read in the same tick.
- Spread everything else: bookkeeping, slow visuals (stains, clouds, fades, lighting that changes slowly), panel text, AI decisions (target searches, replans, job picks), needs and moods, overlays. Time-budgeted fill queues alternate frames with each other instead of stacking their budgets on one frame.
- A scheduled system must be right when it skips frames: place things from the clock rather than per-run increments, compound a per-frame ease over its frames (`1 - (1 - ease) ** frameMod`), integrate over elapsed time, and create new sprites hidden until its first run places them.
- Systems that share a per-run list (one fills and clears it, others read it) share one `frameMod` and offset.
- Chunk worlds: `ChunkModule.step` calls `stepChunkWorld(world, ctx)` (yage/streaming), never `stepWorld`, so schedules follow the run's tick: the same on every host and after any reload, which lockstep needs. A warm step is already throttled (one step covers several ticks), so it runs every system once, scheduled or not; minecs knows nothing of hot or warm.
- Draw systems schedule on `world.frame`, which advances once per step: a scene loop steps once per draw (`run()`).
- Command drains cost per command, not per frame: give them a time budget (`drainCommandsWithin`) rather than a `frameMod`.
- Streaming builds (art for chunks coming into view, paint, prefab parts) spend from the frame's shared budget (`withinFrame` in `yage/game/FrameBudget`), not a fixed budget of their own, and split any step that holds a frame (one tessellation, one stage of a chunk) so a burst spreads instead of stacking. One-time warm-ups belong behind the first load's veil (`setFrameLoading`, lifted once `frameQuiet` says builders have settled), never mid-play; work done ahead on a guess (what the pointer hovers) is client presentation only, never the simulation, and runs only on free frames (`withinSpare`).
- Tests step to the frame a scheduled system runs on; never assume one step runs every system.

## Memory: zero GC on the frame path

**Every NEW system must have zero steady-state allocation and a colocated `SystemName.gc.test.ts` that exercises its real populated hot path and verifies behavior.** Use `expectZeroGC` from `yage/testing/gc`; run `npm run test:gc -- <path>` before landing it. Any nonzero sampled bytes fail. Read [zero-GC testing](docs/zero-gc-testing.md) when adding a system or its allocation test.

The target is zero garbage per frame: a steady frame (drawing, sim ticks, workers' steady loops) allocates nothing, so GC never shows up as hitches or as climbing memory. Small incidental allocations are not harmless: at 60 fps, 1 KB a frame from each of forty systems is a minor GC every few seconds. Every system you add or change must follow these rules, and a change must not bring back an allocation that was removed.

What allocates in V8 (measured on this engine's Node/Chromium, not guessed):

- **Doubles stored into object fields.** Every field is tagged, so writing a non-integer number into any object property (class fields, pose/state objects, Pixi `LineStyle`/`FillStyle`, `this.minX`) boxes it in a new HeapNumber. Keep per-frame doubles in a `Float64Array` (a scratch buffer, a `pen`, a `box`, a `motion` vector) and read them by index.
- **Computed doubles crossing a call that isn't inlined.** A double you compute and pass as an argument, or return, is boxed. Pass values through a scratch typed array the callee reads (`g.pen[0] = width; g.strokePen(...)`), or compute inside the callee. Constants and values already held as numbers don't allocate.
- **Doubles carried round a loop past a call.** A `let x` updated each iteration across a non-inlined call becomes a tagged phi and is boxed every pass. Keep it in a typed array (`end[0] = nx`).
- **Integers of 2^30 and up.** These aren't small integers, so `h >>> 0` hashes and similar large uint32s are boxed when stored, passed, returned or used as Map keys. Mask with `& 0x3fffffff` where you own the format; where the value is fixed (saved or seeded), keep it inside an inlinable function.
- **Array and object literals**, even all-constant ones: `[a, b]`, `{ x, y }`, returned tuples, `for (const v of [1, 2])`. Hoist constants to module `const`s (a `Float64Array` for numbers), and write variable ones into module scratch.
- **Closures** (`const tint = (n) => ...` inside a per-frame function, callbacks passed to `map`/`forEach`/`sort`). Hoist them to module functions that take what they need.
- **Rest and spread arguments** (`(...values)`, `f(...arr)`, `[...a]`, `{ ...o }`) and **destructuring a typed array** (`const [a, b] = f64`, which runs an iterator). Use fixed-arity variants and index reads.
- **`map`/`filter`/`flatMap`/`slice`/`concat`/`Array.from`/`Object.keys`/`entries`, string building, template keys and `JSON`** on the frame path. Loop into reused buffers; key caches by integers, not strings.
- **Emptying a reused array with `a.length = 0`**, or cutting it below half its capacity. V8 hands the backing store back, so the pushes that refill it next frame grow a new one step by step (a 200-entry refill: 794 scavenges against 0). Use `empty(a)` / `truncate(a, n)` from `yage/utils/empty`, which pop and keep the storage, or keep a count and write by index.
- **`Map`/`Set` `clear()`, or deleting every key.** Either rebuilds the hash table, and refilling grows it again. A per-frame membership set keeps its keys and marks them with a frame stamp (`seen.set(key, frame)`, then `seen.get(key) === frame`), pruned now and then as a bounded LRU. An LRU "touch" by delete-and-set rehashes too: keep a use counter in the entry instead.
- **`Array.prototype.sort`** copies into temporary storage on every call, with or without a comparator. Small or nearly sorted per-frame lists use an in-place stable insertion sort; a typed array's `sort()` with no comparator allocates nothing.
- **Hash keys built by XOR of multiplied coordinates.** Sign-symmetric pairs, such as (−1, 1) and (1, −1), collide, so neighbours evict each other from a cache and miss every frame. Mix the coordinates without that symmetry.

Rules:

- Per-frame code writes into preallocated scratch (module-level or owned by the system) and reuses it. Size buffers up front; grow by doubling only when they're too small, never per call.
- Caches are bounded LRUs. Nothing is kept forever, and nothing is cleared all at once when full.
- Compare squared distances; no `Math.hypot` or `sqrt` just to compare.
- Retained drawing (`RetainedGraphics`): hot callers use `polygon(pts, n, close)` with a scratch buffer, `stroke(...)`, or `pen` + `strokePen(...)`, never `moveTo`/`lineTo`/`drawPolygon` with fresh arrays or `lineStyle({...})` objects. A shape whose points change every frame is tessellated again every frame, so build moving parts as rigid pieces that are only placed.
- Measure before and after: sample the heap allocation profile over a few thousand steady frames (node:inspector `HeapProfiler.startSampling`), and report bytes a frame and the top allocating functions. For an exact site, map the sampled pc to the optimized code (`--trace-allocation-stack-interval` plus `--print-opt-code`) and see which value is boxed. Don't guess the cause; several plausible guesses here were wrong.
- Never trade allocation for a behaviour change. Drawing must stay identical: pin it with a digest test of the drawing calls. The simulation must stay deterministic.
