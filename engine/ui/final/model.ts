import { batch, signal, type Readable, type Signal } from "./reactive";
import { LruCache } from "../../utils/lru";

const forbidden = new Set(["__proto__", "prototype", "constructor"]);
/** Paths already split and checked (a get every frame split and tested its path every frame): shared, frozen, LRU-bounded. */
const SEGMENTS = new LruCache<string, readonly string[]>(1024);
export function pathSegments(path: string): readonly string[] {
  const held = SEGMENTS.get(path);
  if (held) return held;
  const parts = Object.freeze(splitPath(path));
  SEGMENTS.set(path, parts);
  return parts;
}
function splitPath(path: string): string[] {
  if (!path || path.length > 512) throw new Error(`UIF_PATH: invalid path ${JSON.stringify(path)}`);
  const parts = path.split(".");
  if (parts.some(part => !/^(?:[A-Za-z_$][\w$-]*|0|[1-9]\d*)$/.test(part) || forbidden.has(part))) {
    throw new Error(`UIF_PATH: unsafe or invalid path ${JSON.stringify(path)}`);
  }
  return parts;
}
export function getPath(value: unknown, parts: readonly string[]): unknown {
  for (let i = 0; i < parts.length; i++) value = getPart(value, parts[i]);
  return value;
}
/** One step of getPath (no one-part path array). */
function getPart(value: unknown, part: string): unknown {
  if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return undefined;
  return (value as Record<string, unknown>)[part];
}
function replacePath(value: unknown, parts: readonly string[], next: unknown, index = 0): unknown {
  if (index === parts.length) return next;
  const part = parts[index];
  if (Array.isArray(value)) {
    if (!/^(0|[1-9]\d*)$/.test(part) || Number(part) >= value.length) {
      throw new Error("UIF_PATH: array updates require an existing numeric index; replace the array to resize");
    }
    const result = value.slice();
    result[Number(part)] = replacePath(value[Number(part)], parts, next, index + 1);
    return result;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error("UIF_PATH: parent must be a plain object or array");
  }
  return { ...value, [part]: replacePath(getPart(value, part), parts, next, index + 1) };
}
const EMPTY: readonly string[] = Object.freeze([]);
const NO_PATCH: Record<string, unknown> = Object.freeze({}) as Record<string, unknown>;
interface Trie { children: Map<string, Trie>; cell?: Signal<unknown>; }
/** notifyTree's walk of a node's children (Map.forEach with the parent's value as `this`: no iterator, no closure). */
function notifyChild(this: unknown, child: Trie, part: string): void { notifyTree(child, getPart(this, part)); }
function notifyTree(node: Trie, value: unknown): void {
  node.cell?.set(value);
  if (node.children.size) node.children.forEach(notifyChild, value);
}

/** Immutable snapshots with path-indexed invalidation. Values supplied by callers must be treated as immutable. */
export class Model<T extends object> {
  private trie: Trie = { children: new Map() };
  private dead = false;
  /** set's and patch's arguments for their batched bodies (bound once: no closure a call; batch runs them synchronously). */
  private notifying: readonly string[] = [];
  private patching: Record<string, unknown> = NO_PATCH;
  private readonly notifyPending = () => this.notifyPath(this.notifying);
  private readonly patchPending = () => {
    const patch = this.patching;
    for (const key in patch) if (Object.prototype.hasOwnProperty.call(patch, key)) this.set(key, patch[key]);
  };
  constructor(private state: T) {}
  private check(): void { if (this.dead) throw new Error("UIF_MODEL_DISPOSED"); }
  snapshot(): Readonly<T> { this.check(); return this.state; }
  select<V = unknown>(path: string): Readable<V> {
    this.check();
    const parts = pathSegments(path);
    let node = this.trie;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let child = node.children.get(part);
      if (!child) node.children.set(part, child = { children: new Map() });
      node = child;
    }
    if (!node.cell) node.cell = signal(getPath(this.state, parts));
    return node.cell as Readable<V>;
  }
  get<V = unknown>(path: string): V { return this.select<V>(path).get(); }
  set<K extends keyof T & string>(path: K, value: T[K]): boolean;
  set(path: string, value: unknown): boolean;
  set(path: string, value: unknown): boolean {
    this.check();
    const parts = pathSegments(path);
    // Validate even no-op writes: array.length is not a writable model path.
    let parent: unknown = this.state;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (Array.isArray(parent)) {
        if (!/^(0|[1-9]\d*)$/.test(part) || Number(part) >= parent.length) throw new Error("UIF_PATH: expected an existing array index");
      } else if (!parent || typeof parent !== "object" || Object.getPrototypeOf(parent) !== Object.prototype && Object.getPrototypeOf(parent) !== null) {
        throw new Error("UIF_PATH: parent must be a plain object or array");
      }
      if (index < parts.length - 1) parent = getPart(parent, part);
    }
    if (Object.is(getPath(this.state, parts), value)) return false;
    this.state = replacePath(this.state, parts, value) as T;
    this.notifying = parts;
    batch(this.notifyPending);
    return true;
  }
  patch(patch: Partial<T>): void {
    // Pre-validate every key before committing any part of the patch (for-in on a literal: no key array).
    const values = patch as Record<string, unknown>;
    for (const key in values) if (Object.prototype.hasOwnProperty.call(values, key) && pathSegments(key).length !== 1) throw new Error("UIF_PATH: patch keys must be top-level properties");
    // Nothing changes: nothing to batch (the common case for per-frame patches).
    let changes = false;
    for (const key in values) if (Object.prototype.hasOwnProperty.call(values, key) && !Object.is(getPart(this.state, key), values[key])) { changes = true; break; }
    if (!changes) return;
    this.patching = values;
    try { batch(this.patchPending); } finally { this.patching = NO_PATCH; }
  }
  replace(state: T): void {
    this.check();
    if (Object.is(this.state, state)) return;
    this.state = state;
    this.notifying = EMPTY;
    batch(this.notifyPending);
  }
  private notifyPath(parts: readonly string[]): void {
    let node = this.trie;
    let value: unknown = this.state;
    node.cell?.set(value);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const child = node.children.get(part);
      if (!child) return;
      node = child;
      value = getPart(value, part);
      node.cell?.set(value);
    }
    if (node.children.size) node.children.forEach(notifyChild, value);
  }
  /** Selectors are interned for the lifetime of a model; dispose screen-specific models on screen exit. */
  dispose(): void { this.dead = true; this.trie.children.clear(); }
}
export function model<T extends object>(initial: T): Model<T> { return new Model(initial); }
