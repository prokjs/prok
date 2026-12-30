// Judging and the two gauges. Knows nothing about rendering or input devices.
// Gauge values follow the original game's chart files: life starts at 20%, a miss
// costs about 5%, charging can only help, and the end phase cannot hurt you.

import { angleAt, angleDiff, barCount, chartEnd, isHold, isLinePhase, phaseIndexAt } from './chart.ts';
import type { Chart, Note, PhaseType } from './chart.ts';

export type Rating = 'great' | 'good' | 'ok' | 'miss';

/** Half-widths of the timing windows in ms. */
export const WINDOWS = { great: 50, good: 100, ok: 150 } as const;
/** How far the aim may be from the trace line and still catch it, in degrees. */
export const AIM_TOLERANCE = 55;
/** Once on the line, the aim may drift this much further before it comes off. */
export const AIM_STICKY = 15;
/** A held note survives leaving the line for this long. */
const AIM_GRACE = 250;

const WEIGHT: Record<Rating, number> = { great: 1, good: 0.75, ok: 0.45, miss: 0 };
const SCORE: Record<Rating, number> = { great: 300, good: 200, ok: 100, miss: 0 };

export interface Judgement {
  rating: Rating;
  index: number;
  note: Note;
  phase: PhaseType;
  time: number;
  /** A chain joint reached while holding, not a press. */
  link?: true;
}

export interface Hold {
  index: number;
  button: number;
  phase: PhaseType;
  offSince: number | null;
  /** How the press was graded; every further bar of a chain counts the same. */
  rating: Rating;
  /** Chain joints reached so far. */
  joint: number;
}

export class Match {
  readonly chart: Chart;
  /** Aim leniency; widen for assist. */
  tolerance = AIM_TOLERANCE;
  /** No death; used by the editor's test play. */
  noFail = false;

  life: number;
  enemy = 1;
  score = 0;
  combo = 0;
  maxCombo = 0;
  counts: Record<Rating, number> = { great: 0, good: 0, ok: 0, miss: 0 };
  hold: Hold | null = null;
  /** Holds let go, or strayed from, before their end. */
  drops = 0;
  result: 'win' | 'lose' | null = null;
  /** True for notes that have been hit or missed. */
  readonly done: Uint8Array;

  private cursor = 0;
  /** True while the aim has hold of the line. */
  private locked = false;
  private readonly chargeGain: number;
  private readonly damage: number;
  private readonly endTime: number;

  constructor(chart: Chart) {
    this.chart = chart;
    this.done = new Uint8Array(chart.notes.length);
    this.endTime = chartEnd(chart);
    let charge = 0;
    let attack = 0;
    for (const note of chart.notes) {
      const phase = this.phaseOf(note);
      if (phase === 'charge') charge += barCount(note);
      else if (phase !== 'guard') attack += barCount(note);
    }
    // Custom songs vary wildly in length, so gains scale with note count:
    // good charging fills the bar and ~80% accuracy empties the enemy's.
    this.chargeGain = Math.min(0.08, 1.1 / Math.max(1, charge));
    this.damage = 1.25 / Math.max(1, attack);
    this.life = charge > 0 ? 0.2 : 0.6;
  }

  private phaseOf(note: Note): PhaseType {
    return this.chart.phases[phaseIndexAt(this.chart.phases, note.t)]?.type ?? 'attack';
  }

  get accuracy(): number {
    const { great, good, ok, miss } = this.counts;
    const total = great + good + ok + miss;
    return total === 0 ? 1 : (great * WEIGHT.great + good * WEIGHT.good + ok * WEIGHT.ok) / total;
  }

  get grade(): string {
    const a = this.accuracy;
    return a >= 0.95 ? 'S' : a >= 0.85 ? 'A' : a >= 0.7 ? 'B' : a >= 0.55 ? 'C' : 'D';
  }

  /** How far the aim can currently be from the line and count as on it. */
  get reach(): number {
    return this.tolerance + (this.locked ? AIM_STICKY : 0);
  }

  onLine(t: number, aim: number | null): boolean {
    return aim !== null && angleDiff(aim, angleAt(this.chart.trace, t)) <= this.reach;
  }

  /**
   * Index of the note a press at `t` would judge, or -1. Normally the oldest one in
   * reach. In dense patterns that alone would let one miss drag every later press
   * onto the note before, so a stale note gives way to a nearer one. A guard press
   * also prefers the mark that matches its button.
   */
  pending(t: number, button = -1): number {
    const notes = this.chart.notes;
    let i = this.cursor;
    while (i < notes.length && (this.done[i] || notes[i]!.t < t - WINDOWS.ok)) i++;
    if (i >= notes.length || notes[i]!.t > t + WINDOWS.ok) return -1;
    for (let j = i; j < notes.length && notes[j]!.t <= t + WINDOWS.ok; j++) {
      if (this.done[j]) continue;
      const stale = t - notes[i]!.t > WINDOWS.good && Math.abs(notes[j]!.t - t) < t - notes[i]!.t;
      if (stale) i = j;
      if (button >= 0 && notes[j]!.button === button) return j;
    }
    return i;
  }

  /**
   * `button` is 0..3, or -1 for "any". `directional` presses (arrows, d-pad) only
   * count while guarding, because on the trace line they are steering.
   */
  press(t: number, button: number, aim: number | null, directional = false): Judgement | null {
    if (this.result) return null;
    const i = this.pending(t, button);
    if (i < 0) return null;
    const note = this.chart.notes[i]!;
    const phase = this.phaseOf(note);
    if (phase === 'guard') {
      if (button < 0) return null;
      return this.judge(i, phase, button === note.button ? rate(t - note.t) : 'miss', t);
    }
    // Wrong direction: nothing sounds, and it can still be corrected inside the window.
    if (directional || !this.onLine(t, aim)) return null;
    if (this.hold) this.finishHold(t);
    const judgement = this.judge(i, phase, rate(t - note.t), t);
    if (isHold(note)) this.hold = { index: i, button, phase, offSince: null, rating: judgement.rating, joint: 0 };
    return judgement;
  }

