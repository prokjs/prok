// Audio -> a chart's raw material. Follows the beat, separates the lead part (voice,
// melody) from the drums, and finds the song's sections. Line notes come from the
// lead and guard marks from the drums, as the original charts take them from the
// player's guitar and the rival's part. Every note sits on the beat grid.

import type { OsuMap, OsuTiming } from './osu.ts';
import { barSimilarity, findSections } from './structure.ts';
import type { Bar, Section } from './structure.ts';

export const ANALYSIS_RATE = 22050;
const SIZE = 1024;
const HOP = 256;
/** Melody needs finer frequency resolution than timing does. */
const PITCH_SIZE = 2048;
const PITCH_HOP = 512;
/**
 * The log-compressed spectrum starts rising as soon as a sound enters the analysis
 * window, so onsets are seen early by this much (measured on a click track).
 */
const LATENCY_MS = 9;
/** Spectrum bins below about 200 Hz (kick, bass) and below about 4 kHz (everything melodic). */
const LOW_BINS = 10;
const PART_BINS = 186;
/** The first bin of the lead part: above the bass. */
const LEAD_BIN = 9;
/** Tone colour is summed into bands ending at these bins. */
const BAND_ENDS = [6, 12, 23, 46, 93, 186, 325, 512];
/** Melody range searched, as MIDI note numbers (about 150 Hz to 1.3 kHz). */
const LOWEST_NOTE = 50;
const HIGHEST_NOTE = 88;

/** Positions inside a beat are counted in twelfths: it divides into halves, quarters and triplets. */
const TICKS = 12;
type Metric = 'beat' | 'half' | 'quarter' | 'third';
const metricOf = (tick: number): Metric => (tick === 0 ? 'beat' : tick === 6 ? 'half' : tick % 3 === 0 ? 'quarter' : 'third');

interface Level {
  version: string;
  /** Most notes per second in a part of average energy; only what is heard is used. */
  density: number;
  /** Closest two notes may be, ms. */
  minGap: number;
  /** How much each kind of beat position is wanted; absent positions are never used. */
  weight: Partial<Record<Metric, number>>;
  /** Longest run of notes a quarter beat (or triplet) apart. */
  run: number;
  /** The faintest hit in the full mix that this level still plays, 0..1. */
  faintest: number;
  /** A hit this strong within its own part is played even when the mix hides it. */
  solo: number;
}

/** Easiest first. Harder levels may use smaller beat divisions and like them more. */
const LEVELS: readonly Level[] = [
  { version: 'Easy', density: 1.1, minGap: 340, weight: { beat: 1, half: 0.5 }, run: 0, faintest: 0.18, solo: Infinity },
  { version: 'Normal', density: 2, minGap: 170, weight: { beat: 1, half: 0.85 }, run: 0, faintest: 0.17, solo: Infinity },
  { version: 'Hard', density: 3.2, minGap: 85, weight: { beat: 1, half: 0.9, quarter: 0.6, third: 0.65 }, run: 3, faintest: 0.13, solo: 0.6 },
  { version: 'Insane', density: 4.8, minGap: 75, weight: { beat: 1, half: 1, quarter: 0.8, third: 0.85 }, run: 7, faintest: 0.12, solo: 0.4 },
];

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

/** Calls `visit` with the magnitude spectrum and loudness of each windowed frame. */
function spectra(samples: Float32Array, size: number, hop: number, visit: (frame: number, mag: Float64Array, loud: number) => void): void {
  const frames = Math.max(0, Math.floor((samples.length - size) / hop) + 1);
  const hann = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1)));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const mag = new Float64Array(size / 2);
  for (let f = 0; f < frames; f++) {
    let power = 0;
    for (let i = 0; i < size; i++) {
      const s = samples[f * hop + i]!;
      power += s * s;
      re[i] = s * hann[i]!;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < size / 2; k++) mag[k] = Math.hypot(re[k]!, im[k]!);
    visit(f, mag, Math.sqrt(power / size));
  }
}

interface Features {
  /** New sound per frame: everything, and the low end and cymbals alone. */
  flux: Float64Array;
  low: Float64Array;
  high: Float64Array;
  loud: Float64Array;
  /** Every other frame's spectrum up to `PART_BINS`, row after row. */
  mags: Float32Array;
  /** Every other frame's log energy per band, row after row. */
  bands: Float32Array;
}

