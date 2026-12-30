// Reads the parts of a .osu file that matter here: when things are hit and how long.
// Positions and slider curves are deliberately discarded.

export interface OsuTiming {
  t: number;
  beatLength: number;
  meter: number;
}

export interface OsuMap {
  title: string;
  artist: string;
  creator: string;
  version: string;
  audio: string;
  bg?: string;
  video?: string;
  videoOffset: number;
  od: number;
  /** Uninherited (tempo) points only, sorted. */
  timing: OsuTiming[];
  /** `pitch` is the melody note heard there (MIDI number), 0 for none. */
  hits: { t: number; end: number; pitch?: number }[];
  /**
   * Set on maps detected from audio: the closest notes may be, in ms. Their rhythm
   * and long notes are deliberate, so the translator keeps them as they are.
   */
  minGap?: number;
}

/** Marks a .osu written by the game: hit x positions hold pitches. */
const DETECTED_TAG = 'prok-detected';

const unquote = (s: string): string => s.trim().replace(/^"|"$/g, '');

/** Writes a map back out as a minimal .osu file (used for beats detected from audio). */
export function toOsu(map: Pick<OsuMap, 'title' | 'artist' | 'creator' | 'version' | 'timing' | 'hits' | 'minGap'>): string {
  const line = (s: string): string => s.replace(/[\r\n]+/g, ' ');
  return [
    'osu file format v14',
    '[General]',
    'AudioFilename: audio',
    '[Metadata]',
    `Title:${line(map.title)}`,
    `Artist:${line(map.artist)}`,
    `Creator:${line(map.creator)}`,
    `Version:${line(map.version)}`,
    `Tags:${DETECTED_TAG}`,
    '[Difficulty]',
    `ProkMinGap:${map.minGap ?? 0}`,
    '[TimingPoints]',
    ...map.timing.map((p) => `${p.t},${p.beatLength},${p.meter},2,1,60,1,0`),
    '[HitObjects]',
    // Type 8 (spinner) is the plain way to say "held until".
    ...map.hits.map((h) => (h.end > h.t ? `${h.pitch ?? 0},192,${h.t},8,0,${h.end}` : `${h.pitch ?? 0},192,${h.t},1,0`)),
    '',
  ].join('\n');
}

export function parseOsu(text: string): OsuMap {
  if (!/^\uFEFF?osu file format v\d+/.test(text)) throw new Error('Not an .osu beatmap');
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const head = /^\[(\w+)\]$/.exec(line);
    if (head) sections.set(head[1]!, (current = []));
    else current.push(line);
  }

  const kv = new Map<string, string>();
  for (const name of ['General', 'Metadata', 'Difficulty']) {
    for (const line of sections.get(name) ?? []) {
      const i = line.indexOf(':');
      if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
    }
  }

  let bg: string | undefined;
  let video: string | undefined;
  let videoOffset = 0;
  for (const line of sections.get('Events') ?? []) {
    const f = line.split(',');
    if ((f[0] === 'Video' || f[0] === '1') && f[2]) {
      videoOffset = Number(f[1]) || 0;
      video = unquote(f[2]);
    } else if (f[0] === '0' && f[2]) bg = unquote(f[2]);
  }

  const timing: OsuTiming[] = [];
  const velocity: { t: number; sv: number }[] = [];
  for (const line of sections.get('TimingPoints') ?? []) {
    const f = line.split(',').map(Number);
    const t = f[0]!;
    const beatLength = f[1]!;
    if (!Number.isFinite(t) || !Number.isFinite(beatLength)) continue;
    const uninherited = f[6] === undefined ? beatLength > 0 : f[6] === 1;
    if (uninherited) {
      if (beatLength <= 0) continue;
      timing.push({ t, beatLength, meter: f[2]! > 0 ? f[2]! : 4 });
      velocity.push({ t, sv: 1 });
    } else if (beatLength < 0) {
      velocity.push({ t, sv: Math.min(10, Math.max(0.1, -100 / beatLength)) });
    }
  }
  if (timing.length === 0) throw new Error('Beatmap has no tempo');
  timing.sort((a, b) => a.t - b.t);
  // Stable sort keeps a green line after the red line it shares a timestamp with.
  velocity.sort((a, b) => a.t - b.t);

  const sliderMultiplier = Number(kv.get('SliderMultiplier')) || 1.4;
  const detected = kv.get('Tags') === DETECTED_TAG;
  const hits: OsuMap['hits'] = [];
  let ti = 0;
  let vi = 0;
  const objects = (sections.get('HitObjects') ?? [])
    .map((line) => line.split(','))
    .sort((a, b) => Number(a[2]) - Number(b[2]));
  for (const f of objects) {
    const t = Number(f[2]);
    const type = Number(f[3]);
    if (!Number.isFinite(t) || !Number.isFinite(type)) continue;
    let end = t;
    if (type & 2) {
      while (ti + 1 < timing.length && timing[ti + 1]!.t <= t) ti++;
      while (vi + 1 < velocity.length && velocity[vi + 1]!.t <= t) vi++;
      const sv = velocity[vi] && velocity[vi]!.t <= t ? velocity[vi]!.sv : 1;
      const slides = Number(f[6]) || 1;
      const length = Number(f[7]) || 0;
      end = t + (length / (sliderMultiplier * 100 * sv)) * timing[ti]!.beatLength * slides;
    } else if (type & 8) {
      end = Number(f[5]) || t;
    } else if (type & 128) {
      // mania hold: endTime:hitSample
      end = Number(f[5]?.split(':')[0]) || t;
    }
    const hit = { t: Math.round(t), end: Math.round(Math.max(t, end)) };
    hits.push(detected ? { ...hit, pitch: Number(f[0]) || 0 } : hit);
  }
  if (hits.length === 0) throw new Error('Beatmap has no hit objects');

  return {
    title: kv.get('Title') ?? 'Untitled',
    artist: kv.get('Artist') ?? 'Unknown',
    creator: kv.get('Creator') ?? 'Unknown',
    version: kv.get('Version') ?? 'Normal',
    audio: kv.get('AudioFilename') ?? '',
    bg,
    video,
    videoOffset,
    od: Number(kv.get('OverallDifficulty') ?? 5),
    timing,
    hits,
    minGap: detected ? Number(kv.get('ProkMinGap')) || undefined : undefined,
  };
}
