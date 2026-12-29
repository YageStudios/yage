import type { Direction, NavigationAction } from "./nodes";
import type { Dispose } from "./reactive";
export interface Rect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}
export interface FocusEntry {
    id: string;
    element: HTMLElement;
    players: () => readonly number[] | undefined;
    navigation: () => Partial<Record<Direction | "next" | "previous", string>>;
}
export interface VirtualFocus {
    element: HTMLElement;
    moveFrom(element: HTMLElement, direction: Direction, player: number): boolean;
}
/** Deterministic edge/beam score; inspired by spatial navigation, not a CSS-nav conformance implementation. */
export declare function spatialScore(from: Rect, to: Rect, direction: Direction): number | null;
export declare function isEditable(element: Element | null): boolean;
export declare class FocusManager {
    readonly host: HTMLElement;
    private beforeRead;
    private externalAllowed;
    private entries;
    private focused;
    private modals;
    private virtuals;
    private cancel?;
    private pendingRepair;
    /** The UI element holding native (player 0) focus, or undefined once focus left the UI. */
    private domFocus?;
    constructor(host: HTMLElement, beforeRead?: () => void, externalAllowed?: () => boolean);
    setCancelHandler(handler: () => void): void;
    register(entry: FocusEntry): Dispose;
    /** Runtime focusin: native focus is on `element` inside the UI. */
    noteFocusIn(element: HTMLElement): void;
    /** Runtime focusout: native focus moved to `next` (null when it left the document's focusable elements). */
    noteFocusOut(next: Element | null): void;
    /** Drops `player`'s current control (and its focus marker) without moving focus anywhere. */
    release(player?: number): void;
    /**
     * Whether losing `element` should move player 0's native focus to another control. Only when
     * native focus was on it (or inside it), or a modal holds focus: a game that blurred the UI to
     * keep its keys must not get focus pulled back. Controller players (> 0) always repair.
     */
    private refocuses;
    registerVirtual(controller: VirtualFocus): Dispose;
    get currentModal(): HTMLElement | undefined;
    get size(): number;
    current(player?: number): string | undefined;
    focusedElements(): readonly (readonly [number, HTMLElement])[];
    currentElement(player?: number): HTMLElement | undefined;
    allows(element: HTMLElement, player?: number): boolean;
    private candidates;
    private setCurrent;
    focus(id: string, player?: number, scroll?: boolean): boolean;
    adopt(element: HTMLElement, player?: number): void;
    first(player?: number, scope?: HTMLElement): boolean;
    repair(): void;
    private readonly repairPlayers;
    private readonly repairIds;
    private readonly takePlayer;
    private readonly takeFocused;
    navigate(action: NavigationAction, player?: number): boolean;
    private dispatch;
    /**
     * Holds focus in `element` until the returned function pops it, which restores each player's
     * previous control (or the first one). `restoreNative: false` leaves player 0 with no control:
     * native focus was outside the UI when the modal opened and goes back there instead.
     */
    pushModal(element: HTMLElement, autoFocus?: boolean): (restoreNative?: boolean) => void;
    dispose(): void;
}
