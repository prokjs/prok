// osu! beatmap -> Prok chart. Only hit times and hold lengths are taken from the map;
// phases, guard buttons and the trace line are generated here.

import { HOLD_MIN, SIDES, isLinePhase } from './chart.ts';
import type { Chart, Note, Phase, PhaseType, Side, TraceKey } from './chart.ts';
import type { OsuMap, OsuTiming } from './osu.ts';

export interface Style {
  name: string;
  attackBars: number;
  guardBars: number;
  /** Minimum onset spacing on the trace line. */
  minGap: number;
  /** Minimum spacing between guard marks. */
  guardGap: number;
  /** How fast the line weaves through a stream, degrees per second. */
  sweep: number;
  /** In a stream, this many taps are followed by a few fused into one bending hold. */
  taps: number;
  /** Trace line turn increment in degrees (the original game steps in 30). */
  step: number;
  maxTurn: number;
  /** Fastest average rotation of the line, degrees per second. */
  turnRate: number;
  /** Chance that a turn happens between two notes. */
  turnChance: number;
  /** Chance that a hold bends while held. */
  curve: number;
  /** Onsets closer than this many beats fuse into one long hold (0 = never). */
  fuse: number;
  speed: number;
  missDamage: number;
}

export const STYLES: readonly Style[] = [
  { name: 'Classic', attackBars: 4, guardBars: 2, minGap: 150, guardGap: 170, sweep: 110, taps: 4, step: 30, maxTurn: 90, turnRate: 160, turnChance: 0.6, curve: 0.45, fuse: 0, speed: 185, missDamage: 0.045 },
  { name: 'Duel', attackBars: 2, guardBars: 2, minGap: 130, guardGap: 150, sweep: 140, taps: 3, step: 30, maxTurn: 120, turnRate: 200, turnChance: 0.7, curve: 0.4, fuse: 0, speed: 205, missDamage: 0.05 },
  { name: 'Virtuoso', attackBars: 6, guardBars: 2, minGap: 150, guardGap: 180, sweep: 100, taps: 3, step: 30, maxTurn: 90, turnRate: 140, turnChance: 0.7, curve: 0.85, fuse: 0.55, speed: 190, missDamage: 0.04 },
  { name: 'Overdrive', attackBars: 4, guardBars: 2, minGap: 90, guardGap: 110, sweep: 180, taps: 6, step: 30, maxTurn: 150, turnRate: 300, turnChance: 0.8, curve: 0.6, fuse: 0, speed: 260, missDamage: 0.06 },
];

/** Notes this close together make a stream. */
const STREAM_GAP = 260;
/** Guard marks closer than this may repeat their direction once. */
const DOUBLE_TAP = 140;
/** The four sides in clockwise order: up, right, down, left. */
const CLOCKWISE = [3, 1, 0, 2];

/** A few guard directions that keep the hand moving. */
function guardPattern(rand: Rng, previous: number): number[] {
  const kind = Math.floor(rand() * 5);
  const length = 4 + Math.floor(rand() * 5);
  // Start somewhere other than where the last pattern ended.
  const from = (CLOCKWISE.indexOf(previous) + 1 + Math.floor(rand() * 3)) % 4;
  const turn = rand() < 0.5 ? 1 : 3;
  const out: number[] = [];
  let side = from;
  for (let i = 0; i < length; i++) {
    out.push(CLOCKWISE[side]!);
    if (kind === 0) side = (side + turn) % 4; // spin
    else if (kind === 1) side = (side + 2) % 4; // bounce between opposite sides
    else if (kind === 2) side = i % 2 === 0 ? (from + turn) % 4 : from; // flick around a corner
    else if (kind === 3) side = i % 2 === 1 ? (side + 1 + Math.floor(rand() * 3)) % 4 : side; // pairs
    else side = (side + 1 + Math.floor(rand() * 3)) % 4; // scatter
  }
  return out;
}

/** Quiet time enforced when control switches between the trace line and guarding. */
const SWITCH_GAP = 280;
/** Time between the end of one hold and the next press. */
const RELEASE_GAP = 90;
/** How long before its phase the trace line starts to exist. */
const LEAD = 1500;

export type Rng = () => number;

/** mulberry32 */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Bar {
  t: number;
  beat: number;
}

