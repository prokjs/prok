// Audio -> beats. Finds the tempo, then every drum hit and melody note, and picks
// from them per difficulty. The result is described as beatmap difficulties, so the
// ordinary translator can chart them.

import type { OsuMap } from './osu.ts';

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
/** Spectrum bins below about 200 Hz (kick, bass) and up to about 2 kHz (voice, snare). */
const LOW_BINS = 10;
const MID_BINS = 93;
/** Melody range searched, as MIDI note numbers (about 150 Hz to 1.3 kHz). */
const LOWEST_NOTE = 50;
const HIGHEST_NOTE = 88;

/** Positions inside a beat are counted in twelfths: it divides into halves, quarters and triplets. */
const TICKS = 12;
type Metric = 'beat' | 'half' | 'quarter' | 'third';
const metricOf = (tick: number): Metric => (tick === 0 ? 'beat' : tick === 6 ? 'half' : tick % 3 === 0 ? 'quarter' : 'third');

interface Level {
  version: string;
  /** Notes per second aimed for in a part of average energy. */
  density: number;
  /** Closest two notes may be, ms. */
  minGap: number;
  /** How much each kind of beat position is wanted; absent positions are never used. */
  weight: Partial<Record<Metric, number>>;
  /** Longest run of notes a quarter beat (or triplet) apart. */
  run: number;
}

/** Easiest first. Harder levels may use smaller beat divisions and like them more. */
const LEVELS: readonly Level[] = [
  { version: 'Easy', density: 1.2, minGap: 340, weight: { beat: 1, half: 0.5 }, run: 0 },
  { version: 'Normal', density: 2.3, minGap: 170, weight: { beat: 1, half: 0.85 }, run: 0 },
  { version: 'Hard', density: 4, minGap: 85, weight: { beat: 1, half: 0.95, quarter: 0.65, third: 0.7 }, run: 3 },
  { version: 'Insane', density: 5.8, minGap: 75, weight: { beat: 1, half: 1, quarter: 0.8, third: 0.85 }, run: 7 },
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
function spectra(samples: Float32Array, size: number, hop: number, visit: (frame: number, mag: Float64Array, loud: number) => void): number {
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
  return frames;
}

interface Features {
  /** New sound per frame: everything, then by band. */
  flux: Float64Array;
  low: Float64Array;
  mid: Float64Array;
  high: Float64Array;
  loud: Float64Array;
}

function features(samples: Float32Array): Features {
  const frames = Math.max(0, Math.floor((samples.length - SIZE) / HOP) + 1);
  const out: Features = {
    flux: new Float64Array(frames), low: new Float64Array(frames), mid: new Float64Array(frames),
    high: new Float64Array(frames), loud: new Float64Array(frames),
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
      const band = k < LOW_BINS ? out.low : k < MID_BINS ? out.mid : out.high;
      band[f] = band[f]! + rise;
    }
    [previous, current] = [current, previous];
  });
  return out;
}

/** Flux above its local average, scaled to at most 1: the bumps where notes start. */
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

/**
 * Peaks of an envelope, each rated against the biggest one within a few seconds, so
 * that the small beats of a quiet part count as much as those of a loud one.
 */
