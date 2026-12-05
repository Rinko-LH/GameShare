import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { useI18n } from './i18n';
import { listenNative, native } from './tauri-native';
import {
  MIN_FLOAT_OPACITY, readFloatAspect, readFloatOpacity, sendTileSignal,
  watchFloatAspect, watchFloatOpacity, writeFloatOpacity,
  type TileSignal,
} from './tauri-tiles';
import type { FloatTilePeer, SpeakingPlayer } from './types/global';
import { ViewerIcon } from './ViewerIcon';
import { HoverVolume, type VolumeChannel } from './HoverVolume';
import { SpeakingPlayers } from './SpeakingPlayers';
import { floatQualityForViewport, type FloatPlaybackQuality } from './float-video-quality';
import './tauri-float-tile.css';

const DRAG_THRESHOLD = 5;

function isTileControl(target: EventTarget): boolean {
  return target instanceof Element && Boolean(target.closest('button, .tilewin__slider, .hover-volume__panel, .tilewin__grip'));
}

export default function TauriFloatTile({ label }: { label: string }) {
  const t = useI18n();
  const video = useRef<HTMLVideoElement>(null);
  const dragOrigin = useRef<{ x: number; y: number } | null>(null);
  const [peerState, setPeerState] = useState<FloatTilePeer | null>(null);
  const [speakingPlayers, setSpeakingPlayers] = useState<readonly SpeakingPlayer[]>([]);
  const [opacity, setOpacity] = useState(readFloatOpacity);
  const [aspect, setAspect] = useState(readFloatAspect);
  const [videoRatio, setVideoRatio] = useState<number | null>(null);
  const windowRatio = aspect === 'picture' ? videoRatio : null;
  const pendingRatio = useRef(Promise.resolve());
  const [playing, setPlaying] = useState(false);
  const [enlarged, setEnlarged] = useState(false);
  const enlargementBusy = useRef(false);
  const [enlargementError, setEnlargementError] = useState(false);
  const reportedQuality = useRef<FloatPlaybackQuality>();
  const previousCompactQuality = useRef<FloatPlaybackQuality>();
  const [error, setError] = useState('');

  useEffect(() => watchFloatOpacity(setOpacity), []);
  useEffect(() => watchFloatAspect(setAspect), []);
  useEffect(() => {
    // Apply to the native window in order, even when metadata and preferences change together.
    pendingRatio.current = pendingRatio.current
      .then(() => native<void>('set_tile_aspect_ratio', { ratio: windowRatio }))
      .catch(console.error);
  }, [windowRatio]);

  const updateVideoRatio = ({ currentTarget }: SyntheticEvent<HTMLVideoElement>) => {
    if (currentTarget.videoWidth && currentTarget.videoHeight) {
      const ratio = currentTarget.videoWidth / currentTarget.videoHeight;
      // Encoder dimension rounding can change slightly when a quality tier changes.
      setVideoRatio((previous) => previous && Math.abs(previous / ratio - 1) < 0.005 ? previous : ratio);
    }
  };
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenNative<boolean>('tile-enlarged', label, setEnlarged).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(console.error);
    return () => { disposed = true; stop?.(); };
  }, [label]);

  useEffect(() => {
    function reportQuality(mode: FloatPlaybackQuality) {
      if (mode === reportedQuality.current) return;
      reportedQuality.current = mode;
      void sendTileSignal(label, { kind: 'playback-quality', mode }).catch((reason) => {
        if (reportedQuality.current === mode) reportedQuality.current = undefined;
        console.error(reason);
      });
    }
    if (enlarged) {
      previousCompactQuality.current = undefined;
      reportQuality('default');
      return;
    }

    let timer: ReturnType<typeof setTimeout>;
    let scaleQuery: MediaQueryList;
    function scheduleQuality() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const scale = window.devicePixelRatio;
        const mode = floatQualityForViewport(window.innerWidth * scale, window.innerHeight * scale,
          videoRatio ?? 16 / 9, previousCompactQuality.current);
        previousCompactQuality.current = mode;
        reportQuality(mode);
      }, 180);
    }
    function watchScale() {
      scaleQuery?.removeEventListener('change', watchScale);
      scaleQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      scaleQuery.addEventListener('change', watchScale);
      scheduleQuality();
    }
    watchScale();
    window.addEventListener('resize', scheduleQuality);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('resize', scheduleQuality);
      scaleQuery.removeEventListener('change', watchScale);
    };
  }, [enlarged, label, videoRatio]);

  const toggleEnlargement = useCallback(async () => {
    if (enlargementBusy.current) return;
    enlargementBusy.current = true;
    setEnlargementError(false);
    try {
      await native('toggle_tile_enlargement', { ratio: videoRatio });
    } catch (reason) {
      setEnlargementError(true);
      console.error(reason);
    } finally {
      enlargementBusy.current = false;
    }
  }, [videoRatio]);
  useEffect(() => {
    if (!enlarged) return;
    const restore = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.repeat) {
        event.preventDefault();
        void toggleEnlargement();
      }
    };
    window.addEventListener('keydown', restore);
    return () => window.removeEventListener('keydown', restore);
  }, [enlarged, toggleEnlargement]);
  useEffect(() => {
    const player = video.current!;
    let disposed = false;
    let speakingRevision = -1;
    let unlisten: (() => void) | undefined;
    const onError = (reason: unknown) => { if (!disposed) setError(String(reason)); };
    const opener = window.opener as Window | null;
    const unwatchTrack = opener?.gameShare?.floatTiles.watchVideoTrack?.(label, window, (track) => {
      // Both windows refer to the original decoded track.
      player.srcObject = track ? new MediaStream([track]) : null;
      if (track) void player.play().catch((reason) => {
        if (player.srcObject instanceof MediaStream && player.srcObject.getVideoTracks()[0] === track) onError(reason);
      });
    });
    if (!unwatchTrack) onError('浮窗视频连接失败');

    function handle(message: TileSignal) {
      if (message.kind === 'speaking' && message.revision > speakingRevision) {
        speakingRevision = message.revision;
        setSpeakingPlayers(message.players);
      }
      if (message.kind === 'peer') setPeerState(message.peer);
    }
    void listenNative<{ message: TileSignal }>('tile-signal', label, ({ message }) =>
      handle(message),
    ).then((stop) => {
      if (disposed) stop();
      else {
        unlisten = stop;
        return sendTileSignal(label, { kind: 'ready' });
      }
    }).catch(onError);
    return () => {
      disposed = true;
      unlisten?.();
      unwatchTrack?.();
      player.srcObject = null;
    };
  }, [label]);

  const name = peerState?.name ?? t('tileFloat.defaultPeer');
  const voiceMuted = peerState?.voiceMuted ?? false;
  const pictureHidden = peerState?.pictureHidden ?? false;
  const canToggleEnlargement = enlarged || (playing && !pictureHidden);
  const sharePaused = peerState?.shareAudioPaused ?? false;
  const shareMuted = sharePaused || (peerState?.muted ?? false);
  const shareAudioAction = pictureHidden
    ? t(sharePaused ? 'view.resumeIncomingShareAudio' : 'view.pauseIncomingShareAudio')
    : t(shareMuted ? 'view.unmuteShareAudio' : 'view.muteShareAudio');
  const changeVolume = (channel: VolumeChannel, volume: number) => {
    const key = channel === 'voice' ? 'voiceVolume' : 'shareVolume';
    setPeerState((current) => current && { ...current, [key]: volume });
    void sendTileSignal(label, { kind: 'volume', channel, volume }).catch(console.error);
  };

  return <div className={`tilewin tilewin--tauri${playing ? '' : ' tilewin--idle'}`} data-tile-index={label}
    data-enlarged={enlarged}
    onMouseDown={({ button, target, screenX, screenY }) => {
      if (button !== 0) return;
      dragOrigin.current = enlarged || isTileControl(target) ? null : { x: screenX, y: screenY };
    }}
    onMouseMove={({ buttons, screenX, screenY }) => {
      const origin = dragOrigin.current;
      if (!origin) return;
      if (enlarged || !(buttons & 1)) {
        dragOrigin.current = null;
        return;
      }
      // Let stationary clicks reach the WebView before handing a drag to Windows.
      if (Math.hypot(screenX - origin.x, screenY - origin.y) < DRAG_THRESHOLD) return;
      dragOrigin.current = null;
      void native('plugin:window|start_dragging').catch(console.error);
    }}
    onMouseUp={() => { dragOrigin.current = null; }}
    onMouseLeave={() => { dragOrigin.current = null; }}
    onDoubleClick={({ button, target }) => {
      if (button === 0 && canToggleEnlargement && !isTileControl(target)) void toggleEnlargement();
    }}>
    <video ref={video} className="tilewin__canvas tilewin__video" muted autoPlay playsInline
      hidden={pictureHidden} style={{ opacity }}
      onLoadedMetadata={updateVideoRatio} onResize={updateVideoRatio}
      onPlaying={() => setPlaying(true)} onEmptied={() => setPlaying(false)} />
    {(pictureHidden || !playing || error) && <div className={`tilewin__wait${pictureHidden ? ' tilewin__wait--hidden' : ''}`}>
      <span>{pictureHidden ? t(sharePaused ? 'view.pictureAndAudioPaused' : 'view.pictureHidden') : error || t('tileFloat.waiting')}</span>
    </div>}
    {enlargementError && <p className="tilewin__notice" role="status">{t('tileFloat.enlargeFailed')}</p>}
    <SpeakingPlayers players={speakingPlayers.filter(({ id }) => id === peerState?.peerId)} className="tilewin__speakers" />
    <div className="tilewin__bar">
      <div className="tilewin__header">
        {canToggleEnlargement && <div className="tilewin__enlarge-hint">
          <ViewerIcon name={enlarged ? 'restore' : 'fullscreen'} />
          <span>{t(enlarged ? 'tileFloat.doubleClickRestore' : 'tileFloat.doubleClickEnlarge')}</span>
        </div>}
        <span className="tilewin__name" title={name}>{name}</span>
        <div className="tilewin__actions">
          <button type="button" className="tilewin__action" data-float-action="picture"
            aria-label={t('view.hidePicture')} aria-pressed={pictureHidden} disabled={!peerState}
            title={t(!pictureHidden ? 'view.hidePicture' : sharePaused ? 'view.showPictureAndAudio' : 'view.showPicture')}
            onClick={() => void sendTileSignal(label, { kind: 'toggle-picture' }).catch(console.error)}>
            <ViewerIcon name="picture" off={pictureHidden} />
          </button>
          <HoverVolume channel="voice" muted={voiceMuted} value={peerState?.voiceVolume ?? 1} label={t('view.voiceVolume')}
            disabled={!peerState} onChange={(value) => changeVolume('voice', value)}
            button={{ className: 'tilewin__action', 'data-float-action': 'voice', 'aria-label': t('view.muteVoice'),
              'aria-pressed': voiceMuted, disabled: !peerState,
              title: t(voiceMuted ? 'view.unmuteVoice' : 'view.muteVoice'),
              onClick: () => void sendTileSignal(label, { kind: 'mute-voice' }).catch(console.error) }} />
          <HoverVolume channel="share" muted={shareMuted} value={peerState?.shareVolume ?? 1} label={t('view.shareVolume')}
            disabled={!peerState || sharePaused} onChange={(value) => changeVolume('share', value)}
            button={{ className: 'tilewin__action', 'data-float-action': 'share-audio', 'aria-label': shareAudioAction,
              'aria-pressed': shareMuted, disabled: !peerState,
              title: shareAudioAction,
              onClick: () => void sendTileSignal(label, { kind: 'mute' }).catch(console.error) }} />
          <button type="button" className="tilewin__action" aria-label={t('win.close')} title={t('win.close')}
            onClick={() => void native('plugin:window|close').catch(console.error)}>
            <span className="winctl__glyph winctl__glyph--close" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="tilewin__settings">
        <label className="tilewin__slider">
          <span>{t('float.opacity')}</span>
          <input data-float-opacity type="range" min={MIN_FLOAT_OPACITY * 100} max={100} step={5}
            value={Math.round(opacity * 100)} aria-label={t('view.opacity')} aria-valuetext={`${Math.round(opacity * 100)}%`}
            onChange={(event) => setOpacity(writeFloatOpacity(Number(event.target.value) / 100))} />
          <span aria-hidden="true">{Math.round(opacity * 100)}%</span>
        </label>
      </div>
    </div>
    {!enlarged && <div className="tilewin__grip" title={t('tileFloat.gripTitle')}
      onMouseDown={(event) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        void native('plugin:window|start_resize_dragging', { value: 'SouthEast' }).catch(console.error);
      }} />}
  </div>;
}
