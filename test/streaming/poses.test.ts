// @vitest-environment jsdom
import { vi } from "vitest";
vi.unmock("pixi.js");
import * as PIXI from "pixi.js";
import { describe, expect, it } from "vitest";
import { ChunkScene, LOOK, POSE, poseStorey, raisedLieTurn, type ChunkLayerStyle } from "yage/streaming/layer";
import { createSnapshot } from "yage/streaming/protocol";

HTMLCanvasElement.prototype.getContext = (() => null) as never;

const style: ChunkLayerStyle = { atlas: PIXI.Texture.EMPTY, grid: [1, 1], size: [16, 16], palette: [0xffffff] };

describe("ChunkScene poses", () => {
  it("poses named slots, keeps the poses across snapshots and stands everyone else", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    scene.push(createSnapshot(0, 0, 1, 4), 0);
    scene.setPoses(0, 0, [{ slot: 1, pose: POSE.Lie, turn: 0.5 }, { slot: 3, pose: POSE.SitLeft, turn: 0 }, { slot: 9, pose: POSE.Sit, turn: 0 }]);
    const layer = scene.view(0, 0).layer!;
    expect([...layer.poseArray]).toEqual([0, 0, 1, 0.5, 0, 0, 3, 0]);
    // A bigger snapshot: the poses still apply, the new slots stand.
    scene.push(createSnapshot(0, 0, 2, 6), 50);
    layer.interpolate(Infinity);
    expect([...layer.poseArray]).toEqual([0, 0, 1, 0.5, 0, 0, 3, 0, 0, 0, 0, 0]);
    scene.setPoses(0, 0, []);
    expect(layer.poseArray.every((v) => v === 0)).toBe(true);
    // No layer yet: nothing to pose, nothing thrown.
    scene.setPoses(5, 5, [{ slot: 0, pose: POSE.Lie, turn: 1 }]);
    scene.destroy();
  });

  it("offsets a companion in the draw buffers, follows its gid and restores the original coordinates", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    try {
      const snap = createSnapshot(0, 0, 1, 2);
      snap.gid.set([10,11]); snap.x.set([80,160]); snap.y.set([40,80]);
      scene.push(snap,0);
      const layer = scene.view(0,0).layer!;
      const xs = () => Array.from(layer.geometry.getBuffer("aCurX").data as Int16Array);
      layer.offsetCompanion(11,-2,0);
      expect(xs()).toEqual([80,144]);
      expect([...snap.x]).toEqual([80,160]);
      scene.place(10,30,40);
      expect(xs()).toEqual([240,144]);
      const next = createSnapshot(0,0,2,2);
      next.gid.set([11,10]); next.x.set([170,80]);
      scene.push(next,50); layer.interpolate(Infinity);
      expect(xs()).toEqual([154,240]);
      layer.offsetCompanion(-1);
      expect(xs()).toEqual([170,240]);
    } finally { scene.destroy(); }
  });

  it("poses one entity by gid wherever its slot is, over its slot pose, until let go", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const first = createSnapshot(0, 0, 1, 3);
    first.gid.set([10, 11, 12]);
    scene.push(first, 0);
    const layer = scene.view(0, 0).layer!;
    scene.setPoses(0, 0, [{ slot: 1, pose: POSE.Lie, turn: 0.5 }]);
    scene.poseEntity(11, POSE.Roll, 2);
    expect([...layer.poseArray]).toEqual([0, 0, 6, 2, 0, 0]);
    // The next snapshot has it in another slot: the pose follows it there.
    const next = createSnapshot(0, 0, 2, 3);
    next.gid.set([11, 12, 10]);
    scene.push(next, 50);
    layer.interpolate(Infinity);
    expect([...layer.poseArray]).toEqual([6, 2, 1, 0.5, 0, 0]);
    scene.poseEntity(12, POSE.Hidden);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 0, 0]);
    scene.poseEntity(-1);
    expect([...layer.poseArray]).toEqual([0, 0, 1, 0.5, 0, 0]);
    scene.destroy();
  });

  it("applies and clears prop opacity without moving the prop to another floor", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style, props: style });
    scene.setProps(0, 0, createSnapshot(0, 0, 1, 2));
    const props = scene.view(0, 0).props!;
    props.filterPoses = (_snapshot, data) => { data[0] = POSE.Translucent; data[1] = .9; data[2] = POSE.Dithered; data[3] = .375; };
    props.invalidatePoses();
    expect([...props.poseArray]).toEqual([POSE.Translucent, Math.fround(.9), POSE.Dithered, .375]);
    expect(poseStorey(POSE.Dithered, .375)).toBe(0);
    expect(poseStorey(POSE.Translucent, .9)).toBe(0);
    props.filterPoses = undefined;
    props.invalidatePoses();
    expect([...props.poseArray]).toEqual([0, 0, 0, 0]);
    scene.destroy();
  });

  it("turns heads with the poses: a slot's look, an entity's over it, everyone else at the viewer", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const first = createSnapshot(0, 0, 1, 3);
    first.gid.set([10, 11, 12]);
    scene.push(first, 0);
    const layer = scene.view(0, 0).layer!;
    scene.setPoses(0, 0, [{ slot: 0, pose: POSE.Kneel, turn: -1, look: LOOK.Left }, { slot: 2, pose: POSE.Lie, turn: 0 }]);
    expect([...layer.lookArray]).toEqual([LOOK.Left, LOOK.Front, LOOK.Front]);
    scene.poseEntity(11, POSE.Stand, 0, LOOK.Back);
    expect([...layer.lookArray]).toEqual([LOOK.Left, LOOK.Back, LOOK.Front]);
    scene.poseEntity(-1);
    scene.setPoses(0, 0, []);
    expect([...layer.lookArray]).toEqual([0, 0, 0]);
    scene.destroy();
  });

  it("lays a sleeper a storey up (RaisedLie): its storey the turn's whole part, its angle the fraction; placed off a floor, it comes down", () => {
    const turn = raisedLieTurn(3, -Math.PI / 2);
    expect(Math.floor(turn)).toBe(3);
    expect(turn - 3).toBeCloseTo(0.75, 6);
    expect(poseStorey(POSE.RaisedLie, turn)).toBe(3);
    expect(poseStorey(POSE.Raised, 2)).toBe(2);
    expect(poseStorey(POSE.Lie, 1.5)).toBe(0);
    // A whole turn round stays below the next storey.
    expect(Math.floor(raisedLieTurn(1, Math.PI * 2 - 1e-9))).toBe(1);
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const snap = createSnapshot(0, 0, 1, 2);
    snap.gid.set([10, 11]);
    scene.push(snap, 0);
    const layer = scene.view(0, 0).layer!;
    scene.setPoses(0, 0, [{ slot: 0, pose: POSE.RaisedLie, turn }, { slot: 1, pose: POSE.RaisedLie, turn }]);
    expect([...layer.poseArray]).toEqual([10, Math.fround(turn), 10, Math.fround(turn)]);
    // The page's placed entity on the ground: not lying up a floor.
    scene.place(11, 5, 5);
    expect([...layer.poseArray]).toEqual([10, Math.fround(turn), 0, 0]);
    scene.destroy();
  });

  it("sits someone a storey up (RaisedSit): its storey the turn's size, facing left below 0; placed off a floor, it comes down", () => {
    expect(poseStorey(POSE.RaisedSit, 2)).toBe(2);
    expect(poseStorey(POSE.RaisedSit, -3)).toBe(3);
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const snap = createSnapshot(0, 0, 1, 2);
    snap.gid.set([10, 11]);
    scene.push(snap, 0);
    const layer = scene.view(0, 0).layer!;
    scene.setPoses(0, 0, [{ slot: 0, pose: POSE.RaisedSit, turn: -2 }, { slot: 1, pose: POSE.RaisedSit, turn: 1 }]);
    expect([...layer.poseArray]).toEqual([11, -2, 11, 1]);
    scene.place(11, 5, 5);
    expect([...layer.poseArray]).toEqual([11, -2, 0, 0]);
    scene.destroy();
  });

  it("raises a storey's people by the scene's lift, the placed entity only on the storey the page places it on", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    const snap = createSnapshot(0, 0, 1, 3);
    snap.gid.set([10, 11, 12]);
    scene.push(snap, 0);
    const layer = scene.view(0, 0).layer!;
    scene.setStorey(0, -34);
    const shared = (scene as unknown as { entities: { shared: PIXI.UniformGroup } }).entities.shared;
    expect([...(shared.uniforms.uStorey as Float32Array)]).toEqual([0, -34]);
    scene.setPoses(0, 0, [{ slot: 0, pose: POSE.Raised, turn: 1 }, { slot: 2, pose: POSE.Raised, turn: 2 }]);
    expect([...layer.poseArray]).toEqual([9, 1, 0, 0, 9, 2]);
    scene.place(12, 5, 5);
    expect([...layer.poseArray]).toEqual([9, 1, 0, 0, 0, 0]);
    scene.setPoses(0, 0, [{ slot: 1, pose: POSE.Hidden, turn: 0 }, { slot: 2, pose: POSE.Hidden, turn: 0 }]);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 0, 0]);
    // Placed on a storey: raised by the scene's lift (its depth stays its ground's), whatever its slot's pose.
    scene.place(12, 5, 5, 2);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 9, 2]);
    scene.place(12, 6, 5, 2);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 9, 2]);
    // Held or posed by gid up there (a blow's tilt, a roll): still on its floor; hidden still hides it.
    scene.holdPose(12, POSE.Hunch, 0.3);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 9, 2]);
    scene.poseEntity(12, POSE.Roll, 1);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 9, 2]);
    scene.poseEntity(-1);
    scene.holdPose(12, POSE.Hidden);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 7, 0]);
    scene.releasePose(12);
    scene.place(12, 6, 5);
    expect([...layer.poseArray]).toEqual([0, 0, 7, 0, 0, 0]);
    scene.destroy();
  });

  it("holds poses taken on a tick the drawn snapshot has not reached until it does", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    scene.push(createSnapshot(0, 0, 1, 2), 0);
    const layer = scene.view(0, 0).layer!;
    scene.push(createSnapshot(0, 0, 2, 2), 50);
    scene.setPoses(0, 0, [{ slot: 1, pose: POSE.Lie, turn: 0 }], 2);
    expect([...layer.poseArray]).toEqual([0, 0, 0, 0]);
    layer.interpolate(Infinity);
    expect([...layer.poseArray]).toEqual([0, 0, 1, 0]);
    scene.destroy();
  });

  it("filters the reached pose list against the drawn snapshot and refreshes it on a view change", () => {
    const scene = new ChunkScene({ chunkSize: 2048, style });
    scene.push(createSnapshot(0, 0, 1, 2), 0);
    const layer = scene.view(0, 0).layer!;
    let shown = false;
    layer.filterPoses = (snapshot, data) => {
      if (snapshot.x[1] === 80 && !shown && data[2] === POSE.Raised) data[2] = POSE.Hidden;
    };
    const next = createSnapshot(0, 0, 2, 2);
    next.x[1] = 80;
    scene.push(next, 50);
    scene.setPoses(0, 0, [{ slot: 1, pose: POSE.Raised, turn: 1 }], 2);
    expect(layer.poseArray[2]).toBe(POSE.Stand);
    layer.interpolate(Infinity);
    expect(layer.poseArray[2]).toBe(POSE.Hidden);
    shown = true;
    layer.invalidatePoses();
    expect(layer.poseArray[2]).toBe(POSE.Raised);
    scene.destroy();
  });

  it("someone walking hunched or up a storey keeps the way they walk; lying or sat faces the viewer", () => {
    const rigged: ChunkLayerStyle = { ...style, rig: { atlas: PIXI.Texture.EMPTY, grid: [1, 1], neck: 0, follow: 3, ranges: [] } };
    const scene = new ChunkScene({ chunkSize: 2048, style: rigged });
    const at = (y: number, tick: number) => {
      const s = createSnapshot(0, 0, tick, 3);
      s.gid.set([20, 21, 22]);
      s.tint.set([0, 0, 0]);
      s.y.set([y * 8, y * 8, y * 8]);
      return s;
    };
    scene.push(at(10, 0), 0);
    const layer = scene.view(0, 0).layer!;
    scene.setPoses(0, 0, [
      { slot: 0, pose: POSE.Kneel, turn: 1, look: LOOK.Right },
      { slot: 0, pose: POSE.Hunch, turn: 0.28 },
      { slot: 1, pose: POSE.Raised, turn: 1 },
      { slot: 2, pose: POSE.Lie, turn: 0 },
    ]);
    // All three walk up the screen, away from the viewer.
    scene.push(at(4, 1), 1);
    layer.interpolate(Infinity);
    expect([...layer.lookArray]).toEqual([LOOK.Back, LOOK.Back, LOOK.Front]);
    scene.destroy();
  });

  it("the placed entity turns as the page walks it, and a look set from outside shows before the next snapshot", () => {
    const rigged: ChunkLayerStyle = { ...style, rig: { atlas: PIXI.Texture.EMPTY, grid: [1, 1], neck: 0, follow: 3, ranges: [] } };
    const scene = new ChunkScene({ chunkSize: 2048, style: rigged });
    const first = createSnapshot(0, 0, 1, 3);
    first.gid.set([10, 11, 12]);
    first.tint.set([0, 0, 0]);
    scene.push(first, 0);
    const layer = scene.view(0, 0).layer!;
    scene.place(11, 0, 0);
    expect([...layer.lookArray]).toEqual([LOOK.Front, LOOK.Front, LOOK.Front]);
    // A small shuffle turns nothing; a step to the right turns it, all within the one snapshot.
    scene.place(11, 1, 0);
    expect([...layer.lookArray]).toEqual([LOOK.Front, LOOK.Front, LOOK.Front]);
    scene.place(11, 4, 0);
    expect([...layer.lookArray]).toEqual([LOOK.Front, LOOK.Right, LOOK.Front]);
    // Someone else turned to aim (Facings.face): their slot shows it without a new snapshot.
    scene.face(12, LOOK.Back);
    scene.place(11, 4, 0);
    expect([...layer.lookArray]).toEqual([LOOK.Front, LOOK.Right, LOOK.Back]);
    scene.destroy();
  });
});
