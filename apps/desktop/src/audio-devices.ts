import { useCallback, useEffect, useRef, useState } from 'react';
import { microphonePermission } from './media/uu-permission';

export interface AudioDevicePreferences {
  inputDeviceId: string;
  inputVolume: number;
  outputDeviceId: string;
  outputVolume: number;
}

const STORAGE_KEY = 'gs.audioDevices';

function readVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

export function readAudioDevicePreferences(): AudioDevicePreferences {
  let saved;
  try { saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null'); } catch { /* 存储不可用时使用默认值 */ }
  return {
    inputDeviceId: typeof saved?.inputDeviceId === 'string' ? saved.inputDeviceId : '',
    inputVolume: readVolume(saved?.inputVolume),
    outputDeviceId: typeof saved?.outputDeviceId === 'string' ? saved.outputDeviceId : '',
    outputVolume: readVolume(saved?.outputVolume),
  };
}

export function saveAudioDevicePreferences(preferences: AudioDevicePreferences): void {
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences)); } catch { /* 存储不可用不阻止音频 */ }
}

export function useAudioDeviceList(enabled: boolean, micEnabled: boolean) {
  const [devices, setDevices] = useState<MediaDeviceInfo[] | null>(null);
  const [listError, setListError] = useState(false);
  const [permission, setPermission] = useState<PermissionState | null>(null);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++request.current;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      if (current !== request.current) return;
      setDevices(list.filter(({ kind, deviceId }) => kind !== 'videoinput' && deviceId && deviceId !== 'default' && deviceId !== 'communications'));
      setListError(false);
    } catch {
      if (current === request.current) setListError(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let status: PermissionStatus | null = null;
    const onPermissionChange = () => {
      setPermission(status?.state ?? null);
      void refresh();
    };
    void microphonePermission().then(result => {
      if (!active || !result) return;
      status = result;
      status.addEventListener('change', onPermissionChange);
      onPermissionChange();
    });
    navigator.mediaDevices?.addEventListener('devicechange', refresh);
    return () => {
      active = false;
      request.current++;
      status?.removeEventListener('change', onPermissionChange);
      navigator.mediaDevices?.removeEventListener('devicechange', refresh);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, micEnabled, refresh]);

  return { devices, listError, permission, refresh };
}
