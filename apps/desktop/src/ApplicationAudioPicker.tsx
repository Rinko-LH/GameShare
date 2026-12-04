import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { t } from './i18n';
import { listAudioApplications, type AudioApplication } from './media/process-audio';

export function ApplicationAudioPicker({ active, systemActive, muted, disabled, onSelect, onToggleMute }: {
  active: AudioApplication | null;
  systemActive: boolean;
  muted: boolean;
  disabled: boolean;
  onSelect: (source: number | 'system') => Promise<void>;
  onToggleMute: () => void;
}) {
  const listId = useId();
  const panel = useRef<HTMLDivElement | null>(null);
  const [applications, setApplications] = useState<AudioApplication[]>([]);
  const [pending, setPending] = useState<'loading' | 'switching' | null>(null);
  const [error, setError] = useState<'listError' | 'switchError' | null>(null);

  const bindTrigger = useCallback((node: HTMLButtonElement | null) => {
    node?.setAttribute('popovertarget', listId);
  }, [listId]);

  const bindPanel = useCallback((node: HTMLDivElement | null) => {
    panel.current = node;
    node?.setAttribute('popover', 'auto');
  }, []);

  const close = useCallback(() => panel.current?.hidePopover(), []);

  useEffect(() => {
    const dismissOnScroll = (event: Event) => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return;
      close();
    };
    window.addEventListener('scroll', dismissOnScroll, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', dismissOnScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [close]);

  const refresh = async () => {
    if (disabled || pending) return;
    setPending('loading');
    setError(null);
    try {
      setApplications(await listAudioApplications());
    } catch {
      setError('listError');
    } finally {
      setPending(null);
    }
  };

  const select = async (source: number | 'system') => {
    if (disabled || pending || (source === 'system' ? systemActive : active?.pid === source)) return;
    setPending('switching');
    setError(null);
    try {
      await onSelect(source);
      close();
    } catch {
      setError('switchError');
    } finally {
      setPending(null);
    }
  };

  return <div className="application-audio" onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    <div className="share-actions">
      <button ref={bindTrigger} className="btn btn--ghost application-audio__trigger" type="button" disabled={disabled}
        aria-controls={listId} aria-disabled={pending === 'switching'}
        onClick={event => {
          if (pending === 'switching') {
            event.preventDefault();
            return;
          }
          const popup = panel.current;
          if (!popup || popup.matches(':popover-open')) return;

          const rect = event.currentTarget.getBoundingClientRect();
          const gap = 6;
          const below = window.innerHeight - rect.bottom - gap;
          const above = rect.top - gap;
          const opensBelow = below >= 200 || below >= above;
          const width = Math.min(Math.max(rect.width, 200), window.innerWidth - 2 * gap);
          popup.style.width = `${width}px`;
          popup.style.left = `${Math.max(gap, Math.min(rect.left, window.innerWidth - width - gap))}px`;
          popup.style.top = opensBelow ? `${rect.bottom + gap}px` : '';
          popup.style.bottom = opensBelow ? '' : `${window.innerHeight - rect.top + gap}px`;
          popup.style.setProperty('--available-height', `${Math.max(0, (opensBelow ? below : above) - gap)}px`);

          if (!pending) {
            setApplications([]);
            void refresh();
          }
        }}>
        {t(active || systemActive ? 'share.audioApplication.change' : 'share.audioApplication.choose')}
      </button>
      {(active || systemActive) && <button className="btn btn--ghost application-audio__mute" type="button"
        aria-label={t('share.audioApplication.mute')} aria-pressed={muted}
        title={t(muted ? 'share.audioApplication.unmute' : 'share.audioApplication.mute')}
        disabled={disabled} onClick={onToggleMute}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M2 6h3l4-3v10l-4-3H2z" />
          {muted ? <path d="m2 2 12 12" /> : <path d="M11 6a2.8 2.8 0 0 1 0 4m2-6a5.7 5.7 0 0 1 0 8" />}
        </svg>
      </button>}
    </div>
    <div id={listId} ref={bindPanel} className="application-audio__panel">
      <div className="application-audio__scroll">
        {pending && <p className="hint hint--dim" role="status">
          {t(pending === 'loading' ? 'share.audioApplication.loading' : 'share.audioApplication.switching')}
        </p>}
        <ul className="application-audio__list" aria-label={t('share.audioApplication.label')}>
          <li>
            <button type="button" className="btn btn--tiny application-audio__option"
              aria-current={systemActive ? 'true' : undefined} aria-disabled={systemActive || !!pending}
              disabled={disabled || systemActive} onClick={() => void select('system')}>
              {t('share.systemAudio')}
              {systemActive && <span className="tag">{t('share.audioApplication.current')}</span>}
            </button>
          </li>
          {applications.map(app => {
            const current = app.pid === active?.pid;
            return <li key={app.pid}>
              <button type="button" className="btn btn--tiny application-audio__option"
                aria-current={current ? 'true' : undefined} aria-disabled={current || !!pending}
                disabled={disabled || current} onClick={() => void select(app.pid)}>
                {app.title}
                {current && <span className="tag">{t('share.audioApplication.current')}</span>}
              </button>
            </li>;
          })}
        </ul>
        {error && <p className="hint hint--warn" role="alert">
          {t(error === 'listError' ? 'share.audioApplication.listError' : 'share.audioApplication.switchError')}
        </p>}
        {!pending && !error && applications.length === 0 && <p className="hint hint--dim" role="status">
          {t('share.audioApplication.empty')}
        </p>}
      </div>
      <div className="row application-audio__footer">
        <button className="btn btn--tiny btn--shrink" type="button" disabled={disabled}
          aria-disabled={!!pending} onClick={() => void refresh()}>
          {t('share.audioApplication.refresh')}
        </button>
        <button className="btn btn--tiny btn--shrink" type="button" disabled={pending === 'switching'} onClick={close}>
          {t('mic.cancelKey')}
        </button>
      </div>
    </div>
  </div>;
}
