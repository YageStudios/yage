/** Airport-only non-verbal voices. Procedural, not speech recordings.
 *
 * The old airport voice was a periodic organ/reed with a separate hiss. Here an
 * asymmetric glottal-flow derivative excites a moving, cascaded vocal tract.
 * Breath shares that tract; closures, consonants and breaths interrupt voicing.
 * One phrase has one speaker, one continuous phase and one pressure contour.
 * No vibrato oscillator, dry oscillator bypass, per-syllable pitch lottery or
 * time-stretching. Pitch changes do not move formants or change gesture length.
 *
 * Design references and the limits of verification: docs/airport-revision-2.md.
 */
import type { Voice } from '../voice';
import { clamp, finite } from '../dsp';

export type Mouth = readonly [number, number, number];
export interface VocalFrame {
  at: number; pitch: number; mouth: Mouth; gain: number;
  voiced?: number; breath?: number; friction?: number;
}
export interface HumanOptions {
  peak?: number; pan?: number; pitch?: number; size?: number;
  breath?: number; rough?: number; cutoff?: number;
  channel?: 'close' | 'crowd' | 'radio' | 'pa';
}
export type HumanGesture = 'sigh' | 'huff' | 'groan' | 'hum' | 'cough' | 'yawn'
  | 'laugh' | 'giggle' | 'fuss' | 'cry' | 'cheer';

const A: Mouth = [720, 1160, 2520], UH: Mouth = [520, 1210, 2450];
const OH: Mouth = [460, 850, 2460], OO: Mouth = [300, 840, 2250];
const EH: Mouth = [560, 1720, 2500], M: Mouth = [260, 1060, 2180];
const VOWEL: readonly Mouth[] = [UH, OH, EH, A, OO, [390, 1760, 2530]];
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

/** Pure PCM generator exposed in this module for repeatability/tract tests.
 * 24 kHz is sufficient for this deliberately non-verbal, close/mid-distance bank;
 * native Web Audio resamples the result. Work is O(samples), independent of nodes.
 */
