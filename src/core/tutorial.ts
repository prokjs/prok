// The tutorial: one short chart per idea, plus a backing track synthesized from it,
// so it needs no audio files and the player's notes are part of the tune.

import { barCount, barStarts, isHold } from './chart.ts';
import type { Chart, Note, PhaseType, TraceKey } from './chart.ts';

const BPM = 100;
const BEAT = 60000 / BPM;

export interface TutorialLesson {
  heading: string;
  text: string[];
  hint: string;
  chart: Chart;
}

/** `[beat, length in beats, guard button, chain joint beats]` */
type NoteSpec = [number, number?, number?, number[]?];

function lesson(
  heading: string,
  text: string[],
  hint: string,
  phases: [PhaseType, number, number][],
  notes: NoteSpec[],
  trace: [number, number][],
): TutorialLesson {
  return {
    heading,
    text,
    hint,
    chart: {
      name: heading,
      origin: 'editor',
      seed: 1,
      speed: 165,
      missDamage: 0.045,
      phases: phases.map(([type, from, to]) => ({ type, start: from * BEAT, end: to * BEAT })),
      notes: notes.map(([beat, length = 0, button, joints]): Note => {
        const t = beat * BEAT;
        if (button !== undefined) return { t, end: t, button };
        const note: Note = { t, end: t + length * BEAT };
        if (joints) note.joints = joints.map((joint) => joint * BEAT);
        return note;
      }),
      trace: trace.map(([beat, angle]): TraceKey => [beat * BEAT, angle]),
    },
  };
}

export const LESSONS: readonly TutorialLesson[] = [
  lesson(
    '1 · CHARGE: aim and strum',
    [
      'The green line flows into the blue dot. Always point the way it is coming from.',
      'Gamepad: tilt the left stick.  Keyboard: hold arrows or WASD.  Mouse: put the cursor on that side.',
      'When a red ring reaches the dot, press: any face button, Z X C V, Space, or click.',
      'CHARGE fills your life bar (top left). Missing here costs nothing.',
    ],
    'Point at the line, press as each ring reaches the dot',
    [['charge', 0, 24]],
    [[4], [6], [8], [10], [14], [16], [18], [20]],
    [[0, 180], [11, 180], [13, 270]],
  ),
  lesson(
    '2 · CHARGE: long notes and chains',
    [
      'A ring with a bar is a long note. Press at the ring and keep holding.',
      'Keep pointing along the line while you hold, and let go when the bar runs out.',
      'A long bar that turns corners is a chain: one press. Keep holding and swing the stick with each turn.',
      'The glow and sparks mean you are holding it correctly.',
    ],
    'Press at the ring, hold until the bar ends',
    [['charge', 0, 24]],
    [[4, 2], [8, 2], [12, 3], [17, 4, undefined, [18.5, 20]]],
    [[0, 0], [18.25, 0], [18.75, 45], [19.75, 45], [20.25, 0]],
  ),
  lesson(
    '3 · ATTACK: follow the line',
    [
      'The line turns and bends. Keep steering toward where it comes from, even during long notes.',
      'Get close and the yellow fan snaps onto the line. A red fan means you are off it: strum then and you will see AIM!',
      'In ATTACK, hits drain the rival’s bar (top right) and misses drain yours.',
    ],
    'Steer with the line, then strum',
    [['attack', 0, 30]],
    [[4], [6], [8, 3], [13], [15, 3], [20], [22], [24, 3]],
    [[0, 180], [4.5, 180], [5.5, 225], [6.5, 225], [7.5, 270], [8.5, 270], [11, 360], [16, 360], [18, 270], [20.5, 270], [21.5, 180], [24.5, 180], [27, 90]],
  ),
  lesson(
    '4 · GUARD: block the attack',
    [
      'Now the rival attacks. Marks fly in along the two guide lines from four sides.',
      'Press the direction on each mark as it reaches the dot:',
      '↓ from below, → from the right, ← from the left, ↑ from above.',
      'Keyboard: arrows or W A S D.  Gamepad: d-pad or the face button on that side.  Aiming is not needed.',
    ],
    'Press the side each mark comes from, as it reaches the dot',
    [['guard', 0, 28]],
    [[4, 0, 2], [6, 0, 2], [8, 0, 1], [10, 0, 1], [12, 0, 3], [14, 0, 3], [16, 0, 0], [18, 0, 0], [21, 0, 2], [22, 0, 1], [23, 0, 3], [24, 0, 0]],
    [[0, 180]],
  ),
  lesson(
    '5 · HARMONY: sustain',
    [
      'Near the end of a song comes HARMONY: long flowing phrases with wavy strands.',
      'Hold each one and steer smoothly all the way through.',
    ],
    'Hold and glide with the line',
    [['harmony', 0, 28]],
    [[4, 7], [13, 7], [22, 3]],
    [[0, 180], [5, 180], [10, 300], [14, 300], [19, 150], [23, 150], [24.5, 180]],
  ),
  lesson(
    '6 · Put it together, then END',
    [
      'A real song goes Charge, then Attack and Guard in turns, then Harmony, then End.',
      'In END, misses cannot hurt you: finish off the rival.',
      'In real songs you lose if your life bar empties before the song ends.',
    ],
    'Attack, guard, then finish',
    [['attack', 0, 12], ['guard', 12, 20], ['end', 20, 34]],
    [[4], [6], [8, 2], [13, 0, 2], [15, 0, 1], [17, 0, 3], [18, 0, 0], [22], [23], [24], [26, 4]],
    [[0, 180], [6.5, 180], [7.5, 135], [21, 135], [21.5, 0], [24.5, 0], [25.5, 270], [26.5, 270], [30, 180]],
  ),
];

