// Audio -> beats. Finds the tempo and the note onsets of a song and describes them
// as beatmap difficulties, so the ordinary translator can chart them.

import type { OsuMap } from './osu.ts';

export const ANALYSIS_RATE = 22050;
const SIZE = 1024;
const HOP = 256;
/**
 * The log-compressed spectrum starts rising as soon as a sound enters the analysis
 * window, so onsets are seen early by this much (measured on a click track).
 */
const LATENCY_MS = 9;

/**
 * Easiest first. A level's grid is the finest division of the beat that is still at
 * least `minStep` ms apart; `keep` is the share of onsets dropped as too weak.
 */
const LEVELS = [
  { version: 'Easy', minStep: 560, keep: 0.25 },
  { version: 'Normal', minStep: 300, keep: 0.3 },
  { version: 'Hard', minStep: 150, keep: 0.3 },
] as const;

/** In-place radix-2 FFT. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const stepRe = Math.cos((-2 * Math.PI) / len);
    const stepIm = Math.sin((-2 * Math.PI) / len);
    for (let start = 0; start < n; start += len) {
      let wr = 1;
      let wi = 0;
      for (let k = start; k < start + len / 2; k++) {
        const m = k + len / 2;
        const xr = re[m]! * wr - im[m]! * wi;
        const xi = re[m]! * wi + im[m]! * wr;
        re[m] = re[k]! - xr;
        im[m] = im[k]! - xi;
        re[k] = re[k]! + xr;
        im[k] = im[k]! + xi;
        const next = wr * stepRe - wi * stepIm;
        wi = wr * stepIm + wi * stepRe;
        wr = next;
      }
    }
  }
}

/** Spectrum bins below about 200 Hz (kick, bass) and up to about 2 kHz (voice, melody). */
const LOW_BINS = 10;
const MID_BINS = 93;

/** Per frame: how much new sound appeared (spectral flux, overall and per band), and how loud it is. */
function features(samples: Float32Array): { flux: Float64Array; low: Float64Array; mid: Float64Array; loud: Float64Array } {
  const frames = Math.max(0, Math.floor((samples.length - SIZE) / HOP) + 1);
  const flux = new Float64Array(frames);
  const low = new Float64Array(frames);
  const mid = new Float64Array(frames);
  const loud = new Float64Array(frames);
  const hann = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (SIZE - 1)));
  const re = new Float64Array(SIZE);
  const im = new Float64Array(SIZE);
  const previous = new Float64Array(SIZE / 2);
  for (let f = 0; f < frames; f++) {
    let power = 0;
    for (let i = 0; i < SIZE; i++) {
      const s = samples[f * HOP + i]!;
      power += s * s;
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    loud[f] = Math.sqrt(power / SIZE);
    fft(re, im);
    let sum = 0;
    for (let k = 0; k < SIZE / 2; k++) {
      const mag = Math.log1p(Math.hypot(re[k]!, im[k]!));
      if (f > 0 && mag > previous[k]!) sum += mag - previous[k]!;
      previous[k] = mag;
      if (k === LOW_BINS - 1) low[f] = sum;
      else if (k === MID_BINS - 1) mid[f] = sum - low[f]!;
    }
    flux[f] = sum;
  }
  return { flux, low, mid, loud };
}

/** Flux above its local average: the bumps where notes start. */
function onsetEnvelope(flux: Float64Array): Float64Array {
  const radius = 16;
  const out = new Float64Array(flux.length);
  let sum = 0;
  let peak = 0;
  for (let i = -radius; i < flux.length; i++) {
    sum += (flux[i + radius] ?? 0) - (flux[i - radius - 1] ?? 0);
    if (i < 0) continue;
    const count = Math.min(flux.length - 1, i + radius) - Math.max(0, i - radius) + 1;
    out[i] = Math.max(0, flux[i]! - sum / count);
    peak = Math.max(peak, out[i]!);
  }
  if (peak > 0) for (let i = 0; i < out.length; i++) out[i] = out[i]! / peak;
  return out;
}

