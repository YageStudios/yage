#!/usr/bin/env node
// A real Node process and a single fork keep inspector sampling isolated from other tests.
import { parseCLI, startVitest } from "vitest/node";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`Usage: yage-test-gc [test-path] [Vitest options]

Run colocated *.gc.test.ts files in default and mid-tier V8 modes.
Each frame must have zero sampled allocations. Tests run serially in real Node forks.

Example: yage-test-gc src/systems/MovementSystem.gc.test.ts
API: import { expectZeroGC } from "yage/testing/gc"
Guide: docs/zero-gc-testing.md in the Yage package`);
  process.exit(0);
}

const { filter, options } = parseCLI([
  "vitest",
  "run",
  ...process.argv.slice(2),
]);
// Tier-up thresholds are lowered (defaults: maglev 400, turbofan 3000, IC quiet period 500) so
// the settle's re-warm finishes every tier-up before the measured window; --no-flush-bytecode
// keeps a collected function from being recompiled inside the window; synchronous recompilation
// --no-flush-bytecode and --no-lazy-feedback-allocation keep feedback and
// bytecode alive so warmup feedback-state never churns mid-window;
// --no-concurrent-recompilation keeps tier-up installs synchronous so they land
// in warmup frames, never racy in the window; --expose-gc lets full collections
// empty the nursery before measurement.
// --no-flush-bytecode keeps collected functions from being recompiled inside the measured window;
// synchronous recompilation makes tier-up installs land in warmup frames, never racy in the
// window; --expose-gc lets the settle's full collections empty the nursery and promote survivors
// before the baseline; constant sample intervals make the sampled bytes the same on every run.
const sharedFlags = [
  "--sampling-heap-profiler-suppress-randomness",
  "--no-flush-bytecode",
  "--no-lazy-feedback-allocation",
  "--no-concurrent-recompilation",
  "--expose-gc",
];
const traceFlags = process.env.GC_TRACE ? process.env.GC_TRACE.split(" ") : [];
for (const [mode, execArgv] of [
  ["default", sharedFlags],
  ["mid-tier", [...sharedFlags, "--max-opt=2"]],
].map(([m, f]) => [m, [...f, ...traceFlags]])) {
  console.log(
    `GC runtime: ${process.version}, V8 ${process.versions.v8}, ${mode}`
  );
  const ctx = await startVitest("test", filter, {
    ...options,
    run: true,
    watch: false,
    environment: "node",
    pool: "forks",
    maxWorkers: 1,
    maxConcurrency: 1,
    execArgv,
    coverage: { enabled: false },
    fileParallelism: false,
    isolate: true,
    // Only what the project asks for (--setupFiles): its ordinary test setup may allocate or build worlds.
    setupFiles: options.setupFiles ? [options.setupFiles].flat() : [],
    include: ["**/*.gc.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.git/**",
      "**/.claude/**",
      "**/tmp/**",
      "**/docs/**",
    ],
    passWithNoTests: false,
    testTimeout: 120000,
  });
  try {
    if (
      ctx.state.getFiles().some((file) => file.result?.state === "fail") ||
      ctx.state.getUnhandledErrors().length
    )
      process.exitCode = 1;
  } finally {
    await ctx.close();
  }
}
