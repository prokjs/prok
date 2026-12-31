import assert from 'node:assert/strict';
import { test } from 'node:test';
import { angleAt, angleDiff, barCount, barStarts, isHold, isLinePhase, phaseIndexAt, validateSong } from '../src/core/chart.ts';
import type { Chart, Song } from '../src/core/chart.ts';
import { CHART_VERSION, STYLES, parseSeedCode, seedCode, translate } from '../src/core/convert.ts';
import { bendTrace, chainNote, normalizeNotes, paintPhase } from '../src/core/edit.ts';
import { AIM_STICKY, AIM_TOLERANCE, Match, WINDOWS } from '../src/core/engine.ts';
import { parseOsu } from '../src/core/osu.ts';
import type { OsuMap } from '../src/core/osu.ts';
import { LESSONS, lessonPassed, synthBacking } from '../src/core/tutorial.ts';

const osu = (objects: string, timing = '1000,500,4,2,1,60,1,0'): string => `osu file format v14
[General]
AudioFilename: a.mp3
[Metadata]
Title:T
Artist:A
Creator:C
Version:V
[Difficulty]
SliderMultiplier:1.4
[Events]
0,0,"bg.jpg",0,0
Video,250,"video.avi"
[TimingPoints]
${timing}
[HitObjects]
${objects}
`;

/** `bars` bars of quarter notes at 120 BPM, with a slider opening every bar. */
function longMap(bars: number): OsuMap {
  const lines: string[] = [];
  for (let i = 0; i < bars * 4; i++) {
    const t = 1000 + i * 500;
    lines.push(i % 4 === 0 ? `0,0,${t},2,0,L|1:1,1,70` : `0,0,${t},1,0`);
  }
  return parseOsu(osu(lines.join('\n')));
}

test('slider length follows tempo and the inherited velocity in force', () => {
  const map = parseOsu(osu('0,0,1000,2,0,L|1:1,1,140\n0,0,3000,2,0,L|1:1,2,140', '1000,500,4,2,1,60,1,0\n2000,-50,4,2,1,60,0,0'));
  assert.deepEqual(map.hits, [
    { t: 1000, end: 1500 },
    { t: 3000, end: 3500 },
  ]);
  assert.equal(map.video, 'video.avi');
  assert.equal(map.videoOffset, 250);
  assert.equal(map.bg, 'bg.jpg');
});

test('spinners and mania holds keep their end times', () => {
  const map = parseOsu(osu('0,0,1000,8,0,2400\n0,0,3000,128,0,3600:0:0:0:0:'));
  assert.deepEqual(map.hits.map((h) => h.end), [2400, 3600]);
});

test('rejects files that are not beatmaps or have nothing to play', () => {
  assert.throws(() => parseOsu('hello'), /Not an \.osu/);
  assert.throws(() => parseOsu(osu('')), /no hit objects/);
  assert.throws(() => parseOsu(osu('0,0,1,1,0', '')), /no tempo/);
});

test('translation gives four variations covering all five stages', () => {
  const charts = translate(longMap(48), 7);
  assert.deepEqual(charts.map((c) => `${c.name} ${c.side}`), STYLES.flatMap((s) => [`${s.name} A`, `${s.name} B`]));
  for (const chart of charts) {
    const order = chart.phases.map((p) => p.type).filter((type, i, all) => type !== all[i - 1]);
    assert.deepEqual(order.slice(0, 2), ['intro', 'charge'], chart.name);
    assert.deepEqual(order.slice(-2), ['harmony', 'end'], chart.name);
    assert.ok(order.includes('attack') && order.includes('guard'), chart.name);
    for (let i = 1; i < chart.phases.length; i++) assert.equal(chart.phases[i]!.start, chart.phases[i - 1]!.end);
  }
});

test('the two sides share the song, with attacking and guarding swapped', () => {
  const charts = translate(longMap(48), 9);
  const swapped = { attack: 'guard', guard: 'attack' } as Record<string, string>;
  for (let i = 0; i < charts.length; i += 2) {
    const a = charts[i]!;
    const b = charts[i + 1]!;
    assert.deepEqual(b.phases, a.phases.map((p) => ({ ...p, type: swapped[p.type] ?? p.type })), a.name);
    for (const chart of [a, b]) validateSong(songOf([chart]));
  }
  assert.throws(() => validateSong(songOf([{ ...charts[0]!, side: 'C' as 'A' }])), /side/);
});

