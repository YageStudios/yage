/** Vocal-tract DSP. Frame parsing stays outside the per-sample loop to isolate gesture shapes. */
import { clamp, finite } from '../dsp';

export type Mouth = readonly [number, number, number];
export interface VocalFrame {
  at: number; pitch: number; mouth: Mouth; gain: number;
  voiced?: number; breath?: number; friction?: number;
}

const BANDWIDTH = [95, 140, 210, 300];
const smooth = (x: number) => x * x * (3 - 2 * x);
const mix = (a: number, b: number, x: number) => a + (b - a) * x;

const unit = (x: number | undefined) => x === undefined || (x >= 0 && x <= 1);
/** The seeded draw's state and its last value (randomSource's Mulberry32, without a closure returning doubles). */
const SEED = new Int32Array(1), DRAW = new Float64Array(1);
/** synthesizeHuman's resonator state: y1, y2, b, c, a and their per-sample steps db, dc, da. */
const TRACT = [0, 1, 2, 3, 4, 5, 6, 7].map(() => new Float64Array(4));
/** synthesizeHuman's running doubles, by slot. */
const S = new Float64Array(24);
const PHASE = 0, CYCLE = 1, SHIMMER = 2, BREATH_NOISE = 3, SLOW = 4, PRIOR = 5, DC_BLOCK = 6, FRICTION_LP = 7, ENERGY = 8, MAXIMUM = 9, SIGNAL = 10;
const FROM_AT = 11, SPAN = 12, FROM_GAIN = 13, TO_GAIN = 14, FROM_VOICED = 15, TO_VOICED = 16, FROM_BREATH = 17, TO_BREATH = 18;
const FROM_FRICTION = 19, TO_FRICTION = 20, FROM_PITCH = 21, TO_PITCH = 22;
const mulberry = () => {
  const state = SEED[0] = (SEED[0] + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  DRAW[0] = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const CONFIG = new Float64Array(5);
const SAMPLE_RATE = 0, PITCH = 1, BRIGHTNESS = 2, ROUGHNESS = 3, LAST = 4;
const FRAME_WIDTH = 9, AT = 0, FRAME_PITCH = 1, MOUTH = 2, GAIN = 5, VOICED = 6, BREATH = 7, FRICTION = 8;
let FRAME_VALUES = new Float64Array(FRAME_WIDTH * 128);
type RenderOptions = { sampleRate?: number; pitch?: number; brightness?: number; rough?: number };

// Frame shapes vary by gesture. Their validation must not deoptimize the per-sample DSP loop.
function validateHuman(frames: readonly VocalFrame[], options: RenderOptions) {
  if (frames.length < 2 || frames[0].at !== 0) throw new RangeError('airport human: need at least two frames');
  let last = -1;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], m = f.mouth;
    if (!Number.isFinite(f.at) || f.at < 0 || f.at < last || !Number.isFinite(f.pitch) || f.pitch <= 0
      || !Number.isFinite(f.gain) || f.gain < 0 || m.length !== 3
      || !(m[0] > 0 && m[0] < Infinity && m[1] > 0 && m[1] < Infinity && m[2] > 0 && m[2] < Infinity)
      || !unit(f.voiced) || !unit(f.breath) || !unit(f.friction))
      throw new RangeError('airport human: invalid vocal frame');
    last = f.at;
  }
  const sr = options.sampleRate ?? 24000, pitch = options.pitch ?? 1;
  const bright = options.brightness ?? 1, rough = options.rough ?? 0.1;
  if (!Number.isFinite(sr) || sr < 8000 || sr > 96000 || !Number.isFinite(pitch) || pitch <= 0
    || !Number.isFinite(bright) || bright <= 0 || !Number.isFinite(rough) || rough < 0 || rough > 1
    || !(last > 0) || last > 30) throw new RangeError('airport human: invalid render options');
  CONFIG[SAMPLE_RATE] = sr; CONFIG[PITCH] = pitch; CONFIG[BRIGHTNESS] = bright;
  CONFIG[ROUGHNESS] = rough; CONFIG[LAST] = last;
}

function packHuman(frames: readonly VocalFrame[]) {
  if (FRAME_VALUES.length < frames.length * FRAME_WIDTH) FRAME_VALUES = new Float64Array(frames.length * FRAME_WIDTH * 2);
  const out = FRAME_VALUES;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i], at = i * FRAME_WIDTH;
    out[at + AT] = f.at; out[at + FRAME_PITCH] = f.pitch;
    for (let j = 0; j < 3; j++) out[at + MOUTH + j] = f.mouth[j];
    out[at + GAIN] = f.gain; out[at + VOICED] = f.voiced ?? 1;
    out[at + BREATH] = f.breath ?? 0.12; out[at + FRICTION] = f.friction ?? 0;
  }
}
const drawFrom = (random: () => number) => () => { DRAW[0] = random(); };

