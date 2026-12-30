// Timeline editor: play the song and tap notes in, paint phases, bend the line.

import { HOLD_MIN, PHASE_TYPES, angleAt, chartEnd, isLinePhase, phaseIndexAt, validateSong } from '../core/chart.ts';
import type { Chart, PhaseType } from '../core/chart.ts';
import { STYLES, buildTrace, rng } from '../core/convert.ts';
import { addNote, bendTrace, chainNote, normalizeNotes, paintPhase, removeNote } from '../core/edit.ts';
import type { LibraryEntry } from '../core/api.ts';
import { SongPlayer } from './audio.ts';
import { el } from './dom.ts';
import { play, songMedia } from './game.ts';
import type { Settings } from './settings.ts';

const PHASE_COLORS: Record<PhaseType, string> = {
  intro: '#666a88', charge: '#2f9d48', attack: '#c9601c', guard: '#3a76c8', harmony: '#b0a020', end: '#b03a68',
};
const PLACE_KEYS: Record<string, number> = { KeyZ: 0, KeyX: 1, KeyC: 2, KeyV: 3, KeyK: 0, KeyL: 1, KeyJ: 2, KeyI: 3 };
const GLYPHS = ['↓', '→', '←', '↑'];
const HEIGHT = 240;
const PX_PER_MS = 0.14;

