// Draws one gameplay frame in the original's 480x272 coordinate space.
// The background video sits behind this canvas, so frames start transparent.

import { BUTTON_DIRS, angleAt, angleDiff, isHold, isLinePhase, phaseIndexAt } from '../core/chart.ts';
import type { PhaseType } from '../core/chart.ts';
import { WINDOWS } from '../core/engine.ts';
import type { Match, Rating } from '../core/engine.ts';

export const VIEW_W = 480;
export const VIEW_H = 272;
const CX = VIEW_W / 2;
const CY = VIEW_H / 2;
/** Far enough from the centre to be off-screen in any direction. */
const REACH = 290;
const STEP = 5;
const MAX_POINTS = 200;
const RAD = Math.PI / 180;

const BUTTON_COLORS = ['#3f8fd6', '#e8882a', '#d8283c', '#22a848'];
/** Half the width of the aim fan, radians. */
const CONE_HALF = (32 * Math.PI) / 180;
const RATING_TINT: Record<Rating, string> = { great: '#4dff5e', good: '#ffb02e', ok: '#35d0ff', miss: '#a9a9b8' };
/** Guard marks close in faster than the line scrolls, leaving less time to read them. */
const GUARD_PACE = 1.35;
/** Portrait reactions, ms. */
const HURT_FOR = 700;
const HYPE_FOR = 450;

function picture(name: string): HTMLImageElement {
  const image = new Image();
  image.src = `assets/${name}.png`;
  return image;
}

const moods = (who: string) => ({
  normal: picture(`portrait_${who}`),
  hype: picture(`portrait_${who}_hype`),
  hurt: picture(`portrait_${who}_hurt`),
});

const ART = {
  player: moods('player'),
  rival: moods('rival'),
  mascot: picture('mascot'),
  buttons: ['down', 'right', 'left', 'up'].map((way) => picture(`guard_${way}`)),
  point: picture('attack_point'),
  ring: picture('note_ring'),
  hit: picture('hit_burst'),
  miss: picture('miss_burst'),
  ratings: {
    great: picture('rating_great'),
    good: picture('rating_good'),
    ok: picture('rating_ok'),
    miss: picture('rating_miss'),
  },
};
const PHASE_STYLE: Record<PhaseType, [string, string]> = {
  intro: ['INTRO', '#ffd23a'],
  charge: ['CHARGE', '#4dff6a'],
  attack: ['ATTACK', '#ff7a2a'],
  guard: ['GUARD', '#ffffff'],
  harmony: ['HARMONY', '#fff23a'],
  end: ['END', '#ff5a8a'],
};
const FONT = '"Arial Rounded MT Bold", "Trebuchet MS", sans-serif';

/** A short-lived reaction to input: `press` for any strum, the rest for its outcome. */
export interface Fx {
  at: number;
  kind: 'press' | 'hit' | 'miss' | 'stray';
  /** 0..3, or -1 for "any". */
  button: number;
  guard: boolean;
  rating?: Rating;
}

/** How long any effect stays on screen. */
export const FX_LIFE = 340;

export interface Popup {
  at: number;
  rating: Rating;
}

export interface Scene {
  /** Song time, ms. */
  t: number;
  match: Match;
  aim: number | null;
  scroll: number;
  playerName: string;
  rivalName: string;
  popup: Popup | null;
  /** When a note was last missed, and when the rival was last hit. */
  missAt: number;
  damageAt: number;
  fx: readonly Fx[];
  /** Buttons currently down: 0..3, then "any". */
  down: readonly boolean[];
}

export class Renderer {
  private readonly g: CanvasRenderingContext2D;
  private readonly xs = new Float32Array(MAX_POINTS);
  private readonly ys = new Float32Array(MAX_POINTS);
  private readonly ts = new Float64Array(MAX_POINTS);
  private readonly inLine = new Uint8Array(MAX_POINTS);
  private points = 0;
  private readonly vignette: CanvasGradient;

  constructor(canvas: HTMLCanvasElement) {
    // No `desynchronized`: it bypasses the compositor and pins frames to about 60.
    this.g = canvas.getContext('2d')!;
    // The red edge of a miss.
    this.vignette = this.g.createRadialGradient(CX, CY, 70, CX, CY, 280);
    this.vignette.addColorStop(0, 'rgba(255,20,40,0)');
    this.vignette.addColorStop(1, 'rgba(255,20,40,0.75)');
  }

