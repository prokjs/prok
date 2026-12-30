// The bridge the preload script exposes to the game window.
import type { Song } from './chart.ts';

/** File types that can become a song on their own. A video also becomes the backdrop. */
export const AUDIO_TYPES = ['mp3', 'ogg', 'wav', 'flac', 'm4a'];
export const VIDEO_TYPES = ['mp4', 'webm', 'avi', 'mkv', 'mov', 'flv', 'wmv', 'mpg', 'm4v'];

export const isVideoFile = (path: string): boolean => VIDEO_TYPES.includes(path.slice(path.lastIndexOf('.') + 1).toLowerCase());

export interface LibraryEntry {
  song: Song;
  /** file:// URL of the song folder, with trailing slash. */
  url: string;
}

export interface NewSong {
  audio: string;
  video?: string;
  bg?: string;
  title: string;
  artist: string;
  creator: string;
  bpm: number;
  offset: number;
  /** Detect the beats from the audio and chart them; `bpm` and `offset` are ignored. */
  auto?: boolean;
}

export interface Imported {
  id: string;
  warning?: string;
}

export interface Api {
  list(): Promise<LibraryEntry[]>;
  pickFile(kind: 'import' | 'audio' | 'video' | 'image'): Promise<string | null>;
  pathForFile(file: File): string;
  /** Translates every difficulty in the beatmap set. */
  importOsz(path: string): Promise<Imported>;
  /** Makes a playable song from an audio or video file alone. */
  importMedia(path: string): Promise<Imported>;
  importPackage(path: string): Promise<Imported>;
  createSong(info: NewSong): Promise<Imported>;
  /** New charts for every difficulty; with a seed code, the ones that code stands for. */
  retranslate(id: string, seed?: string): Promise<void>;
  saveSong(song: Song): Promise<void>;
  exportSong(id: string): Promise<boolean>;
  deleteSong(id: string): Promise<void>;
  readAudio(id: string): Promise<Uint8Array<ArrayBuffer>>;
  openSongsFolder(): Promise<void>;
  toggleFullscreen(): Promise<void>;
  quit(): Promise<void>;
}