test('generated notes are playable: spaced, not overlapping, guard marks only while guarding', () => {
  // A stream far denser than a person should have to follow.
  const dense = parseOsu(osu(Array.from({ length: 1200 }, (_, i) => `0,0,${1000 + i * 60},1,0`).join('\n')));
  for (const map of [dense, longMap(48)]) {
    for (const chart of translate(map, 3)) {
      const style = STYLES.find((s) => s.name === chart.name)!;
      let prev: Chart['notes'][number] | undefined;
      for (const note of chart.notes) {
        const phase = chart.phases[phaseIndexAt(chart.phases, note.t)]!;
        assert.equal(note.button === undefined, isLinePhase(phase.type), `${chart.name} ${note.t}`);
        if (note.button !== undefined) assert.equal(note.end, note.t);
        if (prev) {
          assert.ok(note.t >= prev.end, `${chart.name} overlap at ${note.t}`);
          if (isHold(prev)) assert.ok(note.t - prev.end >= 90, `${chart.name} no time to release at ${note.t}`);
          // Switching between line and guard has its own, separate quiet gap.
          const switched = (note.button === undefined) !== (prev.button === undefined);
          const min = switched ? 280 : note.button === undefined ? style.minGap : style.guardGap;
          assert.ok(note.t - (switched ? prev.end : prev.t) >= min, `${chart.name} too dense at ${note.t}`);
        }
        prev = note;
      }
    }
  }
});

/** A wall of eighth notes, the kind of map that would otherwise be pure mashing. */
const streamMap = (): OsuMap =>
  parseOsu(osu(Array.from({ length: 640 }, (_, i) => `0,0,${1000 + i * 180},1,0`).join('\n'), '1000,360,4,2,1,60,1,0'));

test('streams weave the line and mix in holds instead of straight mashing', () => {
  for (const chart of translate(streamMap(), 4)) {
    const attack = chart.phases.filter((p) => p.type === 'attack');
    assert.ok(attack.length > 0);
    for (const phase of attack) {
      const notes = chart.notes.filter((n) => n.t >= phase.start && n.t < phase.end);
      const angles: number[] = [];
      for (let t = notes[0]!.t; t <= notes.at(-1)!.end; t += 50) angles.push(angleAt(chart.trace, t));
      assert.ok(Math.max(...angles) - Math.min(...angles) >= 30, `${chart.name} straight line at ${phase.start}`);
      assert.ok(notes.some(isHold), `${chart.name} only taps at ${phase.start}`);
    }
  }
});

test('guarding keeps changing direction', () => {
  for (const map of [streamMap(), longMap(48)]) {
    for (const chart of translate(map, 9)) {
      const buttons = chart.notes.flatMap((n) => (n.button === undefined ? [] : [n.button]));
      assert.equal(new Set(buttons).size, 4, chart.name);
      const changes = buttons.filter((b, i) => i > 0 && b !== buttons[i - 1]).length;
      assert.ok(changes / (buttons.length - 1) > 0.6, `${chart.name} repeats too much`);
      assert.ok(!buttons.some((b, i) => i > 1 && b === buttons[i - 1] && b === buttons[i - 2]), `${chart.name} three in a row`);
    }
  }
});

test('one missed mark in a fast run does not drag the following presses with it', () => {
  const marks = [0, 1, 2].map((i) => ({ t: 1000 + i * 120, end: 1000 + i * 120, button: i }));
  const guard = new Match(chartWith('guard', marks));
  assert.equal(guard.press(1120, 1, null)?.note.t, 1120, 'the matching mark, not the one before it');
  const line = new Match(chartWith('attack', marks.map(({ t }) => ({ t, end: t }))));
  assert.equal(line.press(1120, 0, 0)?.note.t, 1120);
  const late = new Match(chartWith('attack', [{ t: 1000, end: 1000 }, { t: 1090, end: 1090 }]));
  assert.equal(late.press(1060, 0, 0)?.note.t, 1000, 'a slightly late press still counts for its own note');
});

