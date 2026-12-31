// A song's sections, found from what each bar sounds like: where it changes is a
// boundary, and what comes back is a verse or a chorus. The names are estimates.

export type SectionKind = 'intro' | 'verse' | 'prechorus' | 'chorus' | 'bridge' | 'outro';

export interface Section {
  /** When it starts, ms. */
  t: number;
  kind: SectionKind;
}

/** What one bar sounds like. */
export interface Bar {
  t: number;
  /** Energy of the twelve pitch classes, beat after beat. */
  chroma: readonly number[];
  /** Log energy from low to high. */
  bands: readonly number[];
  loud: number;
}

/** Shortest and longest section, bars. */
const SHORTEST = 4;
const LONGEST = 16;

const mean = (values: readonly number[]): number => values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);
const spread = (values: readonly number[]): number => {
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
};

/** How alike every pair of bars sounds, 0..1: half harmony, half tone colour. */
export function barSimilarity(bars: readonly Bar[]): Float32Array {
  const n = bars.length;
  const bandCount = bars[0]?.bands.length ?? 0;
  const scale = Array.from({ length: bandCount }, (_, k) => {
    const column = bars.map((bar) => bar.bands[k]!);
    return { mean: mean(column), spread: spread(column) || 1 };
  });
  const colour = bars.map((bar) => bar.bands.map((v, k) => (v - scale[k]!.mean) / scale[k]!.spread));
  const length = bars.map((bar) => Math.hypot(...bar.chroma) || 1);
  const out = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let dot = 0;
      for (let k = 0; k < bars[i]!.chroma.length; k++) dot += bars[i]!.chroma[k]! * bars[j]!.chroma[k]!;
      let apart = 0;
      for (let k = 0; k < bandCount; k++) apart += (colour[i]![k]! - colour[j]![k]!) ** 2;
      const value = 0.5 * (dot / (length[i]! * length[j]!)) + 0.5 * Math.exp(-apart / (2 * Math.max(1, bandCount)));
      out[i * n + j] = out[j * n + i] = value;
    }
  }
  return out;
}

/** Bars where the music turns into something else. */
function boundaries(bars: readonly Bar[], similar: Float32Array): number[] {
  const n = bars.length;
  const block = (a: number, b: number, c: number, d: number): number => {
    let sum = 0;
    for (let i = a; i < b; i++) for (let j = c; j < d; j++) sum += similar[i * n + j]!;
    return sum / Math.max(1, (b - a) * (d - c));
  };
  const loudSpread = spread(bars.map((bar) => bar.loud)) || 1;
  // Bars on each side are alike among themselves and unlike across the line.
  const novelty = bars.map((_, i) => {
    if (i < 2 || i > n - 2) return 0;
    const from = Math.max(0, i - SHORTEST);
    const to = Math.min(n, i + SHORTEST);
    const contrast = (block(from, i, from, i) + block(i, to, i, to)) / 2 - block(from, i, i, to);
    const jump = Math.abs(mean(bars.slice(i, to).map((b) => b.loud)) - mean(bars.slice(from, i).map((b) => b.loud))) / loudSpread;
    // Songs change on phrase lines more often than not.
    return contrast + 0.08 * jump + (i % 4 === 0 ? 0.03 : 0);
  });

  const cuts = [0, n];
  const room = (i: number): boolean => cuts.every((c) => Math.abs(c - i) >= SHORTEST);
  const floor = mean(novelty) + 0.3 * spread(novelty);
  const ranked = novelty.map((_, i) => i).sort((a, b) => novelty[b]! - novelty[a]! || a - b);
  for (const i of ranked) if (novelty[i]! > floor && room(i)) cuts.push(i);
  // Anything still very long is split at its most likely turn.
  for (;;) {
    cuts.sort((a, b) => a - b);
    const long = cuts.findIndex((c, i) => i + 1 < cuts.length && cuts[i + 1]! - c > LONGEST);
    if (long < 0) return cuts;
    const start = cuts[long]!;
    let best = start + SHORTEST * 2;
    let score = -Infinity;
    for (let i = start + SHORTEST; i <= cuts[long + 1]! - SHORTEST; i++) {
      const value = novelty[i]! + ((i - start) % 8 === 0 ? 0.08 : 0);
      if (value > score) [score, best] = [value, i];
    }
    cuts.push(best);
  }
}

export function findSections(bars: readonly Bar[]): Section[] {
  const n = bars.length;
  if (n === 0) return [];
  const similar = barSimilarity(bars);
  const cuts = boundaries(bars, similar);
  const parts = cuts.slice(0, -1).map((from, i) => {
    const to = cuts[i + 1]!;
    return { from, to, loud: mean(bars.slice(from, to).map((b) => b.loud)), group: -1 };
  });

  // Sections that sound like an earlier one, bar for bar, are the same part again.
  const pairs = [...similar].sort((a, b) => a - b);
  const alike = pairs[Math.floor(pairs.length * 0.75)]!;
  for (const [i, part] of parts.entries()) {
    const match = parts.slice(0, i).find((other) => {
      const length = Math.min(part.to - part.from, other.to - other.from);
      let sum = 0;
      for (let k = 0; k < length; k++) sum += similar[(part.from + k) * n + other.from + k]!;
      return sum / length >= alike;
    });
    part.group = match ? match.group : i;
  }

  // The chorus is the loudest part that comes back; with no repeats, the loudest part.
  const inner = parts.length > 2 ? parts.slice(1, -1) : parts;
  const repeated = inner.filter((part) => inner.filter((other) => other.group === part.group).length > 1);
  const pool = repeated.length ? repeated : inner;
  const loudness = (group: number): number => mean(parts.filter((p) => p.group === group).map((p) => p.loud));
  const chorus = pool.reduce((best, part) => (loudness(part.group) > loudness(best.group) ? part : best), pool[0]!).group;

  const kinds = parts.map((part, i): SectionKind => {
    if (i === 0) return 'intro';
    if (i === parts.length - 1) return 'outro';
    if (part.group === chorus) return 'chorus';
    // A short lift between a verse and the chorus.
    const before = parts[i - 1]!;
    if (parts[i + 1]!.group === chorus && part.to - part.from <= 8 && i > 1 && before.group !== chorus) return 'prechorus';
    // A late part that is as loud as the chorus is a last chorus in new clothes.
    return part.from >= n * 0.55 && part.loud >= loudness(chorus) * 0.97 ? 'chorus' : 'verse';
  });
  // The bridge is the one late part heard nowhere else.
  const bridge = parts.findIndex(
    (part, i) => kinds[i] === 'verse' && part.from >= n * 0.55 && parts.filter((p) => p.group === part.group).length === 1,
  );
  if (bridge >= 0) kinds[bridge] = 'bridge';
  return parts.map((part, i) => ({ t: bars[part.from]!.t, kind: kinds[i]! }));
}
