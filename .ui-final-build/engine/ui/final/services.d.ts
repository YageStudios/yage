import { Scope, type Computed, type Readable } from "./reactive";
import type { JSONValue } from "./document";
export type ResourceState<T> = {
    status: "idle";
    value?: T;
} | {
    status: "pending";
    value?: T;
} | {
    status: "ready";
    value: T;
} | {
    status: "error";
    error: unknown;
    value?: T;
};
/** Latest request wins; aborted/stale completions never commit into a live or disposed screen. */
export declare class Resource<T> {
    private cell;
    readonly state: Readable<ResourceState<T>>;
    private controller?;
    private generation;
    private dead;
    constructor(scope?: Scope);
    load(loader: (signal: AbortSignal) => Promise<T>, keepPrevious?: boolean): Promise<ResourceState<T>>;
    cancel(): void;
    dispose(): void;
}
export type Message = string | ({
    other: string;
} & Partial<Record<Intl.LDMLPluralRule, string>>);
export interface Catalog {
    direction: "ltr" | "rtl";
    messages: Readonly<Record<string, Message>>;
}
/** Named placeholders and Intl cardinal plural rules; intentionally not an ICU MessageFormat parser. */
export declare class I18n {
    readonly fallback: string;
    private onMissing?;
    private localeCell;
    readonly locale: Readable<string>;
    readonly direction: Computed<"ltr" | "rtl">;
    private revision;
    private catalogs;
    private plurals;
    private numbers;
    constructor(fallback: string, catalogs: Readonly<Record<string, Catalog>>, scope?: Scope, onMissing?: ((key: string, locale: string) => void) | undefined);
    register(locale: string, catalog: Catalog): void;
    setLocale(locale: string): void;
    t(key: string, params?: Readonly<Record<string, string | number>>): string;
    number(value: number, options?: Intl.NumberFormatOptions): string;
    dispose(): void;
}
export interface UICommand {
    readonly sequence: number;
    readonly player: number;
    readonly type: string;
    readonly payload: JSONValue;
}
/** Presentation-to-simulation boundary. Drain at the game's authoritative input point, never directly from the DOM. */
export declare class CommandQueue {
    readonly capacity: number;
    readonly maxPayloadBytes: number;
    private commands;
    private sequence;
    private draining;
    constructor(capacity?: number, maxPayloadBytes?: number);
    get size(): number;
    enqueue(player: number, type: string, payload?: JSONValue): UICommand;
    drain(consume: (command: UICommand) => void, limit?: number): number;
    clear(): void;
}