test('the trace line can be followed: little movement inside a timing window, never faster than the style', () => {
  for (const chart of [longMap(48), streamMap()].flatMap((map) => translate(map, 11))) {
    const style = STYLES.find((s) => s.name === chart.name)!;
    for (const note of chart.notes) {
      if (note.button !== undefined) continue;
      assert.ok(angleDiff(angleAt(chart.trace, note.t - WINDOWS.good), angleAt(chart.trace, note.t)) < 40, `${chart.name} ${note.t}`);
    }
    for (let k = 1; k < chart.trace.length; k++) {
      const [t0, a0] = chart.trace[k - 1]!;
      const [t1, a1] = chart.trace[k]!;
      assert.ok(t1 > t0);
      // Jumps are only allowed while the line is hidden (during guard).
      const visible = [t0, (t0 + t1) / 2].every((t) => {
        const p = chart.phases[phaseIndexAt(chart.phases, t)];
        return p && isLinePhase(p.type);
      });
      if (visible) assert.ok((Math.abs(a1 - a0) / (t1 - t0)) * 1000 <= style.turnRate + 1, `${chart.name} at ${t0}`);
    }
  }
});

test('a detected song keeps its fast rhythm, and the line turns with its melody', () => {
  // Sixteenth notes in bursts, rising for two bars then falling for two.
  const hits = Array.from({ length: 96 }, (_, i) => {
    const t = 1000 + Math.floor(i / 4) * 1000 + (i % 4) * 125;
    const step = Math.floor(i / 4) % 8;
    return { t, end: t, pitch: 60 + 2 * (step < 4 ? step : 8 - step) };
  });
  const map: OsuMap = { ...longMap(1), timing: [{ t: 1000, beatLength: 500, meter: 4 }], hits, minGap: 85 };
  const classic = translate(map, 3)[0]!;
  const played = classic.notes.reduce((sum, n) => sum + barCount(n), 0);
  assert.ok(played > hits.length * 0.85, `thinned to ${played}`);

  const pitchAt = new Map(hits.map((h) => [h.t, h.pitch]));
  let agree = 0;
  let turns = 0;
  // A chain turns at its joints, so measure each bar from just after its corner.
  const line = classic.notes.filter((n) => n.button === undefined).flatMap(barStarts);
  for (let i = 1; i < line.length; i++) {
    const rise = pitchAt.get(line[i]!)! - pitchAt.get(line[i - 1]!)!;
    const turn = angleAt(classic.trace, line[i]! + 60) - angleAt(classic.trace, line[i - 1]! + 60);
    // Only where the melody moved after a gap long enough to turn in.
    if (!rise || line[i]! - line[i - 1]! < 400 || !turn) continue;
    turns++;
    if (Math.sign(turn) === Math.sign(rise)) agree++;
  }
  assert.ok(turns > 3 && agree / turns > 0.9, `${agree} of ${turns}`);
});

test('notes come in many lengths, hardly any a bare tap, like the original charts', () => {
  // Beats with some gaps of two and three beats between them.
  const times: number[] = [];
  for (let t = 1000, i = 0; i < 200; i++) times.push((t += [500, 500, 1000, 500, 1500, 250, 250][i % 7]!));
  const map = parseOsu(osu(times.map((t) => `0,0,${t},1,0`).join('\n')));
  for (const chart of translate(map, 6)) {
    const lengths = chart.notes
      .filter((n) => n.button === undefined)
      .flatMap((n) => barStarts(n).map((start, i) => ((n.joints?.[i] ?? n.end) - start) / 500));
    const share = (test: (length: number) => boolean): number => lengths.filter(test).length / lengths.length;
    assert.ok(share((x) => x === 0) < 0.05, `${chart.name} bare taps ${share((x) => x === 0)}`);
    // Virtuoso fuses close notes into longer ones, so it has fewer short ones.
    assert.ok(share((x) => x > 0 && x < 0.6) > 0.1, `${chart.name} short`);
    assert.ok(share((x) => x >= 0.6 && x < 1.2) > 0.1, `${chart.name} medium`);
    assert.ok(share((x) => x >= 1.2) > 0.1, `${chart.name} long`);
    assert.ok(lengths.filter((x, i) => i > 0 && Math.abs(x - lengths[i - 1]!) > 0.15).length / lengths.length > 0.45, `${chart.name} same length over and over`);
  }
});

