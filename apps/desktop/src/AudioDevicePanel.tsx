import { useId, useState } from 'react';
import { ViewerIcon } from './ViewerIcon';
import { getLang, fmt, useI18n } from './i18n';
import { native } from './tauri-native';
import type { AudioDevicePreferences, useAudioDeviceList } from './audio-devices';

export function AudioDevicePanel({ preferences, deviceList, busy, micSwitching, inputSwitchError, canSelectOutput, outputFallback, onChange, onSelectInput }: {
  preferences: AudioDevicePreferences;
  deviceList: ReturnType<typeof useAudioDeviceList>;
  busy: boolean;
  micSwitching: boolean;
  inputSwitchError: boolean;
  canSelectOutput: boolean;
  outputFallback: boolean;
  onChange: (patch: Partial<AudioDevicePreferences>) => void;
  onSelectInput: (id: string) => void;
}) {
  const t = useI18n();
  const { devices, listError, permission, refresh } = deviceList;
  const [routingOutput, setRoutingOutput] = useState(false);
  const [outputError, setOutputError] = useState(false);
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [permissionError, setPermissionError] = useState(false);
  const inputs = devices?.filter(device => device.kind === 'audioinput') ?? [];
  const outputs = devices?.filter(device => device.kind === 'audiooutput') ?? [];

  async function selectOutput(id: string) {
    setOutputError(false);
    setRoutingOutput(true);
    try {
      await document.createElement('audio').setSinkId(id);
      onChange({ outputDeviceId: id });
    } catch {
      setOutputError(true);
    } finally {
      setRoutingOutput(false);
    }
  }

  async function requestPermission() {
    setPermissionError(false);
    setRequestingPermission(true);
    try {
      const allowed = await native<boolean>('set_microphone_permission', {
        allow: true, english: getLang() === 'en', forDeviceSelection: true,
      });
      if (allowed) await refresh();
    } catch {
      setPermissionError(true);
    } finally {
      setRequestingPermission(false);
    }
  }

  return <details className="audio-devices" onToggle={event => { if (event.currentTarget.open) void refresh(); }}>
    <summary>{t('audioDevices.title')}</summary>
    <div className="audio-devices__body">
      {permission !== 'granted' && (!inputs.length || (canSelectOutput && !outputs.length)) && (
        <button type="button" className="btn btn--tiny" disabled={requestingPermission || busy}
          onClick={() => void requestPermission()}>
          {t(requestingPermission ? 'audioDevices.loading' : 'audioDevices.showDevices')}
        </button>
      )}
      {permissionError && <p className="hint hint--warn" role="alert">{t('audioDevices.permissionFailed')}</p>}
      {listError && <div className="audio-devices__notice">
        <p className="hint hint--warn" role="status">{t('audioDevices.listFailed')}</p>
        <button type="button" className="btn btn--tiny" onClick={() => void refresh()}>{t('audioDevices.refresh')}</button>
      </div>}
      <DeviceControl kind="input" devices={inputs} selected={preferences.inputDeviceId} volume={preferences.inputVolume}
        disabled={busy} onSelect={onSelectInput} onVolume={volume => onChange({ inputVolume: volume })}>
        {micSwitching && <p className="hint" role="status">{t('audioDevices.switching')}</p>}
        {!micSwitching && inputSwitchError && <p className="hint hint--warn" role="alert">{t('audioDevices.inputFailed')}</p>}
      </DeviceControl>
      <DeviceControl kind="output" devices={outputs} selected={preferences.outputDeviceId} volume={preferences.outputVolume}
        disabled={!canSelectOutput || routingOutput} onSelect={id => void selectOutput(id)}
        onVolume={volume => onChange({ outputVolume: volume })}>
        {routingOutput && <p className="hint" role="status">{t('audioDevices.switching')}</p>}
        {outputError && <p className="hint hint--warn" role="alert">{t('audioDevices.outputFailed')}</p>}
        {outputFallback && <p className="hint hint--warn" role="status">{t('audioDevices.outputFallback')}</p>}
        {!canSelectOutput && <p className="hint">{t('audioDevices.outputUnsupported')}</p>}
      </DeviceControl>
    </div>
  </details>;
}

function DeviceControl({ kind, devices, selected, volume, disabled, onSelect, onVolume, children }: {
  kind: 'input' | 'output';
  devices: MediaDeviceInfo[];
  selected: string;
  volume: number;
  disabled: boolean;
  onSelect: (id: string) => void;
  onVolume: (volume: number) => void;
  children: React.ReactNode;
}) {
  const t = useI18n();
  const id = useId();
  const percent = Math.round(volume * 100);
  const options = [
    { deviceId: '', label: t('audioDevices.default'), unavailable: false },
    ...devices.map(({ deviceId, label }, index) => ({
      deviceId, label: label || fmt(`audioDevices.${kind}Number`, { n: index + 1 }), unavailable: false,
    })),
  ];
  if (selected && !options.some(option => option.deviceId === selected)) {
    options.push({ deviceId: selected, label: t('audioDevices.savedUnavailable'), unavailable: true });
  }

  return <div className="audio-devices__group">
    <fieldset className="audio-devices__choices" disabled={disabled}>
      <legend><ViewerIcon name={kind === 'input' ? 'voice' : 'speaker'} />{t(`audioDevices.${kind}`)}</legend>
      <div className="audio-devices__list">
        {options.map(({ deviceId, label, unavailable }) => <label key={deviceId} className="audio-devices__option">
          <span>{label}</span>
          <input type="radio" name={id} value={deviceId} checked={selected === deviceId} disabled={unavailable}
            onChange={() => onSelect(deviceId)} />
        </label>)}
      </div>
    </fieldset>
    {children}
    <div className="audio-devices__volume">
      <label htmlFor={`${id}-volume`}>{t(`audioDevices.${kind}Volume`)}</label>
      <span aria-hidden="true">{percent}%</span>
      <input id={`${id}-volume`} type="range" min="0" max="100" value={percent}
        aria-valuetext={`${percent}%`} onChange={event => onVolume(event.currentTarget.valueAsNumber / 100)} />
    </div>
  </div>;
}
