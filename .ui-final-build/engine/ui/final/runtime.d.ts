import type { HTMLPolicy } from "./html";
import { FocusManager } from "./focus";
import { Scope, Scheduler, type Dispose, type Readable, type SchedulerOptions } from "./reactive";
import { type RenderStats } from "./render";
import { type Theme } from "./theme";
import type { Child } from "./nodes";
export interface UIFinalOptions {
    /** UI Final creates and owns a child root; it never clears this host. Defaults to document.body. */
    host?: HTMLElement;
    document?: Document;
    /** Overlay is a full host-sized pointer-transparent layer; fixed is the same layer over the viewport.
     * Inline participates in normal document flow. */
    placement?: "overlay" | "fixed" | "inline";
    /** Application stylesheet owned by this root (unlayered, so it wins over the defaults); removed with it. */
    styles?: string;
    /** Classes for the content element that mounted children render into. */
    class?: string;
    zIndex?: number;
    scheduler?: Scheduler;
    scheduling?: SchedulerOptions["mode"];
    theme?: Theme;
    /** CSP nonce for the engine-owned stylesheet. Style attributes still require an appropriate style policy. */
    styleNonce?: string;
    /** Optional application-owned Trusted Types policy for project HTML component templates. */
    htmlPolicy?: HTMLPolicy;
    keyboard?: boolean;
    onError?: (error: unknown) => void;
}
export interface ModalOptions {
    label: string;
    dismissible?: boolean;
    /** A press on the dialog's backdrop (outside its content) closes a dismissible dialog. */
    dismissOnBackdrop?: boolean;
    /** Classes for the dialog element, for the application's stylesheet. */
    class?: string;
    onClose?: () => void;
}
export interface ModalHandle {
    readonly element: HTMLElement;
    close(): void;
}
export interface Inspection {
    id: string;
    node: string;
    disabled: boolean;
    hidden: boolean;
    focusedPlayers: string;
    children: number;
}
/** Scene-owned browser UI runtime. The simulation never owns these objects and must not serialize them. */
export declare class UIFinal {
    private options;
    readonly root: HTMLElement;
    readonly content: HTMLElement;
    readonly scope: Scope;
    readonly scheduler: Scheduler;
    readonly focus: FocusManager;
    readonly reducedMotion: import("./reactive").Signal<boolean>;
    readonly stats: RenderStats;
    readonly errors: unknown[];
    private view;
    private context;
    private ids;
    private modals;
    private frames;
    private sequence;
    private modalBaseInert;
    private lifetimes;
    private dead;
    private listeners;
    private themeKeys;
    private liveRegion;
    constructor(options?: UIFinalOptions);
    private check;
    private listen;
    private onKeyDown;
    report(error: unknown): void;
    mount(content: Child): this;
    /** Reconcile a new description into retained nodes; stable type/key/ID preserves native controls. */
    update(content: Child): void;
    flush(): void;
    frame(dtMs: number): void;
    addFrameTask(task: (dtMs: number) => void): Dispose;
    /** Includes game-input repeat and currently-active component animations. */
    get frameTaskCount(): number;
    element(id: string): HTMLElement | undefined;
    setTheme(theme: Theme): void;
    /** A media query as a readable, live until the runtime is disposed (false without matchMedia). */
    media(query: string): Readable<boolean>;
    setReducedMotion(reduced: boolean): void;
    announce(message: string, priority?: "polite" | "assertive"): void;
    /** Native top-layer dialogs own the whole document, including other UI roots and legacy overlays. */
    get acceptsInput(): boolean;
    animate(target: string | HTMLElement, keyframes: Keyframe[] | PropertyIndexedKeyframes, options?: KeyframeAnimationOptions): Animation;
    openModal(content: Child, options: ModalOptions): ModalHandle;
    inspect(): readonly Inspection[];
    dispose(): void;
}
