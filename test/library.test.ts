import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import ffmpeg from 'ffmpeg-static';
import { ANALYSIS_RATE } from '../src/core/analyze.ts';
import { Library } from '../src/main/library.ts';
import { seedCode } from '../src/core/convert.ts';
import { clickTrack } from './signals.ts';

const osu = (version: string, count: number): Uint8Array =>
  strToU8(`osu file format v14
[General]
AudioFilename: a.mp3
[Metadata]
Title:T
Artist:A
Creator:C
Version:${version}
[TimingPoints]
0,500,4,2,1,60,1,0
[HitObjects]
${Array.from({ length: count }, (_, i) => `0,0,${1000 + i * 500},1,0`).join('\n')}
`);

test('importing a beatmap set translates every difficulty, and keeps doing so', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gw-lib-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const osz = join(root, 'set.osz');
  await writeFile(osz, zipSync({ 'hard.osu': osu('Hard', 80), 'easy.osu': osu('Easy', 40), 'a.mp3': strToU8('audio') }));

  const library = new Library(join(root, 'songs'));
  const { id } = await library.importOsz(osz);
  const expected = ['Easy', 'Hard'].flatMap((d) => ['Classic', 'Duel', 'Virtuoso', 'Overdrive'].flatMap((v) => [`${d} ${v} A`, `${d} ${v} B`]));
  const names = async (lib: Library, song: string): Promise<string[]> =>
    (await lib.load(song)).charts.map((c) => `${c.difficulty} ${c.name} ${c.side}`);
  assert.equal((await library.list()).length, 1);
  assert.deepEqual(await names(library, id), expected);

  await library.retranslate(id);
  assert.deepEqual(await names(library, id), expected);

  // Someone with the same beatmap set types the seed and gets the same charts.
  const code = seedCode((await library.load(id)).charts.at(-1)!)!;
  const rival = new Library(join(root, 'rival'));
  await rival.importOsz(osz);
  await rival.retranslate(id, code);
  assert.deepEqual((await rival.load(id)).charts, (await library.load(id)).charts);
  await assert.rejects(rival.retranslate(id, 'nonsense'), /not a seed/);

  const shared = join(root, 'song.gwsong');
  await library.exportPackage(id, shared);
  const friend = new Library(join(root, 'friend'));
  const received = await friend.importPackage(shared);
  assert.deepEqual(await names(friend, received.id), expected);
  assert.equal((await readdir(friend.dir(received.id))).filter((n) => n.endsWith('.osu')).length, 2);
});

test('an audio file alone becomes a playable song that can be re-translated', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gw-audio-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const audio = join(root, 'Band - Clicks.wav');
  await writeFile(audio, wav(clickTrack(120, 20), ANALYSIS_RATE));

  const library = new Library(join(root, 'songs'));
  const { id } = await library.importMedia(audio);
  const song = await library.load(id);
  assert.equal(`${song.artist}/${song.title}/${song.source}/${song.bpm}`, 'Band/Clicks/audio/120');
  assert.deepEqual([...new Set(song.charts.map((c) => c.difficulty))], ['Easy', 'Normal', 'Hard', 'Insane']);
  assert.ok(song.charts.every((c) => c.notes.length > 5));
  await library.retranslate(id);
  const again = await library.load(id);
  assert.equal(again.charts.length, song.charts.length);
  await library.retranslate(id, seedCode(song.charts[0]!));
  assert.deepEqual((await library.load(id)).charts, song.charts, 'the first seed brings the first charts back');

  await assert.rejects(library.importMedia(join(root, 'missing.mp3')), /Could not read/);
  assert.equal((await library.list()).length, 1);
});

test('a video becomes a song with its own picture behind it, in sync', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gw-video-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clicks = join(root, 'clicks.wav');
  await writeFile(clicks, wav(clickTrack(120, 20), ANALYSIS_RATE));
  const make = (out: string, ...args: string[]): void => void execFileSync(ffmpeg as unknown as string, ['-v', 'error', ...args, join(root, out)]);
  const picture = ['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=15:duration=20'];
  make('Band - Clip.mp4', ...picture, '-i', clicks, '-shortest', '-c:v', 'libx264', '-c:a', 'aac');
  make('silent.mp4', ...picture, '-c:v', 'libx264');

  const library = new Library(join(root, 'songs'));
  const { id, warning } = await library.importMedia(join(root, 'Band - Clip.mp4'));
  const song = await library.load(id);
  assert.equal(warning, undefined);
  assert.equal(`${song.title}/${song.audio}/${song.video}/${song.bpm}`, 'Clip/audio.ogg/video.mp4/120');
  // Clicks start half a second in: the grid must land there despite the lossy re-encode.
  const beat = 60000 / song.bpm;
  assert.ok(Math.abs(song.offset - 500 - Math.round((song.offset - 500) / beat) * beat) < 30, `offset ${song.offset}`);
  assert.ok((await readdir(library.dir(id))).includes('audio.ogg'));

  await assert.rejects(library.importMedia(join(root, 'silent.mp4')), /sound/);
  assert.equal((await library.list()).length, 1);
});

/** 16-bit mono WAV. */
function wav(samples: Float32Array, rate: number): Uint8Array {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + samples.length * 2, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => out.writeInt16LE(Math.round(s * 32767), 44 + i * 2));
  return out;
}