const sample = (a: Float64Array, x: number): number => {
  const i = Math.floor(x);
  return i < 0 || i + 1 >= a.length ? 0 : a[i]! + (a[i + 1]! - a[i]!) * (x - i);
};

/** Best starting frame for a beat grid of `period` frames, and how well it fits. */
function fitPhase(envelope: Float64Array, period: number): { phase: number; score: number } {
  let best = { phase: 0, score: -1 };
  for (let phase = 0; phase < period; phase++) {
    let score = 0;
    let beats = 0;
    for (let x = phase; x < envelope.length; x += period) {
      score += sample(envelope, x);
      beats++;
    }
    score /= Math.max(1, beats);
    if (score > best.score) best = { phase, score };
  }
  return best;
}

/**
 * Constant tempo of the whole song: beat period and first beat, in frames. `pulse`
 * leans on the low end to find the beat; `envelope` is every onset.
 */
function findBeat(envelope: Float64Array, pulse: Float64Array, framesPerSecond: number): { period: number; phase: number } {
  const lagOf = (bpm: number): number => (60 / bpm) * framesPerSecond;
  const correlation = (lag: number): number => {
    let sum = 0;
    for (let i = lag; i < pulse.length; i++) sum += pulse[i]! * pulse[i - lag]!;
    return sum;
  };
  let rough = lagOf(120);
  let strongest = -1;
  for (let lag = Math.floor(lagOf(210)); lag <= Math.ceil(lagOf(70)); lag++) {
    // Favour ordinary tempos so half and double time lose ties.
    const bpm = (60 * framesPerSecond) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 140) / 0.7) ** 2);
    const score = (correlation(lag) + 0.5 * correlation(lag * 2)) * prior;
    if (score > strongest) [strongest, rough] = [score, lag];
  }
  let period = rough;
  let fit = fitPhase(pulse, rough);
  for (let candidate = rough - 1; candidate <= rough + 1; candidate += 0.02) {
    const next = fitPhase(pulse, candidate);
    if (next.score > fit.score) [fit, period] = [next, candidate];
  }
  // Steady off-beats can double a slow song. If every other beat of a fast grid is
  // far stronger than the rest, the real tempo is half.
  if ((60 * framesPerSecond) / period > 160 && fitPhase(envelope, period * 2).score > fitPhase(envelope, period).score * 1.6) {
    period *= 2;
    fit = fitPhase(pulse, period);
  }
  // Most music is made to a whole number of BPM.
  const bpm = (60 * framesPerSecond) / period;
  if (Math.abs(bpm - Math.round(bpm)) < 0.2) {
    period = lagOf(Math.round(bpm));
    fit = fitPhase(pulse, period);
  }
  // The low end says which beat; the full spectrum says exactly when.
  let phase = fit.phase;
  let strongest_ = -1;
  for (let candidate = fit.phase - 3; candidate <= fit.phase + 3; candidate += 0.25) {
    let score = 0;
    for (let x = candidate; x < envelope.length; x += period) score += sample(envelope, x);
    if (score > strongest_) [strongest_, phase] = [score, candidate];
  }
  return { period, phase };
}

export interface Analysis {
  bpm: number;
  /** Time of the first downbeat, ms. */
  offset: number;
  levels: { version: string; hits: OsuMap['hits'] }[];
}

