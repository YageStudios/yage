import * as PIXI from "pixi.js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { FramePrint } from "yage/streaming/frame-print";
import { printObject, sendsAhead, shadowFrameSize, ShadowPass } from "yage/streaming/shadow-pass";
vi.unmock("pixi.js");

beforeAll(() => {
  class Canvas {
    width = 0;
    height = 0;
    getContext = (kind: string) => (kind === "2d" ? { fillStyle: "", fillRect() {} } : null);
  }
  vi.stubGlobal("HTMLCanvasElement", Canvas);
  vi.stubGlobal("document", { createElement: () => new Canvas() });
});

const meshOf = () => {
  const program = PIXI.Program.from("void main(){}", "void main(){}", "test-print");
  // What a compile would leave: the shader's one active uniform.
  (program as unknown as { uniformData: object }).uniformData = { uAlpha: {} };
  const geometry = new PIXI.Geometry().addAttribute("aV", [0, 0, 1, 0, 1, 1], 2);
  const mesh = new PIXI.Mesh(geometry, new PIXI.Shader(program, { uAlpha: 1 }));
  const parent = mesh.enableTempParent();
  mesh.updateTransform();
  mesh.disableTempParent(parent);
  return mesh;
};
const frames = (print: FramePrint, mesh: PIXI.Mesh<PIXI.Shader>, n: number) => {
  const same: boolean[] = [];
  for (let i = 0; i < n; i++) {
    print.begin();
    printObject(print, mesh);
    same.push(print.end());
  }
  return same;
};

describe("printObject", () => {
  it("keeps a still mesh from its second frame", () => {
    expect(frames(new FramePrint(), meshOf(), 3)).toEqual([false, true, true]);
  });

  it("can't see into a mesh with a draw of its own", () => {
    const mesh = meshOf();
    const render = (mesh as any)._render.bind(mesh);
    (mesh as any)._render = (r: PIXI.Renderer) => render(r);
    expect(frames(new FramePrint(), mesh, 3)).toEqual([false, false, false]);
  });

  it("sees into one that sends data up ahead of Mesh's draw, by its count of what it sent", () => {
    const mesh = meshOf();
    let sent = 0;
    const render = (mesh as any)._render.bind(mesh);
    (mesh as any)._render = (r: PIXI.Renderer) => render(r);
    sendsAhead(mesh, () => sent);
    const print = new FramePrint();
    expect(frames(print, mesh, 3)).toEqual([false, true, true]);
    sent++;
    expect(frames(print, mesh, 2)).toEqual([false, true]);
  });
});

it("destroying a shadow pass releases all five private shaders", () => {
  const pass = new ShadowPass();
  const dispose = vi.spyOn(PIXI.Shader.prototype, "destroy");
  try {
    pass.destroy({ children: true });
    expect(new Set(dispose.mock.instances).size).toBe(5);
    expect(dispose).toHaveBeenCalledTimes(5);
  } finally { dispose.mockRestore(); }
});

it("defers caster transforms until shadows draw at the new camera scale", () => {
  const pass = new ShadowPass();
  pass.fade = [.3, .45];
  const caster = pass.heights.addChild(new PIXI.Container());
  const update = vi.spyOn(caster, "updateTransform");
  const parent = pass.enableTempParent();
  const projectionMatrix = new PIXI.Matrix().scale(.02, .02);
  const renderer = { projection: { projectionMatrix }, screen: { width: 100, height: 100 } } as PIXI.Renderer;
  try {
    pass.scale.set(.134);
    caster.x = 20;
    pass.updateTransform();
    pass.render(renderer);
    expect(update).not.toHaveBeenCalled();
    pass.scale.set(2);
    pass.updateTransform();
    // Stop where the first GPU buffer would be allocated by the renderer.
    const stop = new Error("reached GPU buffers");
    vi.spyOn(PIXI.RenderTexture.prototype, "resize").mockImplementationOnce(() => { throw stop; });
    expect(() => pass.render(renderer)).toThrow(stop);
    expect(update).toHaveBeenCalledOnce();
    expect(caster.worldTransform.tx).toBe(40);
  } finally {
    vi.restoreAllMocks();
    pass.disableTempParent(parent);
    pass.destroy({ children: true });
  }
});

vi.mock("yage/streaming/window-light", async (original) => ({
  ...await original<typeof import("yage/streaming/window-light")>(), renderInto: vi.fn(),
}));

it("redraws moving casts and establishes a fresh comparison when the camera stops", () => {
  const pass = new ShadowPass();
  const frame = new PIXI.Rectangle(0, 0, 100, 100);
  const projectionMatrix = new PIXI.Matrix().scale(.02, .02);
  const renderer = {
    projection: { projectionMatrix }, renderTexture: { sourceFrame: frame, destinationFrame: frame },
    view: frame, screen: frame, batch: { flush() {} }, state: { set() {} },
  } as unknown as PIXI.Renderer;
  const parent = pass.enableTempParent();
  const mesh = pass.casts.addChild(meshOf());
  const reads = vi.fn(() => 1);
  sendsAhead(mesh, reads);
  vi.spyOn(PIXI.Mesh.prototype, "render").mockImplementation(() => {});
  try {
    pass.updateTransform();
    pass.render(renderer);
    projectionMatrix.tx += .1;
    pass.render(renderer);
    expect(pass.drawn.casts).toBe(2);
    expect(reads).not.toHaveBeenCalled();
    pass.render(renderer);
    expect(pass.drawn.casts).toBe(3);
    pass.render(renderer);
    expect(pass.drawn.kept.casts).toBe(1);
    mesh.x = 8;
    pass.render(renderer);
    expect(pass.drawn.casts).toBe(4);
  } finally {
    pass.disableTempParent(parent);
    pass.destroy({ children: true });
    vi.restoreAllMocks();
  }
});


it("keeps height storage stable across fractional zoom steps and covers the final pixel", () => {
  expect(shadowFrameSize(3257)).toBe(3264);
  expect(shadowFrameSize(3264)).toBe(3264);
  expect(shadowFrameSize(3264.01)).toBe(3328);
  expect(shadowFrameSize(3313)).toBe(3328);
});