/** Pure PCM generator exposed for repeatability/tract tests.
 * 24 kHz is sufficient for this non-verbal bank; Web Audio resamples the result.
 * Work is O(samples), independent of nodes.
 */
export function synthesizeHuman(frames: readonly VocalFrame[], random: (() => number) | number,
  options: RenderOptions = {}, samples: (n: number) => Float32Array = (n) => new Float32Array(n)): Float32Array {
  validateHuman(frames, options);
  const sr = CONFIG[SAMPLE_RATE], pitch = CONFIG[PITCH], bright = CONFIG[BRIGHTNESS], rough = CONFIG[ROUGHNESS], last = CONFIG[LAST];
  const n = Math.max(2, Math.round(last * sr)), pcm = samples(n);
  // A buffer provider may synthesize another phrase before returning this one's storage.
  CONFIG[SAMPLE_RATE] = sr; CONFIG[PITCH] = pitch; CONFIG[BRIGHTNESS] = bright; CONFIG[ROUGHNESS] = rough; CONFIG[LAST] = last;
  if (pcm.length !== n) throw new RangeError('airport human: the sample buffer must hold exactly the phrase');
  const seeded = typeof random === 'number';
  const draw = seeded ? (SEED[0] = finite(random, 'seed') >>> 0, mulberry) : drawFrom(random);
  if (seeded) packHuman(frames);
  return renderHuman(frames, seeded ? FRAME_VALUES : null, draw, pcm);
}

