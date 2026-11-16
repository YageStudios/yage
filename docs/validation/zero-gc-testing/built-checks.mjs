import test from 'node:test';
import assert from 'node:assert/strict';
import { expectZeroGC, measureAllocations } from '../../../dist/testing/gc.js';
import { allocationsInFrames, assertSamplingProfile } from '../../../dist/testing/gc-profile.js';
const options = { warmup: 1000, frames: 2000 };
test('built package measures real garbage and cleans up after invalid fixtures', async () => {
  const data = new Int32Array(1);
  assert.equal((await expectZeroGC(() => { data[0]++; })).bytes, 0);
  assert.equal(data[0], 15000);
  const held = [];
  const report = await measureAllocations(function retained() { held.push(new Array(128).fill(1)); }, options);
  assert.ok(report.bytes > 0);
  let latest;
  await assert.rejects(expectZeroGC(function garbage() { latest = new Array(256).fill(2); }, options), /sampled bytes over 2000 frames/);
  assert.equal(latest.length, 256);
  const warm = [];
  assert.equal((await expectZeroGC(frame => { if (frame < 1000) warm.push(new Array(128).fill(1)); else data[0]++; }, options)).bytes, 0);
  for (const invalid of [{ frames: 0 }, { warmup: -1 }, { frames: 1.5 }, { warmup: Infinity }]) await assert.rejects(measureAllocations(() => {}, invalid), /positive safe integers/);
  await assert.rejects(measureAllocations(() => Promise.resolve(), options), /synchronous/);
  await assert.rejects(measureAllocations(() => { throw new Error('fixture failed'); }, options), /fixture failed/);
  const running = measureAllocations(() => {}, options);
  await assert.rejects(measureAllocations(() => {}, options), /serially/);
  assert.equal((await running).bytes, 0);
});
const node = (id, name, children = []) => ({ id, selfSize: 99999, callFrame: { functionName: name, scriptId: '0', url: 'fixture.ts', lineNumber: 0, columnNumber: 0 }, children });
test('built profile accounting excludes warm and inspector samples and rejects missing nodes', () => {
  const profile = { head: node(1, 'root', [node(2, 'inspector'), node(3, 'runAllocationFrames', [node(4, 'system'), node(5, '')])]), samples: [
    { nodeId: 4, size: 500, ordinal: 1 }, { nodeId: 2, size: 1000, ordinal: 2 }, { nodeId: 3, size: 10, ordinal: 3 }, { nodeId: 4, size: 20, ordinal: 4 }, { nodeId: 4, size: 30, ordinal: 5 }, { nodeId: 5, size: 5, ordinal: 6 }
  ] };
  assertSamplingProfile(profile);
  assert.equal(allocationsInFrames(profile, 1, 100).bytes, 65);
  assert.equal(allocationsInFrames({ head: node(1, 'root'), samples: [] }, 0, 1).bytes, 0);
  assert.throws(() => allocationsInFrames({ head: node(1, 'root'), samples: [{ nodeId: 9, ordinal: 1, size: 256 }] }, 0, 1), /missing profile nodes/);
  assert.throws(() => assertSamplingProfile({ head: node(1, 'root') }), /lacks sample ordinals/);
  assert.throws(() => assertSamplingProfile({ head: {}, samples: [] }), /lacks sample ordinals/);
});
