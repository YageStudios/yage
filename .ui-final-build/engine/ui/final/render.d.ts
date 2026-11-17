import { type HTMLPolicy } from "./html";
import { Scope, type Dispose, type Readable, type Scheduler } from "./reactive";
import type { Child, Key } from "./nodes";
import { FocusManager } from "./focus";
export interface RenderStats {
    created: number;
    disposed: number;
    propertyWrites: number;
    textWrites: number;
    moves: number;
    realizedRows: number;
    peakRows: number;
}
export interface RenderContext {
    document: Document;
    scheduler: Scheduler;
    focus: FocusManager;
    stats: RenderStats;
    ids: Map<string, HTMLElement>;
    lifetimes: WeakMap<HTMLElement, Scope>;
    nextId(): string;
    report(error: unknown): void;
    reducedMotion: Readable<boolean>;
    styleNonce?: string;
    htmlPolicy?: HTMLPolicy;
    addFrameTask(task: (dtMs: number) => void): Dispose;
}
export declare function validateKey(key: unknown): asserts key is Key;
export declare function keyedItems<T>(items: readonly T[], itemKey: (item: T, index: number) => Key): {
    keys: Key[];
    indices: Map<Key, number>;
};
export declare function visibleRange(count: number, offset: number, height: number, rowHeight: number, overscan?: number): {
    start: number;
    end: number;
    offset: number;
};
/** A retained child range. Public update is the hot-reload/reconciliation seam. */
export declare class View {
    readonly parent: Node;
    readonly context: RenderContext;
    private blocks;
    private dead;
    readonly start: Comment;
    readonly end: Comment;
    readonly scope: Scope;
    constructor(parent: Node, before: Node | null, context: RenderContext, parentScope?: Scope);
    update(child: Child): void;
    dispose(): void;
}
