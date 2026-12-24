/** Sound settings for a player. Speed changes pitch-free; presets can change both. */
export interface AudioEffects {
  preset: EffectPreset;
  speed: number;
  bass: number; // EQ gains in dB
  mid: number;
  treble: number;
}

export type EffectPreset = 'off' | 'bass' | 'nightcore' | 'slowed' | '8d';

interface Preset {
  label: string;
  emoji: string;
  description: string;
  rate: number; // How fast the preset plays the song (1 = normal)
  filter: string;
}

// Changes speed and pitch together, like a record played at the wrong speed.
const varispeed = (rate: number) => `aresample=48000,asetrate=${Math.round(48_000 * rate)},aresample=48000`;

export const EFFECT_PRESETS: Record<EffectPreset, Preset> = {
  off: {label: 'Normal', emoji: '🎵', description: 'No effect', rate: 1, filter: ''},
  bass: {label: 'Bass boost', emoji: '🔊', description: 'Heavier low end', rate: 1, filter: 'bass=g=9:f=100:w=0.7'},
  nightcore: {label: 'Nightcore', emoji: '⚡', description: 'Faster and higher', rate: 1.25, filter: varispeed(1.25)},
  slowed: {label: 'Slowed + reverb', emoji: '🌙', description: 'Slower, lower and echoey', rate: 0.85, filter: `${varispeed(0.85)},aecho=0.8:0.85:55|110:0.3|0.2`},
  '8d': {label: '8D', emoji: '🎧', description: 'Circles around your head (use headphones)', rate: 1, filter: 'apulsator=hz=0.09'},
};

export const SPEEDS = [0.75, 0.9, 1, 1.1, 1.25, 1.5];
export const MAX_GAIN = 10;
export const NO_EFFECTS: AudioEffects = {preset: 'off', speed: 1, bass: 0, mid: 0, treble: 0};

const clamp = (value: unknown, min: number, max: number, fallback: number) => {
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
};

/** Merges untrusted changes (from a page or a button) into the current settings. */
export const mergeEffects = (current: AudioEffects, changes: Record<string, unknown>): AudioEffects => ({
  preset: typeof changes.preset === 'string' && Object.prototype.hasOwnProperty.call(EFFECT_PRESETS, changes.preset) ? changes.preset as EffectPreset : current.preset,
  speed: Math.round(clamp(changes.speed, 0.5, 2, current.speed) * 100) / 100,
  bass: Math.round(clamp(changes.bass, -MAX_GAIN, MAX_GAIN, current.bass)),
  mid: Math.round(clamp(changes.mid, -MAX_GAIN, MAX_GAIN, current.mid)),
  treble: Math.round(clamp(changes.treble, -MAX_GAIN, MAX_GAIN, current.treble)),
});

/** Song seconds that pass per real second. A live stream can't run ahead or fall behind. */
export const playbackRate = (effects: AudioEffects, isLive = false) => (isLive ? 1 : EFFECT_PRESETS[effects.preset].rate * effects.speed);

/** The FFmpeg filter chain, or undefined when the sound is untouched. */
export const effectFilters = (effects: AudioEffects, isLive = false): string | undefined => {
  const preset = EFFECT_PRESETS[effects.preset];
  const filters = [
    isLive && preset.rate !== 1 ? '' : preset.filter,
    effects.bass ? `bass=g=${effects.bass}:f=100` : '',
    effects.mid ? `equalizer=f=1000:t=q:w=1:g=${effects.mid}` : '',
    effects.treble ? `treble=g=${effects.treble}:f=6000` : '',
    !isLive && effects.speed !== 1 ? `atempo=${effects.speed}` : '',
  ].filter(Boolean);
  if (filters.length === 0) {
    return undefined;
  }

  // Boosts can push loud songs past full scale, which would crackle.
  return [...filters, 'alimiter=limit=0.95:level=disabled'].join(',');
};

/** Short text for the player card, e.g. "🌙 Slowed + reverb · 1.1x · EQ"; empty when nothing is on. */
export const describeEffects = (effects?: AudioEffects) => {
  if (!effects) {
    return '';
  }

  const {emoji, label} = EFFECT_PRESETS[effects.preset];
  return [
    effects.preset === 'off' ? '' : `${emoji} ${label}`,
    effects.speed === 1 ? '' : `${effects.speed}x speed`,
    effects.bass || effects.mid || effects.treble ? 'EQ' : '',
  ].filter(Boolean).join(' · ');
};