test('the line curves while long notes are held', () => {
  const map = parseOsu(osu(Array.from({ length: 80 }, (_, i) => `0,0,${1000 + i * 1500},1,0`).join('\n')));
  for (const chart of translate(map, 8)) {
    const long = chart.notes.filter((n) => n.button === undefined && n.end - n.t >= 750);
    const bent = long.filter((n) => {
      const start = angleAt(chart.trace, n.t);
      for (let t = n.t; t <= n.end; t += 50) if (angleDiff(angleAt(chart.trace, t), start) >= 20) return true;
      return false;
    });
    assert.ok(long.length > 5 && bent.length / long.length > 0.6, `${chart.name}: ${bent.length} of ${long.length}`);
  }
});

test('some presses carry a chain of bars, and the line turns where they join', () => {
  const times = Array.from({ length: 200 }, (_, i) => 1000 + i * 500);
  const map = parseOsu(osu(times.map((t) => `0,0,${t},1,0`).join('\n')));
  for (const chart of translate(map, 12)) {
    const line = chart.notes.filter((n) => n.button === undefined);
    const chains = line.filter((n) => n.joints);
    const share = chains.length / line.length;
    assert.ok(share > 0.3 && share < 0.65, `${chart.name} chains ${share}`);
    let turned = 0;
    let joints = 0;
    for (const chain of chains) {
      for (const joint of chain.joints!) {
        joints++;
        if (angleDiff(angleAt(chart.trace, joint - 150), angleAt(chart.trace, joint + 150)) >= 20) turned++;
      }
    }
    assert.ok(turned / joints > 0.85, `${chart.name} turned at ${turned} of ${joints}`);
    validateSong(songOf([chart]));
  }
});

test('the seed on any chart rebuilds that exact chart', () => {
  // The last seed wraps past 32 bits in the later variations.
  for (const seed of [0, 123456, 0xffffffff]) {
    const charts = translate(longMap(24), seed);
    for (const [i, chart] of charts.entries()) {
      assert.equal(seedCode(chart), `P${CHART_VERSION}-${seed}`, chart.name);
      assert.deepEqual(translate(longMap(24), parseSeedCode(seedCode(chart)!))[i], chart);
    }
  }
  const [chart] = translate(longMap(8), 5);
  assert.equal(seedCode({ ...chart!, origin: 'editor' }), undefined);
  assert.equal(seedCode({ ...chart!, generator: undefined }), undefined);
  assert.equal(parseSeedCode(` p${CHART_VERSION}-77 `), 77);
  for (const bad of ['', '77', 'P1-', `P${CHART_VERSION}-4294967296`, `P${CHART_VERSION}--1`]) assert.throws(() => parseSeedCode(bad), /not a seed/, bad);
  assert.throws(() => parseSeedCode(`P${CHART_VERSION + 1}-77`), /different version/);
});