export async function openEditor(
  root: HTMLElement,
  entry: LibraryEntry,
  chartIndex: number,
  settings: Settings,
  onExit: () => void,
  toast: (message: string) => void,
  /** Carried across a test play. */
  resume = { playhead: 0, dirty: false },
): Promise<void> {
  const song = structuredClone(entry.song);
  const player = new SongPlayer(settings.volume);
  await player.load(await window.prok.readAudio(song.id));
  const duration = Math.round(player.duration);

  if (!song.charts[chartIndex]) {
    chartIndex = song.charts.length;
    song.charts.push({
      name: `Custom ${chartIndex + 1}`, origin: 'editor', seed: Date.now() >>> 0, speed: 190, missDamage: 0.045,
      phases: [{ type: 'charge', start: 0, end: duration }], notes: [], trace: [[0, 180]],
    });
  }
  const chart: Chart = song.charts[chartIndex]!;

  let { playhead, dirty } = resume;
  let frame = 0;
  const held = new Map<string, number>();
  const abort = new AbortController();
  const signal = abort.signal;

  const beat = (): number => 60000 / song.bpm;
  const snap = (t: number): number => Math.round(Math.round((t - song.offset) / (beat() / 4)) * (beat() / 4) + song.offset);
  const clamp = (t: number): number => Math.max(0, Math.min(duration, t));
  const time = (): number => (player.playing ? Math.max(0, player.time(performance.now()) - settings.audioOffset) : playhead);

  const canvas = el('canvas', { height: HEIGHT });
  const info = el('p', { class: 'hint' });

  const changed = (): void => {
    dirty = true;
    // Edited translations become hand-made charts, so re-translating keeps them.
    chart.origin = 'editor';
    draw();
  };

  const draw = (): void => {
    const g = canvas.getContext('2d')!;
    const width = (canvas.width = canvas.clientWidth);
    const t = time();
    const left = t - (width * 0.25) / PX_PER_MS;
    const x = (ms: number): number => (ms - left) * PX_PER_MS;
    const right = left + width / PX_PER_MS;
    g.clearRect(0, 0, width, HEIGHT);
    g.font = 'bold 12px sans-serif';
    g.textBaseline = 'middle';

    for (const p of chart.phases) {
      if (p.end < left || p.start > right) continue;
      g.fillStyle = PHASE_COLORS[p.type];
      g.fillRect(x(p.start), 0, x(p.end) - x(p.start) - 1, 26);
      g.fillStyle = '#fff';
      g.fillText(p.type.toUpperCase(), Math.max(x(p.start), 0) + 6, 13);
    }
    for (let i = Math.floor((left - song.offset) / beat()); ; i++) {
      const ms = song.offset + i * beat();
      if (ms > right) break;
      g.fillStyle = i % 4 === 0 ? '#5a64a8' : '#242c60';
      g.fillRect(x(ms), 28, 1, HEIGHT - 28);
    }
    for (const note of chart.notes) {
      if (note.end < left || note.t > right) continue;
      if (note.button === undefined) {
        g.fillStyle = '#ff5a68';
        g.fillRect(x(note.t), 74, Math.max(3, (note.end - note.t) * PX_PER_MS), 18);
        g.beginPath();
        g.arc(x(note.t), 83, 8, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#fff';
        for (const joint of note.joints ?? []) g.fillRect(x(joint) - 1, 71, 2, 24);
      } else {
        g.fillStyle = ['#3f8fd6', '#e8882a', '#d8283c', '#22a848'][note.button]!;
        g.fillRect(x(note.t) - 9, 116, 18, 18);
        g.fillStyle = '#fff';
        g.fillText(GLYPHS[note.button]!, x(note.t) - 5, 125);
      }
    }
    // Direction the trace line comes from, sampled along the timeline.
    g.strokeStyle = '#2bff55';
    g.lineWidth = 2;
    for (let px = 12; px < width; px += 30) {
      const ms = left + px / PX_PER_MS;
      const phase = chart.phases[phaseIndexAt(chart.phases, ms)];
      if (!phase || !isLinePhase(phase.type)) continue;
      const a = (angleAt(chart.trace, ms) * Math.PI) / 180;
      g.beginPath();
      g.moveTo(px - Math.cos(a) * 10, 180 - Math.sin(a) * 10);
      g.lineTo(px + Math.cos(a) * 10, 180 + Math.sin(a) * 10);
      g.stroke();
      g.fillStyle = '#2bff55';
      g.fillRect(px + Math.cos(a) * 10 - 3, 180 + Math.sin(a) * 10 - 3, 6, 6);
    }
    g.fillStyle = '#9aa4e0';
    g.fillText('line notes', 4, 62);
    g.fillText('guard', 4, 106);
    g.fillText('line comes from', 4, 154);
    g.fillStyle = '#ffe23a';
    g.fillRect(x(t) - 1, 0, 2, HEIGHT);
    info.textContent = `${(t / 1000).toFixed(2)} s / ${(duration / 1000).toFixed(1)} s · ${chart.notes.length} notes${dirty ? ' · unsaved' : ''}`;
  };

  const tick = (): void => {
    player.sync();
    if (time() >= duration) pause();
    draw();
    if (player.playing) frame = requestAnimationFrame(tick);
  };

  const pause = (): void => {
    if (!player.playing) return;
    playhead = clamp(time());
    player.pause();
    held.clear();
    cancelAnimationFrame(frame);
    draw();
  };

  const toggle = async (): Promise<void> => {
    if (player.playing) return pause();
    await player.play(playhead + settings.audioOffset);
    frame = requestAnimationFrame(tick);
  };

  const seek = (t: number): void => {
    pause();
    playhead = clamp(t);
    draw();
  };

  const save = async (): Promise<boolean> => {
    normalizeNotes(chart);
    try {
      validateSong(song);
      await window.prok.saveSong(song);
    } catch (error) {
      toast(String(error));
      return false;
    }
    entry.song = structuredClone(song);
    dirty = false;
    draw();
    return true;
  };

  const leave = (): void => {
    pause();
    abort.abort();
    void player.close();
  };

  const test = async (): Promise<void> => {
    pause();
    const from = Math.max(0, playhead - 1500);
    leave();
    // Keep unsaved work: the editor reopens from this in-memory copy.
    const draft: LibraryEntry = { ...entry, song };
    await play(root, {
      ...songMedia(draft),
      chart,
      settings,
      from,
      onExit: () => void openEditor(root, draft, chartIndex, settings, onExit, toast, { playhead, dirty }),
    });
  };

  const number = (label: string, value: number, apply: (v: number) => void): HTMLLabelElement =>
    el('label', {}, `${label} `, el('input', {
      type: 'number', value: String(value), step: 'any', className: 'narrow',
      onchange(e) {
        const v = Number((e.target as HTMLInputElement).value);
        if (!Number.isFinite(v)) return;
        apply(v);
        dirty = true;
        draw();
      },
    }));

  root.replaceChildren(
    el('div', { class: 'screen editor' },
      el('div', { class: 'bar' },
        el('h2', {}, chart.side ? `${song.title} · Side ${chart.side}` : song.title),
        el('input', { value: chart.name, onchange(e) { chart.name = (e.target as HTMLInputElement).value || chart.name; changed(); } }),
        number('BPM', song.bpm, (v) => { if (v > 0) song.bpm = v; }),
        number('Offset ms', song.offset, (v) => { song.offset = v; }),
        el('span', { class: 'spacer' }),
        el('button', { onclick: () => void toggle() }, 'Play / Pause'),
        el('button', { onclick: () => void test() }, 'Test from here'),
        el('button', { onclick: () => void save() }, 'Save'),
        el('button', {
          class: 'quiet',
          onclick: () => {
            if (dirty && !confirm('Discard unsaved changes?')) return;
            leave();
            onExit();
          },
        }, 'Back'),
      ),
      canvas,
      info,
      el('div', { class: 'panel hint' },
        el('div', {}, 'Space play/pause · ←/→ one beat (Shift: one bar) · click to seek · mouse wheel to scroll'),
        el('div', {}, 'Z X C V = ↓ → ← ↑ (also K L J I): place a note at the playhead. Hold the key while playing for a long note.'),
        el('div', {}, 'Delete or right-click: remove a note · 1 Intro, 2 Charge, 3 Attack, 4 Guard, 5 Harmony, 6 End: paint from here to the next phase'),
        el('div', {}, '[ and ]: bend the trace line 30° at the playhead · R: generate a new trace line · Ctrl+S: save'),
        el('div', {}, 'T: chain the line note at the playhead onto the one before it (one press plays both)'),
      ),
    ),
  );

  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return;
    const t = time();
    if (e.ctrlKey && e.code === 'KeyS') void save();
    else if (e.code === 'Space') void toggle();
    else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      seek(snap(t + (e.code === 'ArrowLeft' ? -1 : 1) * beat() * (e.shiftKey ? 4 : 1)));
    } else if (e.code in PLACE_KEYS) {
      if (e.repeat) return;
      const at = clamp(snap(t));
      if (player.playing) held.set(e.code, at);
      else {
        addNote(chart, at, at, PLACE_KEYS[e.code]!);
        changed();
      }
    } else if (e.code === 'Delete' || e.code === 'Backspace') {
      if (removeNote(chart, t, beat() / 8)) changed();
    } else if (e.code === 'KeyT') {
      if (chainNote(chart, t, beat() / 8)) changed();
    } else if (/^Digit[1-6]$/.test(e.code)) {
      const type = PHASE_TYPES[Number(e.code.at(-1)) - 1]!;
      chart.phases = paintPhase(chart.phases, type, clamp(snap(t)), Math.max(duration, chartEnd(chart)));
      normalizeNotes(chart);
      changed();
    } else if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
      bendTrace(chart, clamp(snap(t)), e.code === 'BracketLeft' ? -30 : 30);
      changed();
    } else if (e.code === 'KeyR') {
      chart.seed = (chart.seed + 1) >>> 0;
      const style = STYLES.find((s) => s.name === chart.name) ?? STYLES[0]!;
      chart.trace = buildTrace(chart.phases, chart.notes, style, rng(chart.seed));
      changed();
    } else return;
    e.preventDefault();
    // Keep Space from also clicking a focused button.
    (document.activeElement as HTMLElement | null)?.blur();
  }, { signal });

  addEventListener('keyup', (e) => {
    const start = held.get(e.code);
    if (start === undefined) return;
    held.delete(e.code);
    const end = clamp(snap(time()));
    addNote(chart, start, end - start >= HOLD_MIN ? end : start, PLACE_KEYS[e.code]!);
    changed();
  }, { signal });

  const clicked = (e: MouseEvent): number => {
    const width = canvas.clientWidth;
    return time() - (width * 0.25 - (e.clientX - canvas.getBoundingClientRect().left)) / PX_PER_MS;
  };
  canvas.addEventListener('click', (e) => seek(snap(clicked(e))), { signal });
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (removeNote(chart, clicked(e), 10 / PX_PER_MS)) changed();
  }, { signal });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    seek(snap(time() + Math.sign(e.deltaY) * beat()));
  }, { signal, passive: false });
  addEventListener('resize', draw, { signal });
  draw();
}
