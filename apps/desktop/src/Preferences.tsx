import { useRef, useState } from 'react';
import { useI18n } from './i18n';
import { readFloatAspect, writeFloatAspect } from './tauri-tiles';
import type { FloatQualityPreference } from './float-video-quality';

export function Preferences({ floatQuality, onFloatQualityChange }: {
  floatQuality: FloatQualityPreference;
  onFloatQualityChange: (value: FloatQualityPreference) => void;
}) {
  const t = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [aspect, setAspect] = useState(readFloatAspect);

  return <>
    <button type="button" className="header-action" aria-haspopup="dialog" aria-controls="preferences-dialog"
      onClick={() => dialog.current?.showModal()}>
      <svg className="header-action__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <path d="M2 4h5m3 0h4M2 8h8m3 0h1M2 12h2m3 0h7" />
        <circle cx="8.5" cy="4" r="1.5" /><circle cx="11.5" cy="8" r="1.5" /><circle cx="5.5" cy="12" r="1.5" />
      </svg>
      {t('preferences.title')}
    </button>
    <dialog id="preferences-dialog" ref={dialog} className="preferences-dialog" aria-labelledby="preferences-title"
      onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <div className="log-dialog__header">
        <h2 id="preferences-title">{t('preferences.title')}</h2>
        <button type="button" className="btn btn--tiny" onClick={() => dialog.current?.close()}>{t('win.close')}</button>
      </div>
      <fieldset className="preferences-dialog__group">
        <legend>{t('preferences.floatRatio')}</legend>
        {(['picture', 'free'] as const).map((value) => <label className="preferences-dialog__option" key={value}>
          <input type="radio" name="float-aspect" value={value} checked={aspect === value}
            aria-labelledby={`preferences-float-aspect-${value}`}
            aria-describedby={`preferences-float-aspect-${value}-hint`}
            onChange={() => { writeFloatAspect(value); setAspect(value); }} />
          <span id={`preferences-float-aspect-${value}`}>{t(`preferences.floatRatio.${value}`)}</span>
          <small id={`preferences-float-aspect-${value}-hint`}>{t(`preferences.floatRatio.${value}Hint`)}</small>
        </label>)}
      </fieldset>
      <fieldset className="preferences-dialog__group">
        <legend>{t('preferences.floatQuality')}</legend>
        {(['adaptive', 'default'] as const).map((value) => <label className="preferences-dialog__option" key={value}>
          <input type="radio" name="float-quality" value={value} checked={floatQuality === value}
            aria-labelledby={`preferences-float-quality-${value}`}
            aria-describedby={`preferences-float-quality-${value}-hint`}
            onChange={() => onFloatQualityChange(value)} />
          <span id={`preferences-float-quality-${value}`}>{t(`preferences.floatQuality.${value}`)}</span>
          <small id={`preferences-float-quality-${value}-hint`}>{t(`preferences.floatQuality.${value}Hint`)}</small>
        </label>)}
      </fieldset>
    </dialog>
  </>;
}
