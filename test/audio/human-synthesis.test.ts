import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { randomSource } from "../../engine/audio/dsp";
import { synthesizeHuman, type VocalFrame } from "../../engine/audio/presets/airport-human";

const frames = (): VocalFrame[] => [
  { at:0,pitch:130,mouth:[520,1210,2450],gain:0 },
  { at:0.2,pitch:128,mouth:[720,1160,2520],gain:1 },
  { at:0.4,pitch:120,mouth:[460,850,2460],gain:0 },
];
const options = { sampleRate:24000,pitch:1.031,brightness:1.119,rough:0.13 };

test("preserves the original PCM bit for bit", () => {
  const pcm = synthesizeHuman(frames(),7,options);
  expect(createHash("sha256").update(new Uint8Array(pcm.buffer)).digest("hex"))
    .toBe("f80d75b54dd40d044fc1c7f9bd262f526b91f825135fd882a358b584eca8a57c");
});

test.each([0,7,4294967295])("seed %s matches the callback draw stream across changing gestures and frame capacity", seed => {
  const long: VocalFrame[] = Array.from({length:132},(_,i)=>({
    at:0.4*i/131,pitch:150.5-i/10,mouth:[520.3,1210.2,2450.1],gain:i===0||i===131?0:0.68,
    voiced:i%3?0.94:0,breath:0.13,friction:i%5?0:0.85,
  }));
  for (const gesture of [frames(),long,frames()]) {
    const reference = synthesizeHuman(gesture,randomSource(seed),options);
    const out = new Float32Array(reference.length);
    const actual = synthesizeHuman(gesture,seed,options,()=>out);
    expect(actual).toBe(out);
    expect(actual).toEqual(reference);
    expect(actual[0]).toBe(0);
    expect(actual[actual.length-1]).toBe(0);
  }
});

test("a nested synthesis in the buffer provider preserves the outer render options", () => {
  const reference = synthesizeHuman(frames(),7,options);
  const actual = synthesizeHuman(frames(),7,options,n=>{
    synthesizeHuman(frames(),8,{sampleRate:8000,pitch:0.7,brightness:0.8,rough:0.9});
    return new Float32Array(n);
  });
  expect(actual).toEqual(reference);
});

test.each([
  {sampleRate:7999},{sampleRate:96001},{pitch:0},{brightness:0},{rough:-0.1},{rough:1.1},{sampleRate:NaN},
])("rejects invalid render options %j", invalid => {
  expect(()=>synthesizeHuman(frames(),7,invalid)).toThrow(RangeError);
});

test.each([
  {at:NaN},{at:-1},{pitch:0},{pitch:Infinity},{gain:-1},{gain:NaN},
  {mouth:[0,1210,2450]},{mouth:[520,Infinity,2450]},{mouth:[520,1210]},
  {voiced:1.1},{breath:-0.1},{friction:NaN},
])("rejects invalid vocal frames %j", invalid => {
  const gesture = frames(); Object.assign(gesture[1],invalid);
  expect(()=>synthesizeHuman(gesture,7)).toThrow(RangeError);
});

test("rejects missing endpoints, decreasing times, excessive duration and incorrectly sized storage", () => {
  expect(()=>synthesizeHuman(frames().slice(0,1),7)).toThrow(RangeError);
  expect(()=>synthesizeHuman(frames().slice(1),7)).toThrow(RangeError);
  const decreasing=frames(); decreasing[2].at=0.1;
  expect(()=>synthesizeHuman(decreasing,7)).toThrow(RangeError);
  const tooLong=frames(); tooLong[2].at=31;
  expect(()=>synthesizeHuman(tooLong,7)).toThrow(RangeError);
  expect(()=>synthesizeHuman(frames(),7,{},()=>new Float32Array(2))).toThrow(RangeError);
});
