import { useEffect, useState } from 'react';

export const percent = (value: number) => (value * 100).toFixed(1) + '%';

export const uptime = (seconds: number) => {
  const days = Math.floor(seconds / 86400), hours = Math.floor(seconds / 3600) % 24;
  return days ? days + ' 天 ' + hours + ' 小时' : hours + ' 小时 ' + Math.floor(seconds / 60) % 60 + ' 分钟';
};

export function Meter({ value, color = '', label = '使用比例', tone = 'usage' }: {
  value: number; color?: string; label?: string; tone?: 'usage' | 'health';
}) {
  const size = Math.max(0, Math.min(100, value * 100));
  // Usage meters turn amber/red as they fill; health meters (e.g. online
  // ratio) invert that. The legacy color prop only picks the calm color.
  const level = tone === 'health'
    ? size >= 99.5 ? 'green' : size >= 50 ? 'amber' : 'red'
    : size > 90 ? 'red' : size >= 75 ? 'amber' : color || 'green';
  return <div className="bar-bg" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(size)}>
    <div className={'bar-fill ' + level} style={{ width: size + '%' }} />
  </div>;
}

export const lockTitle = '核心锁定中，先解除锁定才能操作';

/** Low-key data freshness: 更新于 HH:MM:SS, amber once stale (>2 poll cycles). */
export function Freshness({ at, error, staleAfter = 30_000 }: {
  at?: string | number; error?: string; staleAfter?: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!at) return null;
  const time = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(time)) return null;
  const stale = now - time > staleAfter;
  const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(time);
  return <span className={'freshness' + (stale || error ? ' stale' : '')} title={error ? '刷新失败 · ' + error : undefined}>
    更新于 {clock}{error ? ' · 显示上次数据' : stale ? ' · 数据可能过期' : ''}
  </span>;
}

export function ConnectionBadge({ connected, error, loading }: { connected: boolean; error: string; loading?: boolean }) {
  return <span className={'badge ' + (error ? 'offline' : connected ? '' : 'stopped')} role="status">
    {!error && (loading || !connected) ? <Spinner /> : <span className="dot" />}
    {error ? '连接失败' : connected ? '已连接' : '正在连接…'}
  </span>;
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}
