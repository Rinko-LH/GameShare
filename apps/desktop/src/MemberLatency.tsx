import { fmt, useI18n } from './i18n';
import type { LinkState } from './rtc/types';

export function MemberLatency({ state = 'new', latency }: { state?: LinkState; latency?: number | null }) {
  const t = useI18n();
  const ms = state === 'connected' && latency != null ? Math.round(latency) : null;
  const measuring = state === 'new' || state === 'connecting' || state === 'connected';
  const description = ms != null ? fmt('room.memberLatencyValue', { ms }) :
    t(measuring ? 'room.memberLatencyMeasuring' : 'room.memberLatencyUnavailable');
  return <span className="member__latency" title={t('room.memberLatency')} aria-label={description}>
    {ms != null ? `${ms} ms` : measuring ? t('room.memberLatencyMeasuring') : '—'}
  </span>;
}
