// Chart editing operations used by the in-game editor.

import { HOLD_MIN, angleAt, isLinePhase, phaseIndexAt } from './chart.ts';
import type { Chart, Phase, PhaseType } from './chart.ts';

/** Turns everything from `from` to the next phase boundary into `type`. */
export function paintPhase(phases: readonly Phase[], type: PhaseType, from: number, songEnd: number): Phase[] {
  const at = phaseIndexAt(phases, from);
  const next = phases.find((p) => p.start > from)?.start ?? songEnd;
  const end = at >= 0 ? phases[at]!.end : next;
  if (end <= from) return [...phases];
  const out: Phase[] = [];
  for (const p of phases) {
    if (p.start < from) out.push({ ...p, end: Math.min(p.end, from) });
    if (p.end > end) out.push({ ...p, start: Math.max(p.start, end) });
  }
  out.push({ type, start: from, end });
  out.sort((a, b) => a.start - b.start);
  // Merge neighbours of the same type.
  return out.reduce<Phase[]>((merged, p) => {
    const last = merged.at(-1);
    if (last && last.type === p.type && last.end === p.start) last.end = p.end;
    else merged.push(p);
    return merged;
  }, []);
}

/** Inserts or replaces a note, keeping order and removing anything it overlaps. */
export function addNote(chart: Chart, t: number, end: number, button: number): void {
  chart.notes = chart.notes.filter((n) => n.end < t - 60 || n.t > end + 60);
  const i = chart.notes.findIndex((n) => n.t > t);
  chart.notes.splice(i < 0 ? chart.notes.length : i, 0, { t, end, button });
  normalizeNotes(chart);
}

export function removeNote(chart: Chart, t: number, slack: number): boolean {
  const i = chart.notes.findIndex((n) => t >= n.t - slack && t <= n.end + slack);
  if (i >= 0) chart.notes.splice(i, 1);
  return i >= 0;
}

/** Joins the line note at `t` onto the one before it, so one press plays both. */
export function chainNote(chart: Chart, t: number, slack: number): boolean {
  const i = chart.notes.findLastIndex((n) => t >= n.t - slack && t <= n.end + slack);
  const note = chart.notes[i];
  const prev = chart.notes[i - 1];
  if (!note || !prev || note.button !== undefined || prev.button !== undefined) return false;
  const next = chart.notes[i + 1];
  // A tapped last bar still needs a length to show and hold.
  const end = note.end > note.t ? note.end : Math.min(note.t + HOLD_MIN, next ? Math.max(note.t + 40, next.t - 90) : Infinity);
  prev.joints = [...(prev.joints ?? []), note.t, ...(note.joints ?? [])];
  prev.end = end;
  chart.notes.splice(i, 1);
  return true;
}

/** Guard notes are taps with a button; line notes have none. */
export function normalizeNotes(chart: Chart): void {
  for (const note of chart.notes) {
    const phase = chart.phases[phaseIndexAt(chart.phases, note.t)];
    if (phase && !isLinePhase(phase.type)) {
      note.button ??= 1;
      note.end = note.t;
      delete note.joints;
    } else delete note.button;
  }
}

/** Bends the trace line by `delta` degrees at `t`, carrying the rest of the line with it. */
export function bendTrace(chart: Chart, t: number, delta: number): void {
  const from = t - 250;
  const before = angleAt(chart.trace, from);
  const after = angleAt(chart.trace, t) + delta;
  chart.trace = [
    ...chart.trace.filter((k) => k[0] < from),
    [from, before],
    [t, after],
    ...chart.trace.filter((k) => k[0] > t).map((k): [number, number] => [k[0], k[1] + delta]),
  ];
}
