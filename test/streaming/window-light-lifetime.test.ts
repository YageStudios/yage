import * as PIXI from "pixi.js";
import { beforeAll, expect, it, vi } from "vitest";
import { LampLightMesh, LightPass, WindowLightMesh } from "yage/streaming/window-light";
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

it.each([LampLightMesh, WindowLightMesh])("releases each light shader when its layer is destroyed", Light => {
  const layer = new PIXI.Container();
  const mesh = layer.addChild(new Light(new PIXI.Geometry()));
  const dispose = vi.spyOn(mesh.shader, "destroy");
  layer.destroy({ children: true });
  expect(dispose).toHaveBeenCalledOnce();
});

it("disposes both offscreen light batches with their pass", () => {
  const root = new PIXI.Container();
  const pass = root.addChild(new LightPass());
  const screen = new PIXI.Rectangle(0, 0, 16, 16);
  const renderer = {
    screen, view: screen, resolution: 1,
    projection: { projectionMatrix: new PIXI.Matrix() },
    renderTexture: { sourceFrame: screen, destinationFrame: screen, bind() {} },
    globalUniforms: { update() {} }, shader: {}, batch: { flush() {} }, framebuffer: { clear() {} },
  };
  pass.render(renderer as unknown as PIXI.Renderer);
  const mesh = vi.spyOn(PIXI.Mesh.prototype, "destroy");
  const shader = vi.spyOn(PIXI.Shader.prototype, "destroy");
  try {
    root.destroy({ children: true });
    expect(mesh).toHaveBeenCalledTimes(2);
    expect(shader).toHaveBeenCalledTimes(2);
  } finally { mesh.mockRestore(); shader.mockRestore(); }
});