/** Bar lines from the bar before `from` to the first one past `to`. */
function barLines(timing: readonly OsuTiming[], from: number, to: number): Bar[] {
  const bars: Bar[] = [];
  const first = timing[0]!;
  const firstLen = first.beatLength * first.meter;
  let t = first.t - Math.ceil((first.t - from) / firstLen) * firstLen;
  let i = 0;
  while (bars.length === 0 || bars.at(-1)!.t <= to) {
    while (i + 1 < timing.length && timing[i + 1]!.t <= t + 1) i++;
    const p = timing[i]!;
    const beat = Math.max(100, p.beatLength);
    bars.push({ t: Math.round(t), beat });
    const next = t + beat * p.meter;
    const change = timing[i + 1];
    // A new tempo point restarts the bar.
    t = change && change.t < next - 1 && change.t > t + 1 ? change.t : next;
  }
  return bars;
}

/** Splits the song into Charge → Attack/Guard turns → Harmony → End on bar lines. */
export function planPhases(bars: readonly Bar[], first: number, last: number, style: Style): Phase[] {
  let lo = 0;
  while (lo + 1 < bars.length && bars[lo + 1]!.t <= first) lo++;
  let hi = lo;
  while (hi + 1 < bars.length && bars[hi]!.t <= last) hi++;
  const n = Math.max(1, hi - lo);

  let charge = 0;
  let harmony = 0;
  let end = 0;
  if (n >= 5) {
    charge = Math.max(1, Math.round(n * 0.18));
    harmony = Math.max(1, Math.round(n * 0.12));
    end = Math.max(1, Math.round(n * 0.1));
  }
  const phases: Phase[] = [];
  const at = (bar: number): number => bars[Math.min(bar, bars.length - 1)]!.t;
  let bar = lo;
  const push = (type: PhaseType, count: number): void => {
    if (count <= 0) return;
    const start = at(bar);
    bar += count;
    phases.push({ type, start, end: bar >= hi ? Math.max(at(hi), last + 1) : at(bar) });
  };

  push('charge', charge);
  let battle = n - charge - harmony - end;
  for (let guard = false; battle > 0; guard = !guard) {
    const size = guard ? style.guardBars : style.attackBars;
    // Never leave a one-bar stub at the end of the battle.
    const take = battle - size <= 1 ? battle : size;
    push(guard ? 'guard' : 'attack', take);
    battle -= take;
  }
  push('harmony', harmony);
  push('end', end);

  const start = phases[0]!.start;
  if (start > 0) phases.unshift({ type: 'intro', start: 0, end: start });
  return phases;
}

/** Hit list -> playable notes: chords merged, spacing enforced, holds trimmed. */
function placeNotes(map: OsuMap, phases: readonly Phase[], bars: readonly Bar[], style: Style, rand: Rng): Note[] {
  // Detected songs already have chosen spacing and long notes: thin and fuse them far less.
  const detected = map.minGap !== undefined;
  const lineGap = detected ? Math.min(style.minGap, map.minGap!) : style.minGap;
  const guardGap = detected ? Math.min(style.guardGap, Math.max(100, map.minGap! * 1.4)) : style.guardGap;
  const notes: Note[] = [];
  let p = 0;
  let b = 0;
  let prevLine = true;
  let button = Math.floor(rand() * 4);
  let repeats = 1;
  let pattern: number[] = [];

  for (const hit of map.hits) {
    while (p + 1 < phases.length && hit.t >= phases[p]!.end) p++;
    while (b + 1 < bars.length && bars[b + 1]!.t <= hit.t) b++;
    const type = phases[p]!.type;
    const line = isLinePhase(type);
    const beat = bars[b]!.beat;
    const sustained = type === 'harmony' || type === 'end';
    const prev = notes.at(-1);
    const isFirstOfSide = prev !== undefined && line !== prevLine;
    const fuse = !line ? 0 : detected ? style.fuse * 0.5 : sustained ? 1.05 : style.fuse;

    if (prev && !isFirstOfSide && fuse > 0 && hit.t - prev.end <= beat * fuse && hit.end - prev.t <= beat * 8) {
      prev.end = Math.max(prev.end, hit.end);
      continue;
    }
    if (prev) {
      const gap = isFirstOfSide ? SWITCH_GAP : line ? lineGap : guardGap;
      if (hit.t - (isFirstOfSide ? prev.end : prev.t) < gap) continue;
      // Trim the previous hold so there is time to let go.
      if (prev.end > hit.t - RELEASE_GAP) prev.end = Math.max(prev.t, hit.t - RELEASE_GAP);
      if (prev.end - prev.t < HOLD_MIN) prev.end = prev.t;
    }
    prevLine = line;

    if (line) {
      notes.push({ t: hit.t, end: hit.end - hit.t >= HOLD_MIN ? hit.end : hit.t });
    } else {
      if (prev && hit.t - prev.t < DOUBLE_TAP && repeats < 2) repeats++;
      else {
        if (pattern.length === 0) pattern = guardPattern(rand, button);
        const next = pattern.shift()!;
        repeats = next === button ? repeats + 1 : 1;
        button = next;
      }
      notes.push({ t: hit.t, end: hit.t, button });
    }
  }
  return detected ? notes : breakStreams(notes, phases, style, rand);
}