function peaks(envelope: Float64Array): { frame: number; strength: number }[] {
  const block = 64;
  const tops = Array.from({ length: Math.ceil(envelope.length / block) }, (_, b) => {
    let top = 0;
    for (let i = b * block; i < Math.min(envelope.length, (b + 1) * block); i++) top = Math.max(top, envelope[i]!);
    return top;
  });
  const out: { frame: number; strength: number }[] = [];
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

interface Onset {
  t: number;
  strength: number;
}

/** A place on the beat grid where something was heard. */
interface Slot {
  /** Position in twelfths of a beat from the first beat. */
  tick: number;
  t: number;
  drums: number;
  tune: number;
  note: MelodyNote | null;
}

/**
 * Snaps what was heard onto the grid. Each bar is read as straight (quarters) or
 * swung (triplets), whichever its sounds sit closer to.
 */
function gridSlots(drums: Onset[][], tune: MelodyNote[], first: number, beat: number): Slot[] {
  const straight = [0, 3, 6, 9];
  const triplet = [0, 4, 8];
  const distance = (t: number, ticks: number[]): number => {
    const at = ((t - first) / beat) * TICKS;
    const inBeat = ((at % TICKS) + TICKS) % TICKS;
    return Math.min(TICKS - inBeat, ...ticks.map((x) => Math.abs(inBeat - x)));
  };
  const bar = (t: number): number => Math.floor((t - first) / (beat * 4));
  const fit = new Map<number, { straight: number; triplet: number }>();
  for (const onset of drums.flat()) {
    const b = bar(onset.t);
    const sum = fit.get(b) ?? { straight: 0, triplet: 0 };
    sum.straight += distance(onset.t, straight) * onset.strength;
    sum.triplet += distance(onset.t, triplet) * onset.strength;
    fit.set(b, sum);
  }

  const slots = new Map<number, Slot>();
  const slotFor = (t: number, tolerance: number): Slot | null => {
    const f = fit.get(bar(t));
    const ticks = f && f.triplet < f.straight * 0.6 ? triplet : straight;
    const at = ((t - first) / beat) * TICKS;
    const whole = Math.floor(at / TICKS) * TICKS;
    let tick = whole + TICKS;
    for (const x of ticks) if (Math.abs(whole + x - at) < Math.abs(tick - at)) tick = whole + x;
    const time = first + (tick / TICKS) * beat;
    if (time < 0 || Math.abs(t - time) > tolerance) return null;
    let slot = slots.get(tick);
    if (!slot) slots.set(tick, (slot = { tick, t: Math.round(time), drums: 0, tune: 0, note: null }));
    return slot;
  };
  // Sounds in different bands on one position add up: a kick with a snare is a big hit.
  for (const band of drums) {
    const best = new Map<Slot, number>();
    for (const onset of band) {
      const slot = slotFor(onset.t, Math.min(beat * 0.12, 45));
      if (slot) best.set(slot, Math.max(onset.strength, best.get(slot) ?? 0));
    }
    for (const [slot, strength] of best) slot.drums += strength;
  }
  for (const note of tune) {
    const slot = slotFor(note.t, Math.min(beat * 0.16, 65));
    if (!slot) continue;
    // Longer notes are the ones a listener follows.
    const strength = Math.min(1, 0.55 + (note.end - note.t) / 600);
    if (strength > slot.tune) [slot.tune, slot.note] = [strength, note];
  }
  return [...slots.values()].sort((a, b) => a.tick - b.tick);
}

/** Takes the best positions of each two-bar stretch until the level's density is met. */
function pickSlots(slots: Slot[], level: Level, beat: number, energy: (from: number, to: number) => number): Slot[] {
  const chosen = new Map<number, Slot>();
  const rate = (s: Slot): number => {
    const weight = level.weight[metricOf(((s.tick % TICKS) + TICKS) % TICKS)] ?? 0;
    // Pitch timing is coarse, so the melody mostly reinforces what was also struck.
    return (Math.min(1.6, s.drums) * 0.75 + s.tune * (s.drums > 0 ? 0.8 : 0.3)) * weight;
  };
  /** Fits between its neighbours without being too close or extending a long stream. */
  const fits = (s: Slot): boolean => {
    for (let d = -6; d <= 6; d++) {
      const near = chosen.get(s.tick + d);
      if (near && Math.abs(near.t - s.t) < level.minGap) return false;
    }
    let run = 1;
    for (const direction of [-1, 1]) {
      for (let at = s.tick; ; ) {
        const next = chosen.get(at + direction * 3) ?? chosen.get(at + direction * 4);
        if (!next) break;
        at = next.tick;
        run++;
      }
    }
    const tight = [3, 4].some((d) => chosen.has(s.tick - d) || chosen.has(s.tick + d));
    return !tight || run <= level.run + 1;
  };

  const windows = new Map<number, Slot[]>();
  for (const slot of slots) {
    const w = Math.floor(slot.tick / (TICKS * 8));
    const list = windows.get(w);
    if (list) list.push(slot);
    else windows.set(w, [slot]);
  }
  for (const list of windows.values()) {
    const from = list[0]!.t;
    const seconds = (beat * 8) / 1000;
    const budget = Math.round(level.density * seconds * energy(from, from + beat * 8));
    let taken = 0;
    for (const slot of list.filter((s) => rate(s) > 0.1).sort((a, b) => rate(b) - rate(a) || a.tick - b.tick)) {
      if (taken >= budget) break;
      if (!fits(slot)) continue;
      chosen.set(slot.tick, slot);
      taken++;
    }
  }
  return [...chosen.values()].sort((a, b) => a.tick - b.tick);
}

export interface Analysis {
  bpm: number;
  /** Time of the first downbeat, ms. */
  offset: number;
  levels: { version: string; minGap: number; hits: OsuMap['hits'] }[];
}

/** `samples` is mono audio at `ANALYSIS_RATE`. */
export function analyzeAudio(samples: Float32Array): Analysis {
  const { flux, low, mid, high, loud } = features(samples);
  const envelope = onsetEnvelope(flux);
  // Hi-hats cover the whole spectrum and would pull the grid onto the off-beat,
  // so the beat is found with the kick and bass counted again.
  const bass = onsetEnvelope(low);
  const pulse = envelope.map((v, i) => v + 2 * bass[i]!);
  const frameMs = (HOP / ANALYSIS_RATE) * 1000;
  const timeOf = (frame: number): number => ((frame * HOP + SIZE / 2) / ANALYSIS_RATE) * 1000 + LATENCY_MS;
  const volume = loud.reduce((m, v) => Math.max(m, v), 0);

  // Each band is searched on its own: cymbals would otherwise drown kick and voice.
  const drums: Onset[][] = [bass, onsetEnvelope(mid), onsetEnvelope(high)].map((band) =>
    peaks(band)
      .filter((p) => loud[Math.min(loud.length - 1, p.frame + 3)]! >= volume * 0.03)
      .map((p) => ({ t: timeOf(p.frame), strength: p.strength })),
  );
  // A pitch change is only located roughly; a sharp onset beside it says exactly when.
  const attacks = peaks(envelope).map((p) => timeOf(p.frame));
  const tune = melody(samples).map((note) => {
    const near = attacks.reduce((best, t) => (Math.abs(t - note.t) < Math.abs(best - note.t) ? t : best), Infinity);
    return Math.abs(near - note.t) <= 70 ? { ...note, t: near } : note;
  });
  if (drums.flat().length + tune.length < 4) throw new Error('No beats found in this audio');

  const { period, phase } = findBeat(envelope, pulse, ANALYSIS_RATE / HOP);
  const beat = period * frameMs;
  // The downbeat is taken to be whichever beat of the bar hits hardest.
  const weight = [0, 0, 0, 0];
  for (let k = 0, x = phase; x < pulse.length; k++, x += period) weight[k % 4]! += sample(pulse, x);
  const first = timeOf(phase) % beat;
  const downbeat = Math.round((timeOf(phase) - first) / beat + weight.indexOf(Math.max(...weight))) % 4;

  const slots = gridSlots(drums, tune, first, beat);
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

  const levels = LEVELS.map((level) => {
    const picked = pickSlots(slots, level, beat, energy);
    const hits = picked.map((slot, i) => {
      const { t, note } = slot;
      const pitch = note?.pitch ?? 0;
      // A note lasts as long as its melody note sounds, up to where the next one
      // starts. Where no melody was heard the translator chooses a length.
      const room = (picked[i + 1]?.t ?? Infinity) - Math.max(90, beat * 0.16);
      const length = note ? Math.min(note.end, room, t + beat * 4) - t : 0;
      const quarter = beat / 4;
      const held = Math.floor(length / quarter + 0.25) * quarter;
      return { t, end: held >= quarter ? Math.round(t + Math.min(held, room - t)) : t, pitch };
    });
    return { version: level.version, minGap: level.minGap, hits };
  }).filter((level) => level.hits.length > 0);

  return { bpm: Math.round((60000 / beat) * 1000) / 1000, offset: Math.round(first + downbeat * beat), levels };
}
