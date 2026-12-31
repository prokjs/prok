// Song folders on disk: <userData>/songs/<id>/{song.json, audio, video, background}.

import { execFile } from 'node:child_process';
import { randomInt, createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzip, zip } from 'fflate';
import type { Unzipped, Zippable } from 'fflate';
import ffmpegPath from 'ffmpeg-static';
import { ANALYSIS_RATE, analyzeAudio, songSections } from '../core/analyze.ts';
import type { Analysis } from '../core/analyze.ts';
import { isSafeName, validateSong } from '../core/chart.ts';
import type { Chart, Song } from '../core/chart.ts';
import { barLines, parseSeedCode, translate } from '../core/convert.ts';
import { parseOsu } from '../core/osu.ts';
import type { OsuMap } from '../core/osu.ts';
import { isVideoFile } from '../core/api.ts';
import type { Imported, LibraryEntry, NewSong } from '../core/api.ts';

/** Source beatmaps, one per difficulty, kept so a song can be re-translated. */
const SOURCE = /^source-\d+\.osu$/;
const PLAYABLE_VIDEO = /Video: (h264|vp8|vp9|av1)\b/;

function unzipAsync(data: Uint8Array, wanted: (name: string) => boolean): Promise<Unzipped> {
  const { promise, resolve, reject } = Promise.withResolvers<Unzipped>();
  unzip(data, { filter: (f) => wanted(f.name) }, (err, files) => (err ? reject(err) : resolve(files)));
  return promise;
}

const zipKey = (name: string): string => name.replace(/\\/g, '/').toLowerCase();

function songId(artist: string, title: string, version: string): string {
  const slug = `${artist} - ${title} ${version}`
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} _-]+/gu, '')
    .trim()
    .slice(0, 60);
  const hash = createHash('sha1').update(`${artist}\0${title}\0${version}`).digest('hex').slice(0, 8);
  return `${slug} ${hash}`.trim();
}

/** File name used inside a song folder for an asset from elsewhere. */
function assetName(stem: string, source: string): string {
  return stem + extname(source).toLowerCase().replace(/[^.a-z0-9]/g, '');
}

function runFfmpeg(args: string[]): Promise<{ ok: boolean; log: string }> {
  const { promise, resolve } = Promise.withResolvers<{ ok: boolean; log: string }>();
  execFile(ffmpegPath as unknown as string, ['-hide_banner', '-y', ...args], { maxBuffer: 1 << 26, windowsHide: true }, (err, _out, log) =>
    resolve({ ok: !err, log }),
  );
  return promise;
}

/** Copies a video into the song folder in a format the game window can play. */
async function importVideo(source: string, dir: string): Promise<string | undefined> {
  // With no output ffmpeg exits non-zero, but still prints the stream info.
  const { log } = await runFfmpeg(['-i', source]);
  const ext = extname(source).toLowerCase();
  if ((ext === '.mp4' || ext === '.webm') && PLAYABLE_VIDEO.test(log)) {
    await copyFile(source, join(dir, `video${ext}`));
    return `video${ext}`;
  }
  // Only these containers store presentation times. Stream-copying H.264 out of AVI or
  // FLV would show B-frames out of order, so everything else is re-encoded.
  const codec =
    ['.mp4', '.m4v', '.mov', '.mkv'].includes(ext) && /Video: h264\b/.test(log)
      ? ['-c:v', 'copy']
      : // A keyframe every 48 frames keeps seeking quick.
        ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-g', '48', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'];
  const { ok } = await runFfmpeg(['-i', source, '-an', ...codec, '-movflags', '+faststart', join(dir, 'video.mp4')]);
  return ok ? 'video.mp4' : undefined;
}

/**
 * A video's sound may start a moment after its picture; this pads it so that audio
 * time and video time agree.
 */
const ALIGN_TO_VIDEO = ['-af', 'aresample=async=1:first_pts=0'];

