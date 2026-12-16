/**
 * Rapier caches the performance object on its first step. Its profiling
 * timestamps box doubles even in deterministic builds. Give each WASM
 * module a clock that skips only its own engine steps.
 */
export function createStepClock(probe: () => void) {
  const scope = globalThis as { performance?: Performance };
  const real = scope.performance;
  const descriptor = Object.getOwnPropertyDescriptor(scope, "performance");
  const clock = { stepping: false, now: () => clock.stepping || !real ? 0 : real.now() };
  if (!real || descriptor?.configurable === false) return clock;
  Object.defineProperty(scope, "performance", { configurable: true, value: clock });
  try {
    probe();
  } finally {
    if (descriptor) Object.defineProperty(scope, "performance", descriptor);
    else delete scope.performance;
  }
  return clock;
}