/** Passed with most notes hit and most long notes carried to the end. */
export function lessonPassed(chart: Chart, hits: number, drops: number): boolean {
  const holds = chart.notes.filter(isHold).length;
  const bars = chart.notes.reduce((sum, note) => sum + barCount(note), 0);
  return hits >= bars * 0.7 && drops <= holds / 3;
}

/** Mono backing track: drums and bass, plus a voice playing the chart's notes. */
export function synthBacking(chart: Chart, sampleRate: number): Float32Array<ArrayBuffer> {
  const length = chart.phases.at(-1)!.end + 1500;
  const out = new Float32Array(Math.ceil((length / 1000) * sampleRate));
  let noise = 12345;
  const rand = (): number => {
    noise = (Math.imul(noise, 1103515245) + 12345) | 0;
    return (noise >>> 16) / 32768 - 1;
  };
  const add = (atMs: number, seconds: number, wave: (s: number, u: number) => number): void => {
    const start = Math.round((atMs / 1000) * sampleRate);
    const count = Math.min(out.length - start, Math.round(seconds * sampleRate));
    for (let i = 0; i < count; i++) out[start + i] += wave(i / sampleRate, i / count);
  };
  const square = (phase: number): number => (phase % 1 < 0.5 ? 1 : -1);

  const roots = [110, 110, 146.83, 130.81];
  for (let beat = 0; beat * BEAT < length - 300; beat++) {
    const t = beat * BEAT;
    add(t, 0.14, (s, u) => Math.sin(2 * Math.PI * (60 * s + 4 * (1 - Math.exp(-s * 30)))) * (1 - u) * 0.45);
    if (beat % 2 === 1) add(t, 0.1, (_s, u) => rand() * (1 - u) ** 2 * 0.18);
    add(t + BEAT / 2, 0.04, (_s, u) => rand() * (1 - u) * 0.07);
    const root = roots[Math.floor(beat / 4) % roots.length]!;
    add(t, (BEAT / 1000) * 0.9, (s, u) => square(s * root * 0.5) * (1 - u) * 0.07);
  }

  const scale = [440, 523.25, 587.33, 659.25, 783.99, 880];
  chart.notes.forEach((note, i) => {
    if (note.button !== undefined) {
      add(note.t, 0.16, (s, u) => square(s * 220 * (1 + note.button! / 4)) * (1 - u) * 0.1);
      return;
    }
    // A chain changes pitch at each joint.
    for (const [part, start] of barStarts(note).entries()) {
      const freq = scale[(i * 2 + part) % scale.length]!;
      const seconds = Math.max(0.22, ((note.joints?.[part] ?? note.end) - start) / 1000);
      add(start, seconds, (s, u) => {
        const vibrato = Math.sin(s * 34) * 0.004 * Math.min(1, s * 3);
        return (square(s * freq + vibrato) * 0.35 + Math.sin(2 * Math.PI * (s * freq + vibrato))) * Math.min(1, s * 200) * (1 - u * 0.7) * 0.13;
      });
    }
  });
  for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i]!);
  return out;
}
