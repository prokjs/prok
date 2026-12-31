// osu! beatmap -> Prok chart. Only hit times and hold lengths are taken from the map;
// phases, guard buttons and the trace line are generated here.

import { HOLD_MIN, SIDES, isHold, isLinePhase } from './chart.ts';
import type { Chart, Note, Phase, PhaseType, Side, TraceKey } from './chart.ts';
import type { OsuMap, OsuTiming } from './osu.ts';
import type { Section, SectionKind } from './structure.ts';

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
  /** Chance that a long curve between notes snakes out and back. */
  curve: number;
  /** Onsets closer than this many beats fuse into one long hold (0 = never). */
  fuse: number;
  speed: number;
  missDamage: number;
}

export const STYLES: readonly Style[] = [
  { name: 'Classic', attackBars: 4, guardBars: 2, minGap: 150, guardGap: 170, sweep: 110, taps: 4, step: 30, maxTurn: 90, turnRate: 160, turnChance: 0.8, curve: 0.55, fuse: 0, speed: 185, missDamage: 0.045 },
  { name: 'Duel', attackBars: 2, guardBars: 2, minGap: 130, guardGap: 150, sweep: 140, taps: 3, step: 30, maxTurn: 120, turnRate: 200, turnChance: 0.85, curve: 0.5, fuse: 0, speed: 205, missDamage: 0.05 },
  { name: 'Virtuoso', attackBars: 6, guardBars: 2, minGap: 150, guardGap: 180, sweep: 100, taps: 3, step: 30, maxTurn: 90, turnRate: 140, turnChance: 0.85, curve: 0.9, fuse: 0.55, speed: 190, missDamage: 0.04 },
  { name: 'Overdrive', attackBars: 4, guardBars: 2, minGap: 90, guardGap: 110, sweep: 180, taps: 6, step: 30, maxTurn: 150, turnRate: 300, turnChance: 0.9, curve: 0.7, fuse: 0, speed: 260, missDamage: 0.06 },
];