function renderHuman(frames: readonly VocalFrame[], packed: Float64Array | null, draw: () => void, pcm: Float32Array) {
  const n = pcm.length, count = frames.length;
  const sr = CONFIG[SAMPLE_RATE], pitch = CONFIG[PITCH], bright = CONFIG[BRIGHTNESS], rough = CONFIG[ROUGHNESS], last = CONFIG[LAST];
  // The tract's four resonators (module scratch, zeroed: the phrase's own state, no arrays a phrase).
  const y1 = TRACT[0].fill(0), y2 = TRACT[1].fill(0);
  const b = TRACT[2].fill(0), c = TRACT[3].fill(0), a = TRACT[4].fill(0);
  const db = TRACT[5].fill(0), dc = TRACT[6].fill(0), da = TRACT[7].fill(0);
  draw();
  // The loop's running doubles live in S (module scratch): a double carried round a loop in a local is
  // boxed per pass by the mid tier (Maglev), which a phrase runs in until it is hot. Names by slot below.
  const s = S.fill(0);
  s[PHASE] = DRAW[0]; s[CYCLE] = 1; s[SHIMMER] = 1;
  let frame = 0, active = 0, segment = -1;
  const bw = BANDWIDTH, block = 32;
  for (let i = 0; i < n; i++) {
    const time = i / sr;
    while (frame < count - 2 && time >= (packed ? packed[(frame + 1) * FRAME_WIDTH + AT] : frames[frame + 1].at)) frame++;
    if (frame !== segment) {
      // The segment's two frames, read once a segment (their optional fields read per sample were a boxed number each).
      segment = frame;
      if (packed) {
        const from = frame * FRAME_WIDTH, to = from + FRAME_WIDTH;
        s[FROM_AT] = packed[from + AT]; s[SPAN] = Math.max(1 / sr, packed[to + AT] - packed[from + AT]);
        s[FROM_GAIN] = packed[from + GAIN]; s[TO_GAIN] = packed[to + GAIN];
        s[FROM_VOICED] = packed[from + VOICED]; s[TO_VOICED] = packed[to + VOICED];
        s[FROM_BREATH] = packed[from + BREATH]; s[TO_BREATH] = packed[to + BREATH];
        s[FROM_FRICTION] = packed[from + FRICTION]; s[TO_FRICTION] = packed[to + FRICTION];
        s[FROM_PITCH] = packed[from + FRAME_PITCH]; s[TO_PITCH] = packed[to + FRAME_PITCH];
      } else {
        const from = frames[frame], to = frames[frame + 1];
        s[FROM_AT] = from.at; s[SPAN] = Math.max(1 / sr, to.at - from.at);
        s[FROM_GAIN] = from.gain; s[TO_GAIN] = to.gain;
        s[FROM_VOICED] = from.voiced ?? 1; s[TO_VOICED] = to.voiced ?? 1;
        s[FROM_BREATH] = from.breath ?? 0.12; s[TO_BREATH] = to.breath ?? 0.12;
        s[FROM_FRICTION] = from.friction ?? 0; s[TO_FRICTION] = to.friction ?? 0;
        s[FROM_PITCH] = from.pitch; s[TO_PITCH] = to.pitch;
      }
    }
    const x = smooth(clamp((time - s[FROM_AT]) / s[SPAN], 0, 1));
    const amplitude = mix(s[FROM_GAIN], s[TO_GAIN], x);
    const voiced = mix(s[FROM_VOICED], s[TO_VOICED], x);
    const air = mix(s[FROM_BREATH], s[TO_BREATH], x);
    const friction = mix(s[FROM_FRICTION], s[TO_FRICTION], x);
    const f0 = clamp(mix(s[FROM_PITCH], s[TO_PITCH], x) * pitch, 55, 900);
    if (i % block === 0) {
      for (let j = 0; j < 4; j++) {
        let formant = 3550;
        if (j < 3) {
          const from = packed ? packed[frame * FRAME_WIDTH + MOUTH + j] : frames[frame].mouth[j];
          const to = packed ? packed[(frame + 1) * FRAME_WIDTH + MOUTH + j] : frames[frame + 1].mouth[j];
          formant = mix(from, to, x);
        }
        const freq = clamp(formant * clamp(bright, 0.78, 1.3), 150, sr * 0.43);
        const r = Math.exp(-Math.PI * (bw[j] + air * (180 + j * 60) + rough * 30) / sr);
        const nextB = 2 * r * Math.cos(2 * Math.PI * freq / sr), nextC = -r * r;
        // Unity DC gain: a stable all-pole tract, NOT a sum of organ oscillators.
        const nextA = 1 - nextB - nextC;
        if (i === 0) { b[j] = nextB; c[j] = nextC; a[j] = nextA; }
        db[j] = (nextB - b[j]) / block; dc[j] = (nextC - c[j]) / block; da[j] = (nextA - a[j]) / block;
      }
    }
    draw();
    const white = DRAW[0] * 2 - 1;
    s[BREATH_NOISE] += 0.48 * (white - s[BREATH_NOISE]);
    s[SLOW] += 0.0012 * (white - s[SLOW]);
    s[PHASE] += f0 / sr * s[CYCLE];
    if (s[PHASE] >= 1) {
      s[PHASE] -= Math.floor(s[PHASE]);
      draw();
      s[CYCLE] = 1 + (DRAW[0] * 2 - 1) * (0.004 + rough * 0.012);
      draw();
      s[SHIMMER] = 1 + (DRAW[0] * 2 - 1) * (0.025 + rough * 0.13);
    }
    const phase = s[PHASE];
    const opening = 0.47 + air * 0.12, closing = 0.052 + air * 0.12;
    // Derivative of a smooth asymmetric opening/closing flow pulse. No hard reset.
    const glottis = phase < opening ? closing / opening * Math.sin(Math.PI * phase / opening)
      : phase < opening + closing ? -Math.sin(Math.PI * (phase - opening) / closing) : 0;
    const breathGate = 1 - voiced * 0.35 * (phase < opening + closing ? 0 : 1);
    s[SIGNAL] = (glottis * voiced * s[SHIMMER] + s[BREATH_NOISE] * (0.025 + air * 0.28) * breathGate)
      * amplitude * (1 + s[SLOW] * 1.4);
    for (let j = 0; j < 4; j++) {
      b[j] += db[j]; c[j] += dc[j]; a[j] += da[j];
      const next = a[j] * s[SIGNAL] + b[j] * y1[j] + c[j] * y2[j];
      y2[j] = y1[j]; y1[j] = next; s[SIGNAL] = next;
    }
    // Unvoiced consonants are born at the mouth, not through the glottis.
    s[FRICTION_LP] += 0.65 * (white - s[FRICTION_LP]);
    const signal = s[SIGNAL] + (white - s[FRICTION_LP]) * friction * amplitude * 0.14;
    s[DC_BLOCK] = signal - s[PRIOR] + 0.982 * s[DC_BLOCK]; s[PRIOR] = signal;
    const edge = smooth(Math.min(1, time / 0.006)) * smooth(Math.min(1, (last - time) / 0.018));
    const value = s[DC_BLOCK] * edge;
    pcm[i] = value; s[MAXIMUM] = Math.max(s[MAXIMUM], Math.abs(value));
    if (amplitude > 0.08) { s[ENERGY] += value * value; active++; }
  }
  const maximum = s[MAXIMUM], energy = s[ENERGY];
  // One static gain for a complete performance. Does not flatten its syllables.
  const gain = Math.min(0.78 / Math.max(1e-9, maximum), 0.19 / Math.max(1e-9, Math.sqrt(energy / Math.max(1, active))));
  for (let i = 0; i < n; i++) pcm[i] *= gain;
  pcm[0] = 0; pcm[n - 1] = 0;
  return pcm;
}
