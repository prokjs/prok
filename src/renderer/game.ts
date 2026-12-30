// One play session: background media, clock, input, frame loop, pause and results.

import { barCount, isLinePhase, phaseIndexAt } from '../core/chart.ts';
import type { Chart } from '../core/chart.ts';
import { AIM_TOLERANCE, Match } from '../core/engine.ts';
import type { Judgement } from '../core/engine.ts';
import type { LibraryEntry } from '../core/api.ts';
import { SongPlayer } from './audio.ts';
import { el } from './dom.ts';
import { Input } from './input.ts';
import { FX_LIFE, Renderer, VIEW_H, VIEW_W } from './render.ts';
import type { Fx, Popup } from './render.ts';
import type { Settings } from './settings.ts';

const LEAD_IN = 2000;

/** A tutorial step: explained on a card, judged at the end. */
export interface Lesson {
  heading: string;
  text: string[];
  /** Stays on screen while playing. */
  hint: string;
  passed(match: Match): boolean;
  /** Moves on; absent on the last lesson. */
  next?: () => void;
}

export interface PlayOptions {
  title: string;
  rival: string;
  chart: Chart;
  settings: Settings;
  loadAudio(player: SongPlayer): Promise<void>;
  image?: string;
  video?: { src: string; offset: number };
  /** Start here instead of the beginning (editor test play). */
  from?: number;
  lesson?: Lesson;
  onExit: () => void;
}

/** Title, rival and media of a library song. */
export function songMedia({ song, url }: LibraryEntry): Pick<PlayOptions, 'title' | 'rival' | 'loadAudio' | 'image' | 'video'> {
  return {
    title: song.title,
    rival: song.artist,
    loadAudio: async (player) => player.load(await window.prok.readAudio(song.id)),
    image: song.bg ? url + encodeURIComponent(song.bg) : undefined,
    video: song.video ? { src: url + encodeURIComponent(song.video), offset: song.videoOffset } : undefined,
  };
}