test('turns change where the song does: attack on the chorus, guard into it', () => {
  // 40 bars of 2 s: intro 4, verse 8, pre-chorus 4, chorus 8, verse 8, chorus 4, outro 4.
  const marks = [[0, 'intro'], [4, 'verse'], [12, 'prechorus'], [16, 'chorus'], [24, 'verse'], [32, 'chorus'], [36, 'outro']] as const;
  const hits = Array.from({ length: 320 }, (_, i) => ({ t: 1000 + i * 250, end: 1000 + i * 250 })).filter((h) => h.t % 1000 === 0);
  const guard = hits.map((h) => ({ t: h.t + 500, end: h.t + 500 }));
  const map: OsuMap = {
    ...longMap(1), timing: [{ t: 1000, beatLength: 500, meter: 4 }], hits, guard, minGap: 85,
    sections: marks.map(([bar, kind]) => ({ t: 1000 + bar * 2000, kind })),
  };
  const classic = translate(map, 3)[0]!;
  const phaseAt = (bar: number): string => classic.phases[phaseIndexAt(classic.phases, 1000 + bar * 2000 + 100)]!.type;
  assert.equal(phaseAt(0), 'charge');
  for (const bar of [12, 15]) assert.equal(phaseAt(bar), 'guard', `pre-chorus bar ${bar}`);
  for (const bar of [16, 23]) assert.equal(phaseAt(bar), 'attack', `chorus bar ${bar}`);
  assert.equal(phaseAt(4), 'guard', 'the rival opens a verse');
  assert.equal(phaseAt(39), 'end');
  assert.ok(classic.phases.some((p) => p.type === 'harmony'));
  // Every turn starts on one of the song's bar lines.
  for (const phase of classic.phases.slice(1)) assert.equal((phase.start - 1000) % 2000, 0, `${phase.type} at ${phase.start}`);
  // Line turns are played from the lead, guard turns from the drums.
  for (const note of classic.notes) {
    const onDrum = guard.some((h) => h.t === note.t);
    assert.equal(onDrum, note.button !== undefined, `${note.t}`);
  }
});

test('short songs still translate', () => {
  for (const objects of ['0,0,1000,1,0', '0,0,0,1,0\n0,0,500,1,0', '0,0,1000,1,0\n0,0,9000,1,0']) {
    for (const chart of translate(parseOsu(osu(objects)), 1)) {
      assert.ok(chart.notes.length > 0);
      validateSong(songOf([chart]));
    }
  }
});

const songOf = (charts: Chart[]): Song => ({
  format: 1, id: 'x', title: 'T', artist: 'A', creator: 'C', source: 'editor',
  audio: 'audio.mp3', videoOffset: 0, bpm: 120, offset: 0, charts,
});

test('a perfect run of every variation wins with the enemy down', () => {
  for (const chart of translate(longMap(32), 5)) {
    const match = new Match(chart);
    for (let t = 0; !match.result && t < 200_000; t += 16) {
      const { aim } = match.autoplay(t);
      match.update(t, aim);
    }
    assert.equal(match.result, 'win', chart.name);
    assert.equal(match.counts.miss, 0, chart.name);
    assert.equal(match.counts.great, chart.notes.reduce((sum, n) => sum + barCount(n), 0), chart.name);
    assert.equal(match.enemy, 0, chart.name);
    assert.equal(match.life, 1, chart.name);
  }
});

const chartWith = (type: Chart['phases'][number]['type'], notes: Chart['notes']): Chart => ({
  name: 'x', origin: 'editor', seed: 1, speed: 200, missDamage: 0.05,
  phases: [{ type, start: 0, end: 60_000 }], notes, trace: [[0, 0]],
});

test('a line note needs the aim on the line, and can be corrected inside the window', () => {
  const match = new Match(chartWith('attack', [{ t: 1000, end: 1000 }]));
  assert.equal(match.press(1000, 0, 90), null);
  assert.equal(match.press(1000, 0, null), null);
  assert.equal(match.press(1020, 0, 0, true), null, 'arrow keys steer, they do not strum');
  assert.equal(match.press(1040, 0, 30)?.rating, 'great');
});

test('timing windows grade the press', () => {
  const rating = (delta: number): string | undefined =>
    new Match(chartWith('attack', [{ t: 1000, end: 1000 }])).press(1000 + delta, 0, 0)?.rating;
  assert.equal(rating(-WINDOWS.great), 'great');
  assert.equal(rating(WINDOWS.good), 'good');
  assert.equal(rating(-WINDOWS.ok), 'ok');
  assert.equal(rating(WINDOWS.ok + 1), undefined);
});

