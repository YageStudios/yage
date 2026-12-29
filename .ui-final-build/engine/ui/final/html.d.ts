import { Scope, type Dispose, type Equality, type Readable, type Value } from "./reactive";
import type { Child, Key, Props } from "./nodes";
import type { RenderContext } from "./render";
/** Project-authored templates only. Shadow DOM isolates styling, NOT untrusted code. */
export interface HTMLComponentDefinition<S, E extends object = {}> {
    readonly name: string;
    /** Static fragment. Scripts, inline handlers and embedded browsing contexts are rejected. */
    readonly template: string;
    readonly styles?: string;
    /** Runs exactly once per mounted definition/key. Use bindings instead of rebuilding the markup. */
    readonly setup?: (context: HTMLComponentContext<S, E>) => void | Dispose;
}
export type HTMLComponentEvents<E extends object> = {
    readonly [K in keyof E]?: (detail: E[K]) => void;
};
export type HTMLComponentProps<S, E extends object = {}> = Omit<Props, "text" | "value" | "bindValue" | "bindChecked" | "checked"> & {
    state: Value<S>;
    events?: HTMLComponentEvents<E>;
};
export interface HTMLNode<S = any, E extends object = any> {
    kind: "html";
    definition: Readonly<HTMLComponentDefinition<S, E>>;
    state: Value<S>;
    events?: HTMLComponentEvents<E>;
    props: Props;
    key?: Key;
}
export interface HTMLComponent<S, E extends object = {}> {
    (props: HTMLComponentProps<S, E>): HTMLNode<S, E>;
    readonly definition: Readonly<HTMLComponentDefinition<S, E>>;
}
export interface HTMLComponentContext<S, E extends object = {}> {
    readonly host: HTMLElement;
    readonly root: ShadowRoot;
    readonly document: Document;
    readonly state: Readable<S>;
    readonly scope: Scope;
    readonly abortSignal: AbortSignal;
    readonly reducedMotion: Readable<boolean>;
    query<T extends Element = HTMLElement>(selector: string): T;
    /** Per-value equality; update runs untracked so incidental reads cannot widen dependencies. */
    bind<T>(source: Value<T>, update: (value: T) => void, equals?: Equality<T>): Dispose;
    effect(fn: () => void | Dispose): Dispose;
    listen<K extends keyof HTMLElementEventMap>(target: EventTarget, type: K, listener: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions | boolean): Dispose;
    listen(target: EventTarget, type: string, listener: (event: Event) => void, options?: AddEventListenerOptions | boolean): Dispose;
    emit<K extends keyof E>(name: K, detail: E[K]): void;
    onCleanup(cleanup: Dispose): Dispose;
    /** UI Final presentation clock, never an independent RAF. Cancel when animation becomes idle. */
    onFrame(task: (dtMs: number) => void): Dispose;
    /** Optional UI Final children inside this component, owned by the component scope. */
    mount(target: HTMLElement, child: Child): {
        update(child: Child): void;
        dispose(): void;
    };
    /** Automatically called after setup; call after synchronous structural changes before navigation. */
    refreshFocus(): void;
}
export declare function defineHTMLComponent<S, E extends object = {}>(definition: HTMLComponentDefinition<S, E>): HTMLComponent<S, E>;
export interface HTMLPolicy {
    createHTML(input: string): unknown;
}
/** Reject active markup before insertion. This is a guardrail for trusted assets, NOT an HTML sanitizer. */
export declare function validateHTMLFragment(fragment: DocumentFragment): void;
/** Extract a chosen component fragment from a project HTML file. Surrounding scripts are NEVER run.
 * Styles are returned verbatim: adapt body/:root selectors to :host and remove page-only styling.
 */
export declare function extractHTMLComponent(source: string, selector: string, document?: Document, policy?: HTMLPolicy): {
    template: string;
    styles: string;
};
/** Renderer-owned instance. Public authoring uses defineHTMLComponent, not this adapter. */
export declare class HTMLInstance {
    private spec;
    readonly host: HTMLElement;
    private ctx;
    readonly scope: Scope;
    private readonly stateSource;
    private readonly state;
    private readonly root;
    private readonly focusEntries;
    private focusSequence;
    private readonly generatedFocusIds;
    constructor(spec: HTMLNode, host: HTMLElement, ctx: RenderContext, scope: Scope, mount: HTMLComponentContext<unknown>["mount"]);
    refreshFocus(): void;
    patch(spec: HTMLNode): void;
}
