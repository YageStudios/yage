/** Control-rate scheduling that works the same for live and offline contexts.
 *
 * Live contexts use wall-clock timers. Offline contexts have no wall clock, so
 * tasks are queued against audio time and run by `renderOffline()` (or any
 * caller) through `flush()` while the render is suspended at checkpoints.
 */
type Context = AudioContext | OfflineAudioContext;
/**
 * A pending task. Tasks are pooled and reused (a fired or cleared one goes back on the free list),
 * each with its own `fire`, made once, for setTimeout: scheduling allocates no closure, task or
 * Map entry. `owner` lets a voice cancel all of its own at once (clearOwner) without keeping a set.
 */
type Task = { id: number; seq: number; at: number; fn: (() => void) | null; owner: object | null; live: ReturnType<typeof setTimeout> | undefined; fire: () => void };

export class Scheduler {
  readonly offline: boolean;
  private _ctx: Context;
  /** Every task made; the first `_count` slots are pending, in no order. */
  private _tasks: Task[] = [];
  private _count = 0;
  private _next = 1;
  private _seq = 0;

  constructor(ctx: Context) {
    this._ctx = ctx;
    this.offline = "startRendering" in ctx;
  }

  /** Run `fn` after `ms` milliseconds of audio (offline) or wall-clock (live) time. `owner` tags it for clearOwner. */
  set(fn: () => void, ms: number, owner: object | null = null): number {
    const id = this._next++;
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    const task = this._tasks[this._count] ?? this._make();
    this._count++;
    task.id = id; task.seq = this._seq++; task.fn = fn; task.owner = owner;
    task.at = this._ctx.currentTime + Math.max(0.001, delay / 1000);
    task.live = this.offline ? undefined : setTimeout(task.fire, delay);
    return id;
  }

  private _make(): Task {
    const task: Task = { id: 0, seq: 0, at: 0, fn: null, owner: null, live: undefined, fire: () => {
      const fn = task.fn;
      if (fn === null) return;
      task.live = undefined;
      this._release(task);
      fn();
    } };
    this._tasks.push(task);
    return task;
  }

  /** Takes a pending task off: its slot gets the last pending one, and it goes just past the end. */
  private _release(task: Task): void {
    const tasks = this._tasks;
    let i = 0;
    while (tasks[i] !== task) i++;
    const last = --this._count;
    tasks[i] = tasks[last];
    tasks[last] = task;
    if (task.live !== undefined) clearTimeout(task.live);
    task.live = undefined; task.fn = null; task.owner = null;
  }

  clear(id: number): void {
    const tasks = this._tasks;
    for (let i = 0; i < this._count; i++) if (tasks[i].id === id) { this._release(tasks[i]); return; }
  }

  /** Clears every pending task set with this owner. */
  clearOwner(owner: object): void {
    const tasks = this._tasks;
    for (let i = this._count - 1; i >= 0; i--) if (tasks[i].owner === owner) this._release(tasks[i]);
  }

  /** Offline only: run every task due by the context's current time, in order (by time, then by when set). */
  flush(limit = 100_000): number {
    let ran = 0;
    const tasks = this._tasks;
    for (;;) {
      const now = this._ctx.currentTime + 1e-9;
      let best: Task | undefined;
      for (let i = 0; i < this._count; i++) {
        const task = tasks[i];
        if (task.at <= now && (!best || task.at < best.at || (task.at === best.at && task.seq < best.seq))) best = task;
      }
      if (!best) return ran;
      const fn = best.fn!;
      this._release(best);
      fn();
      if (++ran > limit) throw new Error("bleep-bloop: runaway scheduler (task keeps rescheduling itself immediately)");
    }
  }

  /** Earliest pending task time, or Infinity. */
  get nextAt(): number {
    let at = Infinity;
    for (let i = 0; i < this._count; i++) at = Math.min(at, this._tasks[i].at);
    return at;
  }

  get pending(): number { return this._count; }

  clearAll(): void { while (this._count) this._release(this._tasks[this._count - 1]); }
}