/** Bump whenever the same song and seed would chart differently: beat detection or translation. */
export const CHART_VERSION = 2;
/** Spaces the four variations' seeds apart. */
const SEED_STEP = 0x9e3779b1;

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
export function barLines(timing: readonly OsuTiming[], from: number, to: number): Bar[] {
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

/** The bars the song is played over: `lo` up to `hi`. */
function playedBars(bars: readonly Bar[], first: number, last: number): { lo: number; hi: number; n: number } {
  let lo = 0;
  while (lo + 1 < bars.length && bars[lo + 1]!.t <= first) lo++;
  let hi = lo;
  while (hi + 1 < bars.length && bars[hi]!.t <= last) hi++;
  return { lo, hi, n: Math.max(1, hi - lo) };
}

/** Lays stretches of bars end to end as phases, joining neighbours of one kind. */
function layPhases(bars: readonly Bar[], lo: number, hi: number, last: number, pieces: readonly [PhaseType, number][]): Phase[] {
  const at = (bar: number): number => bars[Math.min(bar, bars.length - 1)]!.t;
  const phases: Phase[] = [];
  let bar = lo;
  for (const [type, count] of pieces) {
    if (count <= 0) continue;
    const start = at(bar);
    bar += count;
    const end = bar >= hi ? Math.max(at(hi), last + 1) : at(bar);
    const previous = phases.at(-1);
    if (previous?.type === type) previous.end = end;
    else phases.push({ type, start, end });
  }
  const start = phases[0]!.start;
  if (start > 0) phases.unshift({ type: 'intro', start: 0, end: start });
  return phases;
}

/** Splits the song into Charge → Attack/Guard turns → Harmony → End on bar lines. */
export function planPhases(bars: readonly Bar[], first: number, last: number, style: Style): Phase[] {
  const { lo, hi, n } = playedBars(bars, first, last);

  let charge = 0;
  let harmony = 0;
  let end = 0;
  if (n >= 5) {
    charge = Math.max(1, Math.round(n * 0.18));
    harmony = Math.max(1, Math.round(n * 0.12));
    end = Math.max(1, Math.round(n * 0.1));
  }
  const pieces: [PhaseType, number][] = [['charge', charge]];
  let battle = n - charge - harmony - end;
  for (let guard = false; battle > 0; guard = !guard) {
    const size = guard ? style.guardBars : style.attackBars;
    // Never leave a one-bar stub at the end of the battle.
    const take = battle - size <= 1 ? battle : size;
    pieces.push([guard ? 'guard' : 'attack', take]);
    battle -= take;
  }
  pieces.push(['harmony', harmony], ['end', end]);
  return layPhases(bars, lo, hi, last, pieces);
}

/** The most bars one side keeps the turn for. */
const LONGEST_TURN = 16;

/** Whether the part that a phase would be played from is heard between two times. */
type Heard = (guard: boolean, from: number, to: number) => boolean;

/**
 * Turns change where the song does. It opens on Charge, you attack on the chorus and
 * guard into it, verses trade turns, and a late bridge or the closing bars are
 * Harmony before the End.
 */
function sectionPhases(
  bars: readonly Bar[],
  sections: readonly Section[],
  first: number,
  last: number,
  style: Style,
  heard: Heard,
): Phase[] {
  const { lo, hi, n } = playedBars(bars, first, last);
  // Section starts, moved to the nearest bar line that is played.
  const cuts = new Map<number, SectionKind>([[lo, 'intro']]);
  for (const section of sections) {
    let bar = lo;
    while (bar + 1 < hi && Math.abs(bars[bar + 1]!.t - section.t) <= Math.abs(bars[bar]!.t - section.t)) bar++;
    cuts.set(bar, section.kind);
  }
  const starts = [...cuts.keys()].sort((a, b) => a - b);
  if (n < 8 || starts.length < 3) return planPhases(bars, first, last, style);
  const parts = starts.map((from, i) => ({ from, to: starts[i + 1] ?? hi, kind: cuts.get(from)! }));

  // Charge is the opening section or sections, but never much of the song.
  let chargeTo = lo;
  for (const part of parts) {
    if (chargeTo - lo >= Math.max(2, Math.min(4, Math.round(n * 0.12)))) break;
    chargeTo = part.to;
  }
  if (chargeTo - lo > n * 0.3) chargeTo = lo + Math.max(2, Math.round(n * 0.18));
  const endFrom = Math.max(parts.at(-1)!.from, hi - Math.min(8, Math.max(1, Math.round(n * 0.15))));
  const bridge = parts.findLast((part) => part.kind === 'bridge' && part.from >= lo + n * 0.5 && part.to <= endFrom);
  const before = parts.findLast((part) => part.from < endFrom)!;
  const harmony: [number, number] =
    n < 16 ? [endFrom, endFrom] : bridge ? [bridge.from, bridge.to] : [Math.max(chargeTo, before.from, endFrom - 8), endFrom];

  const battle: { from: number; to: number; guard: boolean }[] = [];
  const fight = (from: number, to: number, kind: SectionKind): void => {
    if (kind !== 'verse') {
      battle.push({ from, to, guard: kind === 'prechorus' || kind === 'bridge' });
      return;
    }
    // The rival leads each exchange of a verse.
    for (let bar = from, guard = true; bar < to; guard = !guard) {
      const size = guard ? Math.max(4, style.guardBars * 2) : style.attackBars;
      const take = to - bar - size <= 1 ? to - bar : size;
      battle.push({ from: bar, to: bar + take, guard });
      bar += take;
    }
  };
  for (const part of parts) {
    const from = Math.max(part.from, chargeTo);
    const to = Math.min(part.to, endFrom);
    // Harmony takes its bars out of whatever section they are in.
    if (from < Math.min(to, harmony[0])) fight(from, Math.min(to, harmony[0]), part.kind);
    if (Math.max(from, harmony[1]) < to) fight(Math.max(from, harmony[1]), to, part.kind);
  }

  // No turn runs on for long: neighbours of one kind are joined, then traded in halves.
  for (let i = battle.length - 1; i > 0; i--) {
    const [a, b] = [battle[i - 1]!, battle[i]!];
    if (a.guard === b.guard && a.to === b.from) battle.splice(i - 1, 2, { from: a.from, to: b.to, guard: a.guard });
  }
  for (let i = 0; i < battle.length; i++) {
    const piece = battle[i]!;
    if (piece.to - piece.from <= LONGEST_TURN) continue;
    const middle = piece.from + LONGEST_TURN / 2;
    battle.splice(i, 1, { from: piece.from, to: middle, guard: piece.guard }, { from: middle, to: piece.to, guard: !piece.guard });
  }

  // A turn with nothing to play becomes the other kind, and there is always some of both.
  for (const piece of battle) {
    const at = (bar: number): number => bars[Math.min(bar, bars.length - 1)]!.t;
    if (!heard(piece.guard, at(piece.from), at(piece.to)) && heard(!piece.guard, at(piece.from), at(piece.to))) piece.guard = !piece.guard;
  }
  for (const guard of [true, false]) {
    const piece = battle.find((p) => p.to - p.from >= 2);
    if (!piece || battle.some((p) => p.guard === guard)) continue;
    const middle = piece.from + Math.floor((piece.to - piece.from) / 2);
    battle.splice(battle.indexOf(piece), 1, { from: piece.from, to: middle, guard }, { from: middle, to: piece.to, guard: !guard });
  }

  const pieces: [PhaseType, number][] = [['charge', chargeTo - lo]];
  const turns = [...battle.map((p) => ({ ...p, type: (p.guard ? 'guard' : 'attack') as PhaseType })), { from: harmony[0], to: harmony[1], type: 'harmony' as PhaseType }];
  for (const turn of turns.sort((a, b) => a.from - b.from)) pieces.push([turn.type, turn.to - turn.from]);
  pieces.push(['end', hi - endFrom]);
  return layPhases(bars, lo, hi, last, pieces);
}

/**
 * Detected songs hear the lead and the drums apart: line turns play the lead and
 * guard turns the drums, as the original gives them the guitar and the rival.
 */
function splitParts(map: OsuMap, phases: readonly Phase[]): OsuMap['hits'] {
  if (!map.guard) return map.hits;
  return phases.flatMap((phase) => {
    const within = (hits: OsuMap['hits']): OsuMap['hits'] => hits.filter((h) => h.t >= phase.start && h.t < phase.end);
    const own = within(isLinePhase(phase.type) ? map.hits : map.guard!);
    return own.length ? own : within(isLinePhase(phase.type) ? map.guard! : map.hits);
  });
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
    }
    prevLine = line;

    if (line) {
      notes.push({ t: hit.t, end: hit.end });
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
  // Detected rhythms are deliberate, so their runs are broken up less often.
  const out = breakStreams(notes, phases, detected ? style.taps + 2 : style.taps, rand);
  shapePhrases(out, phases, bars, rand);
  return chainPhrases(out, phases, bars, rand);
}

/** Bars of a chain closer together than this could not be told apart. */
const SHORTEST_LINK = 75;

/**
 * The original strings bars into chains played with one press, mostly two long:
 * about half its presses on Normal, far fewer on busy Hard charts.
 */
function chainPhrases(notes: readonly Note[], phases: readonly Phase[], bars: readonly Bar[], rand: Rng): Note[] {
  const beatOf = bars[0]!.beat;
  const gaps = notes.flatMap((n, i) => (i && n.button === undefined ? [n.t - notes[i - 1]!.t] : []));
  const busy = gaps.filter((gap) => gap < beatOf * 0.75).length > gaps.length / 2;
  const share = busy ? 0.25 : 0.65;

  const out: Note[] = [];
  let p = 0;
  let b = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!;
    while (p + 1 < phases.length && note.t >= phases[p]!.end) p++;
    while (b + 1 < bars.length && bars[b + 1]!.t <= note.t) b++;
    if (note.button !== undefined || rand() >= share) {
      out.push(note);
      continue;
    }
    const beat = bars[b]!.beat;
    const r = rand();
    const size = r < 0.72 ? 2 : r < 0.86 ? 3 : r < 0.92 ? 4 : 5 + Math.floor(rand() * 4);
    let last = i;
    while (last - i + 1 < size) {
      const next = notes[last + 1];
      const gap = next ? next.t - notes[last]!.t : 0;
      if (!next || next.button !== undefined || next.t >= phases[p]!.end) break;
      if (gap < SHORTEST_LINK || gap > beat * 2 || next.t - note.t > beat * 8) break;
      last++;
    }
    // The chain is one long note, so its final bar must leave time to let go.
    let end = note.t;
    for (; last > i; last--) {
      const tail = notes[last]!;
      const after = notes[last + 1];
      end = after ? Math.min(tail.end, after.t - Math.max(RELEASE_GAP, Math.round(beat * 0.16))) : tail.end;
      if (end - tail.t >= SHORTEST_BAR && end - note.t >= HOLD_MIN) break;
    }
    if (last === i) {
      out.push(note);
      continue;
    }
    out.push({ t: note.t, end, joints: notes.slice(i + 1, last + 1).map((n) => n.t) });
    i = last;
  }
  return out;
}

