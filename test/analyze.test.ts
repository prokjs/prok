import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYSIS_RATE, analyzeAudio } from '../src/core/analyze.ts';
import { isHold } from '../src/core/chart.ts';
import { parseOsu, toOsu } from '../src/core/osu.ts';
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

test('detected maps survive being written as .osu', () => {
  const map = {
    title: 'T', artist: 'A', creator: 'C', version: 'Hard', minGap: 85,
    timing: [{ t: 120, beatLength: 500, meter: 4 }],
    hits: [{ t: 620, end: 620, pitch: 62 }, { t: 1120, end: 1620, pitch: 0 }],
  };
  const parsed = parseOsu(toOsu(map));
  assert.deepEqual(parsed.hits, map.hits);
  assert.deepEqual(parsed.timing, map.timing);
  assert.equal(parsed.minGap, 85);
});
