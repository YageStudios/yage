import { expect, test } from "vitest";
import { expectZeroGC } from "../../testing/gc";
import { GraphicsAttributes } from "./graphics-attributes";

test("varying animated vertex counts reuse upload storage without allocating views", async () => {
  const upload = new GraphicsAttributes();
  const cases = [1024, 257, 713].map(count => ({
    points: Array.from({ length: count * 2 }, (_, i) => i + .125),
    uvs: Array.from({ length: count * 2 }, (_, i) => i / 2048),
    colors: Array<number>(count).fill(0xff123456),
    ids: Array<number>(count).fill(0),
  }));
  const first = cases[0], storage = upload.write(first.points, first.uvs, first.colors, first.ids);
  await expectZeroGC(function animatePackedSize(frame: number) {
    const c = cases[frame % cases.length];
    upload.write(c.points, c.uvs, c.colors, c.ids);
  }, { warmup: 1000, frames: 3000 });
  for (const c of cases) {
    const data = upload.write(c.points, c.uvs, c.colors, c.ids);
    expect(data).toBe(storage);
    expect(data[0]).toBe(.125);
    expect(data[(c.ids.length - 1) * 6 + 1]).toBe(c.points.at(-1));
  }
});