/**
 * A long run of taps is just mashing, so part of it becomes short holds that ride
 * the bending line: a few taps, a hold, a few taps.
 */
function breakStreams(notes: readonly Note[], phases: readonly Phase[], style: Style, rand: Rng): Note[] {
  const out: Note[] = [];
  let p = 0;
  let tapped = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!;
    while (p + 1 < phases.length && note.t >= phases[p]!.end) p++;
    const phase = phases[p]!;
    const streams = (a: Note, b: Note | undefined): boolean =>
      b !== undefined && b.button === undefined && b.end === b.t && b.t < phase.end && b.t - a.t <= STREAM_GAP;
    if (note.button !== undefined || note.end > note.t) {
      tapped = 0;
      out.push(note);
      continue;
    }
    let last = i;
    if (tapped >= style.taps) {
      const size = 3 + Math.floor(rand() * 2);
      while (last - i + 1 < size && streams(notes[last]!, notes[last + 1])) last++;
    }
    const end = notes[last]!.t;
    if (end - note.t >= HOLD_MIN) {
      out.push({ t: note.t, end });
      i = last;
      tapped = 0;
    } else {
      out.push(note);
      tapped = streams(note, notes[i + 1]) ? tapped + 1 : 0;
    }
  }
  return out;
}

const START_ANGLES = [180, 0, 180, 0, -90, 135, 45, -135, -45];

/**
 * Builds the trace line: it holds still around each press, rotates in the gaps between
 * notes and may bend during a hold, never faster than the style allows. Where the
 * melody's `pitches` are known (by note time), the line turns with the tune: one way
 * as it rises, the other as it falls.
 */
