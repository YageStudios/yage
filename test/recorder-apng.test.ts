import { crc32, deflateSync, inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { encodeApng } from "../engine/dev/recorder";

const chunks = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: { type: string; data: Uint8Array; crcOk: boolean }[] = [];
  for (let o = 8; o < bytes.length; ) {
    const len = view.getUint32(o);
    const type = String.fromCharCode(...bytes.subarray(o + 4, o + 8));
    const data = bytes.subarray(o + 8, o + 8 + len);
    out.push({ type, data, crcOk: view.getUint32(o + 8 + len) === crc32(bytes.subarray(o + 4, o + 8 + len)) });
    o += 12 + len;
  }
  return out;
};

it("encodes an APNG whose frames, delays and checksums a decoder accepts", async () => {
  const w = 2, h = 2;
  // Two frames of filter-0 RGB rows: red, then blue.
  const frame = (r: number, b: number) => new Uint8Array(deflateSync(Buffer.from([0, r, 0, b, r, 0, b, 0, r, 0, b, r, 0, b])));
  const bytes = new Uint8Array(await encodeApng(w, h, [{ data: frame(255, 0), delayMs: 16 }, { data: frame(0, 255), delayMs: 33 }]).arrayBuffer());
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const list = chunks(bytes);
  expect(list.map((c) => c.type)).toEqual(["IHDR", "acTL", "fcTL", "IDAT", "fcTL", "fdAT", "IEND"]);
  expect(list.every((c) => c.crcOk)).toBe(true);
  const be = (d: Uint8Array, at: number, n: 2 | 4) => (n === 4 ? new DataView(d.buffer, d.byteOffset).getUint32(at) : new DataView(d.buffer, d.byteOffset).getUint16(at));
  expect(be(list[1].data, 0, 4)).toBe(2);
  // Sequence numbers run across fcTL and fdAT: 0, 1, 2.
  expect([be(list[2].data, 0, 4), be(list[4].data, 0, 4), be(list[5].data, 0, 4)]).toEqual([0, 1, 2]);
  expect([be(list[2].data, 20, 2), be(list[4].data, 20, 2)]).toEqual([16, 33]);
  expect([...inflateSync(list[5].data.subarray(4))].slice(1, 4)).toEqual([0, 0, 255]);
});
