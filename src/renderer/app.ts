// Menus: song select, import, new song and settings.

import { SIDES, isHold } from '../core/chart.ts';
import { CHART_VERSION, parseSeedCode } from '../core/convert.ts';
import type { Chart, Side } from '../core/chart.ts';
import { AUDIO_TYPES, VIDEO_TYPES, isVideoFile } from '../core/api.ts';
import type { Imported, LibraryEntry, NewSong } from '../core/api.ts';
import { el } from './dom.ts';
import { openEditor } from './editor.ts';
import { play, songMedia } from './game.ts';
import { FPS_CHOICES, loadSettings, saveSettings } from './settings.ts';
import { playTutorial } from './tutorial.ts';

/** Set once the first-launch offer of the tutorial has been answered. */
const TUTORIAL_OFFERED = 'prok.tutorialOffered';

const root = document.getElementById('root')!;
const settings = loadSettings();
let library: LibraryEntry[] = [];
let selected = '';
/** Difficulty tab showing on the selected song. */
let difficulty = '';
/** Which side of the duel the song panel offers. */
let side: Side = 'A';
/** True while the song select is showing; drag-and-drop only imports then. */
let onSelect = false;

function toast(message: string): void {
  const node = el('div', { class: 'toast' }, message);
  document.body.append(node);
  setTimeout(() => node.remove(), 5000);
}

/** Runs a UI action, showing failures instead of losing them. */
async function guard(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(error);
    toast(error instanceof Error ? error.message.replace(/^Error invoking remote method '\w+': (Error: )?/, '') : String(error));
  }
}

