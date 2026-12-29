/** UI Final reactive graph. No proxies, expression evaluation, frame polling, or DOM dependencies. */
export type Dispose = () => void;
export type Equality<T> = (previous: T, next: T) => boolean;
const READABLE = Symbol("ui-final.readable");

export interface Readable<T> {
  readonly [READABLE]: true;
  get(): T;
  peek(): T;
}
export type Value<T> = T | Readable<T> | (() => T);
export function isReadable<T = unknown>(value: unknown): value is Readable<T> {
  return !!value && typeof value === "object" && READABLE in value;
}
export function read<T>(value: Value<T>): T {
  return isReadable<T>(value) ? value.get() : typeof value === "function" ? (value as () => T)() : value;
}

let owner: Scope | undefined;
let observer: Observer | undefined;
let batchDepth = 0;
const deferredSchedulers = new Set<Scheduler>();
/**
 * Snapshots taken while iterating something that may change under the iteration (a scope's
 * cleanups, a dependency's subscribers): pushed above `base`, walked, truncated back to `base`.
 * Nested walks stack above; nothing is allocated once it has grown.
 */
const SNAPSHOT: unknown[] = [];
let snapshotTop = 0;
function pushSnapshot(item: unknown): void { SNAPSHOT[snapshotTop++] = item; }
function popSnapshot(base: number): void {
  for (let i = base; i < snapshotTop; i++) SNAPSHOT[i] = undefined;
  snapshotTop = base;
}

/** Explicit lifetime. Disposal is idempotent and runs all cleanups, even when one throws. */
export class Scope {
  private cleanups = new Set<Dispose>();
  private unlink?: Dispose;
  disposed = false;
  constructor(parent: Scope | null = owner ?? null) {
    if (parent) this.unlink = parent.add(() => this.dispose());
  }
  add(cleanup: Dispose): Dispose {
    if (this.disposed) throw new Error("UIF_SCOPE_DISPOSED: resource created after disposal");
    this.cleanups.add(cleanup);
    return () => this.cleanups.delete(cleanup);
  }
  run<T>(fn: () => T): T {
    if (this.disposed) throw new Error("UIF_SCOPE_DISPOSED");
    const previous = owner;
    owner = this;
    try { return fn(); } finally { owner = previous; }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unlink?.();
    if (!this.cleanups.size) return;
    let errors: unknown[] | undefined;
    const base = snapshotTop;
    this.cleanups.forEach(pushSnapshot);
    try {
      for (let i = snapshotTop - 1; i >= base; i--) {
        try { (SNAPSHOT[i] as Dispose)(); } catch (error) { (errors ??= []).push(error); }
      }
    } finally { popSnapshot(base); }
    if (this.cleanups.size) this.cleanups.clear();
    if (errors) throw new AggregateError(errors, "UIF_CLEANUP: one or more cleanups failed");
  }
  /** A disposed scope with no parent made live again, empty (an effect's per-run scope, reused). */
  reopen(): void {
    if (this.unlink) throw new Error("UIF_SCOPE_REOPEN: only a root scope can be reopened");
    this.disposed = false;
  }
  get resources(): number { return this.cleanups.size; }
}
export function onCleanup(cleanup: Dispose): void {
  if (!owner) throw new Error("UIF_NO_SCOPE: onCleanup requires Scope.run or an effect");
  owner.add(cleanup);
}
export function untrack<T>(fn: () => T): T {
  const previous = observer;
  observer = undefined;
  try { return fn(); } finally { observer = previous; }
}
export function batch<T>(fn: () => T): T {
  batchDepth++;
  try { return fn(); } finally {
    if (--batchDepth === 0) {
      for (const scheduler of deferredSchedulers) scheduler.request();
      deferredSchedulers.clear();
    }
  }
}

interface Dependency {
  subscribers: Set<Observer>;
  version(): number;
}
/**
 * Something that reads dependencies: each one read and the version it read, in first-read order (a
 * second read of one updates its version in place). Parallel arrays kept from run to run, so
 * re-tracking allocates nothing once they have grown.
 */
abstract class Observer {
  private deps: (Dependency | undefined)[] = [];
  private versions: number[] = [];
  private depCount = 0;
  abstract invalidate(): void;
  depend(dependency: Dependency, version: number): void {
    const deps = this.deps, n = this.depCount;
    for (let i = n - 1; i >= 0; i--) if (deps[i] === dependency) { this.versions[i] = version; return; }
    deps[n] = dependency;
    this.versions[n] = version;
    this.depCount = n + 1;
    dependency.subscribers.add(this);
  }
  detach(): void {
    const deps = this.deps;
    for (let i = 0; i < this.depCount; i++) { deps[i]!.subscribers.delete(this); deps[i] = undefined; }
    this.depCount = 0;
  }
  changed(): boolean {
    const deps = this.deps, versions = this.versions;
    for (let i = 0; i < this.depCount; i++) if (deps[i]!.version() !== versions[i]) return true;
    return false;
  }
}
function notify(dependency: Dependency): void {
  // Subscription mutation is permitted during invalidation; iterate a stable copy.
  if (!dependency.subscribers.size) return;
  const base = snapshotTop;
  dependency.subscribers.forEach(pushSnapshot);
  try {
    for (let i = base; i < snapshotTop; i++) (SNAPSHOT[i] as Observer).invalidate();
  } finally { popSnapshot(base); }
}

