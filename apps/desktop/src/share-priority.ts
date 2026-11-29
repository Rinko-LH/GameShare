export type SharePriority = 'maintain-framerate' | 'maintain-resolution';

export const DEFAULT_SHARE_PRIORITY: SharePriority = 'maintain-framerate';
const STORAGE_KEY = 'gs.sharePriority';

export function readSharePriority(): SharePriority {
  try {
    if (window.localStorage.getItem(STORAGE_KEY) === 'maintain-resolution') return 'maintain-resolution';
  } catch { /* Use the default when storage is unavailable. */ }
  return DEFAULT_SHARE_PRIORITY;
}

export function saveSharePriority(priority: SharePriority): void {
  try { window.localStorage.setItem(STORAGE_KEY, priority); }
  catch { /* This session still applies the preference. */ }
}