function modal(...children: (Node | string)[]): HTMLDialogElement {
  const dialog = el('dialog', {}, ...children);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

async function imported(result: Imported): Promise<void> {
  selected = result.id;
  await showSelect();
  toast(result.warning ?? 'Song added');
}

async function importPath(path: string): Promise<void> {
  if (/\.prok$/i.test(path)) return imported(await window.prok.importPackage(path));
  const type = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  if (AUDIO_TYPES.includes(type) || VIDEO_TYPES.includes(type)) {
    toast(isVideoFile(path) ? 'Listening for beats and preparing the video…' : 'Listening for beats…');
    return imported(await window.prok.importMedia(path));
  }
  if (!/\.osz$/i.test(path)) throw new Error('Drop a music or video file, an .osz beatmap or a .prok package');
  toast('Translating every difficulty… videos can take a moment');
  await imported(await window.prok.importOsz(path));
}

function newSongDialog(): void {
  const picked: { audio?: string; video?: string; bg?: string } = {};
  const file = (key: keyof typeof picked, kind: 'audio' | 'video' | 'image'): HTMLButtonElement =>
    el('button', {
      type: 'button',
      class: 'quiet',
      async onclick() {
        const path = await window.prok.pickFile(kind);
        if (!path) return;
        picked[key] = path;
        (this as HTMLButtonElement).textContent = path.split(/[\\/]/).at(-1)!;
      },
    }, 'Choose…');
  const title = el('input', { required: true });
  const artist = el('input', { required: true });
  const creator = el('input', { value: settings.playerName, required: true });
  const bpm = el('input', { type: 'number', value: '120', min: '20', max: '600', step: 'any', required: true });
  const offset = el('input', { type: 'number', value: '0', step: 'any', required: true });
  const auto = el('input', {
    type: 'checkbox',
    checked: true,
    onchange: () => {
      bpm.disabled = offset.disabled = auto.checked;
    },
  });
  bpm.disabled = offset.disabled = true;
  const create = (): Promise<void> =>
    guard(async () => {
      if (!picked.audio) throw new Error('Choose a music or video file');
      const info: NewSong = {
        ...picked,
        audio: picked.audio,
        title: title.value,
        artist: artist.value,
        creator: creator.value,
        bpm: Number(bpm.value),
        offset: Number(offset.value),
        auto: auto.checked,
      };
      if (info.auto) toast('Listening for beats…');
      const result = await window.prok.createSong(info);
      dialog.close();
      await imported(result);
      if (info.auto) return;
      // Nothing to play yet, so go straight to the editor.
      const entry = library.find((e) => e.song.id === result.id)!;
      await edit(entry, entry.song.charts.length);
    });
  const row = (label: string, control: Node): Node[] => [el('span', {}, label), control];
  const form = el('form', {
    className: 'form',
    onsubmit: (e: Event) => {
      e.preventDefault();
      void create();
    },
  },
    ...row('Music or video', file('audio', 'audio')),
    ...row('Video (optional)', file('video', 'video')),
    ...row('Image (optional)', file('bg', 'image')),
    ...row('Title', title),
    ...row('Artist', artist),
    ...row('Charted by', creator),
    ...row('Make beats from the audio', auto),
    ...row('BPM', bpm),
    ...row('First beat (ms)', offset),
    el('button', { type: 'submit' }, 'Create'),
    el('button', { type: 'button', class: 'quiet', onclick: () => dialog.close() }, 'Cancel'),
  );
  const dialog = modal(el('h2', {}, 'New song'), form);
}

async function edit(entry: LibraryEntry, chartIndex: number): Promise<void> {
  onSelect = false;
  await openEditor(root, entry, chartIndex, settings, () => void showSelect(), toast);
}

async function start(entry: LibraryEntry, chart: Chart): Promise<void> {
  onSelect = false;
  if (chart.notes.length === 0) throw new Error('This chart has no notes yet');
  await play(root, { ...songMedia(entry), chart, settings, onExit: () => void showSelect() });
}

async function tutorial(): Promise<void> {
  onSelect = false;
  localStorage.setItem(TUTORIAL_OFFERED, '1');
  await playTutorial(root, settings, () => void showSelect());
}

function offerTutorial(): void {
  if (localStorage.getItem(TUTORIAL_OFFERED)) return;
  localStorage.setItem(TUTORIAL_OFFERED, '1');
  const dialog = modal(
    el('h2', {}, 'First time here?'),
    el('p', {}, 'Six short lessons cover Charge, Attack, Guard, Harmony and End.'),
    el('div', { class: 'bar' },
      el('button', {
        onclick: () => {
          dialog.close();
          void guard(tutorial);
        },
      }, 'Play the tutorial'),
      el('button', { class: 'quiet', onclick: () => dialog.close() }, 'Not now'),
    ),
  );
}

/** Rebuilds a song's charts from a seed another player sent. */
function seedDialog(songId: string): void {
  const input = el('input', { type: 'text', placeholder: `P${CHART_VERSION}-123456`, oninput: () => input.setCustomValidity('') });
  const dialog = modal(
    el('form', {
      onsubmit: (event: SubmitEvent) => {
        event.preventDefault();
        try {
          parseSeedCode(input.value);
        } catch (error) {
          input.setCustomValidity((error as Error).message);
          input.reportValidity();
          return;
        }
        dialog.close();
        void guard(async () => {
          await window.prok.retranslate(songId, input.value);
          await showSelect();
          toast('Charts made from that seed');
        });
      },
    },
      el('h2', {}, 'Play a seed'),
      el('p', {}, 'Paste the seed from a results screen, then play the same difficulty, variation and side.'),
      el('p', { class: 'hint' }, 'You need the same song file as the player who sent it. Hand-made charts are kept.'),
      el('div', { class: 'bar' }, input, el('button', { type: 'submit' }, 'Use seed'),
        el('button', { type: 'button', class: 'quiet', onclick: () => dialog.close() }, 'Cancel')),
    ),
  );
}

function chartSummary(chart: Chart): string {
  let guards = 0;
  let holds = 0;
  for (const n of chart.notes) {
    if (n.button !== undefined) guards++;
    else if (isHold(n)) holds++;
  }
  return `${chart.notes.length - guards} line notes (${holds} holds) · ${guards} guards`;
}

function songPanel(entry: LibraryEntry): HTMLElement {
  const { song, url } = entry;
  const groups = Map.groupBy(song.charts.map((chart, index) => ({ chart, index })), (c) => c.chart.difficulty ?? 'Custom');
  if (!groups.has(difficulty)) difficulty = groups.keys().next().value ?? '';
  const tabs = el('div', { class: 'bar' },
    ...[...groups.keys()].map((name) =>
      el('button', {
        class: name === difficulty ? 'tab selected' : 'tab',
        onclick: () => {
          difficulty = name;
          void showSelect();
        },
      }, name),
    ),
  );
  return el('div', { class: 'panel' },
    song.bg ? el('img', { class: 'cover', src: url + encodeURIComponent(song.bg), alt: '' }) : null,
    el('h2', {}, song.title),
    el('div', {}, `${song.artist} · charted by ${song.creator} · ${song.source} · ${Math.round(song.bpm)} BPM`),
    song.charts.some((chart) => chart.side)
      ? el('div', { class: 'bar' },
          ...SIDES.map((s) =>
            el('button', {
              class: s === side ? 'selected' : 'quiet',
              onclick: () => {
                side = s;
                void showSelect();
              },
            }, `Side ${s}`),
          ),
          el('span', { class: 'hint' }, 'Where one side attacks, the other guards.'),
        )
      : null,
    tabs,
    // Hand-made charts have no side and are offered under both.
    ...(groups.get(difficulty) ?? []).map(({ chart, index }) =>
      chart.side && chart.side !== side ? null : el('div', { class: 'bar' },
        el('button', { onclick: () => void guard(() => start(entry, chart)) }, `▶ ${chart.name}`),
        el('span', { class: 'hint' }, chartSummary(chart)),
        el('span', { class: 'spacer' }),
        el('button', { class: 'quiet', onclick: () => void guard(() => edit(entry, index)) }, 'Edit'),
      ),
    ),
    el('div', { class: 'bar' },
      song.source === 'osu!' || song.source === 'audio'
        ? el('button', {
            onclick: () => void guard(async () => {
              await window.prok.retranslate(song.id);
              await showSelect();
              toast('New variations for every difficulty');
            }),
          }, 'Translate again')
        : null,
      song.source === 'osu!' || song.source === 'audio'
        ? el('button', { class: 'quiet', onclick: () => seedDialog(song.id) }, 'Enter seed')
        : null,
      el('button', { class: 'quiet', onclick: () => void guard(() => edit(entry, song.charts.length)) }, 'New chart'),
      el('button', {
        class: 'quiet',
        onclick: () => void guard(async () => {
          if (await window.prok.exportSong(song.id)) toast('Exported. Send the .prok file to other players.');
        }),
      }, 'Share…'),
      el('button', {
        class: 'danger',
        onclick: () => void guard(async () => {
          if (!confirm(`Move "${song.title}" to the recycle bin?`)) return;
          await window.prok.deleteSong(song.id);
          await showSelect();
        }),
      }, 'Delete'),
    ),
  );
}

async function showSelect(): Promise<void> {
  library = await window.prok.list();
  onSelect = true;
  const current = library.find((e) => e.song.id === selected) ?? library[0];
  selected = current?.song.id ?? '';
  const list = el('div', { class: 'list' },
    ...library.map((e) =>
      el('button', {
        class: e.song.id === selected ? 'selected' : '',
        onclick: () => {
          selected = e.song.id;
          void showSelect();
        },
      }, e.song.title, el('small', {}, `${e.song.artist} · ${e.song.source}`)),
    ),
  );
  const empty = el('div', { class: 'panel' },
    el('h2', {}, 'No songs yet'),
    el('p', {}, 'Drop a music or video file, an osu! .osz or a friend’s .prok onto this window, or press Import.'),
    el('p', {}, 'No beatmap handy? The tutorial works without one.'),
  );
  root.replaceChildren(
    el('div', { class: 'screen' },
      el('div', { class: 'bar' },
        el('h1', {}, 'Prok'),
        el('span', { class: 'spacer' }),
        el('button', { onclick: () => void guard(tutorial) }, 'Tutorial'),
        el('button', {
          onclick: () => void guard(async () => {
            const path = await window.prok.pickFile('import');
            if (path) await importPath(path);
          }),
        }, 'Import'),
        el('button', { onclick: newSongDialog }, 'New song'),
        el('button', { onclick: showSettings }, 'Settings'),
        el('button', { class: 'quiet', onclick: () => void window.prok.openSongsFolder() }, 'Songs folder'),
        el('button', { class: 'quiet', onclick: () => void window.prok.quit() }, 'Quit'),
      ),
      el('div', { class: 'columns' }, list, current ? songPanel(current) : empty),
      el('div', { class: 'hint' },
        'Gamepad: left stick follows the line, face buttons play and guard. ',
        'Keyboard: arrows/WASD steer, Z X C V or Space play; guard with arrows/WASD. ',
        'Mouse: point along the line and click. Esc pauses, F11 fullscreen.',
      ),
    ),
  );
}

function showSettings(): void {
  onSelect = false;
  const update = (): void => saveSettings(settings);
  const check = (key: 'showFps' | 'vibration' | 'wideAim' | 'autoplay' | 'noFail'): HTMLInputElement =>
    el('input', {
      type: 'checkbox',
      checked: settings[key],
      onchange(e) {
        settings[key] = (e.target as HTMLInputElement).checked;
        update();
      },
    });
  const slider = (key: 'volume' | 'sfxVolume' | 'brightness' | 'scroll', min: number, max: number): HTMLElement => {
    const value = el('span', {}, ` ${Math.round(settings[key] * 100)}%`);
    return el('label', {},
      el('input', {
        type: 'range', min: String(min), max: String(max), step: '0.05', value: String(settings[key]),
        oninput(e) {
          settings[key] = Number((e.target as HTMLInputElement).value);
          value.textContent = ` ${Math.round(settings[key] * 100)}%`;
          update();
        },
      }),
      value,
    );
  };
  const fps = el('select', {
    onchange(e) {
      settings.fps = Number((e.target as HTMLSelectElement).value);
      update();
    },
  }, ...FPS_CHOICES.map((n) => el('option', { value: String(n), selected: n === settings.fps }, n ? `${n} FPS` : 'Uncapped')));
  const row = (label: string, control: Node): Node[] => [el('span', {}, label), control];
  root.replaceChildren(
    el('div', { class: 'screen' },
      el('div', { class: 'bar' }, el('h1', {}, 'Settings'), el('span', { class: 'spacer' }), el('button', { onclick: () => void showSelect() }, 'Back')),
      el('div', { class: 'panel' },
        el('div', { class: 'form' },
          ...row('Frame rate', fps),
          ...row('Show FPS', check('showFps')),
          ...row('Player name', el('input', {
            value: settings.playerName, maxLength: 16,
            onchange(e) {
              settings.playerName = (e.target as HTMLInputElement).value.trim() || 'PLAYER';
              update();
            },
          })),
          ...row('Music volume', slider('volume', 0, 1)),
          ...row('Hit sound volume', slider('sfxVolume', 0, 1)),
          ...row('Gamepad vibration', check('vibration')),
          ...row('Background brightness', slider('brightness', 0.1, 1)),
          ...row('Scroll speed', slider('scroll', 0.6, 2)),
          ...row('Audio offset (ms)', el('input', {
            type: 'number', step: '5', value: String(settings.audioOffset),
            onchange(e) {
              settings.audioOffset = Number((e.target as HTMLInputElement).value) || 0;
              update();
            },
          })),
          ...row('Wider aim (easier line)', check('wideAim')),
          ...row('No fail', check('noFail')),
          ...row('Autoplay (watch)', check('autoplay')),
        ),
        el('p', { class: 'hint' }, 'If notes feel early when you hit them on the beat, raise the audio offset; if late, lower it.'),
      ),
    ),
  );
}

addEventListener('keydown', (e) => {
  if (e.code === 'F11') void window.prok.toggleFullscreen();
});
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file && onSelect) void guard(() => importPath(window.prok.pathForFile(file)));
});

void guard(async () => {
  await showSelect();
  offerTutorial();
});