  draw(scene: Scene): void {
    const g = this.g;
    const canvas = g.canvas;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.setTransform(canvas.width / VIEW_W, 0, 0, canvas.height / VIEW_H, 0, 0);

    const { t, match } = scene;
    const phases = match.chart.phases;
    // Past the last phase the badge keeps showing it.
    const current = phases[phaseIndexAt(phases, t)]?.type ?? (t < 0 ? 'intro' : (phases.at(-1)?.type ?? 'intro'));
    const speed = (match.chart.speed * scene.scroll) / 1000; // px per ms

    const miss = scene.fx.findLast((f) => f.kind === 'miss' && t - f.at >= 0 && t - f.at < 240);
    g.save();
    if (miss) {
      const age = t - miss.at;
      g.globalAlpha = 1 - age / 240;
      g.fillStyle = this.vignette;
      g.fillRect(0, 0, VIEW_W, VIEW_H);
      g.globalAlpha = 1;
      g.translate(Math.sin(age / 11) * 6 * (1 - age / 240), 0);
    }
    this.buildLine(match, t, speed);
    this.drawLine(scene);
    this.drawGuards(scene, speed * GUARD_PACE);
    this.drawAttackPoint(scene, current);
    this.drawFx(scene);
    g.restore();
    if (scene.popup) this.drawPopup(scene.popup, t);
    this.drawHud(scene, current);
    this.drawPad(scene);
  }

  /** Walks forward in time from the attack point, turning with the chart's angle. */
  private buildLine(match: Match, t: number, speed: number): void {
    const { phases, trace } = match.chart;
    const dt = STEP / speed;
    let x = CX;
    let y = CY;
    let n = 0;
    while (n < MAX_POINTS) {
      const time = t + n * dt;
      const phase = phases[phaseIndexAt(phases, time)];
      this.xs[n] = x;
      this.ys[n] = y;
      this.ts[n] = time;
      this.inLine[n] = phase && isLinePhase(phase.type) ? 1 : 0;
      n++;
      if (x < -20 || x > VIEW_W + 20 || y < -20 || y > VIEW_H + 20 || (n - 1) * STEP > REACH * 1.6) break;
      const a = angleAt(trace, time + dt / 2) * RAD;
      x += Math.cos(a) * STEP;
      y += Math.sin(a) * STEP;
    }
    this.points = n;
  }

  /** Adds the part of the line between two song times to the current path. */
  private tracePath(from: number, to: number): void {
    const g = this.g;
    const n = this.points;
    const dt = this.ts[1]! - this.ts[0]!;
    const i0 = Math.max(0, (from - this.ts[0]!) / dt);
    const i1 = Math.min(n - 1, (to - this.ts[0]!) / dt);
    if (i1 < i0) return;
    const lerp = (a: Float32Array, i: number): number => {
      const k = Math.floor(i);
      return k >= n - 1 ? a[n - 1]! : a[k]! + (a[k + 1]! - a[k]!) * (i - k);
    };
    g.moveTo(lerp(this.xs, i0), lerp(this.ys, i0));
    for (let k = Math.floor(i0) + 1; k < i1; k++) g.lineTo(this.xs[k]!, this.ys[k]!);
    g.lineTo(lerp(this.xs, i1), lerp(this.ys, i1));
  }

  private pointAt(time: number): [number, number] | null {
    const n = this.points;
    const i = (time - this.ts[0]!) / (this.ts[1]! - this.ts[0]!);
    if (i < 0 || i >= n - 1) return null;
    const k = Math.floor(i);
    const u = i - k;
    return [this.xs[k]! + (this.xs[k + 1]! - this.xs[k]!) * u, this.ys[k]! + (this.ys[k + 1]! - this.ys[k]!) * u];
  }

