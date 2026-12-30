// The ranking screen after a song, laid out like osu!'s.

import type { Chart } from '../core/chart.ts';
import { seedCode } from '../core/convert.ts';
import type { Match } from '../core/engine.ts';
import { el } from './dom.ts';

export interface ResultInfo {
  title: string;
  artist: string;
  chart: Chart;
  player: string;
  match: Match;
  autoplay: boolean;
  /** The stage a lost run ended in. */
  lostIn?: string;
  retry(): void;
  back(): void;
}

/** The code that gets another player these exact charts. */
function seedBox(chart: Chart): HTMLElement | null {
  const seed = seedCode(chart);
  // Hand-made charts have nothing to show; older translations need a new one.
  if (!seed) return chart.origin === 'osu' ? el('p', {}, 'No seed yet: press Translate again on this song.') : null;
  const copy = el('button', {
    class: 'quiet',
    onclick: () => void navigator.clipboard.writeText(seed).then(() => (copy.textContent = 'Copied')),
  }, 'Copy');
  return el('div', { class: 'results-seed' }, el('span', {}, 'Seed'), el('strong', {}, seed), copy);
}

/** The parts of the ranking screen, top to bottom. */
export function resultScreen(info: ResultInfo): HTMLElement[] {
  const { match, chart } = info;
  const failed = match.result === 'lose';
  const rank = failed ? 'F' : match.accuracy === 1 ? 'SS' : match.grade;
  const stat = (label: string, value: string, kind = 'plain'): HTMLElement =>
    el('div', { class: `count-${kind}` }, el('span', {}, label), el('strong', {}, value));
  const tags = [
    !failed && match.counts.miss === 0 && match.drops === 0 ? 'FULL COMBO' : '',
    info.lostIn ? `LOST DURING ${info.lostIn.toUpperCase()}` : '',
    info.autoplay ? 'AUTOPLAY' : '',
  ];
  const version = [chart.difficulty, chart.name, chart.side && `Side ${chart.side}`].filter(Boolean).join(' · ');

  return [
    el(
      'header',
      { class: 'results-head' },
      el('div', {}, el('h2', {}, `${info.title} [${version}]`), el('p', {}, info.artist), el('p', {}, `Played by ${info.player}`)),
      seedBox(chart),
    ),
    el(
      'div',
      { class: 'results-body' },
      el(
        'section',
        { class: 'results-stats' },
        el('div', { class: 'results-score' }, el('span', {}, 'Score'), el('strong', {}, String(match.score).padStart(8, '0'))),
        el(
          'div',
          { class: 'results-counts' },
          stat('GREAT', `${match.counts.great}×`, 'great'),
          stat('GOOD', `${match.counts.good}×`, 'good'),
          stat('OK', `${match.counts.ok}×`, 'ok'),
          stat('MISS', `${match.counts.miss}×`, 'miss'),
          stat('Max combo', `${match.maxCombo}×`),
          stat('Accuracy', `${(match.accuracy * 100).toFixed(2)}%`),
        ),
        el('div', { class: 'results-tags' }, ...tags.filter(Boolean).map((tag) => el('span', {}, tag))),
      ),
      el(
        'section',
        { class: `results-rank rank-${rank}` },
        el('span', {}, failed ? 'Failed' : 'Ranking'),
        el('strong', {}, rank),
      ),
    ),
    el(
      'footer',
      { class: 'results-foot' },
      el('button', { class: 'back', onclick: () => info.back() }, 'Back'),
      el('button', { class: 'retry', onclick: () => info.retry() }, 'Retry'),
    ),
  ];
}