function features(samples: Float32Array): Features {
  const frames = Math.max(0, Math.floor((samples.length - SIZE) / HOP) + 1);
  const halves = Math.ceil(frames / 2);
  const out: Features = {
    flux: new Float64Array(frames), low: new Float64Array(frames), high: new Float64Array(frames), loud: new Float64Array(frames),
    mags: new Float32Array(halves * PART_BINS), bands: new Float32Array(halves * BAND_ENDS.length),
  };
  let previous = new Float64Array(SIZE / 2);
  let current = new Float64Array(SIZE / 2);
  spectra(samples, SIZE, HOP, (f, mag, loud) => {
    out.loud[f] = loud;
    for (let k = 0; k < SIZE / 2; k++) {
      current[k] = Math.log1p(mag[k]!);
      if (f === 0) continue;
      // Compare with the loudest neighbouring bin, so vibrato is not heard as new notes.
      const before = Math.max(previous[k - 1] ?? 0, previous[k]!, previous[k + 1] ?? 0);
      const rise = current[k]! - before;
      if (rise <= 0) continue;
      out.flux[f] = out.flux[f]! + rise;
      const band = k < LOW_BINS ? out.low : k >= PART_BINS ? out.high : null;
      if (band) band[f] = band[f]! + rise;
    }
    if (f % 2 === 0) {
      const row = f / 2;
      for (let k = 0; k < PART_BINS; k++) out.mags[row * PART_BINS + k] = mag[k]!;
      let k = 0;
      for (const [b, end] of BAND_ENDS.entries()) {
        let sum = 0;
        for (; k < end; k++) sum += mag[k]! * mag[k]!;
        out.bands[row * BAND_ENDS.length + b] = Math.log1p(sum);
      }
    }
    [previous, current] = [current, previous];
  });
  return out;
}

/** The two parts of the mix, by how each looks in a spectrogram. */
interface Parts {
  /** Sustained pitches: voice and melody. */
  lead: Float32Array;
  /** Sudden broad hits: drums. */
  drums: Float32Array;
}

/** Sustained sound is steady along time, struck sound is spread across pitch. */
function separate(mags: Float32Array): Parts {
  const rows = mags.length / PART_BINS;
  const reach = 8;
  const window = new Float32Array(reach * 2 + 1);
  const median = (from: number, to: number, stride: number): number => {
    let n = 0;
    for (let i = from; i <= to; i += stride) window[n++] = mags[i]!;
    window.subarray(0, n).sort();
    return window[n >> 1]!;
  };
  const lead = new Float32Array(mags.length);
  const drums = new Float32Array(mags.length);
  for (let row = 0; row < rows; row++) {
    for (let k = 0; k < PART_BINS; k++) {
      const at = row * PART_BINS + k;
      const steady = median(Math.max(0, row - reach) * PART_BINS + k, Math.min(rows - 1, row + reach) * PART_BINS + k, PART_BINS);
      const broad = median(row * PART_BINS + Math.max(0, k - reach), row * PART_BINS + Math.min(PART_BINS - 1, k + reach), 1);
      const share = (steady * steady) / (steady * steady + broad * broad || 1);
      lead[at] = mags[at]! * share;
      drums[at] = mags[at]! * (1 - share);
    }
  }
  return { lead, drums };
}

/** New sound in bins `lowest` to `top` of one part; every other frame, as the spectra are. */
function partFlux(part: Float32Array, frames: number, lowest: number, top = PART_BINS): Float64Array {
  const out = new Float64Array(frames);
  const previous = new Float64Array(PART_BINS);
  const current = new Float64Array(PART_BINS);
  for (let row = 0; row < part.length / PART_BINS; row++) {
    for (let k = lowest; k < top; k++) current[k] = Math.log1p(part[row * PART_BINS + k]!);
    if (row > 0) {
      let sum = 0;
      for (let k = lowest; k < top; k++) {
        const rise = current[k]! - Math.max(previous[k - 1] ?? 0, previous[k]!, previous[k + 1] ?? 0);
        if (rise > 0) sum += rise;
      }
      out[row * 2] = sum;
    }
    previous.set(current);
  }
  return out;
}

/**
 * Flux above its local average, scaled to at most 1: the bumps where notes start.
 * `floor` is the least the biggest bump counts as, so faint leakage stays faint.
 */
function onsetEnvelope(flux: Float64Array, floor = 0): Float64Array {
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
  const scale = Math.max(peak, floor);
  if (scale > 0) for (let i = 0; i < out.length; i++) out[i] = out[i]! / scale;
  return out;
}

interface Peak {
  frame: number;
  strength: number;
}

/**
 * Peaks of an envelope, each rated against the biggest one within a few seconds, so
 * that the small beats of a quiet part count as much as those of a loud one.
 */
