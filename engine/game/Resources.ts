/** Typed, world-local services for nonserializable resources like render targets.
 * Put simulation state in schemas. Resources are disposed with their model. */
export class Resource<T> {
  constructor(readonly name: string, readonly dispose?: (value: T) => void) {}
}
export class ModelResources {
  private values = new Map<Resource<any>, unknown>();
  set<T>(key: Resource<T>, value: T): T {
    if (this.values.has(key)) throw Error("Duplicate world resource " + key.name);
    this.values.set(key, value);
    return value;
  }
  get<T>(key: Resource<T>): T {
    if (!this.values.has(key)) throw Error("Missing world resource " + key.name);
    return this.values.get(key) as T;
  }
  has<T>(key: Resource<T>) {
    return this.values.has(key);
  }
  clear() {
    for (const [key, value] of [...this.values].reverse()) key.dispose?.(value);
    this.values.clear();
  }
}