  private drawLine(scene: Scene): void {
    const g = this.g;
    const { match, t } = scene;
    const { notes, phases } = match.chart;
    if (this.points < 2) return;
    const harmony = (time: number): boolean => phases[phaseIndexAt(phases, time)]?.type === 'harmony';
    g.lineCap = 'round';
    g.lineJoin = 'round';

    // Thin guide line, one stroke per contiguous visible stretch.
    g.beginPath();
    for (let i = 0; i < this.points - 1; i++) {
      if (!this.inLine[i]) continue;
      g.moveTo(this.xs[i]!, this.ys[i]!);
      g.lineTo(this.xs[i + 1]!, this.ys[i + 1]!);
    }
    g.strokeStyle = 'rgba(30,255,60,0.25)';
    g.lineWidth = 7;
    g.stroke();
    g.strokeStyle = '#2bff55';
    g.lineWidth = 2.5;
    g.stroke();

    const far = this.ts[this.points - 1]!;
    const hold = match.hold;
    for (let i = 0; i < notes.length; i++) {
      const note = notes[i]!;
      if (note.t > far) break;
      if (note.button !== undefined || note.end < t) continue;
      const held = hold?.index === i;
      // Hit taps vanish; missed or dropped bars fade out.
      const spent = match.done[i] === 1 && !held;
      if (spent && !isHold(note)) continue;
      g.globalAlpha = spent ? 0.35 : 1;
      const from = Math.max(note.t, t);
      if (note.end > note.t) {
        g.beginPath();
        this.tracePath(from, note.end);
        g.strokeStyle = held ? '#30ff50' : '#ff4a5a';
        g.lineWidth = 11;
        g.stroke();
        g.strokeStyle = held ? '#d8ffd0' : '#8a3a3c';
        g.lineWidth = 6;
        g.stroke();
        // A notch across the bar where a chain turns into its next one.
        for (const joint of note.joints ?? []) {
          const at = joint > t ? this.pointAt(joint) : null;
          if (!at) continue;
          const a = angleAt(match.chart.trace, joint) * RAD;
          const dx = -Math.sin(a) * 6.5;
          const dy = Math.cos(a) * 6.5;
          g.beginPath();
          g.moveTo(at[0] - dx, at[1] - dy);
          g.lineTo(at[0] + dx, at[1] + dy);
          g.strokeStyle = held ? '#ffffff' : '#ffd8dc';
          g.lineWidth = 2;
          g.stroke();
        }
        if (harmony(note.t)) this.drawWaves(from, note.end, t);
      }
      // A ring marks a press. A hold has one only at its start; its bar just ends.
      const p = note.t >= t ? this.pointAt(note.t) : null;
      if (p) {
        this.sprite(ART.ring, p[0], p[1], 15);
      }
      g.globalAlpha = 1;
    }
  }

  /** The wobbling side strands of a harmony phrase. */
  private drawWaves(from: number, to: number, now: number): void {
    const g = this.g;
    const dt = this.ts[1]! - this.ts[0]!;
    g.strokeStyle = '#7dff70';
    g.lineWidth = 2;
    for (const side of [-1, 1]) {
      g.beginPath();
      let started = false;
      for (let i = 1; i < this.points; i++) {
        const time = this.ts[i]!;
        if (time < from || time > to) continue;
        const dx = this.xs[i]! - this.xs[i - 1]!;
        const dy = this.ys[i]! - this.ys[i - 1]!;
        const off = side * (9 + Math.sin((time - now) / dt + now / 60) * 2.5);
        const x = this.xs[i]! - (dy / STEP) * off;
        const y = this.ys[i]! + (dx / STEP) * off;
        if (started) g.lineTo(x, y);
        else g.moveTo(x, y);
        started = true;
      }
      g.stroke();
    }
  }

  private drawGuards(scene: Scene, speed: number): void {
    const g = this.g;
    const { match, t } = scene;
    const { notes, phases } = match.chart;
    const span = REACH / speed;
    const guarding = [t, t + span / 2].some((time) => phases[phaseIndexAt(phases, time)]?.type === 'guard');
    if (guarding) {
      g.fillStyle = 'rgba(70,170,255,0.55)';
      g.fillRect(0, CY - 0.5, VIEW_W, 1);
      g.fillRect(CX - 0.5, 0, 1, VIEW_H);
    }
    // Farthest first so the next mark is drawn on top.
    let first = 0;
    while (first < notes.length && notes[first]!.t < t - WINDOWS.ok) first++;
    let last = first;
    while (last < notes.length && notes[last]!.t <= t + span) last++;
    for (let i = last - 1; i >= first; i--) {
      const note = notes[i]!;
      if (note.button === undefined || match.done[i]) continue;
      const [dx, dy] = BUTTON_DIRS[note.button]!;
      const d = (note.t - t) * speed;
      this.drawButton(note.button, CX + dx * d, CY + dy * d, 11);
    }
  }