function peaks(envelope: Float64Array): Peak[] {
  const block = 64;
  const tops = Array.from({ length: Math.ceil(envelope.length / block) }, (_, b) => {
    let top = 0;
    for (let i = b * block; i < Math.min(envelope.length, (b + 1) * block); i++) top = Math.max(top, envelope[i]!);
    return top;
  });
  const out: Peak[] = [];
  for (let i = 1; i < envelope.length - 1; i++) {
    const v = envelope[i]!;
    // An absolute floor keeps near-silent noise from being rated up into notes.
    if (v < 0.02) continue;
    let top = true;
    for (let j = Math.max(0, i - 3); j <= Math.min(envelope.length - 1, i + 3); j++) if (envelope[j]! > v) top = false;
    if (!top) continue;
    const b = Math.floor(i / block);
    const local = Math.max(tops[b - 2] ?? 0, tops[b - 1] ?? 0, tops[b]!, tops[b + 1] ?? 0, tops[b + 2] ?? 0);
    const strength = v / Math.max(local, 0.08);
    if (strength >= 0.12) out.push({ frame: i, strength: Math.min(1, strength) });
  }
  return out;
}

export interface MelodyNote {
  t: number;
  end: number;
  /** MIDI note number. */
  pitch: number;
}

/** The most prominent pitch over time, cut into notes. */
function melody(samples: Float32Array): MelodyNote[] {
  const bins = Array.from({ length: HIGHEST_NOTE - LOWEST_NOTE + 1 }, (_, i) => {
    const hz = 440 * 2 ** ((LOWEST_NOTE + i - 69) / 12);
    return [1, 2, 3, 4].map((h) => Math.round((hz * h * PITCH_SIZE) / ANALYSIS_RATE));
  });
  const salience = new Float64Array(bins.length);
  const found: number[] = [];
  const loudness: number[] = [];
  spectra(samples, PITCH_SIZE, PITCH_HOP, (_f, mag, loud) => {
    let best = 0;
    let total = 0;
    for (let n = 0; n < bins.length; n++) {
      let s = 0;
      let weight = 1;
      for (const k of bins[n]!) {
        if (k + 1 < mag.length) s += Math.max(mag[k - 1]!, mag[k]!, mag[k + 1]!) * weight;
        weight *= 0.7;
      }
      salience[n] = s;
      total += s;
      if (s > salience[best]!) best = n;
    }
    // Only a pitch that clearly stands out counts; chords and noise do not.
    found.push(salience[best]! > (total / bins.length) * 2.2 ? LOWEST_NOTE + best : -1);
    loudness.push(loud);
  });

  const volume = loudness.reduce((m, v) => Math.max(m, v), 0);
  const frameMs = (PITCH_HOP / ANALYSIS_RATE) * 1000;
  const timeOf = (f: number): number => ((f * PITCH_HOP + PITCH_SIZE / 2) / ANALYSIS_RATE) * 1000;
  const notes: MelodyNote[] = [];
  let start = 0;
  for (let f = 1; f <= found.length; f++) {
    // A single stray frame does not end a note.
    if (f < found.length && (found[f] === found[start] || found[f + 1] === found[start])) continue;
    if (found[start]! >= 0 && f - start >= 3 && loudness[start + 1]! > volume * 0.04) {
      notes.push({ t: timeOf(start), end: timeOf(f - 1) + frameMs, pitch: found[start]! });
    }
    start = f;
  }
  return notes;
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
  let sharpest = -1;
  for (let candidate = fit.phase - 3; candidate <= fit.phase + 3; candidate += 0.25) {
    let score = 0;
    for (let x = candidate; x < envelope.length; x += period) score += sample(envelope, x);
    if (score > sharpest) [sharpest, phase] = [score, candidate];
  }
  return { period, phase };
}

/** Beats that sit on onsets while keeping close to `period` frames apart, however the tempo moves. */
function trackBeats(envelope: Float64Array, period: number): number[] {
  const n = envelope.length;
  let power = 0;
  for (const v of envelope) power += v * v;
  const scale = 1 / (Math.sqrt(power / n) || 1);
  const nearest = Math.round(period / 2);
  const farthest = Math.round(period * 2);
  const penalty = Float64Array.from({ length: farthest + 1 }, (_, gap) => (gap < nearest ? 0 : 100 * Math.log(gap / period) ** 2));
  const score = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  for (let t = 0; t < n; t++) {
    score[t] = envelope[t]! * scale;
    let best = 0;
    for (let gap = nearest; gap <= Math.min(farthest, t); gap++) {
      const value = score[t - gap]! - penalty[gap]!;
      if (value > best) [best, back[t]] = [value, t - gap];
    }
    score[t] = score[t]! + best;
  }
  let t = Math.max(0, n - farthest);
  for (let i = t; i < n; i++) if (score[i]! > score[t]!) t = i;
  const beats: number[] = [];
  for (; t >= 0; t = back[t]!) beats.push(t);
  return beats.reverse();
}

