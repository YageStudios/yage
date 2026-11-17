/** Composed-tree helpers shared by retained views, native controls and HTML islands. */
export declare function composedParent(element: Element): HTMLElement | null;
export declare function composedContains(parent: Node, child: Node | null): boolean;
export declare function composedClosest(element: Element, selector: string): HTMLElement | null;
export declare function deepActiveElement(document: Document): HTMLElement | null;
export declare function eventElement(event: Event): HTMLElement | null;
/** Stable rendered-tree ordering even when compareDocumentPosition would return DISCONNECTED. */
export declare function composedOrder(a: HTMLElement, b: HTMLElement): number;
export declare function eventPlayer(event: Event): number;
export declare function withInputPlayer<T>(player: number, fn: () => T): T;
