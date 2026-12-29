import * as PIXI from "pixi.js";

const PATCHED = Symbol("yage.taggedAlpha");
const seen = new WeakSet<object>();

/**
 * Keep `alpha` and `worldAlpha` tagged fields, not double fields, on every display class.
 *
 * Once any instance of a class holds a fractional alpha, V8 stores the class's `alpha`/`worldAlpha` as
 * double fields. Container's `updateTransform` and `render` (and the shadow pass's frame print) read
 * them from every visible display object, so those reads see a dozen classes and go megamorphic, and a
 * megamorphic read of a double field boxes a fresh HeapNumber: about 20 KB a frame for ~550 visible
 * objects, measured. A tagged field hands back the number it holds, so the reads allocate nothing; only
 * a store of a non-integer alpha boxes, and alpha is 1 almost everywhere.
 *
 * Storing a non-number once generalizes the field for every instance of that constructor (each class
 * has its own field layout), so this runs once per class: at install for what's on the stage, then for
 * each child as it is added.
 */
export const taggedAlpha = (object: PIXI.DisplayObject) => {
  const type = object.constructor;
  if (seen.has(type)) return;
  seen.add(type);
  const o = object as unknown as { alpha: unknown; worldAlpha: unknown };
  const alpha = o.alpha;
  const worldAlpha = o.worldAlpha;
  o.alpha = null;
  o.alpha = alpha;
  o.worldAlpha = null;
  o.worldAlpha = worldAlpha;
};

const walk = (object: PIXI.DisplayObject) => {
  taggedAlpha(object);
  const children = (object as PIXI.Container).children;
  if (children) for (let i = 0; i < children.length; i++) walk(children[i]);
};

type Batch = { alpha: number; worldAlpha: unknown };
type Batched = PIXI.Graphics & { batches: Batch[]; pluginName: string; calculateVertices(): void; calculateTints(): void; _renderBatched(renderer: PIXI.Renderer): void };
let batchTagged = false;

/**
 * Graphics._renderBatched, its batch's worldAlpha stored only when it changes. A Graphics' batches are
 * object literals the batch renderer reads `worldAlpha` from beside sprites (megamorphic: a double field
 * boxes on each read), so the first is made tagged (once: they share one map) and, tagged, a store of a
 * fractional alpha boxes: unchanged, it is not stored at all.
 */
function renderBatched(this: Batched, renderer: PIXI.Renderer) {
  const batches = this.batches;
  if (!batches.length) return;
  const plugin = (renderer.plugins as unknown as Record<string, PIXI.ObjectRenderer>)[this.pluginName];
  renderer.batch.setObjectRenderer(plugin);
  this.calculateVertices();
  this.calculateTints();
  if (!batchTagged) {
    batchTagged = true;
    const b = batches[0] as { worldAlpha: unknown }, v = b.worldAlpha;
    b.worldAlpha = null;
    b.worldAlpha = v;
  }
  const alpha = this.worldAlpha;
  for (let i = 0, l = batches.length; i < l; i++) {
    const batch = batches[i], a = alpha * batch.alpha;
    if (batch.worldAlpha !== a) batch.worldAlpha = a;
    plugin.render(batch as unknown as PIXI.DisplayObject);
  }
}

export const installTaggedAlpha = (stage?: PIXI.Container) => {
  if (stage) walk(stage);
  (PIXI.Graphics.prototype as unknown as Batched)._renderBatched = renderBatched;
  const proto = PIXI.Container.prototype as PIXI.Container & { [PATCHED]?: true };
  if (proto[PATCHED]) return;
  const addChild = proto.addChild;
  const addChildAt = proto.addChildAt;
  proto.addChild = function (this: PIXI.Container) {
    for (let i = 0; i < arguments.length; i++) taggedAlpha(arguments[i]);
    return addChild.apply(this, arguments as unknown as PIXI.DisplayObject[]);
  } as typeof addChild;
  proto.addChildAt = function <U extends PIXI.DisplayObject>(this: PIXI.Container, child: U, index: number): U {
    taggedAlpha(child);
    return addChildAt.call(this, child, index) as U;
  };
  proto[PATCHED] = true;
};