/**
 * How much of the strong onsets falls on a grid of quarter beats (or triplets),
 * beyond what a grid that fine would catch by chance. 1 is everything.
 */
function gridFit(onsets: readonly Peak[], beats: readonly number[], tolerance: number): number {
  return Math.max(subdivisionFit(onsets, beats, tolerance, 4), subdivisionFit(onsets, beats, tolerance, 3));
}

function subdivisionFit(onsets: readonly Peak[], beats: readonly number[], tolerance: number, parts: number): number {
  if (beats.length < 2) return -1;
  let b = 0;
  let hit = 0;
  let total = 0;
  let span = 0;
  for (const { frame, strength } of onsets) {
    if (frame < beats[0]! || frame > beats.at(-1)!) continue;
    while (b + 2 < beats.length && beats[b + 1]! <= frame) b++;
    const step = (beats[b + 1]! - beats[b]!) / parts;
    const off = (frame - beats[b]!) % step;
    total += strength;
    span += strength * Math.min(0.95, (2 * tolerance) / step);
    if (Math.min(off, step - off) <= tolerance) hit += strength;
  }
  return total ? (hit - span) / (total - span) : -1;
}

/**
 * Beat positions in frames, covering the whole song. A constant tempo is used when
 * it fits; recordings that speed up or drift are followed beat by beat.
 */
function findGrid(envelope: Float64Array, pulse: Float64Array, framesPerSecond: number): { beats: number[]; steady: boolean } {
  const { period, phase } = findBeat(envelope, pulse, framesPerSecond);
  const constant: number[] = [];
  for (let x = phase; x < envelope.length + period; x += period) constant.push(x);

  const onsets = peaks(envelope).filter((p) => p.strength >= 0.35);
  const tolerance = 0.03 * framesPerSecond;
  const steadyFit = gridFit(onsets, constant, tolerance);
  let tracked: number[] = [];
  let trackedFit = -1;
  for (let lag = period * 0.96; lag <= period * 1.04; lag *= 1.02) {
    const beats = trackBeats(envelope, lag);
    const fit = gridFit(onsets, beats, tolerance);
    if (fit > trackedFit) [trackedFit, tracked] = [fit, beats];
  }
  // Only a clearly better, and good, fit replaces the constant tempo.
  if (tracked.length < 8 || trackedFit < 0.7 || trackedFit <= steadyFit + 0.08) return { beats: constant, steady: true };

  // Even out frame jitter, then carry the grid on to both ends of the song.
  const beats = tracked.map((x, i) => (i === 0 || i === tracked.length - 1 ? x : (tracked[i - 1]! + 2 * x + tracked[i + 1]!) / 4));
  while (beats[0]! > 0) beats.unshift(beats[0]! - (beats[1]! - beats[0]!));
  while (beats.at(-1)! < envelope.length) beats.push(beats.at(-1)! + (beats.at(-1)! - beats.at(-2)!));
  return { beats, steady: false };
}

interface Onset {
  t: number;
  strength: number;
}

/** A place on the beat grid where something was heard. */
interface Slot {
  /** Position in twelfths of a beat from the first beat. */
  tick: number;
  t: number;
  /** How clearly each part strikes here. */
  lead: number;
  drums: number;
  /** When each part was heard to strike, ms; undefined when it was not. */
  leadAt: number | undefined;
  drumsAt: number | undefined;
  note: MelodyNote | null;
}

/**
 * Gathers what was heard by grid position. Each bar is read as straight (quarters)
 * or swung (triplets), whichever its sounds sit closer to.
 */