test('a hold pays out for how long it was held on the line', () => {
  const run = (act: (m: Match) => void): number => {
    const match = new Match(chartWith('attack', [{ t: 1000, end: 2000 }]));
    match.press(1000, 1, 0);
    act(match);
    return 1 - match.enemy;
  };
  const full = run((m) => void m.update(2000, 0));
  const released = run((m) => m.release(1500, 1));
  const strayed = run((m) => {
    m.update(1200, 180);
    m.update(1500, 180);
    m.update(2000, 0);
  });
  const brieflyOff = run((m) => {
    m.update(1200, 180);
    m.update(1300, 0);
    m.update(2000, 0);
  });
  assert.equal(full, 1);
  assert.ok(released < full && released > strayed);
  assert.equal(brieflyOff, full);
});

test('one press plays a whole chain, and letting go early breaks the rest of it', () => {
  const chain = (): Match => new Match(chartWith('attack', [{ t: 1000, end: 2500, joints: [1500, 2000] }]));

  const full = chain();
  full.press(1000, 1, 0);
  assert.deepEqual([1600, 2100, 2500].flatMap((t) => full.update(t, 0)).map((j) => [j.time, j.link]), [[1500, true], [2000, true]]);
  assert.equal(full.release(2500, 1), null);
  assert.deepEqual([full.counts.great, full.counts.miss, full.combo, full.drops], [3, 0, 3, 0]);
  assert.ok(Math.abs(full.enemy) < 1e-9, `enemy ${full.enemy}`);

  const early = chain();
  early.press(1000, 1, 0);
  early.update(1600, 0);
  assert.equal(early.release(1700, 1)?.rating, 'miss');
  assert.deepEqual([early.counts.great, early.counts.miss, early.combo, early.drops], [2, 1, 0, 1]);
  assert.ok(Math.abs(early.life - 0.55) < 1e-9, 'one hit of damage however many bars are lost');

  // Releasing on time between two frames still credits the bars it passed.
  const between = chain();
  between.press(1000, 1, 0);
  assert.equal(between.release(2450, 1), null);
  assert.equal(between.counts.great, 3);

  const missed = chain();
  missed.update(5000, 0);
  assert.equal(missed.counts.miss, 3);
  assert.ok(Math.abs(missed.life - 0.55) < 1e-9);
});

test('the aim has slack, and once on the line it takes more to come off', () => {
  const fresh = (): Match => new Match(chartWith('attack', [{ t: 1000, end: 2000 }]));
  assert.equal(fresh().press(1000, 0, AIM_TOLERANCE)?.rating, 'great');
  assert.equal(fresh().press(1000, 0, AIM_TOLERANCE + 1), null);

  const match = fresh();
  match.update(900, 0);
  assert.ok(match.onLine(1000, AIM_TOLERANCE + AIM_STICKY), 'still locked on');
  assert.ok(!match.onLine(1000, AIM_TOLERANCE + AIM_STICKY + 1));
  match.update(950, 180);
  assert.ok(!match.onLine(1000, AIM_TOLERANCE + 1), 'the slack is lost with the line');
});

test('the editor chains a note onto the one before it', () => {
  const chart = chartWith('attack', [{ t: 1000, end: 1200 }, { t: 1500, end: 1500 }, { t: 2000, end: 2400 }]);
  assert.ok(!chainNote(chart, 1000, 50), 'nothing before the first note');
  assert.ok(chainNote(chart, 1500, 50));
  assert.ok(chainNote(chart, 2000, 50));
  assert.deepEqual(chart.notes, [{ t: 1000, end: 2400, joints: [1500, 2000] }]);
  validateSong(songOf([chart]));
  assert.throws(() => validateSong(songOf([chartWith('attack', [{ t: 1000, end: 2000, joints: [2000] }])])), /joints/);
  chart.phases = paintPhase(chart.phases, 'guard', 0, 60_000);
  normalizeNotes(chart);
  assert.equal(chart.notes[0]!.joints, undefined);
});

test('guard marks need the matching button', () => {
  const match = new Match(chartWith('guard', [{ t: 1000, end: 1000, button: 2 }, { t: 2000, end: 2000, button: 3 }]));
  assert.equal(match.press(1000, 2, null, true)?.rating, 'great');
  assert.equal(match.press(2000, 0, null)?.rating, 'miss');
  assert.ok(Math.abs(match.life - 0.55) < 1e-9);
});