/** The whole song as mono samples for beat detection. */
function decodeAudio(path: string): Promise<Float32Array> {
  const { promise, resolve, reject } = Promise.withResolvers<Float32Array>();
  const align = isVideoFile(path) ? ALIGN_TO_VIDEO : [];
  const args = ['-hide_banner', '-v', 'error', '-i', path, '-vn', ...align, '-ac', '1', '-ar', String(ANALYSIS_RATE), '-f', 'f32le', '-'];
  execFile(ffmpegPath as unknown as string, args, { encoding: 'buffer', maxBuffer: 1 << 28, windowsHide: true }, (err, out) => {
    if (err) return reject(new Error('Could not read any sound from that file'));
    // Copy out so the float view starts on a 4-byte boundary.
    resolve(new Float32Array(new Uint8Array(out.subarray(0, out.length - (out.length % 4))).buffer));
  });
  return promise;
}

/**
 * The beatmaps with the sections heard in their audio, so that turns change where
 * the song does. Left as they are when the audio cannot be read.
 */
async function withSections(maps: OsuMap[], audio: string): Promise<OsuMap[]> {
  try {
    const samples = await decodeAudio(audio);
    const end = (samples.length / ANALYSIS_RATE) * 1000;
    const sections = songSections(samples, barLines(maps.at(-1)!.timing, 0, end).map((bar) => bar.t));
    return maps.map((map) => ({ ...map, sections }));
  } catch (error) {
    console.warn(`No sections for ${audio}:`, error);
    return maps;
  }
}

/** The charts of one difficulty. All of a song's difficulties share one seed. */
function variations(map: OsuMap, seed: number): Chart[] {
  return translate(map, seed).map((chart) => ({ ...chart, difficulty: map.version }));
}

const newSeed = (): number => randomInt(2 ** 31);

export class Library {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  dir(id: string): string {
    if (!isSafeName(id)) throw new Error('Bad song id');
    return join(this.root, id);
  }

  async load(id: string): Promise<Song> {
    const song = validateSong(JSON.parse(await readFile(join(this.dir(id), 'song.json'), 'utf8')));
    song.id = id;
    return song;
  }

