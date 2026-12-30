// Song playback with a smooth clock. AudioContext.currentTime advances in coarse
// steps, which would make the trace line stutter at high frame rates, so song time
// is derived from performance.now() and only slowly corrected toward the audio clock.

export class SongPlayer {
  private readonly ctx = new AudioContext({ latencyHint: 'interactive' });
  private readonly gain = this.ctx.createGain();
  private readonly filter = this.ctx.createBiquadFilter();
  private readonly effects = this.ctx.createGain();
  private readonly noise = this.ctx.createBuffer(1, this.ctx.sampleRate * 0.2, this.ctx.sampleRate);
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  /** performance.now() at which song time 0 is heard. */
  private origin = 0;
  private pausedAt: number | null = 0;

  constructor(volume: number, effectsVolume = 0) {
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 22000;
    this.filter.connect(this.gain).connect(this.ctx.destination);
    this.gain.gain.value = volume;
    this.effects.connect(this.ctx.destination);
    this.effects.gain.value = effectsVolume;
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }

  /** Uses generated mono samples instead of a file (the tutorial's backing track). */
  use(samples: Float32Array<ArrayBuffer>, sampleRate: number): void {
    this.buffer = this.ctx.createBuffer(1, samples.length, sampleRate);
    this.buffer.copyToChannel(samples, 0);
  }

  async load(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    this.buffer = await this.ctx.decodeAudioData(data.buffer);
  }

  get duration(): number {
    return (this.buffer?.duration ?? 0) * 1000;
  }

  get playing(): boolean {
    return this.pausedAt === null;
  }

  /** Where the output device currently is, as a performance.now() for song time 0. */
  private measure(startAt: number): number {
    const stamp = this.ctx.getOutputTimestamp();
    if (stamp.contextTime && stamp.performanceTime) return stamp.performanceTime + (startAt - stamp.contextTime) * 1000;
    return performance.now() + (startAt - this.ctx.currentTime + this.ctx.outputLatency) * 1000;
  }

  private startAt = 0;

  /** Starts so that `from` ms (negative = lead-in) is heard now. */
  async play(from: number): Promise<void> {
    this.stop();
    await this.ctx.resume();
    const source = this.ctx.createBufferSource();
    source.buffer = this.buffer;
    source.connect(this.filter);
    const now = this.ctx.currentTime + 0.05;
    this.startAt = now - from / 1000;
    if (from < 0) source.start(this.startAt);
    else source.start(now, from / 1000);
    this.source = source;
    this.pausedAt = null;
    this.origin = this.measure(this.startAt);
  }

  pause(): void {
    if (this.pausedAt !== null) return;
    this.pausedAt = this.time(performance.now());
    this.source?.stop();
    this.source = null;
  }

  stop(): void {
    this.pause();
    this.pausedAt = 0;
  }

  /** Call once per frame to keep the smooth clock honest. */
  sync(): void {
    if (this.pausedAt !== null) return;
    const error = this.measure(this.startAt) - this.origin;
    this.origin += Math.abs(error) > 80 ? error : error * 0.02;
  }

  /** Song time in ms at a performance.now()/event.timeStamp instant. */
  time(at: number): number {
    return this.pausedAt ?? at - this.origin;
  }

  seek(ms: number): void {
    if (this.pausedAt !== null) this.pausedAt = ms;
    else void this.play(ms);
  }

  /** Muffles the music briefly, the way a fluffed phrase drops out. */
  stumble(): void {
    const f = this.filter.frequency;
    const t = this.ctx.currentTime;
    f.cancelScheduledValues(t);
    f.setValueAtTime(700, t);
    f.exponentialRampToValueAtTime(22000, t + 0.35);
  }

  /** Synthesized press feedback. */
  sfx(kind: 'press' | 'hit' | 'great' | 'guard' | 'miss'): void {
    if (kind === 'press') this.tone('square', 1500, 900, 0.025, 0.06);
    else if (kind === 'miss') this.tone('square', 130, 60, 0.18, 0.16);
    else if (kind === 'guard') {
      this.hiss(0.09, 0.3);
      this.tone('triangle', 260, 90, 0.1, 0.3);
    } else {
      // A plucked fifth, with a sparkle on top for a perfect hit.
      this.tone('sawtooth', 330, 325, 0.13, 0.09);
      this.tone('triangle', 495, 490, 0.13, 0.14);
      this.hiss(0.02, 0.15);
      if (kind === 'great') this.tone('sine', 1320, 1760, 0.16, 0.11);
    }
  }

  private tone(type: OscillatorType, from: number, to: number, length: number, level: number): void {
    const t = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(from, t);
    osc.frequency.exponentialRampToValueAtTime(to, t + length);
    this.envelope(osc, level, length);
    osc.start(t);
    osc.stop(t + length);
  }

  private hiss(length: number, level: number): void {
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    this.envelope(source, level, length);
    source.start(this.ctx.currentTime, 0, length);
  }

  private envelope(node: AudioNode, level: number, length: number): void {
    const t = this.ctx.currentTime;
    const amp = this.ctx.createGain();
    amp.gain.setValueAtTime(level, t);
    amp.gain.exponentialRampToValueAtTime(0.001, t + length);
    node.connect(amp).connect(this.effects);
  }

  async close(): Promise<void> {
    this.stop();
    await this.ctx.close();
  }
}