  /** Returns a miss when letting go broke a chain. */
  release(t: number, button: number): Judgement | null {
    return this.hold && this.hold.button === button ? this.finishHold(t) : null;
  }

  /** Advances time: expires missed notes, tracks holds, decides the outcome. */
  update(t: number, aim: number | null): Judgement[] {
    const events: Judgement[] = [];
    if (this.result) return events;
    const notes = this.chart.notes;
    this.locked = this.onLine(t, aim);

    const hold = this.hold;
    if (hold) {
      const note = notes[hold.index]!;
      if (this.locked) hold.offSince = null;
      else hold.offSince ??= t;
      if (t < note.end && hold.offSince !== null && t - hold.offSince > AIM_GRACE) {
        const broken = this.finishHold(hold.offSince);
        if (broken) events.push(broken);
      } else {
        events.push(...this.passJoints(t));
        if (t >= note.end) this.finishHold(t);
      }
      if (this.result) return events;
    }

    while (this.cursor < notes.length) {
      const note = notes[this.cursor]!;
      if (!this.done[this.cursor]) {
        if (note.t + WINDOWS.ok >= t) break;
        events.push(this.judge(this.cursor, this.phaseOf(note), 'miss', t));
        if (this.result) return events;
      }
      this.cursor++;
    }
    if (t >= this.endTime) this.result = 'win';
    return events;
  }

  private judge(index: number, phase: PhaseType, rating: Rating, time: number): Judgement {
    const note = this.chart.notes[index]!;
    this.done[index] = 1;
    this.tally(rating);
    if (rating === 'miss') {
      // Missing a chain's press loses all of its bars, for one hit of damage.
      this.counts.miss += barCount(note) - 1;
      if (phase !== 'charge' && phase !== 'end') this.hurt(this.chart.missDamage);
    } else {
      // Holds pay half on the press and half for sustaining.
      this.reward(phase, WEIGHT[rating] * (isLinePhase(phase) && isHold(note) ? 0.5 : 1));
    }
    return { rating, index, note, phase, time };
  }

  private tally(rating: Rating): void {
    this.counts[rating]++;
    if (rating === 'miss') this.combo = 0;
    else {
      this.combo++;
      this.maxCombo = Math.max(this.maxCombo, this.combo);
      this.score += SCORE[rating];
    }
  }

  /** Credits each chain bar the hold has reached by `t`. */
  private passJoints(t: number): Judgement[] {
    const hold = this.hold!;
    const note = this.chart.notes[hold.index]!;
    const passed: Judgement[] = [];
    const joints = note.joints;
    while (joints && hold.joint < joints.length && joints[hold.joint]! <= t) {
      this.tally(hold.rating);
      this.reward(hold.phase, WEIGHT[hold.rating]);
      passed.push({ rating: hold.rating, index: hold.index, note, phase: hold.phase, time: joints[hold.joint]!, link: true });
      hold.joint++;
    }
    return passed;
  }

  /** Ends the hold at `t`. Bars of a chain not reached by then are lost. */
  private finishHold(t: number): Judgement | null {
    const hold = this.hold!;
    const note = this.chart.notes[hold.index]!;
    const held = t >= note.end - WINDOWS.ok ? 1 : Math.max(0, (t - note.t) / (note.end - note.t));
    this.passJoints(held === 1 ? note.end : t);
    this.hold = null;
    if (held < 1) this.drops++;
    this.score += Math.round(300 * held);
    this.reward(hold.phase, 0.5 * held);

    const lost = (note.joints?.length ?? 0) - hold.joint;
    if (lost === 0) return null;
    this.tally('miss');
    this.counts.miss += lost - 1;
    if (hold.phase !== 'charge' && hold.phase !== 'end') this.hurt(this.chart.missDamage);
    return { rating: 'miss', index: hold.index, note, phase: hold.phase, time: t };
  }

  private reward(phase: PhaseType, amount: number): void {
    if (phase === 'charge') this.life = Math.min(1, this.life + this.chargeGain * amount);
    else if (phase !== 'guard') this.enemy = Math.max(0, this.enemy - this.damage * amount);
  }

  private hurt(amount: number): void {
    this.life = Math.max(0, this.life - amount);
    if (this.life <= 0 && !this.noFail) this.result = 'lose';
  }

  /**
   * Plays the chart perfectly. Returns the aim to display and reports presses,
   * so the game can show the same effects as for a human.
   */
  autoplay(t: number): { aim: number; hits: Judgement[] } {
    const aim = angleAt(this.chart.trace, t);
    const hits: Judgement[] = [];
    const notes = this.chart.notes;
    for (let i = this.cursor; i < notes.length && notes[i]!.t <= t; i++) {
      if (this.done[i]) continue;
      const note = notes[i]!;
      const hit = this.press(note.t, note.button ?? 0, angleAt(this.chart.trace, note.t));
      if (hit) hits.push(hit);
    }
    return { aim, hits };
  }
}

function rate(delta: number): Rating {
  const d = Math.abs(delta);
  return d <= WINDOWS.great ? 'great' : d <= WINDOWS.good ? 'good' : d <= WINDOWS.ok ? 'ok' : 'miss';
}