/** Shorter than this a bar cannot be told apart from its ring. */
const SHORTEST_BAR = 40;

/**
 * Gives every strum a length, the way the original charts do: hardly anything there
 * is a bare tap. Notes are short stabs, medium ones, or phrases that run almost up
 * to the next note, and neighbours tend to differ. Lengths that come from the music
 * (sliders, held melody notes) are kept.
 */
function shapePhrases(notes: readonly Note[], phases: readonly Phase[], bars: readonly Bar[], rand: Rng): void {
  let p = 0;
  let b = 0;
  let previous = 0;
  for (const [i, note] of notes.entries()) {
    if (note.button !== undefined) continue;
    while (p + 1 < phases.length && note.t >= phases[p]!.end) p++;
    while (b + 1 < bars.length && bars[b + 1]!.t <= note.t) b++;
    const beat = bars[b]!.beat;
    const next = notes[i + 1];
    // A short bar needs no release, so only a visible break has to follow it; a hold
    // needs time to let go.
    let limit = next ? next.t - Math.min(Math.max(40, beat * 0.12), (next.t - note.t) / 2) : phases[p]!.end;
    if (next && limit - note.t >= HOLD_MIN) limit = next.t - Math.max(RELEASE_GAP, beat * 0.16);
    // Before guarding, stop early enough to change hands.
    if (next?.button !== undefined) limit = Math.min(next.t - SWITCH_GAP, phases[p]!.end);
    const room = Math.min(limit - note.t, beat * 4);

    if (note.end > note.t) note.end = Math.max(note.t, Math.min(note.end, note.t + room));
    else if (room >= SHORTEST_BAR) {
      let length = room;
      if (room > beat * 0.6) {
        const pick = (): number => {
          const r = rand();
          // A stab, a short note, a beat, or all the way to the next note.
          return Math.min(room, r < 0.1 ? beat * 0.25 : r < 0.3 ? beat * 0.5 : r < 0.55 ? beat : room);
        };
        length = pick();
        if (Math.abs(length - previous) < beat * 0.15) length = pick();
      } else if (room > beat * 0.25 && rand() < 0.25) {
        // Now and then a clipped stab, so evenly spaced runs do not look identical.
        length = beat * 0.15;
      }
      note.end = note.t + Math.round(length);
    }
    previous = note.end - note.t;
  }
}