function gridSlots(lead: Onset[], drums: Onset[][], tune: MelodyNote[], beats: readonly number[]): Slot[] {
  const straight = [0, 3, 6, 9, 12];
  const triplet = [0, 4, 8, 12];
  const locate = (t: number): { beat: number; at: number; length: number } => {
    let lo = 0;
    let hi = beats.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (beats[mid]! <= t) lo = mid;
      else hi = mid - 1;
    }
    const length = beats[lo + 1]! - beats[lo]!;
    return { beat: lo, at: ((t - beats[lo]!) / length) * TICKS, length };
  };
  const distance = (at: number, ticks: number[]): number => Math.min(...ticks.map((x) => Math.abs(at - x)));
  const fit = new Map<number, { straight: number; triplet: number }>();
  for (const onset of [...lead, ...drums.flat()]) {
    const { beat, at } = locate(onset.t);
    const sum = fit.get(beat >> 2) ?? { straight: 0, triplet: 0 };
    sum.straight += distance(at, straight) * onset.strength;
    sum.triplet += distance(at, triplet) * onset.strength;
    fit.set(beat >> 2, sum);
  }

  const slots = new Map<number, Slot>();
  const slotFor = (t: number, tolerance: number): Slot | null => {
    const { beat, at, length } = locate(t);
    const f = fit.get(beat >> 2);
    const ticks = f && f.triplet < f.straight * 0.6 ? triplet : straight;
    const sub = ticks.reduce((best, x) => (Math.abs(x - at) < Math.abs(best - at) ? x : best), ticks[0]!);
    const tick = beat * TICKS + sub;
    const time = beats[beat]! + (sub / TICKS) * length;
    if (time < 0 || Math.abs(t - time) > tolerance) return null;
    let slot = slots.get(tick);
    if (!slot) slots.set(tick, (slot = { tick, t: Math.round(time), lead: 0, drums: 0, leadAt: undefined, drumsAt: undefined, note: null }));
    return slot;
  };
  const beatMs = (beats.at(-1)! - beats[0]!) / (beats.length - 1);
  // Sounds in different bands on one position add up: a kick with a snare is a big hit.
  const hardest = new Map<Slot, number>();
  for (const band of drums) {
    const best = new Map<Slot, Onset>();
    for (const onset of band) {
      const slot = slotFor(onset.t, Math.min(beatMs * 0.12, 45));
      if (slot && onset.strength > (best.get(slot)?.strength ?? 0)) best.set(slot, onset);
    }
    for (const [slot, onset] of best) {
      slot.drums = Math.min(1.6, slot.drums + onset.strength * 0.75);
      if (onset.strength > (hardest.get(slot) ?? 0)) {
        hardest.set(slot, onset.strength);
        slot.drumsAt = onset.t;
      }
    }
  }
  for (const onset of lead) {
    const slot = slotFor(onset.t, Math.min(beatMs * 0.14, 55));
    if (slot && onset.strength > slot.lead) [slot.lead, slot.leadAt] = [onset.strength, onset.t];
  }
  for (const note of tune) {
    const slot = slotFor(note.t, Math.min(beatMs * 0.16, 65));
    if (!slot) continue;
    // Longer notes are the ones a listener follows.
    if (!slot.note || note.end - note.t > slot.note.end - slot.note.t) slot.note = note;
  }
  // A new melody note reinforces a lead attack; alone it counts for less.
  for (const slot of slots.values()) {
    if (!slot.note) continue;
    const held = Math.min(1, 0.4 + (slot.note.end - slot.note.t) / 800);
    slot.lead = slot.lead > 0 ? Math.min(1.3, slot.lead + held * 0.3) : held * 0.6;
  }
  return [...slots.values()].sort((a, b) => a.tick - b.tick);
}

/**
 * Parts that come back are played alike: a hit's strength is shared with the same
 * spot in the bars that sound like its own. Nothing appears that was not heard.
 */
function reinforce(slots: Slot[], similar: Float32Array, bars: number): void {
  const pairs = [...similar].sort((a, b) => a - b);
  const alike = pairs[Math.floor(pairs.length * 0.85)] ?? 1;
  const twins = Array.from({ length: bars }, (_, i) =>
    Array.from({ length: bars }, (_, j) => j)
      .filter((j) => j !== i && similar[i * bars + j]! >= alike)
      .sort((a, b) => similar[i * bars + b]! - similar[i * bars + a]! || a - b)
      .slice(0, 4),
  );
  const barTicks = TICKS * 4;
  const heard = new Map(slots.map((s) => [s.tick, { lead: s.lead, drums: s.drums }]));
  for (const slot of slots) {
    const bar = Math.floor(slot.tick / barTicks);
    const others = twins[bar];
    if (!others?.length) continue;
    const at = slot.tick - bar * barTicks;
    for (const part of ['lead', 'drums'] as const) {
      if (slot[part] === 0) continue;
      let sum = 0;
      for (const other of others) sum += heard.get(other * barTicks + at)?.[part] ?? 0;
      slot[part] = slot[part] * 0.65 + (sum / others.length) * 0.35;
    }
  }
}

