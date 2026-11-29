import { getLang, t } from '../i18n';
import { allowsMediaCandidate } from '../rtc/media-ip';
import { native } from '../tauri-native';

export function microphonePermission(): Promise<PermissionStatus | null> {
  return navigator.permissions.query({ name: 'microphone' }).catch(() => null);
}

async function hasSelectedCandidate(address: string): Promise<boolean> {
  const peer = new RTCPeerConnection({ iceServers: [] });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    peer.createDataChannel('network-check');
    const result = new Promise<boolean>(resolve => {
      timeout = setTimeout(() => resolve(false), 1_500);
      peer.onicecandidate = ({ candidate }) => {
        if (!candidate) resolve(false);
        else if (allowsMediaCandidate(candidate.candidate, address)) resolve(true);
      };
    });
    await peer.setLocalDescription(await peer.createOffer());
    return await result;
  } finally {
    clearTimeout(timeout);
    peer.close();
  }
}

export async function prepareSelectedMediaIp(address: string): Promise<void> {
  if (window.gameShare?.runtime !== 'tauri') return;
  if ((await microphonePermission())?.state === 'granted') return;
  if (await hasSelectedCandidate(address)) return;
  const allowed = await native<boolean>('set_microphone_permission', { allow: true, english: getLang() === 'en' });
  if (!allowed) throw new Error(t('conn.microphonePermissionCancelled'));
}

export function resetMicrophonePermission(): Promise<boolean> {
  return native<boolean>('set_microphone_permission', { allow: false, english: getLang() === 'en' });
}