  async list(): Promise<LibraryEntry[]> {
    await mkdir(this.root, { recursive: true });
    const entries: LibraryEntry[] = [];
    for (const d of await readdir(this.root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      try {
        entries.push({ song: await this.load(d.name), url: `${pathToFileURL(this.dir(d.name)).href}/` });
      } catch (error) {
        console.warn(`Skipping song folder "${d.name}":`, error);
      }
    }
    return entries.sort((a, b) => a.song.title.localeCompare(b.song.title));
  }

  async save(song: Song): Promise<void> {
    validateSong(song);
    const file = join(this.dir(song.id), 'song.json');
    await writeFile(`${file}.tmp`, JSON.stringify(song));
    await rename(`${file}.tmp`, file);
  }

  /**
   * Translates every difficulty of a beatmap set. Difficulties sharing an audio
   * file become one song; a set with several audio files becomes several songs.
   */
  async importOsz(path: string): Promise<Imported> {
    const archive = await readFile(path);
    const beatmaps = await unzipAsync(archive, (n) => n.toLowerCase().endsWith('.osu'));
    const parsed: { map: OsuMap; source: Uint8Array }[] = [];
    for (const [file, source] of Object.entries(beatmaps)) {
      try {
        parsed.push({ map: parseOsu(new TextDecoder().decode(source)), source });
      } catch (error) {
        console.warn(`Skipping ${file}:`, error);
      }
    }
    if (parsed.length === 0) throw new Error('No playable beatmap in this .osz');
    parsed.sort((a, b) => a.map.hits.length - b.map.hits.length);

    const sets = Map.groupBy(parsed, (p) => zipKey(p.map.audio));
    let first = '';
    let warning: string | undefined;
    for (const [audioKey, difficulties] of sets) {
      const map = difficulties.at(-1)!.map;
      const videoMap = difficulties.find((d) => d.map.video !== undefined)?.map;
      const bgName = difficulties.find((d) => d.map.bg !== undefined)?.map.bg;
      const wanted = new Set([map.audio, videoMap?.video, bgName].filter((n) => n !== undefined).map(zipKey));
      const files = await unzipAsync(archive, (n) => wanted.has(zipKey(n)));
      const byKey = new Map(Object.entries(files).map(([name, data]) => [zipKey(name), data]));
      const audio = byKey.get(audioKey);
      if (!audio) throw new Error(`The .osz is missing its audio file "${map.audio}"`);

      const id = songId(map.artist, map.title, sets.size > 1 ? `${map.creator} ${audioKey}` : map.creator);
      const dir = this.dir(id);
      await mkdir(dir, { recursive: true });
      const kept = await this.load(id).then(
        (s) => s.charts.filter((c) => c.origin === 'editor'),
        () => [],
      );
      const beat = map.timing[0]!;
      const seed = newSeed();
      const song_audio = assetName('audio', map.audio);
      await writeFile(join(dir, song_audio), audio);
      const sectioned = await withSections(difficulties.map((d) => d.map), join(dir, song_audio));
      const song: Song = {
        format: 1,
        id,
        title: map.title,
        artist: map.artist,
        creator: map.creator,
        source: 'osu!',
        audio: song_audio,
        videoOffset: videoMap?.videoOffset ?? 0,
        bpm: Math.round((60000 / beat.beatLength) * 1000) / 1000,
        offset: Math.round(beat.t),
        charts: [...sectioned.flatMap((m) => variations(m, seed)), ...kept],
      };
      for (const name of await readdir(dir)) if (SOURCE.test(name)) await rm(join(dir, name));
      for (const [i, d] of difficulties.entries()) await writeFile(join(dir, `source-${i}.osu`), d.source);

      const bg = bgName === undefined ? undefined : byKey.get(zipKey(bgName));
      if (bg) {
        song.bg = assetName('bg', bgName!);
        await writeFile(join(dir, song.bg), bg);
      }
      const video = videoMap === undefined ? undefined : byKey.get(zipKey(videoMap.video!));
      if (video) {
        const raw = join(dir, assetName('raw', videoMap!.video!));
        await writeFile(raw, video);
        song.video = await importVideo(raw, dir);
        await rm(raw, { force: true });
        if (!song.video) warning = 'The background video could not be converted.';
      }
      await this.save(song);
      first ||= id;
    }
    return { id: first, warning };
  }

  /** Charts for every level of detected beats. */
  private chartBeats(song: Song, analysis: Analysis, seed: number): Chart[] {
    const { timing, sections } = analysis;
    const { title, artist, creator, audio } = song;
    return analysis.levels.flatMap((level) =>
      variations({ title, artist, creator, audio, videoOffset: 0, od: 5, timing, sections, ...level }, seed),
    );
  }

  /** New charts for every difficulty; with a `code`, the ones another player got. */
  async retranslate(id: string, code?: string): Promise<void> {
    const seed = code === undefined ? newSeed() : parseSeedCode(code);
    const song = await this.load(id);
    if (song.source === 'audio') {
      // Listen again, so improvements to beat detection reach songs already added.
      const analysis = analyzeAudio(await decodeAudio(join(this.dir(id), song.audio)));
      song.bpm = analysis.bpm;
      song.offset = analysis.offset;
      song.charts = [...this.chartBeats(song, analysis, seed), ...song.charts.filter((c) => c.origin === 'editor')];
      return this.save(song);
    }
    const names = (await readdir(this.dir(id))).filter((n) => SOURCE.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (names.length === 0) throw new Error('This song has no beatmap to translate. Import the .osz again.');
    const maps = await Promise.all(names.map(async (name) => parseOsu(await readFile(join(this.dir(id), name), 'utf8'))));
    const charts = (await withSections(maps, join(this.dir(id), song.audio))).flatMap((map) => variations(map, seed));
    song.charts = [...charts, ...song.charts.filter((c) => c.origin === 'editor')];
    await this.save(song);
  }

  /** A song from nothing but a music or video file, named "Artist - Title". */
  async importMedia(path: string): Promise<Imported> {
    const name = basename(path, extname(path));
    const dash = name.indexOf(' - ');
    return this.create({
      audio: path,
      artist: dash > 0 ? name.slice(0, dash).trim() : 'Unknown artist',
      title: dash > 0 ? name.slice(dash + 3).trim() : name,
      creator: 'Auto',
      bpm: 120,
      offset: 0,
      auto: true,
    });
  }

  async create(info: NewSong): Promise<Imported> {
    const id = songId(info.artist, info.title, info.creator);
    // Analyse first, so an unreadable file leaves no half-made song behind.
    const analysis = info.auto ? analyzeAudio(await decodeAudio(info.audio)) : null;
    // A video given as the music supplies both the sound and, unless another is chosen, the picture.
    const fromVideo = isVideoFile(info.audio);
    const videoSource = info.video ?? (fromVideo ? info.audio : undefined);
    const dir = this.dir(id);
    await mkdir(dir, { recursive: true });
    const kept = await this.load(id).then(
      (s) => (analysis ? s.charts.filter((c) => c.origin === 'editor') : s.charts),
      () => [],
    );
    const song: Song = {
      format: 1,
      id,
      title: info.title,
      artist: info.artist,
      creator: info.creator,
      source: analysis ? 'audio' : 'editor',
      audio: fromVideo ? 'audio.ogg' : assetName('audio', info.audio),
      videoOffset: 0,
      bpm: analysis?.bpm ?? info.bpm,
      offset: analysis?.offset ?? info.offset,
      charts: kept,
    };
    if (analysis) song.charts = [...this.chartBeats(song, analysis, newSeed()), ...kept];
    if (fromVideo) {
      const { ok } = await runFfmpeg(['-i', info.audio, '-vn', ...ALIGN_TO_VIDEO, '-c:a', 'libvorbis', '-q:a', '6', join(dir, song.audio)]);
      if (!ok) throw new Error('Could not read any sound from that file');
    } else await copyFile(info.audio, join(dir, song.audio));
    if (info.bg) {
      song.bg = assetName('bg', info.bg);
      await copyFile(info.bg, join(dir, song.bg));
    }
    let warning: string | undefined;
    if (videoSource) {
      song.video = await importVideo(videoSource, dir);
      if (!song.video) warning = 'The background video could not be converted.';
    }
    await this.save(song);
    return { id, warning };
  }

  /** Imports a .prok package shared by another player. Only files song.json names are written. */
  async importPackage(path: string): Promise<Imported> {
    const archive = await readFile(path);
    const manifest = (await unzipAsync(archive, (n) => n === 'song.json'))['song.json'];
    if (!manifest) throw new Error('Not a Prok song package');
    const song = validateSong(JSON.parse(new TextDecoder().decode(manifest)));
    const assets = [song.audio, song.video, song.bg].filter((n) => n !== undefined);
    const files = await unzipAsync(archive, (n) => SOURCE.test(n) || assets.includes(n));
    for (const name of assets) if (!files[name]) throw new Error(`Package is missing ${name}`);

    song.id = songId(song.artist, song.title, `${song.creator} ${song.source}`);
    const dir = this.dir(song.id);
    await mkdir(dir, { recursive: true });
    for (const [name, data] of Object.entries(files)) await writeFile(join(dir, basename(name)), data);
    await this.save(song);
    return { id: song.id };
  }

  async exportPackage(id: string, dest: string): Promise<void> {
    const song = await this.load(id);
    const dir = this.dir(id);
    const files: Zippable = {};
    const sources = (await readdir(dir)).filter((n) => SOURCE.test(n));
    for (const name of ['song.json', ...sources, song.audio, song.video, song.bg]) {
      if (name === undefined) continue;
      // Media is already compressed; only deflate the text.
      files[name] = [await readFile(join(dir, name)), { level: /\.(json|osu)$/.test(name) ? 6 : 0 }];
    }
    const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
    zip(files, (err, out) => (err ? reject(err) : resolve(out)));
    await writeFile(dest, await promise);
  }
}