export function buildTrace(
  phases: readonly Phase[],
  notes: readonly Note[],
  style: Style,
  rand: Rng,
  pitches?: ReadonlyMap<number, number>,
): TraceKey[] {
  const keys: TraceKey[] = [];
  let angle = START_ANGLES[Math.floor(rand() * START_ANGLES.length)]!;
  const key = (t: number, a: number): void => {
    const last = keys.at(-1);
    if (!last || t > last[0] + 1) keys.push([Math.round(t), a]);
  };
  const turn = (ms: number): number => {
    const limit = Math.floor(Math.min(style.maxTurn, (style.turnRate * ms) / 1000) / style.step);
    if (limit < 1) return 0;
    // Small turns are far more common than big ones.
    const steps = 1 + Math.floor(rand() ** 2 * limit);
    return (rand() < 0.5 ? -1 : 1) * steps * style.step;
  };
  let heard: number | undefined;
  /** The turn the tune asks for on reaching this note; undefined when there is no tune. */
  const follow = (note: Note, ms: number): number | undefined => {
    const pitch = pitches?.get(note.t);
    if (!pitch) return undefined;
    const rise = heard === undefined ? 0 : pitch - heard;
    heard = pitch;
    const limit = Math.floor(Math.min(style.maxTurn, (style.turnRate * ms) / 1000) / style.step);
    if (rise === 0 || limit < 1) return 0;
    return Math.sign(rise) * Math.min(limit, 3, 1 + Math.floor(Math.abs(rise) / 4)) * style.step;
  };

  let n = 0;
  let wasLine = false;
  /** Earliest time the next rotation may begin. */
  let freeFrom = 0;
  for (const [index, phase] of phases.entries()) {
    const line = isLinePhase(phase.type);
    while (n < notes.length && notes[n]!.t < phase.start) n++;
    if (!line) {
      wasLine = false;
      continue;
    }
    if (!wasLine) {
      // Returning from guard: the line may reappear from anywhere.
      if (keys.length) angle += turn(10_000) * 2;
      const last = keys.at(-1)?.[0] ?? -Infinity;
      key(Math.max(phase.start - LEAD, last + 2), angle);
      freeFrom = phase.start;
    }
    wasLine = true;
    for (; n < notes.length && notes[n]!.t < phase.end; n++) {
      let note = notes[n]!;
      const settle = note.t - 60;
      let last = n;
      while (last + 1 < notes.length && notes[last + 1]!.t < phase.end && notes[last + 1]!.t - notes[last]!.end <= STREAM_GAP) last++;
      const delta = follow(note, settle - freeFrom) ?? (rand() < style.turnChance ? turn(settle - freeFrom) : 0);
      if (delta) {
        const span = Math.max((Math.abs(delta) / style.turnRate) * 1000, Math.min(500, settle - freeFrom));
        key(settle - span, angle);
        angle += delta;
        key(settle, angle);
      }
      if (last - n >= 3) {
        // No room to turn between these notes, so the line weaves straight through them.
        let direction = rand() < 0.5 ? -1 : 1;
        key(note.t, angle);
        while (n < last) {
          const next = Math.min(last, n + 2 + Math.floor(rand() * 3));
          const to = notes[next]!;
          const from = pitches?.get(note.t);
          const reached = pitches?.get(to.t);
          if (from && reached && from !== reached) direction = Math.sign(reached - from);
          angle += direction * Math.min(90, (style.sweep * (to.t - note.t)) / 1000);
          key(to.t, angle);
          if (rand() < 0.6) direction = -direction;
          n = next;
          note = to;
        }
        freeFrom = note.end + 60;
        continue;
      }
      freeFrom = note.end + 60;
      const length = note.end - note.t;
      // Long holds always move; shorter ones sometimes do.
      if (length >= 400 && (length >= 1000 || rand() < style.curve)) {
        const parts = Math.max(1, Math.floor(length / 800));
        const each = (length - 90) / parts;
        key(note.t + 90, angle);
        for (let part = 1; part <= parts; part++) {
          angle += turn(each - 60);
          key(note.t + 90 + each * part, angle);
        }
      }
    }
    // Pin the angle only where the line is about to disappear; between two line
    // phases it simply carries on.
    const next = phases[index + 1];
    if (!next || !isLinePhase(next.type)) key(phase.end, angle);
  }
  return keys;
}

/** The other duellist's timeline: attacking and guarding trade places, the rest is shared. */
const opposite = (phases: readonly Phase[]): Phase[] =>
  phases.map((p) => (p.type === 'attack' ? { ...p, type: 'guard' } : p.type === 'guard' ? { ...p, type: 'attack' } : p));

export function translateStyle(map: OsuMap, style: Style, seed: number, side: Side = 'A'): Chart {
  const rand = rng(seed);
  const first = map.hits[0]!.t;
  const last = map.hits.reduce((m, h) => Math.max(m, h.end), 0);
  const bars = barLines(map.timing, first, last);
  const plan = planPhases(bars, first, last, style);
  const phases = side === 'A' ? plan : opposite(plan);
  const notes = placeNotes(map, phases, bars, style, rand);
  const pitches = new Map(map.hits.flatMap((h) => (h.pitch ? [[h.t, h.pitch] as const] : [])));
  const trace = buildTrace(phases, notes, style, rand, pitches);
  return { name: style.name, side, origin: 'osu', seed, speed: style.speed, missDamage: style.missDamage, phases, notes, trace };
}

/** The four variations produced by one translation, each with both sides of the duel. */
export function translate(map: OsuMap, seed: number): Chart[] {
  return STYLES.flatMap((style, i) => SIDES.map((side) => translateStyle(map, style, (seed + i * 0x9e3779b1) >>> 0, side)));
}