/** `samples` is mono audio at `ANALYSIS_RATE`. */
export function analyzeAudio(samples: Float32Array): Analysis {
  const { flux, low, mid, loud } = features(samples);
  const envelope = onsetEnvelope(flux);
  // Hi-hats cover the whole spectrum and would pull the grid onto the off-beat,
  // so the beat is found with the kick and bass counted again.
  const bass = onsetEnvelope(low);
  const pulse = envelope.map((v, i) => v + 2 * bass[i]!);
  const frameMs = (HOP / ANALYSIS_RATE) * 1000;
  const timeOf = (frame: number): number => (frame * HOP + SIZE / 2) / ANALYSIS_RATE * 1000 + LATENCY_MS;
  const frameOf = (ms: number): number => Math.max(0, Math.min(loud.length - 1, Math.round(((ms - LATENCY_MS) / 1000 * ANALYSIS_RATE - SIZE / 2) / HOP)));
  const volume = loud.reduce((m, v) => Math.max(m, v), 0);

  // Bands are searched on their own too: cymbals would otherwise drown kick and melody.
  const onsets: { t: number; strength: number }[] = [];
  for (const signal of [envelope, bass, onsetEnvelope(mid)]) {
    for (let i = 1; i < signal.length - 1; i++) {
      const v = signal[i]!;
      if (v < 0.06 || loud[Math.min(loud.length - 1, i + 3)]! < volume * 0.03) continue;
      let top = true;
      for (let j = Math.max(0, i - 4); j <= Math.min(signal.length - 1, i + 4); j++) if (signal[j]! > v) top = false;
      if (top) onsets.push({ t: timeOf(i), strength: v });
    }
  }
  onsets.sort((a, b) => a.t - b.t);
  if (onsets.length < 4) throw new Error('No beats found in this audio');

  const { period, phase } = findBeat(envelope, pulse, ANALYSIS_RATE / HOP);
  const beat = period * frameMs;
  // The downbeat is taken to be whichever beat of the bar hits hardest.
  const weight = [0, 0, 0, 0];
  for (let k = 0, x = phase; x < pulse.length; k++, x += period) weight[k % 4]! += sample(pulse, x);
  const first = timeOf(phase) % beat;
  const downbeat = Math.round((timeOf(phase) - first) / beat + weight.indexOf(Math.max(...weight))) % 4;
  const offset = first + downbeat * beat;

  /** Loudness stays up after a note that is being held. */
  const sustain = (from: number, limit: number): number => {
    const level = loud[frameOf(from + 60)]!;
    let t = from + 60;
    while (t < limit && loud[frameOf(t)]! >= level * 0.7) t += frameMs;
    return t;
  };

  /** Onsets strong enough to interrupt a held note. */
  const attacks = onsets.filter((o) => o.strength >= 0.15);

  const levels = LEVELS.map(({ version, minStep, keep }) => {
    let step = beat * 4;
    while (step / 2 >= minStep) step /= 2;
    const slots = new Map<number, number>();
    for (const onset of onsets) {
      const slot = Math.round((onset.t - first) / step);
      // Too far from the grid line to belong to this level.
      if (Math.abs(onset.t - first - slot * step) > Math.min(step * 0.45, 70)) continue;
      slots.set(slot, Math.max(onset.strength, slots.get(slot) ?? 0));
    }
    const strengths = [...slots.values()].sort((a, b) => a - b);
    const floor = strengths[Math.floor(strengths.length * keep)] ?? 0;
    /** Nothing else for two beats either way: keep it, or the quiet part would be empty. */
    const alone = (slot: number): boolean => {
      for (let d = 1; d * step <= beat * 2; d++) if (slots.has(slot - d) || slots.has(slot + d)) return false;
      return true;
    };
    const starts = [...slots]
      .filter(([slot, strength]) => strength >= floor || alone(slot))
      .map(([slot]) => Math.round(first + slot * step))
      .filter((t) => t >= 0)
      .sort((a, b) => a - b);
    let a = 0;
    const hits = starts.map((t, i) => {
      // A long note needs room: nothing new may start while it rings.
      while (a < attacks.length && attacks[a]!.t <= t + beat / 4) a++;
      const limit = Math.min((starts[i + 1] ?? t + beat * 4) - beat / 4, (attacks[a]?.t ?? Infinity) - beat / 8, t + beat * 4);
      if (limit - t < beat * 0.75) return { t, end: t };
      const held = sustain(t, limit) - t;
      return { t, end: held >= beat * 0.75 ? Math.round(t + held) : t };
    });
    return { version, hits };
  }).filter((level) => level.hits.length > 0);

  return { bpm: Math.round((60000 / beat) * 1000) / 1000, offset: Math.round(offset), levels };
}
