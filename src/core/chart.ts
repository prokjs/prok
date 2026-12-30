// Shared chart model. All times are milliseconds of audio time.

export const PHASE_TYPES = ['intro', 'charge', 'attack', 'guard', 'harmony', 'end'] as const;
export type PhaseType = (typeof PHASE_TYPES)[number];

export interface Phase {
  type: PhaseType;
  start: number;
  end: number;
}

export interface Note {
  t: number;
  /** Release time; equal to `t` for a tap. */
  end: number;
  /** Chains only: when each further bar of the same press begins, between `t` and `end`. */
  joints?: number[];
  /** Guard notes only: the side the mark comes from. 0 down, 1 right, 2 left, 3 up. */
  button?: number;
}

/** `[time, angle]`; angle in screen degrees (0 = right, 90 = down) the trace line comes from. Unwrapped. */
export type TraceKey = [number, number];

/** The two parts of one duel: where side A attacks, side B guards, and the reverse. */
export const SIDES = ['A', 'B'] as const;
export type Side = (typeof SIDES)[number];

export interface Chart {
  name: string;
  /** The beatmap difficulty it was translated from; absent on charts made from scratch. */
  difficulty?: string;
  /** Which part of a translated duel this is; hand-made charts have none. */
  side?: Side;
  origin: 'osu' | 'editor';
  /** Which version of the translator made it; its seed only means something to that one. */
  generator?: number;
  seed: number;
  /** Trace line / guard mark travel speed in logical (480x272) pixels per second. */
  speed: number;
  /** Life lost per missed attack or guard note, 0..1. */
  missDamage: number;
  phases: Phase[];
  notes: Note[];
  trace: TraceKey[];
}

export interface Song {
  format: 1;
  id: string;
  title: string;
  artist: string;
  creator: string;
  source: string;
  audio: string;
  video?: string;
  /** Audio time at which the video starts. */
  videoOffset: number;
  bg?: string;
  bpm: number;
  /** Time of the first beat. */
  offset: number;
  charts: Chart[];
}

export const BUTTON_DIRS: readonly (readonly [number, number])[] = [
  [0, 1],
  [1, 0],
  [-1, 0],
  [0, -1],
];

/** Notes at least this long must be held; shorter ones are taps. */
export const HOLD_MIN = 180;

export const isHold = (n: Note): boolean => n.end - n.t >= HOLD_MIN;

/** When each bar of a note begins: the press, then any chain joints. */
export const barStarts = (n: Note): number[] => [n.t, ...(n.joints ?? [])];
export const barCount = (n: Note): number => 1 + (n.joints?.length ?? 0);

export function angleDiff(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/** Smoothstep interpolation between keys so the line bends without corners. */
export function angleAt(trace: readonly TraceKey[], t: number): number {
  const n = trace.length;
  if (n === 0) return 180;
  if (t <= trace[0]![0]) return trace[0]![1];
  if (t >= trace[n - 1]![0]) return trace[n - 1]![1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (trace[mid]![0] <= t) lo = mid;
    else hi = mid;
  }
  const [t0, a0] = trace[lo]!;
  const [t1, a1] = trace[hi]!;
  const u = (t - t0) / (t1 - t0);
  return a0 + (a1 - a0) * u * u * (3 - 2 * u);
}

/** Index of the phase containing `t`, or -1. */
export function phaseIndexAt(phases: readonly Phase[], t: number): number {
  let lo = 0;
  let hi = phases.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = phases[mid]!;
    if (t < p.start) hi = mid - 1;
    else if (t >= p.end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export const isLinePhase = (type: PhaseType): boolean => type !== 'intro' && type !== 'guard';

export function chartEnd(chart: Chart): number {
  return Math.max(chart.phases.at(-1)?.end ?? 0, (chart.notes.at(-1)?.end ?? 0) + 1000);
}

function fail(what: string): never {
  throw new Error(`Invalid song file: ${what}`);
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A plain file name inside the song folder: no separators, no traversal. */
export function isSafeName(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\\/:*?"<>|\x00-\x1f]/.test(v) && v !== '.' && v !== '..';
}

/** Validates a song.json received from another player. */
export function validateSong(v: unknown): Song {
  if (!isObj(v) || v.format !== 1) fail('unsupported format');
  for (const k of ['id', 'title', 'artist', 'creator', 'source'] as const) if (typeof v[k] !== 'string') fail(k);
  if (!isSafeName(v.audio)) fail('audio');
  for (const k of ['video', 'bg'] as const) if (v[k] !== undefined && !isSafeName(v[k])) fail(k);
  if (!isNum(v.videoOffset) || !isNum(v.offset) || !isNum(v.bpm) || v.bpm <= 0) fail('timing');
  if (!Array.isArray(v.charts)) fail('charts');
  for (const c of v.charts) {
    if (!isObj(c) || typeof c.name !== 'string' || !isNum(c.speed) || c.speed <= 0 || !isNum(c.missDamage)) fail('chart');
    if (!isNum(c.seed) || (c.origin !== 'osu' && c.origin !== 'editor')) fail('chart');
    if (c.generator !== undefined && !isNum(c.generator)) fail('chart generator');
    if (c.difficulty !== undefined && typeof c.difficulty !== 'string') fail('chart difficulty');
    if (c.side !== undefined && !SIDES.includes(c.side as Side)) fail('chart side');
    if (!Array.isArray(c.phases) || !Array.isArray(c.notes) || !Array.isArray(c.trace)) fail('chart arrays');
    let prev = -Infinity;
    for (const p of c.phases) {
      if (!isObj(p) || !PHASE_TYPES.includes(p.type as PhaseType) || !isNum(p.start) || !isNum(p.end) || p.end <= p.start || p.start < prev)
        fail('phase');
      prev = p.end;
    }
    prev = -Infinity;
    for (const n of c.notes) {
      if (!isObj(n) || !isNum(n.t) || !isNum(n.end) || n.end < n.t || n.t < prev) fail('note');
      if (n.button !== undefined && ![0, 1, 2, 3].includes(n.button as number)) fail('note button');
      if (n.joints !== undefined) {
        if (n.button !== undefined || !Array.isArray(n.joints)) fail('note joints');
        let at = n.t;
        for (const joint of n.joints) {
          if (!isNum(joint) || joint <= at || joint >= n.end) fail('note joints');
          at = joint;
        }
      }
      prev = n.t;
    }
    prev = -Infinity;
    for (const k of c.trace) {
      if (!Array.isArray(k) || !isNum(k[0]) || !isNum(k[1]) || k[0] <= prev) fail('trace');
      prev = k[0];
    }
  }
  return v as unknown as Song;
}