/** A grid position to be played, at the time its sound actually starts. */
interface Picked {
  t: number;
  slot: Slot;
}

/** How far a sound may sit from its grid position and still be placed exactly on it, ms. */
const ON_GRID = 15;

/** Takes the clearest positions of one part in each two-bar stretch, up to the level's density. */
function pickSlots(
  slots: Slot[],
  part: 'lead' | 'drums',
  level: Level,
  beat: number,
  energy: (from: number, to: number) => number,
  audible: (t: number) => boolean,
): Picked[] {
  const chosen = new Map<number, Picked>();
  const other = part === 'lead' ? 'drums' : 'lead';
  const windows = new Map<number, Slot[]>();
  for (const slot of slots) {
    const w = Math.floor(slot.tick / (TICKS * 8));
    const list = windows.get(w);
    if (list) list.push(slot);
    else windows.set(w, [slot]);
  }
  for (const list of windows.values()) {
    // Where this part is silent, the other one carries the rhythm.
    const heard = (s: Slot, p: 'lead' | 'drums'): boolean => (p === 'lead' ? s.leadAt : s.drumsAt) !== undefined;
    const source = list.filter((s) => s[part] >= 0.25 && heard(s, part)).length >= 2 ? part : other;
    const when = (s: Slot): number => {
      const at = (source === 'lead' ? s.leadAt : s.drumsAt)!;
      return Math.abs(at - s.t) > ON_GRID ? Math.round(at) : s.t;
    };
    // Nothing is placed where the part did not strike, or where the mix has no hit to hear.
    const rate = (s: Slot): number =>
      heard(s, source) && (s[source] >= level.solo || audible(when(s))) ? s[source] * (level.weight[metricOf(((s.tick % TICKS) + TICKS) % TICKS)] ?? 0) : 0;
    /** Fits between its neighbours without being too close or extending a long stream. */
    const fits = (s: Slot): boolean => {
      for (let d = -6; d <= 6; d++) {
        const near = chosen.get(s.tick + d);
        if (near && Math.abs(near.t - when(s)) < level.minGap) return false;
      }
      let run = 1;
      for (const direction of [-1, 1]) {
        for (let at = s.tick; ; ) {
          const next = chosen.get(at + direction * 3) ?? chosen.get(at + direction * 4);
          if (!next) break;
          at = next.slot.tick;
          run++;
        }
      }
      const tight = [3, 4].some((d) => chosen.has(s.tick - d) || chosen.has(s.tick + d));
      return !tight || run <= level.run + 1;
    };
    const from = list[0]!.t;
    const budget = Math.round(level.density * ((beat * 8) / 1000) * energy(from, from + beat * 8));
    let taken = 0;
    for (const slot of list.filter((s) => rate(s) >= 0.2).sort((a, b) => rate(b) - rate(a) || a.tick - b.tick)) {
      if (taken >= budget) break;
      if (!fits(slot)) continue;
      chosen.set(slot.tick, { t: when(slot), slot });
      taken++;
    }
  }
  // A faint note on a small subdivision with nothing near it sounds like a mistake.
  const sorted = [...chosen.values()].sort((a, b) => a.slot.tick - b.slot.tick);
  return sorted.filter(({ slot }, i) => {
    if (slot.tick % (TICKS / 2) === 0 || Math.max(slot.lead, slot.drums) >= 0.6) return true;
    return slot.tick - (sorted[i - 1]?.slot.tick ?? -Infinity) <= TICKS || (sorted[i + 1]?.slot.tick ?? Infinity) - slot.tick <= TICKS;
  });
}

export interface Analysis {
  bpm: number;
  /** Time of the first downbeat, ms. */
  offset: number;
  timing: OsuTiming[];
  sections: Section[];
  levels: { version: string; minGap: number; hits: OsuMap['hits']; guard: OsuMap['hits'] }[];
}