  /** Draws a square sprite centred on a point. */
  private sprite(image: HTMLImageElement, x: number, y: number, size: number): void {
    this.g.drawImage(image, x - size / 2, y - size / 2, size, size);
  }

  private drawButton(button: number, x: number, y: number, r: number): void {
    this.sprite(ART.buttons[button]!, x, y, r * 2.5);
  }

  private drawAttackPoint(scene: Scene, current: PhaseType): void {
    const g = this.g;
    const { match, t, aim } = scene;
    const line = isLinePhase(current);
    const onLine = line && match.onLine(t, aim);

    if (match.hold) {
      const pulse = 1 + Math.sin(t / 45) * 0.08;
      for (const [r, alpha] of [[34, 0.18], [24, 0.3], [15, 0.5]] as const) {
        g.beginPath();
        g.arc(CX, CY, r * pulse, 0, Math.PI * 2);
        g.strokeStyle = `rgba(80,255,120,${alpha})`;
        g.lineWidth = 6;
        g.stroke();
      }
    }
    if (line && aim !== null) {
      // Close enough and the pointer snaps onto the line, as in the original. Off it,
      // it shows the raw aim so there is something to correct.
      const track = angleAt(match.chart.trace, t);
      const a = (onLine ? track : aim) * RAD;
      // Snapped, the fan still fades as the stick drifts toward losing the line.
      const drift = angleDiff(aim, track) / match.reach;
      g.beginPath();
      g.moveTo(CX, CY);
      g.arc(CX, CY, 64, a - CONE_HALF, a + CONE_HALF);
      g.closePath();
      g.fillStyle = onLine ? `rgba(255,228,60,${0.55 - drift * 0.25})` : 'rgba(255,70,40,0.32)';
      g.fill();
      // One arrow hugging the dot and two beside it, all pointing the same way.
      g.fillStyle = '#fff';
      g.strokeStyle = '#2a4070';
      g.lineWidth = 1;
      for (const [side, out, size] of [[0, 12, 5], [90, 21, 3.5], [-90, 21, 3.5]] as const) {
        const b = a + side * RAD;
        const x = CX + Math.cos(b) * out;
        const y = CY + Math.sin(b) * out;
        g.beginPath();
        g.moveTo(x + Math.cos(a) * size, y + Math.sin(a) * size);
        g.lineTo(x + Math.cos(a + 2.4) * size, y + Math.sin(a + 2.4) * size);
        g.lineTo(x + Math.cos(a - 2.4) * size, y + Math.sin(a - 2.4) * size);
        g.closePath();
        g.fill();
        g.stroke();
      }
    }
    // The dot kicks on every strum.
    let kick = 0;
    for (const f of scene.fx) if (f.kind === 'press' && t >= f.at) kick = Math.max(kick, 1 - (t - f.at) / 120);
    this.sprite(ART.point, CX, CY, 17 + kick * 10);
    if (onLine) this.ring(9.5 + kick * 5, '#8dffb0', 1.5);

    // Sparks pour off the point while a note is held.
    if (match.hold) {
      const from = angleAt(match.chart.trace, t) * RAD;
      g.fillStyle = '#caffb0';
      for (let i = 0; i < 9; i++) {
        const u = (t / 240 + i / 9) % 1;
        const a = from + Math.sin(i * 7.3) * 1.3;
        const size = 3.5 * (1 - u);
        g.fillRect(CX + Math.cos(a) * (8 + u * 34) - size / 2, CY + Math.sin(a) * (8 + u * 34) - size / 2, size, size);
      }
    }
  }