export class Signal<T> implements Readable<T>, Dependency {
  readonly [READABLE] = true as const;
  readonly subscribers = new Set<Observer>();
  private revision = 0;
  constructor(private value: T, private equals: Equality<T> = Object.is) {}
  get(): T { observer?.depend(this, this.revision); return this.value; }
  peek(): T { return this.value; }
  version(): number { return this.revision; }
  set(value: T): boolean {
    if (observer instanceof Computed) throw new Error("UIF_COMPUTED_WRITE: computed functions must be pure");
    if (this.equals(this.value, value)) return false;
    this.value = value;
    this.revision++;
    notify(this);
    return true;
  }
  update(update: (value: T) => T): boolean { return this.set(update(this.value)); }
}
export function signal<T>(value: T, equals?: Equality<T>): Signal<T> { return new Signal(value, equals); }

export class Computed<T> extends Observer implements Readable<T>, Dependency {
  readonly [READABLE] = true as const;
  readonly subscribers = new Set<Observer>();
  private value!: T;
  private revision = 0;
  private dirty = true;
  private initialized = false;
  private evaluating = false;
  private failed = false;
  private failure: unknown;
  private disposed = false;
  private unlink?: Dispose;
  constructor(private evaluate: () => T, private equals: Equality<T> = Object.is, scope = owner) {
    super();
    if (scope) this.unlink = scope.add(() => this.dispose());
  }
  invalidate(): void {
    if (this.dirty || this.disposed) return;
    this.dirty = true;
    notify(this);
  }
  version(): number { this.refresh(); return this.revision; }
  private refresh(): void {
    if (this.disposed) throw new Error("UIF_COMPUTED_DISPOSED");
    if (this.evaluating) throw new Error("UIF_REACTIVE_CYCLE: recursive computed");
    if (!this.dirty) { if (this.failed) throw this.failure; return; }
    this.evaluating = true;
    try {
      if (this.initialized && !this.changed()) { this.dirty = false; return; }
      this.detach();
      const previous = observer;
      observer = this;
      let next: T;
      try { next = this.evaluate(); } finally { observer = previous; }
      if (!this.initialized || !this.equals(this.value, next)) { this.value = next; this.revision++; }
      this.initialized = true;
      this.failed = false;
      this.failure = undefined;
      this.dirty = false;
    } catch (error) {
      // Cache the failure, but permit the next dependency mutation to schedule a retry.
      this.failed = true; this.failure = error; this.initialized = false; this.dirty = false; this.revision++;
      throw error;
    } finally { this.evaluating = false; }
  }
  get(): T {
    try { this.refresh(); } finally { observer?.depend(this, this.revision); }
    return this.value;
  }
  peek(): T { return untrack(() => this.get()); }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unlink?.();
    this.detach();
    this.subscribers.clear();
  }
}
export function computed<T>(fn: () => T, equals?: Equality<T>, scope?: Scope): Computed<T> {
  return new Computed(fn, equals, scope);
}

export interface SchedulerOptions {
  mode?: "microtask" | "manual";
  maxRuns?: number;
  onError?: (error: unknown, name: string) => void;
}
export interface ReactiveStats { flushes: number; executed: number; skipped: number; errors: number; }
/**
 * An effect queue: effects in the order they were (last) queued, each once. Entries are kept in an
 * array with the stamp they were queued under; an entry whose effect was removed or queued again
 * since is stale and skipped. A Set's iterator per pop and its rehashing were garbage every flush.
 */
class EffectQueue {
  private items: (ReactiveEffect | undefined)[] = [];
  private stamps: number[] = [];
  private head = 0;
  private tail = 0;
  size = 0;
  add(effect: ReactiveEffect): void {
    if (effect.queued === this) return;
    effect.queued = this;
    const stamp = (effect.queueStamp = ++queueStamps);
    this.items[this.tail] = effect;
    this.stamps[this.tail++] = stamp;
    this.size++;
  }
  delete(effect: ReactiveEffect): void {
    if (effect.queued !== this) return;
    effect.queued = null;
    this.size--;
    if (!this.size) this.reset();
  }
  /** The first live entry, taken off; undefined when empty. */
  shift(): ReactiveEffect | undefined {
    while (this.head < this.tail) {
      const at = this.head++, effect = this.items[at]!, stamp = this.stamps[at];
      this.items[at] = undefined;
      if (effect.queued !== this || effect.queueStamp !== stamp) continue;
      effect.queued = null;
      if (!--this.size) this.reset();
      return effect;
    }
    return undefined;
  }
  clear(): void {
    for (let i = this.head; i < this.tail; i++) {
      const effect = this.items[i]!;
      if (effect.queued === this && effect.queueStamp === this.stamps[i]) effect.queued = null;
      this.items[i] = undefined;
    }
    this.size = 0;
    this.reset();
  }
  private reset(): void {
    for (let i = this.head; i < this.tail; i++) this.items[i] = undefined;
    this.head = this.tail = 0;
  }
}
let queueStamps = 0;

