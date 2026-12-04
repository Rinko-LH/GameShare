import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from './i18n';
import { ViewerIcon } from './ViewerIcon';
import { listNativeCaptureSources, nativeCaptureSourceId, previewNativeCaptureSource, type NativeCaptureSource } from './media/native-window-capture';

export function NativeCapturePicker({ disabled, onSelect, surface, activeId, activeTrack }: {
  disabled: boolean;
  onSelect: (sourceId: string) => Promise<void>;
  surface: 'window' | 'monitor';
  activeId?: string | null;
  activeTrack?: MediaStreamTrack | null;
}) {
  const t = useI18n();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const [sources, setSources] = useState<NativeCaptureSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<NativeCaptureSource | null>(null);
  const [previews, setPreviews] = useState<Record<string, string | null>>({});
  const [confirming, setConfirming] = useState(false);
  const pendingPreview = useRef<Promise<void> | null>(null);
  const confirmingRef = useRef(false);
  const generation = useRef(0);

  async function refreshSources() {
    const request = ++generation.current;
    const selectedId = selected ? nativeCaptureSourceId(selected) : null;
    setSelected(null);
    setSources([]);
    setPreviews({});
    setError('');
    setLoading(true);
    try {
      const available = await listNativeCaptureSources(surface);
      if (request === generation.current && dialog.current?.open) {
        setSources(available);
        setSelected(available.find(source => nativeCaptureSourceId(source) === selectedId) ?? null);
      }
    } catch (error) {
      if (request === generation.current && dialog.current?.open) setError(String(error));
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    const list = grid.current;
    if (!list || !sources.length) return;
    const opened = generation.current;
    const visible = new Set<Element>();
    const byHandle = new Map(sources.map(source => [source.handle, source]));
    let disposed = false;

    function loadNext() {
      if (disposed || opened !== generation.current || !dialog.current?.open || confirmingRef.current || pendingPreview.current) return;
      const tile = visible.values().next().value;
      if (!tile) return;
      visible.delete(tile);
      observer.unobserve(tile);
      const source = byHandle.get(tile.getAttribute('data-preview-handle') ?? '');
      if (!source) return;

      const sameSource = activeId === nativeCaptureSourceId(source) && activeTrack?.readyState === 'live';
      pendingPreview.current = previewNativeCaptureSource(source, sameSource ? activeTrack : undefined)
        .catch(() => null)
        .then(image => {
          if (!disposed && dialog.current?.open && opened === generation.current) {
            setPreviews(previous => ({ ...previous, [source.handle]: image }));
          }
        }).finally(() => {
          pendingPreview.current = null;
          loadNext();
        });
    }

    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      loadNext();
    }, { root: list });
    for (const tile of list.children) observer.observe(tile);
    void pendingPreview.current?.then(loadNext);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [sources, activeId, activeTrack]);

  async function confirm() {
    if (disabled || confirmingRef.current || !selected) return;
    const id = nativeCaptureSourceId(selected);
    const opened = generation.current;
    confirmingRef.current = true;
    setConfirming(true);
    await pendingPreview.current;
    if (opened !== generation.current || !dialog.current?.open) return;
    dialog.current.close();
    if (id !== activeId || activeTrack?.readyState !== 'live') void onSelect(id);
  }

  const isWindow = surface === 'window';
  const label = t(isWindow ? 'share.pickNativeWindow' : 'share.pickNativeMonitor');
  return <>
    <button className="btn btn--primary" type="button" data-native-window-picker={isWindow || undefined}
      data-native-monitor-picker={!isWindow || undefined} disabled={disabled || loading || confirming}
      onClick={() => {
        dialog.current?.showModal();
        void refreshSources();
      }}>{label}</button>
    <dialog ref={dialog} className="log-dialog native-capture-picker" aria-labelledby={titleId} onClose={() => {
      ++generation.current;
      confirmingRef.current = false;
      setConfirming(false);
      setLoading(false);
      setSelected(null);
      setSources([]);
      setPreviews({});
    }}>
      <div className="log-dialog__header">
        <h2 id={titleId}>{label}</h2>
        <button type="button" className="btn btn--tiny" onClick={() => dialog.current?.close()}>{t('share.nativeWindowClose')}</button>
      </div>
      {error && <p className="hint hint--warn" role="alert">{error}</p>}
      {loading && <p className="hint hint--dim" role="status">{t('share.nativeCaptureLoadingSources')}</p>}
      {!loading && !error && sources.length === 0 && <p className="hint hint--dim">{t('share.noSources')}</p>}
      <ul ref={grid} className="native-capture-picker__grid" aria-label={label}>
        {sources.map(source => {
          const preview = previews[source.handle];
          const detail = source.pid === undefined ? source.detail : undefined;
          const sourceLabel = detail ? `${source.title} · ${detail}` : source.title;
          return <li key={source.handle} data-preview-handle={source.handle}>
            <button type="button" className="btn btn--ghost native-capture-picker__option"
              data-native-window={isWindow ? source.handle : undefined} data-native-monitor={isWindow ? undefined : source.handle}
              aria-label={sourceLabel} aria-pressed={selected === source} disabled={disabled || confirming}
              onClick={() => setSelected(source)} title={sourceLabel}>
              <span className="native-capture-picker__thumbnail">
                {preview ? <img src={preview} alt="" data-native-capture-preview /> : <>
                  <ViewerIcon name="picture" />
                  <span>{t(preview === null ? 'share.nativeCapturePreviewUnavailable' : 'share.nativeCaptureLoadingPreview')}</span>
                </>}
              </span>
              <span className="native-capture-picker__caption">
                {source.icon ? <img src={source.icon} alt="" width="20" height="20" /> : <ViewerIcon name="picture" />}
                <span className="native-capture-picker__caption-text">
                  <span>{source.title}</span>
                  {detail && <span className="native-capture-picker__detail">{detail}</span>}
                </span>
              </span>
            </button>
          </li>;
        })}
      </ul>
      <div className="native-capture-picker__footer">
        <button className="btn btn--ghost" type="button" disabled={disabled || loading || confirming}
          onClick={() => void refreshSources()}>{t('share.nativeCaptureRefresh')}</button>
        <button className="btn btn--primary" type="button" data-start-native-capture
          disabled={disabled || confirming || !selected} onClick={() => void confirm()}>{t('share.nativeCaptureStart')}</button>
      </div>
    </dialog>
  </>;
}
