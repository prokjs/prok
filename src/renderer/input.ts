// Gamepad, keyboard and mouse, reduced to: press/release a button, and an aim angle.
// Buttons: 0 down, 1 right, 2 left, 3 up (the face button or d-pad on that side), -1 any.

export interface InputHandlers {
  /** `at` is a performance.now() timestamp. */
  press(at: number, button: number, directional: boolean): void;
  release(at: number, button: number, directional: boolean): void;
  pause(): void;
}

const HIT_KEYS: Record<string, number> = { KeyZ: 0, KeyX: 1, KeyC: 2, KeyV: 3, Space: -1, KeyK: 0, KeyL: 1, KeyJ: 2, KeyI: 3 };
/** Arrows/WASD steer on the trace line and guard the matching side. */
const DIR_KEYS: Record<string, number> = {
  ArrowDown: 0, ArrowRight: 1, ArrowLeft: 2, ArrowUp: 3,
  KeyS: 0, KeyD: 1, KeyA: 2, KeyW: 3,
};
const PAD_DPAD: Record<number, number> = { 13: 0, 15: 1, 14: 2, 12: 3 };
const STICK_DEADZONE = 0.4;

export class Input {
  private readonly handlers: InputHandlers;
  private readonly surface: HTMLElement;
  private readonly keys = new Set<string>();
  private readonly padDown = new Array<boolean>(17).fill(false);
  private readonly abort = new AbortController();
  private readonly timer: number;
  private stick: number | null = null;
  private mouse: number | null = null;

  constructor(surface: HTMLElement, handlers: InputHandlers) {
    this.handlers = handlers;
    this.surface = surface;
    const signal = this.abort.signal;
    addEventListener('keydown', (e) => this.key(e, true), { signal });
    addEventListener('keyup', (e) => this.key(e, false), { signal });
    addEventListener('blur', () => this.keys.clear(), { signal });
    surface.addEventListener('pointermove', (e) => this.point(e), { signal });
    surface.addEventListener('pointerdown', (e) => {
      this.point(e);
      if (e.button === 0 || e.button === 2) handlers.press(e.timeStamp, -1, false);
    }, { signal });
    addEventListener('pointerup', (e) => {
      if (e.button === 0 || e.button === 2) handlers.release(e.timeStamp, -1, false);
    }, { signal });
    surface.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    // Gamepads have no events; poll independently of the frame cap.
    this.timer = window.setInterval(() => this.poll(), 4);
  }

  private point(e: PointerEvent): void {
    const r = this.surface.getBoundingClientRect();
    const x = e.clientX - (r.left + r.width / 2);
    const y = e.clientY - (r.top + r.height / 2);
    if (x * x + y * y > 100) this.mouse = (Math.atan2(y, x) * 180) / Math.PI;
  }

  private key(e: KeyboardEvent, down: boolean): void {
    if (e.code === 'Escape') {
      if (down && !e.repeat) this.handlers.pause();
      return;
    }
    const hit = HIT_KEYS[e.code];
    const dir = DIR_KEYS[e.code];
    if (hit === undefined && dir === undefined) return;
    e.preventDefault();
    if (e.repeat) return;
    if (dir !== undefined) {
      if (down) this.keys.add(e.code);
      else this.keys.delete(e.code);
      this.mouse = null;
    }
    const button = hit ?? dir!;
    if (down) this.handlers.press(e.timeStamp, button, hit === undefined);
    else this.handlers.release(e.timeStamp, button, hit === undefined);
  }

  private poll(): void {
    const pad = navigator.getGamepads().find((p) => p?.connected);
    if (!pad) {
      this.stick = null;
      return;
    }
    const x = pad.axes[0] ?? 0;
    const y = pad.axes[1] ?? 0;
    this.stick = Math.hypot(x, y) > STICK_DEADZONE ? (Math.atan2(y, x) * 180) / Math.PI : null;
    if (this.stick !== null) this.mouse = null;

    const now = performance.now();
    for (let i = 0; i < this.padDown.length; i++) {
      const down = pad.buttons[i]?.pressed ?? false;
      if (down === this.padDown[i]) continue;
      this.padDown[i] = down;
      const directional = i >= 12;
      const button = i < 4 ? i : PAD_DPAD[i];
      if (button !== undefined) {
        if (down) this.handlers.press(now, button, directional);
        else this.handlers.release(now, button, directional);
      } else if (i === 9 && down) this.handlers.pause();
    }
  }

  /** Buzzes the gamepad, if there is one that can. */
  rumble(strong: number, weak: number, ms: number): void {
    const pad = navigator.getGamepads().find((p) => p?.connected);
    void pad?.vibrationActuator?.playEffect('dual-rumble', { duration: ms, strongMagnitude: strong, weakMagnitude: weak }).catch(() => {});
  }

  /** Aim in screen degrees, or null while nothing is pointing anywhere. */
  aim(): number | null {
    if (this.stick !== null) return this.stick;
    let x = 0;
    let y = 0;
    for (const code of this.keys) {
      const dir = DIR_KEYS[code];
      if (dir === 0) y++;
      else if (dir === 1) x++;
      else if (dir === 2) x--;
      else if (dir === 3) y--;
    }
    if (x || y) return (Math.atan2(y, x) * 180) / Math.PI;
    return this.mouse;
  }

  dispose(): void {
    this.abort.abort();
    clearInterval(this.timer);
  }
}
