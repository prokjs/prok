// Synthetic music for the beat detection tests.
import { ANALYSIS_RATE } from '../src/core/analyze.ts';

function mixer(seconds: number): { out: Float32Array; burst(at: number, length: number, wave: (s: number) => number): void; hiss(): number } {
  const out = new Float32Array(Math.round(seconds * ANALYSIS_RATE));
  let noise = 7;
  return {
    out,
    burst(at, length, wave) {
      const from = Math.round(at * ANALYSIS_RATE);
      const count = Math.min(out.length - from, Math.round(length * ANALYSIS_RATE));
      for (let i = 0; i < count; i++) out[from + i] = out[from + i]! + wave(i / ANALYSIS_RATE) * (1 - i / count) ** 2;
    },
    hiss() {
      noise = (Math.imul(noise, 1103515245) + 12345) | 0;
      return (noise >>> 16) / 32768 - 1;
    },
  };
}

/** A kick on every beat and a quieter hat halfway between, starting at `start` seconds. */
export function clickTrack(bpm: number, seconds: number, start = 0.5): Float32Array {
  const { out, burst, hiss } = mixer(seconds);
  const beat = 60 / bpm;
  for (let t = start; t < seconds - 0.2; t += beat) {
    burst(t, 0.12, (s) => Math.sin(2 * Math.PI * 90 * s) * 0.8);
    burst(t + beat / 2, 0.04, () => hiss() * 0.3);
  }
  return out;
}

/** Kicks on the beat with soft hats on every `division` of a beat in between. */
export function busyTrack(bpm: number, seconds: number, division: number, start = 0.5): Float32Array {
  const { out, burst, hiss } = mixer(seconds);
  const beat = 60 / bpm;
  for (let t = start; t < seconds - 0.2; t += beat) {
    burst(t, 0.1, (s) => Math.sin(2 * Math.PI * 90 * s) * 0.8);
    for (let i = 1; i < division; i++) burst(t + (beat * i) / division, 0.03, () => hiss() * 0.15);
  }
  return out;
}

/** A lead tone playing the MIDI notes `tune`, `beats` long each, over a quiet kick. */
export function tuneTrack(bpm: number, tune: number[], beats: number, start = 0.5): Float32Array {
  const beat = 60 / bpm;
  const length = beats * beat;
  const { out, burst } = mixer(start + tune.length * length + 1);
  for (let t = start; t < start + tune.length * length; t += beat) burst(t, 0.1, (s) => Math.sin(2 * Math.PI * 90 * s) * 0.4);
  for (const [n, pitch] of tune.entries()) {
    const hz = 440 * 2 ** ((pitch - 69) / 12);
    const from = Math.round((start + n * length) * ANALYSIS_RATE);
    for (let i = 0; i < Math.round(length * 0.95 * ANALYSIS_RATE); i++) {
      const s = i / ANALYSIS_RATE;
      out[from + i] = out[from + i]! + (Math.sin(2 * Math.PI * hz * s) + Math.sin(4 * Math.PI * hz * s) * 0.4) * 0.35 * Math.min(1, s * 100);
    }
  }
  return out;
}
