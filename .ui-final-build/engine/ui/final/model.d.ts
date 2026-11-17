import { type Readable } from "./reactive";
export declare function pathSegments(path: string): readonly string[];
export declare function getPath(value: unknown, parts: readonly string[]): unknown;
/** Immutable snapshots with path-indexed invalidation. Values supplied by callers must be treated as immutable. */
export declare class Model<T extends object> {
    private state;
    private trie;
    private dead;
    /** set's and patch's arguments for their batched bodies (bound once: no closure a call; batch runs them synchronously). */
    private notifying;
    private patching;
    private readonly notifyPending;
    private readonly patchPending;
    constructor(state: T);
    private check;
    snapshot(): Readonly<T>;
    select<V = unknown>(path: string): Readable<V>;
    get<V = unknown>(path: string): V;
    set<K extends keyof T & string>(path: K, value: T[K]): boolean;
    set(path: string, value: unknown): boolean;
    patch(patch: Partial<T>): void;
    replace(state: T): void;
    private notifyPath;
    /** Selectors are interned for the lifetime of a model; dispose screen-specific models on screen exit. */
    dispose(): void;
}
export declare function model<T extends object>(initial: T): Model<T>;
