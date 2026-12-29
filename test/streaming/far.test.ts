// @vitest-environment jsdom
import { vi } from "vitest";
vi.unmock("pixi.js");
import * as PIXI from "pixi.js";
import { describe, expect, it } from "vitest";
import { FarBake, type FarInstance } from "yage/streaming/far";
import { nightLit } from "yage/streaming/statics";

HTMLCanvasElement.prototype.getContext = (() => null) as never;

const instance = (x: number, y: number): FarInstance => {
  const under = new PIXI.Container();
  const over = new PIXI.Container();
  under.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
  over.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
  under.render = vi.fn();
  over.render = vi.fn();
  return { under, over, occluder: null, bounds: { minX: x - 5, minY: y - 5, maxX: x + 5, maxY: y + 5 } };
};

const renderer = () => {
  const r = { resolution: 1, render: vi.fn() };
  r.render.mockImplementation((picture: PIXI.Container) => picture.render(r as unknown as PIXI.Renderer));
  return r as unknown as PIXI.Renderer & { render: ReturnType<typeof vi.fn> };
};
const view = { minX: 0, minY: 0, maxX: 99, maxY: 99 };

describe("FarBake", () => {
  it("keeps planned roofs stable at wide zoom and restores detail for closer and mixed tiles", () => {
    const far = new FarBake(100, { below: 1, roofDetailZoom: 0.4, resolution: 0.25, fade: 0, pad: 0 });
    const house = instance(40, 40);
    house.spec = { roofInPreview: true };
    far.add(house);
    const r = renderer();
    const update = (zoom: number, now: number, preview = true) => far.update(r, zoom, view, now, 4, () => preview);
    update(.2, 0);
    expect(far.root.children[0].alpha).toBe(0);
    expect(far.covers(house)).toBe(true);
    update(.35, 100);
    expect(far.root.children[0].alpha).toBeCloseTo(.5);
    update(.4, 200);
    expect(far.root.children[0].alpha).toBe(1);
    update(.2, 300, false);
    expect(far.root.children[0].alpha).toBe(1);
    far.add(instance(60, 60));
    update(.2, 900);
    expect(far.root.children[0].alpha).toBe(1);
    far.clear();
  });

  it("draws floors in listing order and preserves that order for equal-depth roofs", () => {
    const far = new FarBake(100, { below: 1, pad: 0 });
    const calls: string[] = [];
    for (const [i, depth] of [2, 1, 2].entries()) {
      const house = instance(50, 50);
      house.over.zIndex = depth;
      house.under.render = () => { calls.push("floor" + i); };
      house.over.render = () => { calls.push("roof" + i); };
      far.add(house);
    }
    far.update(renderer(), 0.3, view, 0);
    expect(calls).toEqual(["floor0", "floor1", "floor2", "roof1", "roof0", "roof2"]);
    far.clear();
  });

  it("uses the pan budget for one frame and resumes the configured budget on the next", () => {
    const far = new FarBake(100, { below: 1, budget: 4, pad: 0 });
    for (let i = 0; i < 8; i++) far.add(instance(i * 100 + 50, 50));
    const bounds = { minX: 0, minY: 0, maxX: 799, maxY: 99 };
    const r = renderer();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      r.render.mockImplementation(() => { now += 1; });
      far.update(r, 0.3, bounds, now, 1);
      expect(r.render).toHaveBeenCalledTimes(1);
      far.update(r, 0.3, bounds, now);
      expect(r.render).toHaveBeenCalledTimes(5);
    } finally {
      clock.mockRestore();
      far.clear();
    }
  });

  it("keeps the pan budget when each missing tile already shows its planned roofs", () => {
    const far = new FarBake(100, { below: 1, roofDetailZoom: .4, holeFloor: 6, pad: 0 });
    for (let i = 0; i < 8; i++) {
      const roof = instance(i * 100 + 50, 50);
      roof.spec = { roofInPreview: true };
      far.add(roof);
    }
    const bounds = { ...view, maxX: 799 };
    const r = renderer();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      r.render.mockImplementation(() => { now += 1; });
      far.update(r, .2, bounds, now, 1, () => true);
      expect(r.render).toHaveBeenCalledTimes(1);
      // Losing the preview exposes the remaining gaps and restores their priority.
      far.update(r, .2, bounds, now, 1, () => false);
      expect(r.render).toHaveBeenCalledTimes(7);
    } finally {
      clock.mockRestore();
      far.clear();
    }
  });

  it("spends the extra allowance only on visible gaps, before covered neighbours", () => {
    const far = new FarBake(100, { below: 1, roofDetailZoom: .4, holeFloor: 6, pad: 0 });
    for (let i = 0; i < 8; i++) {
      const roof = instance(i * 100 + 50, 50);
      roof.spec = { roofInPreview: true };
      far.add(roof);
    }
    const r = renderer();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      r.render.mockImplementation(() => { now += 1; });
      far.update(r, .2, { ...view, maxX: 799 }, now, 1, cx => cx !== 7);
      expect(r.render).toHaveBeenCalledTimes(1);
      expect(far.root.children[0].x).toBe(700);
    } finally {
      clock.mockRestore();
      far.clear();
    }
  });

  it("uses the pan budget to refresh visible pictures after their buildings change", () => {
    const far = new FarBake(100, { below: 1, fade: 0, holeFloor: 6, pad: 0 });
    const houses = Array.from({ length: 6 }, (_, i) => instance(i * 100 + 50, 50));
    for (const house of houses) far.add(house);
    const bounds = { ...view, maxX: 599 };
    const r = renderer();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      r.render.mockImplementation(() => { now += 1; });
      far.update(r, 0.3, bounds, now, 1);
      expect(r.render).toHaveBeenCalledTimes(6);
      for (const house of houses) far.changed(house);
      now += 600;
      r.render.mockClear();
      far.update(r, 0.3, bounds, now, 1);
      expect(r.render).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
      far.clear();
    }
  });

  it("fades a picture in over the instances, which show until it is whole, and fades the pictures out leaving their range", () => {
    const far = new FarBake(1000, { fade: 200, below: 1, budget: 100, pad: 0, resolution: 1 });
    const house = instance(500, 500);
    far.add(house);
    const r = renderer();
    const one = { minX: 0, minY: 0, maxX: 999, maxY: 999 };
    const sprites = () => far.root.children.filter((c): c is PIXI.Sprite => c instanceof PIXI.Sprite);
    far.update(r, 0.3, one, 0);
    expect(sprites()[0].alpha).toBe(0);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.3, one, 100);
    expect(sprites()[0].alpha).toBeCloseTo(0.5);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.3, one, 200);
    expect(sprites()[0].alpha).toBe(1);
    expect(far.covers(house)).toBe(true);
    // Made again at another size: the old picture stays under the new one until it has faded in,
    // and the instance stays hidden (the old picture has it).
    far.update(r, 0.05, one, 1200);
    expect(sprites().map((s) => s.texture.width)).toEqual([500, 63]);
    expect(far.bytes).toBe((500 ** 2 + 63 ** 2) * 4);
    expect(sprites()[1].alpha).toBe(0);
    expect(far.covers(house)).toBe(true);
    far.update(r, 0.05, one, 1400);
    expect(sprites().map((s) => s.texture.width)).toEqual([63]);
    expect(far.bytes).toBe(63 ** 2 * 4);
    // Out of range: the instance shows at once, the pictures fade out over it.
    far.update(r, 1.5, one, 1500);
    expect(far.covers(house)).toBe(false);
    expect(far.root.visible).toBe(true);
    expect(far.root.alpha).toBe(1);
    far.update(r, 1.5, one, 1600);
    expect(far.root.alpha).toBeCloseTo(0.5);
    far.update(r, 1.5, one, 1700);
    expect(far.root.visible).toBe(false);
    // Back in range while warm: they fade in again before covering.
    far.update(r, 0.05, one, 2000);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.05, one, 2200);
    expect(far.covers(house)).toBe(true);
  });

  it("covers the instances its chunk's picture was made with, and only under its zoom", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    far.add(house);
    const r = renderer();
    expect(far.update(r, 0.5, view, 0)).toBe(false);
    expect(far.covers(house)).toBe(false);
    expect(far.update(r, 0.1, view, 0)).toBe(true);
    expect(far.covers(house)).toBe(true);
    // Under then over, into the chunk's own texture.
    expect(r.render).toHaveBeenCalledTimes(1);
    expect(house.under.render).toHaveBeenCalledWith(r);
    expect(house.over.render).toHaveBeenCalledWith(r);
    // Past the zoom (with a little give) the pictures go.
    far.update(r, 0.21, view, 10);
    expect(far.covers(house)).toBe(true);
    far.update(r, 0.3, view, 20);
    expect(far.covers(house)).toBe(false);
    expect(far.root.visible).toBe(false);
    // Kept a while, so zooming straight back in shows them without making them again.
    far.update(r, 0.1, view, 1000);
    expect(far.covers(house)).toBe(true);
    expect(r.render).toHaveBeenCalledTimes(1);
    far.update(r, 0.3, view, 1100);
    far.update(r, 0.3, view, 6000);
    expect(far.root.children.length).toBe(0);
  });

  it("shows an instance added since as it is, until a stale picture's time to be made again", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    far.add(house);
    const r = renderer();
    far.update(r, 0.1, view, 0);
    const shed = instance(60, 60);
    far.add(shed);
    far.update(r, 0.1, view, 100);
    expect(far.covers(shed)).toBe(false);
    expect(r.render).toHaveBeenCalledTimes(1);
    far.update(r, 0.1, view, 600);
    expect(far.covers(shed)).toBe(true);
    expect(r.render).toHaveBeenCalledTimes(2);
  });

  it("shows an instance built or changed since its picture as it is, not as the picture drew it (or didn't)", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const shed = instance(60, 60);
    shed.under.removeChildren();
    shed.over.removeChildren();
    far.add(house);
    far.add(shed);
    // Built (StaticSet.build): its tree is watched from here on.
    far.changed(house);
    const r = renderer();
    far.update(r, 0.1, view, 0);
    // Nothing of the shed's was built to draw.
    expect(far.covers(house)).toBe(true);
    expect(far.covers(shed)).toBe(false);
    shed.over.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
    far.changed(shed);
    house.over.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.1, view, 600);
    expect(far.covers(house)).toBe(true);
    expect(far.covers(shed)).toBe(true);
  });

  it("cuts each picture at its chunk, with every instance reaching into it, and hides one only where every picture it reaches has it", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0, resolution: 0.5 });
    // Straddles chunks 0 and 1 (a tall building rising into the row behind, say).
    const tower = instance(98, 50);
    const shed = instance(150, 50);
    far.add(tower);
    far.add(shed);
    far.changed(tower);
    far.changed(shed);
    const r = renderer();
    const drawn: PIXI.Container[][] = [];
    r.render.mockImplementation((picture: PIXI.Container) => {
      const parts: PIXI.Container[] = [];
      for (const part of [tower.under, tower.over, shed.under, shed.over]) part.render = () => { parts.push(part); };
      picture.render(r);
      drawn.push(parts);
    });
    // Only chunk 0's picture: chunk 1 shows as it is, the tower in it too.
    far.update(r, 0.1, { minX: -100, minY: 0, maxX: -1, maxY: 99 }, 0);
    expect(far.root.children.filter((c) => c instanceof PIXI.Sprite).map((c) => c.x)).toEqual([0]);
    expect(far.covers(tower)).toBe(false);
    far.update(r, 0.1, view, 10);
    expect(far.covers(tower)).toBe(true);
    expect(far.covers(shed)).toBe(true);
    // Chunk 1's picture has the tower stacked with the shed; each picture just its chunk.
    expect(drawn.some((parts) => parts.includes(tower.over) && parts.includes(shed.over))).toBe(true);
    const sprites = far.root.children.filter((c): c is PIXI.Sprite => c instanceof PIXI.Sprite);
    // Toward the screen's density, not the 0.5 most (halving stops before a picture is under 32 px a side).
    expect(sprites.map((s) => [s.x, s.texture.width])).toEqual(expect.arrayContaining([[0, 25], [100, 25]]));
    expect(sprites.every((s) => s.width === 100)).toBe(true);
  });

  it("makes pictures at the screen's density, again when the zoom leaves it behind, and within the byte budget", () => {
    const far = new FarBake(1000, { fade: 0, below: 1, budget: 100, pad: 0, resolution: 1 });
    far.add(instance(500, 500));
    const r = renderer();
    const width = () => (far.root.children.find((c) => c instanceof PIXI.Sprite) as PIXI.Sprite).texture.width;
    const one = { minX: 0, minY: 0, maxX: 999, maxY: 999 };
    far.update(r, 0.3, one, 0);
    expect(width()).toBe(500);
    // A little further out keeps it (within a level); far out it is made again smaller, after REBAKE_MS.
    far.update(r, 0.2, one, 600);
    expect(width()).toBe(500);
    far.update(r, 0.05, one, 1200);
    expect(width()).toBe(63);
    // Back in past the hysteresis it is blurry: made again finer.
    far.update(r, 0.3, one, 1800);
    expect(width()).toBe(500);
    // A budget too small for the view's ring at that density makes it coarser.
    const tight = new FarBake(1000, { fade: 0, below: 1, budget: 100, pad: 0, resolution: 1, bytes: 9 * 128 * 128 * 4 });
    tight.add(instance(500, 500));
    tight.update(r, 0.9, one, 0);
    expect((tight.root.children.find((c) => c instanceof PIXI.Sprite) as PIXI.Sprite).texture.width).toBe(125);
    expect(tight.bytes).toBeLessThanOrEqual(9 * 128 * 128 * 4);
  });

  it("never makes a picture again for the light: it is drawn unlit and takes the tint as it shows", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const wall = house.under.children[0] as PIXI.Sprite;
    wall.tint = 0x808080;
    far.setTint(0x808080);
    far.add(house);
    const depth = vi.spyOn(far as unknown as { bakeDepth: () => void }, "bakeDepth");
    const r = renderer();
    const tints: number[] = [];
    (house.under.render as ReturnType<typeof vi.fn>).mockImplementation(() => tints.push(wall.tint as number));
    far.update(r, 0.1, view, 0);
    expect(tints).toEqual([0xffffff]);
    expect(wall.tint).toBe(0x808080);
    const picture = far.root.children.find((c) => c instanceof PIXI.Sprite) as PIXI.Sprite;
    expect(picture.tint).toBe(0x808080);
    far.setTint(0x404060);
    far.update(r, 0.1, view, 600);
    expect(r.render.mock.calls.length).toBe(1);
    expect(picture.tint).toBe(0x404060);
    far.changed(house);
    far.update(r, 0.1, view, 1200);
    expect(depth).toHaveBeenCalledTimes(2);
  });

  it("draws night-lit windows into a picture of their own, over black, shown at the glow as it is now", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const window = nightLit(new PIXI.Sprite(PIXI.Texture.EMPTY));
    window.alpha = 0.3;
    house.over.addChild(window);
    const wall = house.under.children[0] as PIXI.Sprite;
    far.setTint(0x808080);
    wall.tint = 0x808080;
    far.add(house);
    const r = renderer();
    const seen: [number, boolean, number][] = [];
    (house.under.render as ReturnType<typeof vi.fn>).mockImplementation(() => seen.push([wall.tint as number, window.visible, window.alpha]));
    far.setGlow(0.3);
    far.update(r, 0.1, view, 0);
    // The picture unlit without the window; then the windows at full over black.
    expect(seen).toEqual([[0xffffff, false, 0.3], [0, true, 1]]);
    expect([wall.tint, window.visible, window.alpha]).toEqual([0x808080, true, 0.3]);
    const [picture, glow] = far.root.children as PIXI.Sprite[];
    expect(glow.blendMode).toBe(PIXI.BLEND_MODES.ADD);
    expect(glow.alpha).toBeCloseTo(0.3);
    far.setGlow(0.9);
    far.update(r, 0.1, view, 600);
    expect(r.render.mock.calls.length).toBe(2);
    expect(glow.alpha).toBeCloseTo(0.9);
    expect(picture.visible && glow.visible).toBe(true);
    far.setGlow(0);
    far.update(r, 0.1, view, 1200);
    expect(glow.visible).toBe(false);
  });

  it("keeps a daytime building cached after baking its hidden night lights", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const lamp = nightLit(new PIXI.Sprite(PIXI.Texture.EMPTY));
    lamp.visible = false;
    house.over.addChild(lamp);
    far.add(house);
    const r = renderer();
    for (let now = 0; now < 2400; now += 600) {
      far.update(r, 0.1, view, now);
      far.covers(house);
    }
    expect(r.render).toHaveBeenCalledTimes(2);
    expect(far.covers(house)).toBe(true);
  });

  it("drops the pictures furthest off the view's ring once past the byte budget", () => {
    const far = new FarBake(100, { fade: 0, below: 1, budget: 100, pad: 0, resolution: 0.32, bytes: 9 * 32 * 32 * 4 + 1 });
    for (let i = 0; i < 6; i++) far.add(instance(50 + i * 100, 50));
    const r = renderer();
    for (let i = 0; i < 6; i++) far.update(r, 0.3, { minX: i * 100, minY: 0, maxX: i * 100 + 99, maxY: 99 }, i * 10);
    // Pictures of chunks 0..5 were all made; only the ring around the last view (and what fits) stays.
    const xs = far.root.children.filter((c) => c instanceof PIXI.Sprite).map((c) => c.x);
    expect(xs).toEqual(expect.arrayContaining([400, 500]));
    expect(far.bytes).toBeLessThanOrEqual(9 * 32 * 32 * 4 + 1);
  });

  it("keeps showing a chunk's picture through a change until its new one is made (never a flicker)", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const tower = instance(98, 50);
    const shed = instance(150, 50);
    far.add(tower);
    far.add(shed);
    far.changed(tower);
    far.changed(shed);
    const r = renderer();
    far.update(r, 0.1, view, 0);
    expect(far.covers(shed)).toBe(true);
    tower.over.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
    // Stale, the pictures still show (too soon to make again): nothing on screen goes away, the
    // changed tower drawn as it is over them.
    far.update(r, 0.1, view, 100);
    expect(far.covers(tower)).toBe(false);
    expect(far.covers(shed)).toBe(true);
    expect(far.root.children.filter((c) => c instanceof PIXI.Sprite).every((c) => c.visible)).toBe(true);
    const made = r.render.mock.calls.length;
    far.update(r, 0.1, view, 600);
    expect(r.render.mock.calls.length).toBeGreaterThan(made);
    expect(far.covers(tower)).toBe(true);
    expect(far.covers(shed)).toBe(true);
  });

  it("makes a picture stale when the tree under an instance changes", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    far.add(house);
    far.changed(house);
    const r = renderer();
    far.update(r, 0.1, view, 0);
    house.over.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
    far.update(r, 0.1, view, 600);
    expect(r.render).toHaveBeenCalledTimes(2);
    far.update(r, 0.1, view, 1200);
    expect(r.render).toHaveBeenCalledTimes(2);
  });

  it("leaves a piece hidden in place out of the picture: the instance shows as it is until the picture is made again without it", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const stall = new PIXI.Container();
    stall.addChild(new PIXI.Sprite(PIXI.Texture.EMPTY));
    house.over.addChild(stall);
    far.add(house);
    const r = renderer();
    far.update(r, 0.1, view, 0);
    expect(far.covers(house)).toBe(true);
    // Packed away in place: no child added or removed, only a flag flipped.
    stall.children[0].visible = false;
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.1, view, 100);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.1, view, 600);
    expect(r.render).toHaveBeenCalledTimes(2);
    expect(far.covers(house)).toBe(true);
    // Unchanged since, it stays in the picture.
    far.update(r, 0.1, view, 1200);
    expect(far.covers(house)).toBe(true);
    expect(r.render).toHaveBeenCalledTimes(2);
  });

  it("shows completed buildings while an unfinished neighbour holds a tile without a preview", () => {
    const far = new FarBake(100, { fade: 0, below: 0.6, pad: 0 });
    const house = instance(50, 50);
    const shop = instance(30, 30);
    far.add(house);
    far.add(shop);
    far.unbuilt = new Set([shop]);
    const r = renderer();
    far.update(r, 0.5, view, 0, 4, false);
    expect(far.covers(house)).toBe(false);
    expect(r.render).not.toHaveBeenCalled();
    far.update(r, 0.5, view, 16, 4, true);
    expect(far.covers(house)).toBe(true);
    // A neighbouring chunk's preview cannot cover this house.
    far.update(r, 0.5, view, 32, 4, cx => cx === 1);
    expect(far.covers(house)).toBe(false);
    far.clear();
  });

  it("keeps the roof preview under the first picture throughout its fade", () => {
    const far = new FarBake(100, { fade: 200, below: 0.6, pad: 0 });
    const house = instance(50, 50);
    far.add(house);
    const r = renderer();
    far.update(r, 0.1, view, 0, 4, () => true);
    const picture = far.root.children.find(child => child instanceof PIXI.Sprite)!;
    expect(picture.alpha).toBe(0);
    expect(far.covers(house)).toBe(true);
    far.update(r, 0.1, view, 100, 4, () => true);
    expect(picture.alpha).toBeCloseTo(0.5);
    expect(far.covers(house)).toBe(true);
    far.update(r, 0.1, view, 120, 4, () => false);
    expect(far.covers(house)).toBe(false);
    far.clear();
  });

  it("fades a refined picture over a partial picture at the same resolution", () => {
    const far = new FarBake(100, { fade: 200, below: 1, pad: 0 });
    const house = instance(50, 50);
    const r = renderer();
    far.add(house);
    const update = (now: number) => far.update(r, 0.1, view, now, 4, () => true);
    update(0);
    update(200);
    const first = far.root.children[0];
    far.changed(house);
    update(600);
    expect(first.destroyed).toBe(false);
    expect(far.root.children[1].alpha).toBe(0);
    update(700);
    expect(far.root.children[1].alpha).toBeCloseTo(0.5);
    update(800);
    expect(first.destroyed).toBe(true);
    far.clear();
  });

  it("keeps an opaque building on its own preview while its cached picture is stale", () => {
    const far = new FarBake(100, { below: 1, pad: 0, fade: 0 });
    const house = instance(50, 50);
    const r = renderer();
    far.add(house);
    far.update(r, 0.1, view, 0, 4, () => true);
    far.changed(house);
    expect(far.covers(house)).toBe(true);
    expect(far.covers(house, true)).toBe(false);
    far.update(r, 0.1, view, 100, 4, () => false);
    expect(far.covers(house)).toBe(false);
    far.clear();
  });

  it("uses a roof preview for a newly listed house while other objects stay live", () => {
    const far = new FarBake(100, { below: 1, pad: 0 });
    const house = instance(100, 50), tree = instance(50, 50);
    house.spec = { roofInPreview: true };
    const r = renderer();
    far.add(instance(50, 50));
    far.add(instance(150, 50));
    far.update(r, 0.1, view, 0, 100);
    far.add(house);
    far.add(tree);
    far.update(r, 0.1, view, 0, 0, x => x === 0);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.1, view, 1, 0, () => true);
    expect(far.covers(house)).toBe(true);
    expect(far.covers(tree)).toBe(false);
    expect(far.covers(house, true)).toBe(false);
    far.clear();
  });

  it("opens a cached tile for an opaque roof with an active cutout", () => {
    const far = new FarBake(100, { fade: 0, below: 0.6, pad: 0 });
    const house = instance(50, 50);
    far.add(house);
    const r = renderer();
    far.update(r, 0.5, view, 0);
    expect(far.covers(house, true)).toBe(true);
    far.update(r, 0.5, view, 16);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.5, view, 32);
    expect(far.covers(house)).toBe(true);
    expect(r.render).toHaveBeenCalledTimes(1);
    far.clear();
  });

  it("shows a chunk as it is while a roof in it is faded, and pictures its roofs whole", () => {
    const far = new FarBake(100, { fade: 0, below: 0.2, budget: 100, pad: 0 });
    const house = instance(50, 50);
    const shop = instance(20, 20);
    far.add(house);
    far.add(shop);
    house.over.alpha = 0.1;
    const r = renderer();
    let alphas: number[] = [];
    for (const part of [house.under, house.over, shop.under, shop.over]) part.render = () => { alphas.push(part.alpha); };
    far.update(r, 0.1, view, 0);
    expect(alphas).toEqual([1, 1, 1, 1]);
    expect(house.over.alpha).toBe(0.1);
    // Seen faded, the whole chunk (its neighbours too) shows as it is from the next frame.
    far.covers(house);
    far.update(r, 0.1, view, 10);
    expect(far.covers(house)).toBe(false);
    expect(far.covers(shop)).toBe(false);
    expect((far.root.children[0] as PIXI.Sprite).visible).toBe(false);
    // Whole again, the picture (already made whole) is back a frame on, without being made again.
    house.over.alpha = 1;
    far.update(r, 0.1, view, 20);
    expect(far.covers(house)).toBe(false);
    far.update(r, 0.1, view, 30);
    expect(far.covers(house)).toBe(true);
    expect(far.covers(shop)).toBe(true);
    expect(r.render).toHaveBeenCalledTimes(1);
  });
});

it("expires city pictures while the map is open and retains the building list for the return", () => {
  const far = new FarBake(100, { below: .55, pad: 0, fade: 0, resolution: .5 });
  const house = instance(40, 40);
  far.add(house);
  const r = renderer();
  far.update(r, .4, view, 0);
  expect(far.bytes).toBe(10000);
  far.rest(100);
  expect(far.covers(house)).toBe(false);
  far.rest(500);
  expect(far.bytes).toBe(10000);
  far.rest(5100);
  expect(far.bytes).toBe(0);
  far.update(r, .4, view, 5200);
  expect(far.covers(house)).toBe(true);
  far.clear();
});