  private ring(radius: number, color: string, width: number): void {
    const g = this.g;
    g.beginPath();
    g.arc(CX, CY, radius, 0, Math.PI * 2);
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke();
  }

  private sparks(x: number, y: number, u: number, count: number, color: string, seed: number): void {
    const g = this.g;
    g.strokeStyle = color;
    g.lineWidth = 2.5 * (1 - u);
    g.beginPath();
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + seed;
      const near = 12 + u * (38 + (i % 3) * 12);
      const far = near + 11 * (1 - u);
      g.moveTo(x + Math.cos(a) * near, y + Math.sin(a) * near);
      g.lineTo(x + Math.cos(a) * far, y + Math.sin(a) * far);
    }
    g.stroke();
  }

  private drawFx(scene: Scene): void {
    const g = this.g;
    const { t } = scene;
    for (const f of scene.fx) {
      const age = t - f.at;
      if (age < 0 || age >= FX_LIFE) continue;
      const u = age / FX_LIFE;
      const color = f.button < 0 ? '#ffffff' : BUTTON_COLORS[f.button]!;
      const dir = f.button < 0 ? null : BUTTON_DIRS[f.button]!;

      if (f.kind === 'press') {
        g.globalAlpha = 1 - u;
        this.ring(9 + u * 26, color, 4 * (1 - u) + 1);
        // While guarding, light the arm that was pressed.
        if (f.guard && dir) {
          g.beginPath();
          g.moveTo(CX + dir[0] * 9, CY + dir[1] * 9);
          g.lineTo(CX + dir[0] * 52, CY + dir[1] * 52);
          g.strokeStyle = color;
          g.lineWidth = 9 * (1 - u);
          g.stroke();
          this.drawButton(f.button, CX + dir[0] * 27, CY + dir[1] * 27, 9);
        }
      } else if (f.kind === 'hit') {
        const rating = f.rating ?? 'ok';
        const power = rating === 'great' ? 1 : rating === 'good' ? 0.75 : 0.5;
        const tint = RATING_TINT[rating];
        g.globalAlpha = (1 - u) * (1 - u);
        g.save();
        g.translate(CX, CY);
        g.rotate(f.at % 6.28);
        this.sprite(ART.hit, 0, 0, 40 + u * 90 * power);
        g.restore();
        g.globalAlpha = 1 - u;
        this.ring(12 + u * 52 * power, tint, 5 * (1 - u));
        this.sparks(CX, CY, u, Math.round(16 * power), f.guard ? color : tint, f.at);
        if (f.guard && dir) {
          g.globalAlpha = (1 - u) * 0.6;
          this.drawButton(f.button, CX + dir[0] * u * 90, CY + dir[1] * u * 90, 14 + u * 46);
        }
      } else if (f.kind === 'miss') {
        g.globalAlpha = 1 - u;
        this.sprite(ART.miss, CX, CY, 44 + u * 40);
      } else {
        // Strummed on time but pointing the wrong way: show where the line really is.
        const a = angleAt(scene.match.chart.trace, t) * RAD;
        const half = scene.match.tolerance * RAD;
        g.globalAlpha = 1 - u;
        g.beginPath();
        g.moveTo(CX, CY);
        g.arc(CX, CY, 60, a - half, a + half);
        g.closePath();
        g.strokeStyle = '#ff3048';
        g.lineWidth = 3;
        g.stroke();
        this.text('AIM!', CX, CY + 30, 14, '#ff6a78', 'center');
      }
      g.globalAlpha = 1;
    }
  }

  /** Small four-button pad showing what the game is receiving. */
  private drawPad(scene: Scene): void {
    const g = this.g;
    const lit = (i: number): boolean =>
      scene.down[i] === true || scene.fx.some((f) => f.kind === 'press' && (f.button < 0 ? 4 : f.button) === i && scene.t - f.at < 110 && scene.t >= f.at);
    for (let i = 0; i < 4; i++) {
      const [dx, dy] = BUTTON_DIRS[i]!;
      const on = lit(i);
      g.globalAlpha = on ? 1 : 0.35;
      this.drawButton(i, 122 + dx * 12, 252 + dy * 12, on ? 8 : 6);
    }
    g.globalAlpha = 1;
    if (lit(4)) {
      g.beginPath();
      g.arc(122, 252, 5, 0, Math.PI * 2);
      g.fillStyle = '#fff';
      g.fill();
    }
  }

  private text(label: string, x: number, y: number, size: number, fill: string, align: CanvasTextAlign = 'left'): void {
    const g = this.g;
    g.font = `italic bold ${size}px ${FONT}`;
    g.textAlign = align;
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(0,0,0,0.85)';
    g.lineWidth = size / 4;
    g.strokeText(label, x, y);
    g.fillStyle = fill;
    g.fillText(label, x, y);
  }

  private drawPopup(popup: Popup, t: number): void {
    const age = t - popup.at;
    if (age < 0 || age > 450) return;
    const g = this.g;
    // Stamps in slightly large, then settles.
    const width = 74 * (1 + Math.max(0, 1 - age / 90) * 0.5);
    const height = (width * 112) / 320;
    g.globalAlpha = Math.min(1, (450 - age) / 150);
    g.drawImage(ART.ratings[popup.rating], CX - width / 2, CY - 34 - height / 2, width, height);
    g.globalAlpha = 1;
  }

  private gauge(x: number, value: number, fill: string): void {
    const g = this.g;
    g.fillStyle = '#c9d2da';
    g.fillRect(x - 4, 4, 140, 11);
    g.fillStyle = '#1c2633';
    g.fillRect(x - 1, 6, 134, 7);
    g.fillStyle = fill;
    g.fillRect(x, 7, 132 * value, 5);
    const marker = x + 132 * value;
    g.beginPath();
    g.moveTo(marker - 4, 1);
    g.lineTo(marker + 4, 1);
    g.lineTo(marker, 9);
    g.fillStyle = '#ff9a20';
    g.fill();
  }

  private portrait(x: number, image: HTMLImageElement, shake: number): void {
    const g = this.g;
    g.drawImage(image, x + shake, 19, 32, 32);
    g.strokeStyle = '#ffe2a0';
    g.lineWidth = 1.5;
    g.strokeRect(x + shake, 19, 32, 32);
  }

  private drawHud(scene: Scene, current: PhaseType): void {
    const g = this.g;
    const { match } = scene;
    this.gauge(22, match.life, match.life < 0.2 ? '#ff5a4a' : '#6dff7a');
    this.gauge(326, match.enemy, current === 'harmony' ? '#ff6ac8' : '#6dff7a');
    // Both faces react: a miss stings you and delights the rival, and the reverse.
    const { t } = scene;
    const stung = t >= scene.missAt && t - scene.missAt < HURT_FOR;
    const landed = !stung && t >= scene.damageAt && t - scene.damageAt < HYPE_FOR;
    const player = stung || match.life < 0.15 ? ART.player.hurt : landed ? ART.player.hype : ART.player.normal;
    const rival = landed || match.enemy <= 0 ? ART.rival.hurt : stung ? ART.rival.hype : ART.rival.normal;
    const shake = Math.sin(t / 22) * 1.5;
    this.portrait(14, player, stung ? shake : 0);
    this.portrait(434, rival, landed ? shake : 0);
    this.text(scene.playerName, 51, 35, 14, '#46e6ff');
    this.text(scene.rivalName, 428, 35, 12, '#ff5a9a', 'right');

    g.font = 'bold 15px "Consolas", monospace';
    g.textAlign = 'left';
    g.fillStyle = '#3fa0ff';
    const score = String(match.score).padStart(8, '0');
    g.strokeStyle = '#000';
    g.lineWidth = 3;
    g.strokeText(score, 8, VIEW_H - 10);
    g.fillText(score, 8, VIEW_H - 10);
    if (match.combo > 1) this.text(`${match.combo} COMBO`, 8, VIEW_H - 26, 10, '#fff');

    // Phase badge with the mascot sitting on it.
    const [label, color] = PHASE_STYLE[current];
    g.beginPath();
    g.ellipse(437, 242, 36, 19, -0.15, 0, Math.PI * 2);
    g.fillStyle = '#35c8ee';
    g.fill();
    g.drawImage(ART.mascot, 416, 216, 51, 34);
    this.text(label, 438, 253, 15, color, 'center');
  }
}