export async function play(root: HTMLElement, options: PlayOptions): Promise<void> {
  const { chart, settings, lesson } = options;

  const video = options.video ? el('video', { class: 'backdrop', src: options.video.src, muted: true, preload: 'auto' }) : null;
  const backdrop = options.image ?? (options.video ? undefined : 'assets/stage_bg.png');
  const image = backdrop ? el('img', { class: 'backdrop', src: backdrop, alt: '' }) : null;
  const canvas = el('canvas', {});
  const fpsLabel = el('div', { class: 'fps' });
  const hint = lesson ? el('div', { class: 'lesson-hint' }, lesson.hint) : null;
  const overlay = el('div', { class: 'overlay', hidden: true });
  const stage = el('div', { class: 'stage' }, image, video, canvas, fpsLabel, hint);
  root.replaceChildren(el('div', { class: 'play' }, stage, overlay));
  for (const node of [image, video]) if (node) node.style.filter = `brightness(${settings.brightness})`;

  const player = new SongPlayer(settings.volume, settings.sfxVolume);
  const renderer = new Renderer(canvas);
  await options.loadAudio(player);

  const resize = (): void => {
    const scale = Math.min(innerWidth / VIEW_W, innerHeight / VIEW_H);
    stage.style.width = `${VIEW_W * scale}px`;
    stage.style.height = `${VIEW_H * scale}px`;
    canvas.width = Math.round(VIEW_W * scale * devicePixelRatio);
    canvas.height = Math.round(VIEW_H * scale * devicePixelRatio);
  };
  resize();
  addEventListener('resize', resize);

  let match: Match;
  let popup: Popup | null = null;
  let missAt = -Infinity;
  let damageAt = -Infinity;
  const fx: Fx[] = [];
  const down = [false, false, false, false, false];
  let frame = 0;
  let timer = 0;
  let nextFrame = 0;
  let frames = 0;
  let fpsSince = performance.now();
  let closed = false;

  /** Audio time -> chart time. */
  const clock = (at: number): number => player.time(at) - settings.audioOffset;

  const addFx = (effect: Fx): void => {
    while (fx.length && (fx.length >= 24 || effect.at - fx[0]!.at > FX_LIFE)) fx.shift();
    fx.push(effect);
  };

  const react = (j: Judgement, button: number): void => {
    const guard = j.phase === 'guard';
    popup = { at: j.time, rating: j.rating };
    if (j.link) {
      // The strum carries on through a chain joint: a lighter kick than a press.
      addFx({ at: j.time, kind: 'press', button: -1, guard });
      player.sfx('hit');
      if (settings.vibration) input.rumble(0.1, 0.25, 40);
      return;
    }
    addFx({ at: j.time, kind: j.rating === 'miss' ? 'miss' : 'hit', button: j.note.button ?? button, guard, rating: j.rating });
    if (j.rating === 'miss') {
      missAt = j.time;
      player.sfx('miss');
      if (j.phase !== 'charge') {
        player.stumble();
        if (settings.vibration) input.rumble(0.8, 0.4, 140);
      }
      return;
    }
    if (!guard && j.phase !== 'charge') damageAt = j.time;
    player.sfx(guard ? 'guard' : j.rating === 'great' ? 'great' : 'hit');
    if (settings.vibration) input.rumble(0.15, guard ? 0.6 : 0.35, 55);
  };

  const input = new Input(canvas, {
    press(at, button, directional) {
      if (!player.playing || settings.autoplay) return;
      const t = clock(at);
      const target = match.pending(t, button);
      const note = target < 0 ? undefined : chart.notes[target];
      const guard = note ? note.button !== undefined : chart.phases[phaseIndexAt(chart.phases, t)]?.type === 'guard';
      // Outside guarding, arrows and the d-pad only steer.
      if (directional && !guard) return;
      down[button < 0 ? 4 : button] = true;
      addFx({ at: t, kind: 'press', button, guard });
      const aim = input.aim();
      const hit = match.press(t, button, aim, directional);
      if (hit) return react(hit, button);
      if (note && !guard && !match.onLine(t, aim)) addFx({ at: t, kind: 'stray', button, guard });
      player.sfx('press');
    },
    release(at, button, directional) {
      down[button < 0 ? 4 : button] = false;
      // Letting go of an arrow must not end a note strummed with a button.
      if (!player.playing || settings.autoplay || directional) return;
      const broken = match.release(clock(at), button);
      if (broken) react(broken, button);
    },
    pause: () => (overlay.hidden ? pause() : void resume()),
  });

  const syncVideo = (t: number): void => {
    if (!video) return;
    const want = (t + settings.audioOffset - options.video!.offset) / 1000;
    if (!player.playing || want < 0 || want >= video.duration) {
      if (!video.paused) video.pause();
      return;
    }
    if (video.paused) {
      video.currentTime = want;
      void video.play().catch(() => {});
      return;
    }
    // Seeking again before a seek lands would freeze the picture.
    if (video.seeking) return;
    const drift = want - video.currentTime;
    if (Math.abs(drift) > 0.5) video.currentTime = want;
    else {
      // Close small gaps by speed, which is invisible; a seek is not.
      const rate = Math.abs(drift) > 0.04 ? 1 + Math.sign(drift) * 0.06 : 1;
      if (video.playbackRate !== rate) video.playbackRate = rate;
    }
  };

  const step = (now: number): void => {
    player.sync();
    const t = clock(now);
    let aim = input.aim();
    if (settings.autoplay) {
      const auto = match.autoplay(t);
      for (const hit of auto.hits) {
        const button = hit.note.button ?? 0;
        addFx({ at: hit.time, kind: 'press', button, guard: hit.phase === 'guard' });
        react(hit, button);
      }
      aim = auto.aim;
    }
    for (const missed of match.update(t, aim)) react(missed, -1);
    syncVideo(t);
    renderer.draw({
      t,
      match,
      aim,
      scroll: settings.scroll,
      playerName: settings.playerName,
      rivalName: options.rival,
      popup,
      missAt,
      damageAt,
      fx,
      down,
    });
    if (match.result) finish();
  };

  const tick = (): void => {
    if (closed || !player.playing) return;
    const now = performance.now();
    if (now >= nextFrame) {
      // Advance on a fixed grid so the average matches the cap.
      nextFrame = settings.fps ? Math.max(nextFrame + 1000 / settings.fps, now) : now;
      frames++;
      step(now);
      if (settings.showFps && now - fpsSince >= 500) {
        fpsLabel.textContent = `${Math.round((frames * 1000) / (now - fpsSince))} fps`;
        frames = 0;
        fpsSince = now;
      }
    }
    schedule();
  };

  // Uncapped runs on animation frames (Chromium's own limit is off). A cap cannot:
  // an animation frame that draws nothing stalls the next one. So caps use a timer
  // for long gaps and spin on message events for the last few milliseconds.
  const spinner = new MessageChannel();
  spinner.port1.onmessage = tick;
  const schedule = (): void => {
    if (closed || !player.playing) return;
    if (!settings.fps) {
      frame = requestAnimationFrame(tick);
      return;
    }
    const wait = nextFrame - performance.now();
    if (wait > 6) timer = window.setTimeout(tick, wait - 5);
    else spinner.port2.postMessage(null);
  };

  const halt = (): void => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    down.fill(false);
  };

  const run = async (from: number): Promise<void> => {
    halt();
    overlay.hidden = true;
    await player.play(from);
    if (closed) return;
    nextFrame = performance.now();
    schedule();
  };

  const restart = async (): Promise<void> => {
    match = new Match(chart);
    match.noFail = settings.noFail || options.from !== undefined || lesson !== undefined;
    if (settings.wideAim) match.tolerance = AIM_TOLERANCE * 1.5;
    popup = null;
    missAt = damageAt = -Infinity;
    fx.length = 0;
    const first = chart.notes[0]?.t ?? 0;
    const from = options.from ?? Math.min(0, first - LEAD_IN);
    if (options.from !== undefined) {
      // Skip everything before the test position without penalty.
      chart.notes.forEach((n, i) => {
        if (n.t < from) match.done[i] = 1;
      });
    }
    await run(from);
  };

  const close = (then = options.onExit): void => {
    closed = true;
    halt();
    input.dispose();
    removeEventListener('resize', resize);
    removeEventListener('blur', pause);
    spinner.port1.close();
    void player.close();
    then();
  };

  const menu = (title: string, lines: string[], actions: [string, () => void][], art?: 'win' | 'lose'): void => {
    overlay.replaceChildren(
      ...(art ? [el('img', { class: 'result-art', src: `assets/${art}.png`, alt: '' })] : []),
      el('h2', {}, title),
      ...lines.map((line) => el('p', {}, line)),
      ...actions.map(([label, onclick]) => el('button', { onclick }, label)),
    );
    overlay.hidden = false;
    overlay.querySelector('button')?.focus();
  };

  const resume = async (): Promise<void> => {
    // Nothing to resume before a lesson's card is dismissed or after the song.
    if (!match || match.result) return;
    // Back up a little to give a run-up into the next note.
    await run(player.time(performance.now()) - 1500);
  };

  const pause = (): void => {
    if (!player.playing || match.result) return;
    halt();
    if (match.hold) match.release(clock(performance.now()), match.hold.button);
    player.pause();
    video?.pause();
    menu('PAUSED', [`${options.title} — ${chart.name}${chart.side ? ` · Side ${chart.side}` : ''}`], [
      ['Resume', () => void resume()],
      ['Retry', () => void restart()],
      ['Quit', () => close()],
    ]);
  };

  const lessonResult = (step: Lesson): void => {
    const { counts } = match;
    const hits = counts.great + counts.good + counts.ok;
    const bars = chart.notes.reduce((sum, note) => sum + barCount(note), 0);
    const lines = [`You hit ${hits} of ${bars}.`, ...(match.drops ? [`${match.drops} long note(s) let go early.`] : [])];
    const replay: [string, () => void] = ['Replay', () => void restart()];
    const quit: [string, () => void] = ['Quit tutorial', () => close()];
    const onward: [string, () => void] = [step.next ? 'Next lesson' : 'Finish', () => close(step.next)];
    if (step.passed(match)) menu('NICE!', lines, [onward, replay, quit], 'win');
    else menu('LET’S TRY THAT AGAIN', lines, [replay, [step.next ? 'Skip' : 'Finish anyway', onward[1]], quit], 'lose');
  };

  const finish = (): void => {
    halt();
    player.pause();
    video?.pause();
    if (lesson) return lessonResult(lesson);
    const { counts } = match;
    const phase = chart.phases[phaseIndexAt(chart.phases, clock(performance.now()))]?.type;
    const lines = [
      `Score ${match.score}   Rank ${match.result === 'lose' ? '—' : match.grade}`,
      `Great ${counts.great}  Good ${counts.good}  OK ${counts.ok}  Miss ${counts.miss}`,
      `Accuracy ${(match.accuracy * 100).toFixed(1)}%   Max combo ${match.maxCombo}`,
    ];
    if (match.result === 'lose' && phase && isLinePhase(phase)) lines.push(`Lost during ${phase.toUpperCase()}`);
    if (settings.autoplay) lines.push('Autoplay');
    menu(
      match.result === 'win' ? 'YOU WIN!' : 'YOU LOSE',
      lines,
      [
        ['Retry', () => void restart()],
        ['Back', () => close()],
      ],
      match.result === 'win' ? 'win' : 'lose',
    );
  };

  addEventListener('blur', pause);
  if (lesson) {
    menu(lesson.heading, lesson.text, [
      ['Start', () => void restart()],
      ['Quit tutorial', () => close()],
    ]);
  } else await restart();
}
