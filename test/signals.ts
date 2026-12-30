// Synthetic music for the beat detection tests.
import { ANALYSIS_RATE } from '../src/core/analyze.ts';

/** A kick on every beat and a quieter hat halfway between, starting at `start` seconds. */
export function clickTrack(bpm: number, seconds: number, start = 0.5): Float32Array {
  const out = new Float32Array(Math.round(seconds * ANALYSIS_RATE));
  const beat = 60 / bpm;
  let noise = 7;
  const burst = (at: number, length: number, wave: (s: number) => number): void => {
    const from = Math.round(at * ANALYSIS_RATE);
    const count = Math.min(out.length - from, Math.round(length * ANALYSIS_RATE));
    for (let i = 0; i < count; i++) out[from + i] = out[from + i]! + wave(i / ANALYSIS_RATE) * (1 - i / count) ** 2;
  };
  for (let t = start; t < seconds - 0.2; t += beat) {
    burst(t, 0.12, (s) => Math.sin(2 * Math.PI * 90 * s) * 0.8);
    burst(t + beat / 2, 0.04, () => {
      noise = (Math.imul(noise, 1103515245) + 12345) | 0;
      return ((noise >>> 16) / 32768 - 1) * 0.3;
    });
  }
  return out;
}
