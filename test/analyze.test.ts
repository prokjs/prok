import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYSIS_RATE, analyzeAudio } from '../src/core/analyze.ts';
import { isHold } from '../src/core/chart.ts';
import { findSections } from '../src/core/structure.ts';
import type { Bar } from '../src/core/structure.ts';
import { busyTrack, clickTrack, tuneTrack } from './signals.ts';

/** Distance from `t` to the nearest point of a grid. */
const offGrid = (t: number, origin: number, step: number): number => Math.abs(t - origin - Math.round((t - origin) / step) * step);

test('finds tempo and places hits on the beats', () => {
  for (const bpm of [96, 128, 171]) {
    const beat = 60000 / bpm;
    const { bpm: found, offset, levels } = analyzeAudio(clickTrack(bpm, 30));
    assert.equal(found, bpm);
    assert.ok(offGrid(offset, 500, beat) < 25, `${bpm}: offset ${offset}`);
    const [easy, normal, hard] = levels;
    for (const level of levels) {
      for (const hit of level.hits) assert.ok(offGrid(hit.t, 500, beat / 2) < 20, `${bpm}: ${level.version} hit ${hit.t}`);
    }
    assert.ok(easy!.hits.length > 15, `${bpm}: easy too sparse`);
    assert.ok(normal!.hits.length >= easy!.hits.length && hard!.hits.length > easy!.hits.length * 1.5, `${bpm}: levels not denser`);
    assert.ok(hard!.hits.some((h) => offGrid(h.t, 500, beat) > beat / 3), `${bpm}: no off-beats on hard`);
  }
});

/** Share of hits that are neither on a beat nor halfway between. */
const minor = (hits: { t: number }[], beat: number): number => hits.filter((h) => offGrid(h.t, 500, beat / 2) > beat / 6).length / hits.length;

test('harder levels pick up the small beats that easier ones leave out', () => {
  const beat = 500;
  const [easy, normal, hard, insane] = analyzeAudio(busyTrack(120, 30, 4)).levels;
  assert.equal(minor(easy!.hits, beat), 0);
  assert.equal(minor(normal!.hits, beat), 0);
  assert.ok(minor(hard!.hits, beat) > 0.15, `hard ${minor(hard!.hits, beat)}`);
  assert.ok(insane!.hits.length > hard!.hits.length * 1.2, `${insane!.hits.length} vs ${hard!.hits.length}`);
  for (const hit of insane!.hits) assert.ok(offGrid(hit.t, 500, beat / 4) < 25, `insane hit ${hit.t}`);
});

test('a swung rhythm is charted in triplets', () => {
  const hard = analyzeAudio(busyTrack(110, 30, 3)).levels[2]!;
  const third = 60000 / 110 / 3;
  for (const hit of hard.hits) assert.ok(offGrid(hit.t, 500, third) < 30, `hit ${hit.t}`);
  assert.ok(hard.hits.filter((h) => offGrid(h.t, 500, third * 3) > third / 2).length > hard.hits.length * 0.3);
});

test('notes and long notes follow the melody', () => {
  const tune = [62, 66, 69, 74, 71, 67, 64, 62, 69, 73];
  const beat = 500;
  const insane = analyzeAudio(tuneTrack(120, tune, 2)).levels.at(-1)!;
  for (const [n, pitch] of tune.entries()) {
    const at = 500 + n * 2 * beat;
    const hit = insane.hits.find((h) => Math.abs(h.t - at) < 40);
    assert.ok(hit, `no note where the melody moves, ${at}`);
    assert.equal(hit.pitch, pitch, `pitch at ${at}`);
    assert.ok(isHold(hit), `not held at ${at}`);
  }
});

test('a sustained tone between beats becomes a long note', () => {
  const samples = clickTrack(120, 8);
  // A held chord from 8 s to 14 s, after the drums stop.
  const out = new Float32Array(16 * ANALYSIS_RATE);
  out.set(samples);
  for (let i = 8 * ANALYSIS_RATE; i < 14 * ANALYSIS_RATE; i++) out[i] = Math.sin((2 * Math.PI * 440 * i) / ANALYSIS_RATE) * 0.6;
  const hard = analyzeAudio(out).levels.at(-1)!;
  const note = hard.hits.find((h) => Math.abs(h.t - 8000) < 80);
  assert.ok(note && isHold(note), JSON.stringify(note));
});