/** What each bar sounds like, given where the beats are (ms, a downbeat first). */
function barFeatures(f: Features, lead: Float32Array, beats: readonly number[]): Bar[] {
  const rows = f.bands.length / BAND_ENDS.length;
  const rowOf = (t: number): number => Math.max(0, Math.min(rows, Math.round((((t / 1000) * ANALYSIS_RATE - SIZE / 2) / HOP) / 2)));
  const pitchClass = Array.from({ length: PART_BINS }, (_, k) => {
    const hz = (k * ANALYSIS_RATE) / SIZE;
    return k < LEAD_BIN ? -1 : ((Math.round(12 * Math.log2(hz / 440)) + 69) % 12 + 12) % 12;
  });
  const bars: Bar[] = [];
  for (let b = 0; b + 4 < beats.length; b += 4) {
    const chroma = new Array<number>(48).fill(0);
    const bands = new Array<number>(BAND_ENDS.length).fill(0);
    let loud = 0;
    let count = 0;
    for (let beat = 0; beat < 4; beat++) {
      for (let row = rowOf(beats[b + beat]!); row < rowOf(beats[b + beat + 1]!); row++) {
        for (let k = LEAD_BIN; k < PART_BINS; k++) chroma[beat * 12 + pitchClass[k]!]! += lead[row * PART_BINS + k]!;
        for (let i = 0; i < BAND_ENDS.length; i++) bands[i]! += f.bands[row * BAND_ENDS.length + i]!;
        loud += f.loud[row * 2] ?? 0;
        count++;
      }
      const length = Math.hypot(...chroma.slice(beat * 12, beat * 12 + 12)) || 1;
      for (let i = beat * 12; i < beat * 12 + 12; i++) chroma[i]! /= length;
    }
    if (count === 0) continue;
    bars.push({ t: Math.round(beats[b]!), chroma, bands: bands.map((v) => v / count), loud: loud / count });
  }
  return bars;
}

/** The sections of a song whose bar lines are already known (ms), as a beatmap's are. */
export function songSections(samples: Float32Array, barTimes: readonly number[]): Section[] {
  const f = features(samples);
  const beats: number[] = [];
  for (const [i, t] of barTimes.entries()) {
    const next = barTimes[i + 1];
    if (next === undefined) beats.push(t);
    else for (let k = 0; k < 4; k++) beats.push(t + ((next - t) * k) / 4);
  }
  return findSections(barFeatures(f, separate(f.mags).lead, beats));
}

