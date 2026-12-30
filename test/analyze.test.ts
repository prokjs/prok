import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANALYSIS_RATE, analyzeAudio } from '../src/core/analyze.ts';
import { isHold } from '../src/core/chart.ts';
import { parseOsu, toOsu } from '../src/core/osu.ts';
import { clickTrack } from './signals.ts';

/** Distance from `t` to the nearest point of a grid. */
const offGrid = (t: number, origin: number, step: number): number => Math.abs(t - origin - Math.round((t - origin) / step) * step);

test('finds tempo and places hits on the beats', () => {
  for (const bpm of [96, 128, 171]) {
    const beat = 60000 / bpm;
    const { bpm: found, offset, levels } = analyzeAudio(clickTrack(bpm, 30));
    assert.equal(found, bpm);
    assert.ok(offGrid(offset, 500, beat) < 25, `${bpm}: offset ${offset}`);
    const [easy, normal, hard] = levels;
    for (const hit of easy!.hits) assert.ok(offGrid(hit.t, 500, beat) < 20, `${bpm}: easy hit ${hit.t}`);
    for (const level of levels) {
      for (const hit of level.hits) assert.ok(offGrid(hit.t, 500, beat / 2) < 20, `${bpm}: ${level.version} hit ${hit.t}`);
    }
    assert.ok(easy!.hits.length > 15, `${bpm}: easy too sparse`);
    assert.ok(normal!.hits.length >= easy!.hits.length && hard!.hits.length > easy!.hits.length * 1.5, `${bpm}: levels not denser`);
    assert.ok(hard!.hits.some((h) => offGrid(h.t, 500, beat) > beat / 3), `${bpm}: no off-beats on hard`);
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
  const map = { title: 'T', artist: 'A', creator: 'C', version: 'Hard', timing: [{ t: 120, beatLength: 500, meter: 4 }], hits: [{ t: 620, end: 620 }, { t: 1120, end: 1620 }] };
  const parsed = parseOsu(toOsu(map));
  assert.deepEqual(parsed.hits, map.hits);
  assert.deepEqual(parsed.timing, map.timing);
});
