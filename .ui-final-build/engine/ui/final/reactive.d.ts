/** UI Final reactive graph. No proxies, expression evaluation, frame polling, or DOM dependencies. */
export type Dispose = () => void;
export type Equality<T> = (previous: T, next: T) => boolean;
declare const READABLE: unique symbol;
export interface Readable<T> {
    readonly [READABLE]: true;
    get(): T;
    peek(): T;
}
export type Value<T> = T | Readable<T> | (() => T);
export declare function isReadable<T = unknown>(value: unknown): value is Readable<T>;
export declare function read<T>(value: Value<T>): T;
/** Explicit lifetime. Disposal is idempotent and runs all cleanups, even when one throws. */
export declare class Scope {
    private cleanups;
    private unlink?;
    disposed: boolean;
    constructor(parent?: Scope | null);
    add(cleanup: Dispose): Dispose;
    run<T>(fn: () => T): T;
    dispose(): void;
    /** A disposed scope with no parent made live again, empty (an effect's per-run scope, reused). */
    reopen(): void;
    get resources(): number;
}
export declare function onCleanup(cleanup: Dispose): void;
export declare function untrack<T>(fn: () => T): T;
export declare function batch<T>(fn: () => T): T;
interface Dependency {
    subscribers: Set<Observer>;
    version(): number;
}
/**
 * Something that reads dependencies: each one read and the version it read, in first-read order (a
 * second read of one updates its version in place). Parallel arrays kept from run to run, so
 * re-tracking allocates nothing once they have grown.
 */
declare abstract class Observer {
    private deps;
    private versions;
    private depCount;
    abstract invalidate(): void;
    depend(dependency: Dependency, version: number): void;
    detach(): void;
    changed(): boolean;
}
export declare class Signal<T> implements Readable<T>, Dependency {
    private value;
    private equals;
    readonly [READABLE]: true;
    readonly subscribers: Set<Observer>;
    private revision;
    constructor(value: T, equals?: Equality<T>);
    get(): T;
    peek(): T;
    version(): number;
    set(value: T): boolean;
    update(update: (value: T) => T): boolean;
}
export declare function signal<T>(value: T, equals?: Equality<T>): Signal<T>;
export declare class Computed<T> extends Observer implements Readable<T>, Dependency {
    private evaluate;
    private equals;
    readonly [READABLE]: true;
    readonly subscribers: Set<Observer>;
    private value;
    private revision;
    private dirty;
    private initialized;
    private evaluating;
    private failed;
    private failure;
    private disposed;
    private unlink?;
    constructor(evaluate: () => T, equals?: Equality<T>, scope?: Scope | undefined);
    invalidate(): void;
    version(): number;
    private refresh;
    get(): T;
    peek(): T;
    dispose(): void;
}
export declare function computed<T>(fn: () => T, equals?: Equality<T>, scope?: Scope): Computed<T>;
export interface SchedulerOptions {
    mode?: "microtask" | "manual";
    maxRuns?: number;
    onError?: (error: unknown, name: string) => void;
}
export interface ReactiveStats {
    flushes: number;
    executed: number;
    skipped: number;
    errors: number;
}
/**
 * An effect queue: effects in the order they were (last) queued, each once. Entries are kept in an
 * array with the stamp they were queued under; an entry whose effect was removed or queued again
 * since is stale and skipped. A Set's iterator per pop and its rehashing were garbage every flush.
 */
declare class EffectQueue {
    private items;
    private stamps;
    private head;
    private tail;
    size: number;
    add(effect: ReactiveEffect): void;
    delete(effect: ReactiveEffect): void;
    /** The first live entry, taken off; undefined when empty. */
    shift(): ReactiveEffect | undefined;
    clear(): void;
    private reset;
}
export declare class Scheduler {
    readonly options: SchedulerOptions;
    readonly stats: ReactiveStats;
    private queues;
    private requested;
    private flushing;
    private flushListeners;
    /** flush's errors while listeners run (callListener's), made only when one fails. */
    private flushErrors;
    constructor(options?: SchedulerOptions);
    enqueue(effect: ReactiveEffect): void;
    remove(effect: ReactiveEffect): void;
    private readonly flushMicrotask;
    request(): void;
    onFlush(listener: () => void): Dispose;
    get pending(): number;
    private readonly callListener;
    flush(): void;
}
export declare const defaultScheduler: Scheduler;
export interface EffectOptions {
    scheduler?: Scheduler;
    scope?: Scope;
    priority?: number;
    name?: string;
}
declare class ReactiveEffect extends Observer {
    private fn;
    /** The queue this is waiting in (null: none), and the stamp it was queued under. */
    queued: EffectQueue | null;
    queueStamp: number;
    private initialized;
    private disposed;
    private runScope?;
    private unlink?;
    readonly priority: number;
    readonly name: string;
    readonly scheduler: Scheduler;
    constructor(fn: () => void | Dispose, options: EffectOptions);
    invalidate(): void;
    run(): boolean;
    dispose(): void;
}
export declare function effect(fn: () => void | Dispose, options?: EffectOptions): Dispose;
export {};
