import type { FloatViewQuality } from '@game-share/protocol';

export const FLOAT_VIDEO_LIMITS = {
  'float-360': { longEdge: 640, shortEdge: 360, maxFramerate: 30, maxBitrate: 700_000 },
  'float-480': { longEdge: 854, shortEdge: 480, maxFramerate: 30, maxBitrate: 1_000_000 },
  'float-720': { longEdge: 1280, shortEdge: 720, maxFramerate: 30, maxBitrate: 1_800_000 },
} satisfies Record<FloatViewQuality, { longEdge: number; shortEdge: number; maxFramerate: number; maxBitrate: number }>;

const MODES = ['float-360', 'float-480', 'float-720'] as const;
export type FloatPlaybackQuality = FloatViewQuality | 'default';
export type FloatQualityPreference = 'adaptive' | 'default';
const PREFERENCE_KEY = 'gs.tauri.floatQuality';

export function readFloatQuality(): FloatQualityPreference {
  return window.localStorage.getItem(PREFERENCE_KEY) === 'default' ? 'default' : 'adaptive';
}

export function writeFloatQuality(value: FloatQualityPreference): void {
  window.localStorage.setItem(PREFERENCE_KEY, value);
}

export function floatQualityForViewport(
  width: number, height: number, pictureRatio: number, previous?: FloatPlaybackQuality,
): FloatPlaybackQuality {
  // The video uses object-fit: contain. Letterboxing does not need more encoded pixels.
  const pictureWidth = Math.min(width, height * pictureRatio);
  const pictureHeight = Math.min(height, width / pictureRatio);
  const longEdge = Math.max(pictureWidth, pictureHeight);
  const shortEdge = Math.min(pictureWidth, pictureHeight);
  const previousIndex = previous === 'default' ? MODES.length : previous ? MODES.indexOf(previous) : -1;
  for (const [index, mode] of MODES.entries()) {
    const limit = FLOAT_VIDEO_LIMITS[mode];
    const threshold = previousIndex > index ? 0.9 : 1;
    if (longEdge <= limit.longEdge * threshold && shortEdge <= limit.shortEdge * threshold) return mode;
  }
  return 'default';
}