/**
 * A long run of stabs is just mashing, so part of it becomes holds that ride the
 * bending line: `taps` stabs, a hold, and so on.
 */
function breakStreams(notes: readonly Note[], phases: readonly Phase[], taps: number, rand: Rng): Note[] {
  const out: Note[] = [];
  let p = 0;
  let tapped = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]!;
    while (p + 1 < phases.length && note.t >= phases[p]!.end) p++;
    const phase = phases[p]!;
    const streams = (a: Note, b: Note | undefined): boolean =>
      b !== undefined && b.button === undefined && !isHold(b) && b.t < phase.end && b.t - a.t <= STREAM_GAP;
    if (note.button !== undefined || isHold(note)) {
      tapped = 0;
      out.push(note);
      continue;
    }
    let last = i;
    if (tapped >= taps) {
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
 * Builds the trace line: it holds still around each press and curves from one note to
 * the next, through the long note being held, never faster than the style allows.
 * Where the melody's `pitches` are known (by note time), the line turns with the
 * tune: one way as it rises, the other as it falls.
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
  /** A chain turns a corner where each bar joins the next. */
  const corners = (note: Note, joints: readonly number[]): void => {
    // Leave room under the style's limit for key times rounding to whole ms.
    const rate = style.turnRate * 0.9;
    let direction = rand() < 0.5 ? -1 : 1;
    for (const [i, at] of joints.entries()) {
      const before = i ? joints[i - 1]! : note.t;
      const span = Math.min(at - before, (joints[i + 1] ?? note.end) - at, 400);
      const size = Math.min(rand() < 0.75 ? 30 : 60, style.maxTurn, (rate * span) / 1000);
      const from = pitches?.get(before);
      const to = pitches?.get(at);
      if (from && to && from !== to) direction = Math.sign(to - from);
      else if (rand() < 0.4) direction = -direction;
      const half = (size / rate) * 500;
      key(at - half, angle);
      angle += direction * size;
      key(at + half, angle);
      freeFrom = at + Math.max(60, half);
    }
  };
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
      while (
        !note.joints &&
        last + 1 < notes.length &&
        !notes[last + 1]!.joints &&
        notes[last + 1]!.t < phase.end &&
        notes[last + 1]!.t - notes[last]!.t <= STREAM_GAP
      )
        last++;
      // Curve in from the previous press, sweeping through whatever was being held.
      const room = settle - freeFrom;
      if (room > 100) {
        key(freeFrom, angle);
        const snake = room >= 800 && rand() < style.curve;
        const span = snake ? room / 2 : room;
        if (snake) {
          // Room for an S: out one way first, then on to the target.
          angle += turn(span);
          key(freeFrom + span, angle);
        }
        angle += follow(note, span) ?? (rand() < style.turnChance ? turn(span) : 0);
        key(settle, angle);
      } else follow(note, 0);
      freeFrom = note.t + 60;
      if (note.joints) {
        corners(note, note.joints);
        continue;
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
        freeFrom = note.t + 60;
        continue;
      }
      // With no next note to curve towards, a long final note still has to move.
      const after = notes[n + 1];
      const length = note.end - note.t;
      if (length >= 500 && (!after || after.t >= phase.end)) {
        const parts = Math.max(1, Math.round(length / 600));
        const each = (length - 60) / parts;
        key(freeFrom, angle);
        for (let part = 1; part <= parts; part++) {
          angle += turn(each);
          key(freeFrom + each * part, angle);
        }
        freeFrom = note.end;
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
  const all = map.guard ? [...map.hits, ...map.guard] : map.hits;
  const first = all.reduce((m, h) => Math.min(m, h.t), Infinity);
  const last = all.reduce((m, h) => Math.max(m, h.end), 0);
  const bars = barLines(map.timing, first, last);
  const heard: Heard = (guard, from, to) => (guard ? (map.guard ?? map.hits) : map.hits).some((h) => h.t >= from && h.t < to);
  const plan = map.sections ? sectionPhases(bars, map.sections, first, last, style, heard) : planPhases(bars, first, last, style);
  const phases = side === 'A' ? plan : opposite(plan);
  const notes = placeNotes({ ...map, hits: splitParts(map, phases) }, phases, bars, style, rand);
  const pitches = new Map(map.hits.flatMap((h) => (h.pitch ? [[h.t, h.pitch] as const] : [])));
  const trace = buildTrace(phases, notes, style, rand, pitches);
  return { name: style.name, side, origin: 'osu', generator: CHART_VERSION, seed, speed: style.speed, missDamage: style.missDamage, phases, notes, trace };
}

/** The four variations produced by one translation, each with both sides of the duel. */
export function translate(map: OsuMap, seed: number): Chart[] {
  return STYLES.flatMap((style, i) => SIDES.map((side) => translateStyle(map, style, (seed + i * SEED_STEP) >>> 0, side)));
}

/**
 * What a player types to get these exact charts again from the same song. Hand-made
 * charts have none, and neither do ones made by another version.
 */
export function seedCode(chart: Chart): string | undefined {
  const i = STYLES.findIndex((style) => style.name === chart.name);
  if (chart.origin !== 'osu' || chart.generator !== CHART_VERSION || i < 0) return undefined;
  return `P${CHART_VERSION}-${(chart.seed - i * SEED_STEP) >>> 0}`;
}

/** The translation seed in a code from `seedCode`. */
export function parseSeedCode(code: string): number {
  const match = /^\s*P(\d+)-(\d{1,10})\s*$/i.exec(code);
  const seed = Number(match?.[2]);
  if (!match || seed > 0xffffffff) throw new Error('That is not a seed. One looks like P1-123456.');
  if (Number(match[1]) !== CHART_VERSION) throw new Error('That seed is from a different version of Prok');
  return seed;
}
