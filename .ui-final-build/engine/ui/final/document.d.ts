import type { HTMLComponent } from "./html";
import { type Child, type NodeType, type UIEvent, type UIEventType } from "./nodes";
import { type Readable } from "./reactive";
import type { UIFinal } from "./runtime";
export type JSONValue = null | boolean | number | string | JSONValue[] | {
    [key: string]: JSONValue;
};
export interface Binding {
    $bind: string;
    format?: string;
    fallback?: JSONValue;
}
export type DocumentValue = JSONValue | Binding;
export interface DocumentElement {
    type: NodeType;
    key?: string | number;
    props?: Record<string, DocumentValue | Record<string, DocumentValue>>;
    on?: Partial<Record<UIEventType, string | {
        action: string;
        args?: Record<string, DocumentValue>;
    }>>;
    children?: DocumentNode[];
}
export interface DocumentWhen {
    when: Binding;
    then: DocumentNode;
    else?: DocumentNode;
    key?: string | number;
}
export interface DocumentEach {
    each: Binding;
    as: string;
    itemKey: string;
    template: DocumentNode;
    key?: string | number;
    virtual?: {
        height: number;
        rowHeight: number;
        overscan?: number;
        label?: string;
    };
}
/** HTML code is registered in application TypeScript, never executed from a JSON asset. */
export interface DocumentComponent {
    component: string;
    state: DocumentValue;
    key?: string | number;
    props?: Record<string, DocumentValue | Record<string, DocumentValue>>;
    events?: Readonly<Record<string, string>>;
}
export type DocumentNode = DocumentElement | DocumentComponent | DocumentWhen | DocumentEach | string | number;
export interface UIDocument {
    schema: "ui-final/1";
    root: DocumentNode;
}
export interface DocumentBindings {
    model: {
        select<V = unknown>(path: string): Readable<V>;
    };
    actions?: Readonly<Record<string, (event: UIEvent, args?: Readonly<Record<string, unknown>>) => void>>;
    formatters?: Readonly<Record<string, (value: unknown) => string | number | boolean>>;
    components?: Readonly<Record<string, HTMLComponent<any, any>>>;
    /** Typed components emit data, not synthetic UIEvent objects. Keep these actions separate. */
    componentActions?: Readonly<Record<string, (detail: any) => void>>;
}
export declare class DocumentError extends Error {
    readonly code: string;
    readonly path: string;
    constructor(code: string, path: string, message: string);
}
/** Limits apply before recursive traversal; object input may contain cycles and is not assumed to be JSON. */
export declare function parseDocument(input: string | unknown): UIDocument;
export declare function compileDocument(input: UIDocument | unknown, bindings: DocumentBindings): Child;
export interface DocumentHandle {
    readonly document: UIDocument;
    /** Validation failure leaves the existing view unchanged. User formatter/runtime exceptions are not rollback transactions. */
    reload(input: unknown): boolean;
}
export declare function mountDocument(ui: UIFinal, input: unknown, bindings: DocumentBindings): DocumentHandle;
