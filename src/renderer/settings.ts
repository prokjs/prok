export const FPS_CHOICES = [30, 60, 120, 144, 165, 200, 240, 0] as const;

export interface Settings {
  /** 0 = uncapped. */
  fps: number;
  showFps: boolean;
  playerName: string;
  volume: number;
  /** Loudness of press, hit and miss sounds. */
  sfxVolume: number;
  /** Gamepad rumble. */
  vibration: boolean;
  /** Positive: the game treats the audio as arriving later. */
  audioOffset: number;
  /** Multiplier on the chart's own travel speed. */
  scroll: number;
  /** Background brightness 0..1. */
  brightness: number;
  wideAim: boolean;
  autoplay: boolean;
  noFail: boolean;
}

const DEFAULTS: Settings = {
  fps: 0,
  showFps: false,
  playerName: 'PLAYER',
  volume: 0.8,
  sfxVolume: 0.7,
  vibration: true,
  audioOffset: 0,
  scroll: 1,
  brightness: 0.75,
  wideAim: false,
  autoplay: false,
  noFail: false,
};

const KEY = 'prok.settings';

export function loadSettings(): Settings {
  const stored = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
  return { ...DEFAULTS, ...stored };
}

export function saveSettings(settings: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(settings));
}
