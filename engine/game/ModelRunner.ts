import type { GameModel } from "./GameModel";
import { FIXED_TIMESTEP_MS } from "./Timing";

/** One accumulator per model, independent of the presentation clock.
 * Freeze or switch models without advancing either on a menu frame. */
export class ModelRunner {
  private remainder = 0;
  constructor(readonly model: GameModel, readonly stepMs = FIXED_TIMESTEP_MS, readonly maxMs = 250) {
    if (!Number.isFinite(stepMs) || stepMs <= 0 || !Number.isFinite(maxMs) || maxMs <= 0)
      throw new RangeError("Invalid fixed step or catch-up budget");
  }
  reset() {
    this.remainder = 0;
  }
  advance(elapsedMs: number, stop?: () => boolean) {
    if (this.model.destroyed || this.model.paused || !Number.isFinite(elapsedMs)) return 0;
    this.remainder += Math.min(this.maxMs, Math.max(0, elapsedMs));
    let count = 0;
    while (this.remainder + 1e-8 >= this.stepMs) {
      if (this.model.destroyed || this.model.paused || stop?.()) {
        this.reset();
        break;
      }
      this.remainder -= this.stepMs;
      this.model.step(this.stepMs);
      count++;
    }
    return count;
  }
}