/** `samples` is mono audio at `ANALYSIS_RATE`. */
export function analyzeAudio(samples: Float32Array): Analysis {
  const f = features(samples);
  const { flux, low, loud } = f;
  const envelope = onsetEnvelope(flux);
  // Hi-hats cover the whole spectrum and would pull the grid onto the off-beat,
  // so the beat is found with the kick and bass counted again.
  const bass = onsetEnvelope(low);
  const pulse = envelope.map((v, i) => v + 2 * bass[i]!);
  const frameMs = (HOP / ANALYSIS_RATE) * 1000;
  const timeOf = (frame: number): number => ((frame * HOP + SIZE / 2) / ANALYSIS_RATE) * 1000 + LATENCY_MS;
  const volume = loud.reduce((m, v) => Math.max(m, v), 0);

  const parts = separate(f.mags);
  const onsets = (e: Float64Array): Onset[] =>
    peaks(e)
      .filter((p) => loud[Math.min(loud.length - 1, p.frame + 3)]! >= volume * 0.03)
      .map((p) => ({ t: timeOf(p.frame), strength: p.strength }));
  const leadFlux = partFlux(parts.lead, flux.length, LEAD_BIN);
  // Each drum band is searched on its own: a kick would otherwise drown the cymbals.
  const bandFlux = [partFlux(parts.drums, flux.length, 0, LOW_BINS), partFlux(parts.drums, flux.length, LOW_BINS), f.high];
  // A part far fainter than the other is only what the split let through.
  const loudest = (e: Float64Array): number => e.reduce((m, v) => Math.max(m, v), 0);
  const faint = 0.08 * Math.max(...bandFlux.map(loudest));
  const drums = bandFlux.map((band) => onsets(onsetEnvelope(band, 0.08 * loudest(leadFlux))));
  const lead = onsets(onsetEnvelope(leadFlux, faint));
  // A pitch change is only located roughly; a sharp onset beside it says exactly when.
  const mix = peaks(envelope);
  const attacks = mix.map((p) => timeOf(p.frame));
  /** Whether the full mix has a hit at `t` at least `faintest` strong. */
  const audibleAt = (faintest: number): ((t: number) => boolean) => {
    const clear = mix.filter((p) => p.strength >= faintest).map((p) => timeOf(p.frame));
    return (t) => {
      let lo = 0;
      let hi = clear.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (clear[mid]! < t - 35) lo = mid + 1;
        else hi = mid;
      }
      return lo < clear.length && clear[lo]! <= t + 35;
    };
  };
  const tune = melody(samples).map((note) => {
    const near = attacks.reduce((best, t) => (Math.abs(t - note.t) < Math.abs(best - note.t) ? t : best), Infinity);
    return Math.abs(near - note.t) <= 70 ? { ...note, t: near } : note;
  });
  if (drums.flat().length + lead.length + tune.length < 4) throw new Error('No beats found in this audio');

  const grid = findGrid(envelope, pulse, ANALYSIS_RATE / HOP);
  // The downbeat is taken to be whichever beat of the bar hits hardest.
  const weight = [0, 0, 0, 0];
  for (const [k, x] of grid.beats.entries()) weight[k % 4]! += sample(pulse, x);
  const downbeat = weight.indexOf(Math.max(...weight));
  // Extend backwards so that the first beat is a downbeat.
  const beats = grid.beats.map(timeOf);
  const opening = beats[1]! - beats[0]!;
  for (let i = 0; i < (4 - downbeat) % 4; i++) beats.unshift(beats[0]! - opening);
  const beat = (beats.at(-1)! - beats[0]!) / (beats.length - 1);
  const bpm = Math.round((60000 / beat) * 1000) / 1000;
  const firstBar = beats.findIndex((t, i) => i % 4 === 0 && t >= -beat / 2);
  const offset = Math.round(beats[firstBar]!);
  const timing: OsuTiming[] = grid.steady
    ? [{ t: offset, beatLength: beat, meter: 4 }]
    : beats.flatMap((t, i) => (i >= firstBar && i % 4 === 0 && i + 4 < beats.length ? [{ t: Math.round(t), beatLength: (beats[i + 4]! - t) / 4, meter: 4 }] : []));

  const bars = barFeatures(f, parts.lead, beats);
  const slots = gridSlots(lead, drums, tune, beats);
  reinforce(slots, barSimilarity(bars), bars.length);

  const meanLoud = (from: number, to: number): number => {
    const a = Math.max(0, Math.floor(from / frameMs));
    const b = Math.min(loud.length, Math.ceil(to / frameMs));
    let sum = 0;
    for (let i = a; i < b; i++) sum += loud[i]!;
    return b > a ? sum / (b - a) : 0;
  };
  const typical = meanLoud(0, loud.length * frameMs);
  /** Loud parts are busier than quiet ones, within limits; silence has nothing. */
  const energy = (from: number, to: number): number => {
    const level = meanLoud(from, to);
    return level < volume * 0.03 ? 0 : Math.max(0.55, Math.min(1.3, level / typical));
  };

  // How long the lead keeps sounding, from its level at each spectrum row.
  const rows = parts.lead.length / PART_BINS;
  const level = new Float32Array(rows);
  let fullest = 0;
  for (let row = 0; row < rows; row++) {
    let sum = 0;
    for (let k = LEAD_BIN; k < PART_BINS; k++) sum += parts.lead[row * PART_BINS + k]!;
    level[row] = sum;
    fullest = Math.max(fullest, sum);
  }
  const rowMs = frameMs * 2;
  const sustain = (t: number, most: number): number => {
    const from = Math.max(0, Math.round((t - LATENCY_MS - (SIZE / 2 / ANALYSIS_RATE) * 1000) / rowMs));
    let peak = 0;
    for (let row = from; row < Math.min(rows, from + 5); row++) peak = Math.max(peak, level[row]!);
    if (peak < fullest * 0.08) return 0;
    let row = from + 2;
    while (row + 1 < rows && (row - from) * rowMs < most && (level[row]! > peak * 0.55 || level[row + 1]! > peak * 0.55)) row++;
    return (row - from) * rowMs;
  };

  const levels = LEVELS.map((wanted) => {
    const audible = audibleAt(wanted.faintest);
    const picked = pickSlots(slots, 'lead', wanted, beat, energy, audible);
    const hits = picked.map(({ t, slot: { note } }, i) => {
      // A note lasts as long as the lead keeps sounding, up to where the next one starts.
      const room = Math.max(0, (picked[i + 1]?.t ?? Infinity) - t - Math.max(90, beat * 0.16));
      const heard = Math.min(beat * 4, Math.max(note ? note.end - t : 0, sustain(t, beat * 4)));
      const quarter = beat / 4;
      const held = Math.floor(Math.min(heard, room) / quarter + 0.25) * quarter;
      // Something that does not ring on is a stab, not a length to be made up later.
      const length = held >= quarter ? Math.min(held, room) : Math.min(beat * 0.15, room);
      return { t, end: Math.round(t + length), pitch: note?.pitch ?? 0 };
    });
    const guard = pickSlots(slots, 'drums', wanted, beat, energy, audible).map(({ t }) => ({ t, end: t }));
    return { version: wanted.version, minGap: wanted.minGap, hits, guard };
  }).filter((l) => l.hits.length > 0);

  return { bpm, offset, timing, sections: findSections(bars), levels };
}