test('misses hurt in attack and guard but not while charging or in the end phase', () => {
  for (const [type, hurts] of [['charge', false], ['attack', true], ['guard', true], ['harmony', true], ['end', false]] as const) {
    const match = new Match(chartWith(type, [{ t: 1000, end: 1000, button: type === 'guard' ? 0 : undefined }]));
    const before = match.life;
    match.update(2000, null);
    assert.equal(match.counts.miss, 1);
    assert.equal(match.life < before, hurts, type);
  }
});

test('running out of life loses unless no-fail is on', () => {
  const notes = Array.from({ length: 20 }, (_, i) => ({ t: 1000 + i * 500, end: 1000 + i * 500 }));
  for (const noFail of [false, true]) {
    const match = new Match(chartWith('attack', notes));
    match.noFail = noFail;
    match.update(30_000, null);
    assert.equal(match.result, noFail ? null : 'lose');
  }
});

test('every tutorial lesson is valid and can be passed with a perfect run', () => {
  for (const { heading, chart } of LESSONS) {
    validateSong(songOf([chart]));
    const match = new Match(chart);
    for (let t = 0; !match.result && t < 100_000; t += 16) {
      const { aim } = match.autoplay(t);
      match.update(t, aim);
    }
    const bars = chart.notes.reduce((sum, n) => sum + barCount(n), 0);
    assert.equal(match.counts.great, bars, heading);
    assert.equal(match.drops, 0, heading);
    assert.ok(lessonPassed(chart, bars, match.drops), heading);
    for (const note of chart.notes) {
      // The line must be standing still when a press is due.
      if (note.button === undefined) assert.ok(angleDiff(angleAt(chart.trace, note.t - 50), angleAt(chart.trace, note.t)) < 6, `${heading} ${note.t}`);
    }
    const audio = synthBacking(chart, 8000);
    assert.ok(audio.length / 8 >= chart.phases.at(-1)!.end, heading);
    assert.ok(audio.every((s) => Math.abs(s) <= 1) && audio.some((s) => s !== 0), heading);
  }
});

test('tapping long notes instead of holding them does not pass a lesson', () => {
  const { chart } = LESSONS[1]!;
  const match = new Match(chart);
  for (const note of chart.notes) {
    match.press(note.t, 0, angleAt(chart.trace, note.t));
    match.release(note.t + 50, 0);
  }
  assert.equal(match.drops, chart.notes.length);
  assert.equal(lessonPassed(chart, chart.notes.length, match.drops), false);
});

test('painting a phase splits the timeline and notes follow it', () => {
  const chart = chartWith('charge', [{ t: 1000, end: 1400 }, { t: 5000, end: 5000 }]);
  chart.phases = paintPhase(chart.phases, 'attack', 4000, 60_000);
  chart.phases = paintPhase(chart.phases, 'guard', 500, 60_000);
  assert.deepEqual(chart.phases, [
    { type: 'charge', start: 0, end: 500 },
    { type: 'guard', start: 500, end: 4000 },
    { type: 'attack', start: 4000, end: 60_000 },
  ]);
  normalizeNotes(chart);
  assert.deepEqual(chart.notes, [{ t: 1000, end: 1000, button: 1 }, { t: 5000, end: 5000 }]);
  chart.phases = paintPhase(chart.phases, 'attack', 500, 60_000);
  assert.equal(chart.phases.length, 2);
});

test('bending the trace turns everything after the playhead', () => {
  const chart = chartWith('attack', []);
  chart.trace = [[0, 0], [3000, 90]];
  const original = angleAt(chart.trace, 750);
  bendTrace(chart, 1000, 30);
  assert.equal(angleAt(chart.trace, 750), original);
  assert.equal(angleAt(chart.trace, 4000), 120);
});

test('shared song files cannot name paths outside their folder', () => {
  const chart = translate(longMap(8), 2)[0]!;
  validateSong(JSON.parse(JSON.stringify(songOf([chart]))));
  for (const audio of ['../x.mp3', 'a/b.mp3', 'C:\\x.mp3', '..']) assert.throws(() => validateSong({ ...songOf([]), audio }), /audio/);
  assert.throws(() => validateSong({ ...songOf([]), video: '..\\v.mp4' }), /video/);
});
