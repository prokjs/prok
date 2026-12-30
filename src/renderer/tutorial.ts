// Runs the tutorial lessons one after another on the normal gameplay screen.

import { LESSONS, lessonPassed, synthBacking } from '../core/tutorial.ts';
import { play } from './game.ts';
import type { Settings } from './settings.ts';

const SAMPLE_RATE = 44100;

export async function playTutorial(root: HTMLElement, settings: Settings, onExit: () => void, index = 0): Promise<void> {
  const step = LESSONS[index]!;
  const { chart } = step;
  await play(root, {
    title: 'Tutorial',
    rival: 'Coach',
    chart,
    // Lessons are for practising, so they never play themselves.
    settings: { ...settings, autoplay: false },
    loadAudio: async (player) => player.use(synthBacking(chart, SAMPLE_RATE), SAMPLE_RATE),
    lesson: {
      heading: step.heading,
      text: step.text,
      hint: step.hint,
      passed: (match) => lessonPassed(chart, match.counts.great + match.counts.good + match.counts.ok, match.drops),
      next: index + 1 < LESSONS.length ? () => void playTutorial(root, settings, onExit, index + 1) : undefined,
    },
    onExit,
  });
}
