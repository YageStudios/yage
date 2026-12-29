/**
 * Synthesizes human-voice PCM (airport-human.ts synthesizeHuman) off the main thread: one phrase per
 * message. Each phrase's samples go out in a buffer the page sends back (a bare ArrayBuffer) once it
 * has copied them, so a steady murmur reuses a few buffers instead of making one per phrase.
 */
import { synthesizeHuman, type VocalFrame } from './airport-human';

type Request = { id: number; frames: VocalFrame[]; seed: number; options: { sampleRate: number; pitch: number; brightness: number; rough: number } };
const scope = self as unknown as { onmessage: ((e: MessageEvent<Request | ArrayBuffer>) => void) | null; postMessage(message: unknown, transfer: Transferable[]): void };
/** Buffers back from the page, at most POOLED of them (the smallest goes when it is full). */
const POOLED = 8;
const pool: ArrayBuffer[] = [];
/** A view of exactly `n` samples over the smallest pooled buffer that holds them, or a new one (power-of-two bytes). */
const samples = (n: number): Float32Array => {
  let best = -1;
  for (let i = 0; i < pool.length; i++) {
    if (pool[i].byteLength >= n * 4 && (best < 0 || pool[i].byteLength < pool[best].byteLength)) best = i;
  }
  if (best < 0) return new Float32Array(new ArrayBuffer(2 ** Math.ceil(Math.log2(n * 4))), 0, n);
  const buffer = pool[best];
  pool[best] = pool[pool.length - 1];
  pool.pop();
  return new Float32Array(buffer, 0, n);
};
const recycle = (buffer: ArrayBuffer) => {
  if (pool.length < POOLED) { pool.push(buffer); return; }
  let smallest = 0;
  for (let i = 1; i < pool.length; i++) if (pool[i].byteLength < pool[smallest].byteLength) smallest = i;
  if (pool[smallest].byteLength < buffer.byteLength) pool[smallest] = buffer;
};
scope.onmessage = (e) => {
  const data = e.data;
  if (data instanceof ArrayBuffer) { recycle(data); return; }
  const { id, frames, seed, options } = data;
  try {
    const pcm = synthesizeHuman(frames, seed, options, samples);
    scope.postMessage({ id, pcm }, [pcm.buffer]);
  } catch (error) {
    scope.postMessage({ id, error: String(error) }, []);
  }
};