export function synthesizeHuman(frames: readonly VocalFrame[], random: (() => number) | number,
  options: { sampleRate?: number; pitch?: number; brightness?: number; rough?: number } = {},
  samples: (n: number) => Float32Array = (n) => new Float32Array(n)): Float32Array {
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
  const n = Math.max(2, Math.round(last * sr)), pcm = samples(n);
  if (pcm.length !== n) throw new RangeError('airport human: the sample buffer must hold exactly the phrase');
  // A seed draws randomSource(seed)'s sequence into DRAW[0]: no boxed double per draw.
  const draw = typeof random === 'number' ? (SEED[0] = finite(random, 'seed') >>> 0, mulberry) : () => { DRAW[0] = random(); };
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
    while (frame < frames.length - 2 && time >= frames[frame + 1].at) frame++;
    const from = frames[frame], to = frames[frame + 1];
    if (frame !== segment) {
      // The segment's two frames, read once a segment (their optional fields read per sample were a boxed number each).
      segment = frame;
      s[FROM_AT] = from.at; s[SPAN] = Math.max(1 / sr, to.at - from.at);
      s[FROM_GAIN] = from.gain; s[TO_GAIN] = to.gain;
      s[FROM_VOICED] = from.voiced ?? 1; s[TO_VOICED] = to.voiced ?? 1;
      s[FROM_BREATH] = from.breath ?? 0.12; s[TO_BREATH] = to.breath ?? 0.12;
      s[FROM_FRICTION] = from.friction ?? 0; s[TO_FRICTION] = to.friction ?? 0;
      s[FROM_PITCH] = from.pitch; s[TO_PITCH] = to.pitch;
    }
    const x = smooth(clamp((time - s[FROM_AT]) / s[SPAN], 0, 1));
    const amplitude = mix(s[FROM_GAIN], s[TO_GAIN], x);
    const voiced = mix(s[FROM_VOICED], s[TO_VOICED], x);
    const air = mix(s[FROM_BREATH], s[TO_BREATH], x);
    const friction = mix(s[FROM_FRICTION], s[TO_FRICTION], x);
    const f0 = clamp(mix(s[FROM_PITCH], s[TO_PITCH], x) * pitch, 55, 900);
    if (i % block === 0) {
      for (let j = 0; j < 4; j++) {
        const freq = clamp((j < 3 ? mix(from.mouth[j], to.mouth[j], x) : 3550) * clamp(bright, 0.78, 1.3), 150, sr * 0.43);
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

type SynthOptions = { sampleRate: number; pitch: number; brightness: number; rough: number };
type Waiting = { frames: readonly VocalFrame[]; seed: number; options: SynthOptions; done: (pcm: Float32Array) => void };
let synth: Worker | null | undefined;
let nextRequest = 0;
const waiting = new Map<number, Waiting>();
const local = (w: Waiting) => w.done(synthesizeHuman(w.frames, w.seed, w.options));
/** The voice worker, made on first use; null where there are no workers (tests, node) or it failed. */
const synthWorker = (): Worker | null => {
  if (synth !== undefined) return synth;
  synth = null;
  if (typeof Worker === 'undefined') return synth;
  try {
    const worker = new Worker(new URL('./airport-human-worker.ts', import.meta.url), { type: 'module', name: 'yage-human-voice' });
    worker.onmessage = (e: MessageEvent<{ id: number; pcm?: Float32Array; error?: string }>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if (e.data.pcm) {
        w.done(e.data.pcm);
        // Copied into its AudioBuffer by now: the samples' buffer goes back for the next phrase.
        worker.postMessage(e.data.pcm.buffer, [e.data.pcm.buffer]);
      } else local(w);
    };
    // A worker that cannot run: everything asked of it, and after it, is made here.
    worker.onerror = () => {
      worker.terminate();
      synth = null;
      const left = [...waiting.values()];
      waiting.clear();
      left.forEach(local);
    };
    synth = worker;
  } catch { synth = null; }
  return synth;
};
const isLive = (ctx: BaseAudioContext) => typeof OfflineAudioContext === 'undefined' || !(ctx instanceof OfflineAudioContext);

/** Plays a vocal performance. The PCM is synthesized from a seed drawn from the voice (the same PCM wherever it
 * is made): on a live context in the voice worker, off the frame, and started on arrival (late by however long that
 * took, from its matching offset); on an offline render, here. */
export function performHuman(v: Voice, t: number, frames: readonly VocalFrame[], o: HumanOptions = {}): number {
  if (v._stopped) return t;
  const duration = frames[frames.length - 1].at, sr = 24000;
  const seed = Math.floor(v.random() * 4294967296);
  const options: SynthOptions = { sampleRate: sr, pitch: v.pitch, brightness: v.brightness, rough: o.rough ?? 0.1 };
  const src = v.ctx.createBufferSource(), level = v.ctx.createGain(), pan = v.ctx.createStereoPanner();
  const hp = v.ctx.createBiquadFilter(), lp = v.ctx.createBiquadFilter();
  const channel = o.channel ?? 'close';
  level.gain.value = o.peak ?? 0.3; pan.pan.value = clamp(o.pan ?? 0, -1, 1);
  hp.type = 'highpass'; hp.frequency.value = channel === 'radio' ? 330 : channel === 'pa' ? 230 : 75; hp.Q.value = 0.65;
  lp.type = 'lowpass'; lp.frequency.value = Math.min(o.cutoff ?? (channel === 'radio' ? 2750 : channel === 'crowd' ? 2100 : 5800), v.ctx.sampleRate * 0.43); lp.Q.value = 0.55;
  src.connect(hp); hp.connect(lp); lp.connect(level); level.connect(pan); pan.connect(v.dest);
  v.own(src, hp, lp, level, pan); v._track(t + duration + 0.025);
  const play = (samples: Float32Array, late: number) => {
    const buffer = v.ctx.createBuffer(1, samples.length, sr); buffer.getChannelData(0).set(samples);
    src.buffer = buffer; src.start(t + late, late); src.stop(t + duration + 0.005);
  };
  const worker = isLive(v.ctx) ? synthWorker() : null;
  if (!worker) play(synthesizeHuman(frames, seed, options), 0);
  else {
    // Arriving after its start, it starts where it would be by now.
    const request: Waiting = { frames, seed, options, done: (samples) => {
      if (v._stopped) return;
      const late = Math.max(0, v.ctx.currentTime - t);
      if (late < duration) play(samples, late);
    } };
    const id = ++nextRequest;
    waiting.set(id, request);
    worker.postMessage({ id, frames, seed, options });
  }
  return duration;
}

/** Speech-shaped, deliberately non-lexical phrase. Vowels connect through actual
 * closures/consonants; emphasis sits on a word, not on every individual note. */
/** humanPhrase's syllable widths (at most 24). */
const PHRASE_WIDTHS = new Float64Array(24);
/** A mouth scaled by a speaker's size. Frames only read their mouths, so a phrase's frames share them. */
const scaled = (m: Mouth, size: number): Mouth => [m[0] * size, m[1] * size, m[2] * size];

export function humanPhrase(v: Voice, t: number, o: HumanOptions & { syllables?: number; duration?: number; mood?: number } = {}): number {
  const count = Math.max(1, Math.min(24, Math.round(o.syllables ?? 5)));
  const duration = o.duration ?? count * 0.185;
  const root = o.pitch ?? v.random(112, 148), size = o.size ?? (root > 170 ? 1.1 : 0.96);
  const mood = clamp(o.mood ?? 0, 0, 1), frames: VocalFrame[] = [];
  // The closures' and the schwa's mouths, made once a phrase; each vowel's once a syllable.
  const closed = scaled(M, size), schwa = scaled(UH, size);
  // Each syllable's share of the phrase, drawn before any vowel (the same random order as ever).
  const widths = PHRASE_WIDTHS;
  let total = 0;
  for (let i = 0; i < count; i++) total += widths[i] = v.random(0.85, 1.15) * (i % 3 === 1 ? 1.22 : 1);
  let at = 0;
  for (let i = 0; i < count; i++) {
    const dur = duration * widths[i] / total;
    const vowel = VOWEL[Math.floor(v.random(0, VOWEL.length))];
    const p = root * (1.055 - 0.12 * i / count + (i % 3 === 1 ? 0.035 : -0.01));
    const stress = i % 3 === 1 ? 1 : 0.68 + mood * 0.08;
    const fricative = i > 0 && i % 4 === 2;
    const open = scaled(vowel, size);
    frames.push({ at, pitch: p, mouth: closed, gain: i === 0 || i % 3 === 0 ? 0 : stress * 0.2, voiced: 0.4, breath: 0.18 });
    frames.push({ at: at + dur * 0.13, pitch: p, mouth: closed, gain: stress * 0.42, voiced: fricative ? 0 : 0.6, breath: 0.2, friction: fricative ? 0.85 : 0 });
    frames.push({ at: at + dur * 0.35, pitch: p * 1.018, mouth: open, gain: stress, voiced: 0.94, breath: o.breath ?? 0.13 });
    frames.push({ at: at + dur * 0.7, pitch: p * 0.985, mouth: open, gain: stress * 0.85, voiced: 0.95, breath: o.breath ?? 0.12 });
    frames.push({ at: at + dur * 0.96, pitch: p * 0.97, mouth: i % 2 ? schwa : closed, gain: i % 3 === 2 ? 0.03 : stress * 0.25, voiced: 0.65, breath: 0.2 });
    at += dur;
  }
  frames.push({ at: duration, pitch: root * 0.89, mouth: closed, gain: 0, voiced: 0, breath: 0 });
  performHuman(v, t, frames, o); return duration;
}

export function humanVocal(v: Voice, t: number, o: HumanOptions & {
  contour: number[]; dur: number; vowel?: readonly [number, number]; to?: readonly [number, number];
}): void {
  const root = o.contour[0], from = o.vowel ?? [500, 900], to = o.to ?? from;
  const duration = o.dur, air = o.breath ?? 0.2;
  const frames: VocalFrame[] = [];
  const steps = Math.max(8, o.contour.length * 2);
  for (let i = 0; i <= steps; i++) {
    const x = i / steps, index = x * (o.contour.length - 1), j = Math.min(o.contour.length - 2, Math.floor(index));
    const p = mix(o.contour[Math.max(0, j)] ?? root, o.contour[j + 1] ?? root, index - Math.max(0, j));
    const edge = Math.sin(Math.PI * Math.min(1, x * 5) / 2) * Math.sin(Math.PI * Math.min(1, (1 - x) * 3) / 2);
    frames.push({ at: duration * x, pitch: p, mouth: [mix(from[0], to[0], x), mix(from[1], to[1], x), 2520],
      gain: edge, voiced: air > 0.6 ? Math.max(0.05, (1 - x) * 0.55) : 0.95, breath: air });
  }
  performHuman(v, t, frames, o);
}

/** Authored breath gestures, rather than the same vowel with a different label. */
export function humanGesture(v: Voice, t: number, kind: HumanGesture, o: HumanOptions = {}): number {
  const root = o.pitch ?? (kind === 'giggle' ? 335 : kind === 'fuss' || kind === 'cry' ? 435 : v.random(120, 154));
  const frames: VocalFrame[] = [];
  const push = (at: number, pitch: number, mouth: Mouth, gain: number, voiced = 0.95, breath = 0.16, friction = 0) => {
    const size = o.size ?? (root > 300 ? 1.25 : root > 180 ? 1.08 : 1);
    frames.push({ at, pitch: root * pitch, mouth: [mouth[0] * size, mouth[1] * size, mouth[2] * size], gain, voiced, breath, friction });
  };
  switch (kind) {
    case 'sigh':
      push(0, 1.04, OH, 0, 0, 0.8); push(0.09, 1.02, A, 0.3, 0.12, 0.85);
      push(0.24, 1, UH, 1, 0.4, 0.75); push(0.55, 0.88, OH, 0.65, 0.13, 0.9);
      push(0.93, 0.83, OO, 0.16, 0, 0.9); push(1.1, 0.82, OO, 0, 0, 0.6); break;
    case 'huff':
      push(0, 1, OH, 0, 0, 0.7); push(0.036, 0.99, UH, 1, 0.1, 1);
      push(0.11, 0.96, OH, 0.55, 0, 1); push(0.3, 0.95, OO, 0, 0, 0.8); break;
    case 'groan':
      push(0, 1.08, M, 0); push(0.12, 1.03, UH, 0.8, 0.95, 0.1);
      push(0.35, 0.99, UH, 1, 0.95, 0.12); push(0.67, 0.89, OH, 0.6, 0.8, 0.25);
      push(0.94, 0.83, M, 0, 0.25, 0.4); break;
    case 'hum':
      push(0, 1, M, 0, 0.98, 0.04); push(0.07, 0.98, M, 0.78, 0.98, 0.04);
      push(0.29, 0.98, M, 0.9, 0.98, 0.05); push(0.43, 1.14, M, 0.72, 0.98, 0.08);
      push(0.56, 1.12, M, 0, 0.8, 0.1); break;
    case 'cough':
      for (const [offset, weight] of [[0, 1], [0.25, 0.68]]) {
        push(offset, 1.08, UH, 0, 0, 0.1); push(offset + 0.017, 1.1, A, weight, 0.32, 1, 0.25);
        push(offset + 0.058, 0.95, UH, weight * 0.65, 0.8, 0.55);
        push(offset + 0.12, 0.86, OH, weight * 0.12, 0.05, 0.85); push(offset + 0.2, 0.83, OH, 0, 0, 0.8);
      } break;
    case 'yawn':
      push(0, 0.94, M, 0, 0, 0.65); push(0.16, 0.99, OO, 0.34, 0.25, 0.9);
      push(0.5, 1.16, A, 0.9, 0.8, 0.35); push(0.81, 1.17, A, 1, 0.9, 0.3);
      push(1.06, 1.02, UH, 0.7, 0.6, 0.5); push(1.35, 0.86, M, 0.25, 0.15, 0.8);
      push(1.6, 0.83, M, 0, 0, 0.8); break;
    case 'laugh': case 'giggle': {
      const beats = kind === 'giggle' ? [0, 0.14, 0.29, 0.49, 0.7, 0.94] : [0, 0.2, 0.43, 0.71];
      beats.forEach((at, i) => {
        const d = kind === 'giggle' ? 0.115 : 0.16, p = (1.09 - i * 0.037) * v.random(0.985, 1.015), w = (1 - i * 0.085) * v.random(0.92, 1);
        push(at, p, OH, 0.02, 0, 0.9); push(at + 0.022, p * 1.025, A, w, 0.88, 0.3);
        push(at + d * 0.58, p, kind === 'giggle' ? EH : UH, w * 0.7, 0.96, 0.2);
        push(at + d, p * 0.95, OH, 0, 0.05, 0.8);
      });
      push(kind === 'giggle' ? 1.105 : 0.94, 0.88, OH, 0.1, 0, 0.9);
      push(kind === 'giggle' ? 1.2 : 1.08, 0.88, OH, 0, 0, 0.8); break;
    }
    case 'fuss': case 'cry': {
      const count = kind === 'cry' ? 3 : 2, period = kind === 'cry' ? 0.96 : 0.76;
      for (let i = 0; i < count; i++) {
        const at = i * period, weight = kind === 'cry' ? 0.93 - i * 0.07 : 0.5 + i * 0.13;
        push(at, 0.97, EH, 0, 0.1, 0.7); push(at + 0.07, 1.03, EH, weight * 0.8, 0.86, 0.32);
        push(at + 0.22, 1.09 - i * 0.013, A, weight, 0.96, 0.15);
        push(at + period * 0.65, 0.98, UH, weight * 0.7, 0.8, 0.33);
        push(at + period * 0.89, 0.88, M, 0.03, 0.05, 0.9);
      }
      push(count * period, 0.86, M, 0, 0, 0.8); break;
    }
    case 'cheer':
      push(0, 1, OH, 0); push(0.08, 1.06, OH, 0.5, 0.9, 0.25);
      push(0.22, 1.13, A, 1, 0.96, 0.16); push(0.52, 1.09, A, 0.8, 0.9, 0.2);
      push(0.78, 1.02, UH, 0.35, 0.7, 0.4); push(0.96, 0.96, M, 0, 0, 0.65); break;
  }
  return performHuman(v, t, frames, { ...o, rough: o.rough ?? (kind === 'groan' ? 0.42 : kind === 'cough' ? 0.35 : 0.1) });
}

interface Speaker { pitch: number; size: number; pan: number; free: number; }
const crowds = new WeakMap<Voice, Speaker[]>();
/** Persistent speakers, with turn-taking. Overlap is bounded even at extreme RTPC values. */
export function crowdPhrase(v: Voice, t: number, peak: number, pan: number, cutoff = 2200): void {
  let speakers = crowds.get(v);
  if (!speakers) {
    speakers = Array.from({ length: 8 }, (_, i) => ({ pitch: i % 3 ? v.random(110, 157) : v.random(177, 218),
      size: i % 3 ? v.random(0.92, 1.01) : v.random(1.05, 1.14), pan: -0.77 + i * 0.22, free: -1 }));
    crowds.set(v, speakers);
  }
  const available = speakers.filter(s => s.free <= t);
  if (!available.length) return;
  const speaker = available.reduce((a, b) => Math.abs(a.pan - pan) < Math.abs(b.pan - pan) ? a : b);
  const syllables = 3 + Math.floor(v.random(0, 3)), duration = v.random(0.48, 0.83);
  speaker.free = t + duration + v.random(0.15, 0.5);
  humanPhrase(v, t, { pitch: speaker.pitch, size: speaker.size, pan: speaker.pan, syllables, duration,
    peak, cutoff, channel: 'crowd', breath: 0.19 });
}
