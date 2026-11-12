import * as PIXI from "pixi.js";

const PATCHED = Symbol("yage.runnerAdd");

/**
 * Pixi's Runner.add removes the item and pushes it again, so it ends last: a splice (and its
 * removed array) every call. ShaderSystem.bind adds itself to the shader's disposeRunner on every
 * bind, so that is garbage every draw. An item already last is where add would leave it: return.
 */
export const installRunnerAdd = () => {
  const proto = PIXI.Runner.prototype as PIXI.Runner & { [PATCHED]?: true };
  if (proto[PATCHED]) return;
  const add = proto.add;
  proto.add = function (this: PIXI.Runner, item: unknown) {
    const items = this.items;
    if (items.length && items[items.length - 1] === item && (item as Record<string, unknown>)[this.name]) return this;
    return add.call(this, item);
  };
  proto[PATCHED] = true;
};