export class Scheduler {
  readonly stats: ReactiveStats = { flushes: 0, executed: 0, skipped: 0, errors: 0 };
  private queues = [new EffectQueue(), new EffectQueue(), new EffectQueue()];
  private requested = false;
  private flushing = false;
  private flushListeners = new Set<() => void>();
  /** flush's errors while listeners run (callListener's), made only when one fails. */
  private flushErrors: unknown[] | undefined;
  constructor(readonly options: SchedulerOptions = {}) {}
  enqueue(effect: ReactiveEffect): void {
    this.queues[effect.priority].add(effect);
    if (batchDepth) deferredSchedulers.add(this); else this.request();
  }
  remove(effect: ReactiveEffect): void { this.queues[effect.priority].delete(effect); }
  private readonly flushMicrotask = () => { this.requested = false; this.flush(); };
  request(): void {
    if (this.options.mode === "manual" || this.requested || this.flushing || !this.pending) return;
    this.requested = true;
    queueMicrotask(this.flushMicrotask);
  }
  onFlush(listener: () => void): Dispose { this.flushListeners.add(listener); return () => this.flushListeners.delete(listener); }
  get pending(): number { return this.queues[0].size + this.queues[1].size + this.queues[2].size; }
  private readonly callListener = (listener: () => void) => {
    try { listener(); } catch (error) { (this.flushErrors ??= []).push(error); }
  };
  flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    let count = 0;
    let errors: unknown[] | undefined;
    if (this.pending) this.stats.flushes++;
    try {
      while (this.pending) {
        if (++count > (this.options.maxRuns ?? 10000)) {
          for (let q = 0; q < this.queues.length; q++) this.queues[q].clear();
          throw new Error("UIF_REACTIVE_CYCLE: scheduler work limit exceeded");
        }
        // Structural work precedes property writes. Queue order is the tie-breaker.
        const queue = this.queues[0].size ? this.queues[0] : this.queues[1].size ? this.queues[1] : this.queues[2];
        const next = queue.shift()!;
        try {
          if (next.run()) this.stats.executed++; else this.stats.skipped++;
        } catch (error) {
          this.stats.errors++;
          if (this.options.onError) {
            try { this.options.onError(error, next.name); } catch (handlerError) { (errors ??= []).push(handlerError); }
          } else (errors ??= []).push(error);
        }
      }
    } finally { this.flushing = false; }
    if (this.flushListeners.size) {
      this.flushErrors = errors;
      this.flushListeners.forEach(this.callListener);
      errors = this.flushErrors;
      this.flushErrors = undefined;
    }
    if (errors) throw new AggregateError(errors, "UIF_EFFECT: reactive effects failed");
  }
}
export const defaultScheduler = new Scheduler();
export interface EffectOptions { scheduler?: Scheduler; scope?: Scope; priority?: number; name?: string; }
class ReactiveEffect extends Observer {
  /** The queue this is waiting in (null: none), and the stamp it was queued under. */
  queued: EffectQueue | null = null;
  queueStamp = 0;
  private initialized = false;
  private disposed = false;
  private runScope?: Scope;
  private unlink?: Dispose;
  readonly priority: number;
  readonly name: string;
  readonly scheduler: Scheduler;
  constructor(private fn: () => void | Dispose, options: EffectOptions) {
    super();
    this.priority = options.priority ?? 1;
    if (![0, 1, 2].includes(this.priority)) throw new Error("UIF_PRIORITY: expected 0, 1 or 2");
    this.name = options.name ?? "effect";
    this.scheduler = options.scheduler ?? defaultScheduler;
    const scope = options.scope ?? owner;
    if (scope) this.unlink = scope.add(() => this.dispose());
  }
  invalidate(): void { if (!this.disposed) this.scheduler.enqueue(this); }
  run(): boolean {
    if (this.disposed || (this.initialized && !this.changed())) return false;
    const scope = this.runScope;
    if (scope) {
      const tracking = observer;
      observer = undefined;
      try { scope.dispose(); } finally { observer = tracking; }
    }
    this.detach();
    // The run's scope, reused: disposed above, it is reopened empty rather than made anew.
    if (scope) scope.reopen(); else this.runScope = new Scope(null);
    const runScope = this.runScope!;
    const previous = observer, previousOwner = owner;
    observer = this;
    owner = runScope;
    try {
      const cleanup = this.fn();
      if (cleanup) runScope.add(cleanup);
      this.initialized = true;
    } finally { observer = previous; owner = previousOwner; }
    return true;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unlink?.();
    this.scheduler.remove(this);
    this.detach();
    untrack(() => this.runScope?.dispose());
  }
}
export function effect(fn: () => void | Dispose, options: EffectOptions = {}): Dispose {
  const instance = new ReactiveEffect(fn, options);
  try { instance.run(); } catch (error) { instance.dispose(); throw error; }
  return () => instance.dispose();
}