test('silence has no beats', () => {
  assert.throws(() => analyzeAudio(new Float32Array(10 * ANALYSIS_RATE)), /No beats/);
});

test('a recording that speeds up and slows down is followed beat by beat', () => {
  // Kicks whose spacing drifts between 128 and 152 BPM, as a live take does.
  const times = [0.5];
  while (times.at(-1)! < 39) times.push(times.at(-1)! + 60 / (140 + 12 * Math.sin(times.length / 9)));
  const samples = new Float32Array(40 * ANALYSIS_RATE);
  for (const at of times) {
    const from = Math.round(at * ANALYSIS_RATE);
    for (let i = 0; i < 0.12 * ANALYSIS_RATE; i++) samples[from + i] = Math.sin((2 * Math.PI * 90 * i) / ANALYSIS_RATE) * (1 - i / (0.12 * ANALYSIS_RATE)) ** 2;
  }
  const { levels, timing } = analyzeAudio(samples);
  const normal = levels[1]!.hits;
  const near = normal.filter((h) => times.some((t) => Math.abs(h.t - t * 1000) < 40));
  assert.ok(normal.length > 40 && near.length > normal.length * 0.95, `${near.length} of ${normal.length} on a kick`);
  assert.ok(timing.length > 10, 'one tempo point per bar');
});

test('line notes follow the lead and guard marks the drums', () => {
  // A tune on the off-beats over kicks on the beats.
  const samples = new Float32Array(30 * ANALYSIS_RATE);
  for (let n = 0; n < 58; n++) {
    const from = Math.round((0.5 + n * 0.5) * ANALYSIS_RATE);
    for (let i = 0; i < 0.12 * ANALYSIS_RATE; i++) samples[from + i] = Math.sin((2 * Math.PI * 90 * i) / ANALYSIS_RATE) * 0.6 * (1 - i / (0.12 * ANALYSIS_RATE)) ** 2;
  }
  for (let n = 0; n < 56; n++) {
    const from = Math.round((0.75 + n * 0.5) * ANALYSIS_RATE);
    const hz = 440 * 2 ** (((n % 5) * 2) / 12);
    for (let i = 0; i < 0.2 * ANALYSIS_RATE; i++) samples[from + i] = samples[from + i]! + Math.sin((2 * Math.PI * hz * i) / ANALYSIS_RATE) * 0.4 * Math.min(1, i / 100);
  }
  const normal = analyzeAudio(samples).levels[1]!;
  const share = (hits: { t: number }[], from: number): number => hits.filter((h) => offGrid(h.t, from, 500) < 40).length / hits.length;
  assert.ok(share(normal.hits, 750) > 0.8, `lead ${share(normal.hits, 750)}`);
  assert.ok(share(normal.guard, 500) > 0.8, `drums ${share(normal.guard, 500)}`);
});

test('parts of a song that come back are named for it', () => {
  // Quiet opening, then verse / chorus twice over, and a quiet close.
  const part = (pitch: number, loud: number, count: number): Omit<Bar, 't'>[] =>
    Array.from({ length: count }, () => ({
      chroma: Array.from({ length: 48 }, (_, i) => (i % 12 === pitch ? 1 : 0.02)),
      bands: Array.from({ length: 8 }, (_, i) => loud * (8 - i) + pitch),
      loud,
    }));
  const verse = part(2, 0.3, 8);
  const chorus = part(7, 0.9, 8);
  const bars = [...part(0, 0.1, 4), ...verse, ...chorus, ...verse, ...chorus, ...part(11, 0.12, 4)].map((bar, i) => ({ ...bar, t: i * 2000 }));
  assert.deepEqual(
    findSections(bars).map((s) => [s.t / 2000, s.kind]),
    [[0, 'intro'], [4, 'verse'], [12, 'chorus'], [20, 'verse'], [28, 'chorus'], [36, 'outro']],
  );
});
