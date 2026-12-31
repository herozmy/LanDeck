import { useEffect, useRef, useState } from 'react';
import { api, localDNSPaths, message, type LocalDNSDashboard, type LocalDNSEntries, type LocalDNSFeatures,
  type LocalDNSLog, type LocalDNSRank, type LocalDNSRankType, type Service } from '../../shared/api';
import { formatBytes } from '../../shared/format';
import { Icon } from '../../shared/Icon';
import { ConnectionBadge, Freshness, Meter, percent } from '../../shared/metrics';
import { Modal } from '../../shared/Modal';

const tabs = ['解析记录', '排行统计', '开关与缓存'] as const;
const ranks = { client: '客户端', domain: '高频域名', domain_set: '分流集', slowest: '最慢查询' };
const switches = [
  ['request_blocking', '请求拦截'], ['block_special_qtypes', '拦截特殊记录类型'], ['adguard', 'AdGuard 过滤'],
  ['block_aaaa', '拦截 AAAA 记录'], ['full_cache', '完整缓存'], ['route_cache', '分流缓存'],
] as const;
const routes = [
  ['domestic', '国内'], ['foreign', '国外'], ['foreign_ecs', '国外 ECS'], ['fakeip', 'FakeIP'], ['blocked', '拦截'],
  ['adguard_blocked', 'AdGuard 拦截'], ['rewritten', '重写'], ['local', '本地'], ['overload_rejected', '过载拒绝'], ['errors', '错误'],
] as const;
const count = (n?: number | null) => n?.toLocaleString('zh-CN') ?? '—';
const ms = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2, useGrouping: false });
const formatMS = (n: number) => Number.isFinite(n) ? ms.format(n) : '—';
const clock = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const timestamp = (ms: number) => ms > 0 && ms <= 8.64e15 ? clock.format(ms) : '—';
const captureLabel = (value: boolean | null) => value == null ? '捕获状态未知' : value ? '日志捕获中' : '捕获已停止';
type Aliases = LocalDNSDashboard['client_aliases'];

// Only the dashboard polls. Paging, filtering and rank changes cancel the preceding request.
function useRead<T>(path: string, refresh: number, poll = false) {
  const [snapshot, setSnapshot] = useState<{ path: string; data: T; time: number }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    async function load() {
      if ((poll && document.hidden) || pending) return;
      pending = true;
      setLoading(true);
      try {
        const data = await api<T>(path, 'GET', undefined, signal);
        if (!signal.aborted) {
          setSnapshot({ path, data, time: Date.now() });
          setError('');
        }
      } catch (e) { if (!signal.aborted) setError(message(e)); }
      finally {
        pending = false;
        if (!signal.aborted) setLoading(false);
      }
    }
    setError('');
    void load();
    if (!poll) return () => controller.abort();
    const timer = window.setInterval(load, 15_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [path, refresh, poll]);
  return { data: snapshot?.path === path ? snapshot.data : undefined, time: snapshot?.time, error, loading };
}

function Stats({ data }: { data: LocalDNSDashboard }) {
  const { overview: o, status, querylog_stats: stats } = data;
  const upstreams = status?.upstream_stats ?? [];
  const cache = o.cache_bytes == null ? '内存占用未知' : formatBytes(o.cache_bytes) + (o.budget_bytes ? ' / ' + formatBytes(o.budget_bytes) : '');
  const queries = status?.stats;
  const activeRoutes = routes.filter(([key]) => (queries?.[key] ?? 0) > 0);
  const hit = queries?.total ? percent(queries.cache_hits / queries.total) : '—';
  return <>
    <section className="stats" aria-label="LocalDNS 概况">
      <div className="stat"><p className="stat-k">总查询量</p><p className="stat-v">{count(o.total_queries)}</p><p className="stat-sub">缓存命中率 {hit}</p></div>
      <div className="stat"><p className="stat-k">平均延迟</p><p className="stat-v">{o.average_duration_ms == null ? '—' : o.average_duration_ms.toFixed(2) + ' ms'}</p>
        <p className="stat-sub">活跃域名 {count(stats?.live_domain_count)}</p></div>
      <div className="stat"><p className="stat-k">活跃客户端</p><p className="stat-v">{count(o.client_count)}</p><p className="stat-sub">{captureLabel(o.capturing)}</p></div>
      <div className="stat"><p className="stat-k">缓存条目</p><p className="stat-v">{count(o.cache_entries)}</p><p className="stat-sub" title={cache}>{cache}</p></div>
    </section>
    {status && <section className="dns-health audit-card" aria-label="分流与上游">
      <div className="dns-routes"><h2>累计分流</h2>
        {(activeRoutes.length ? activeRoutes : routes.slice(0, 4)).map(([key, label]) =>
          <span key={key} className={key === 'overload_rejected' || key === 'errors' ? 'dns-warn' : ''}>
            {label} <strong>{count(status.stats[key])}</strong>
          </span>)}
      </div>
      <details>
        <summary><h2>上游健康</h2>
          {!!upstreams.length && <Meter label="健康上游比例" tone="health" value={(o.healthy_upstreams ?? 0) / upstreams.length} />}
          <span>{count(o.healthy_upstreams)} 正常</span><span className={o.unhealthy_upstreams ? 'dns-warn' : ''}>{count(o.unhealthy_upstreams)} 异常</span>
          <Icon name="down" size={15} />
        </summary>
        {!upstreams.length && <p className="note-right">暂无上游数据</p>}
        {upstreams.map((u, i) => <article className="dns-upstream" key={i}>
          <p><strong>{u.tag || u.addr}</strong> · {u.group} · {u.protocol.toUpperCase()} {u.addr}
            <span className={u.unhealthy ? 'dns-warn' : ''}> · {u.state === 'suspended' ? '已暂停' : u.unhealthy ? '近期有错误' : '正常'}</span></p>
          <p className="note-right">请求 {count(u.requests)} · 错误 {count(u.errors)} · 超时 {count(u.timeouts)} · P50 / P90 / P99 为 {formatMS(u.latency_p50_ms)} / {formatMS(u.latency_p90_ms)} / {formatMS(u.latency_p99_ms)} ms</p>
          {u.suspend_reason && <p className="dns-warn">暂停原因 · {u.suspend_reason}</p>}
          {u.recent_errors?.length ? u.recent_errors.map((item, j) => <p className="dns-warn" key={j}>{timestamp(item.time * 1000)} · {item.error}</p>)
            : u.last_error && <p className="note-right">上次错误 · {timestamp(u.last_error_unix * 1000)} · {u.last_error}</p>}
        </article>)}
      </details>
      {!!o.unhealthy_upstreams && <p className="dns-warn">异常或近期有错误 · {upstreams.filter(u => u.unhealthy).map(u => u.tag || u.addr).join('、')}</p>}
    </section>}
  </>;
}

function client(ip: string, aliases: Aliases) {
  const name = aliases && Object.hasOwn(aliases, ip) && aliases[ip];
  return name ? <span className="dns-alias"><strong>{name}</strong><small className="mono">{ip}</small></span> : <span className="mono">{ip}</span>;
}

function Logs({ rows, aliases, mobile, scroll }: {
  rows: LocalDNSLog[]; aliases: Aliases; mobile: boolean; scroll: React.RefObject<HTMLDivElement | null>;
}) {
  if (!rows.length) return <p className="empty compact" role="status">暂无匹配的解析记录</p>;
  const records = rows.map((row, i) => {
    const answers = row.answers?.map(a => a.data).filter(Boolean) ?? [];
    const summary = answers.length > 2
      ? <details><summary>{answers[0]} 等 {answers.length} 条回答</summary>{answers.slice(1).join(' · ')}</details>
      : answers.join(' · ') || '—';
    const key = row.query_time + '-' + i;
    const query = <><span className="kind-tag">{row.query_type}</span> <strong>{row.query_name}</strong></>;
    const domainSet = <span>{row.domain_set || '—'}{row.cache && <small className="dns-hit">命中缓存</small>}</span>;
    const code = <span className={row.response_code === 'NOERROR' ? '' : 'dns-warn'}>{row.response_code}</span>;
    return mobile ? <article className="vm-card" key={key}>
      <div className="vm-card-top"><div className="vm-name">{query}</div><span className="vm-card-right">{formatMS(row.duration_ms)} ms</span></div>
      <div className="mono">{summary}</div>
      <div className="vm-card-meta">{domainSet}{code}</div>
      <div className="vm-card-meta">{client(row.client_ip, aliases)}<time>{timestamp(row.query_time)}</time></div>
    </article> : <tr key={key}>
      <td className="dns-nowrap">{timestamp(row.query_time)}</td><td>{client(row.client_ip, aliases)}</td><td>{query}</td><td className="mono">{summary}</td>
      <td>{domainSet}</td><td className="dns-nowrap">{code}</td><td className="dns-nowrap">{formatMS(row.duration_ms)} ms</td>
    </tr>;
  });
  return mobile ? <div ref={scroll} className="dns-mobile-scroll" role="region" aria-label="解析记录卡片" tabIndex={0}>
      <div className="vm-cards">{records}</div>
    </div>
    : <div ref={scroll} className="table-wrap dns-table" role="region" aria-label="解析明细" tabIndex={0}>
      <table aria-label="解析记录"><thead><tr>{['时间', '客户端', '类型与域名', '回答', '分流集', '响应码', '耗时'].map(name => <th key={name} scope="col">{name}</th>)}</tr></thead>
        <tbody>{records}</tbody></table>
    </div>;
}

const emptyFilters = { q: '', exact: false, query_type: '', domain_set: '', response_code: '', client_contains: '' };
type ViewProps = { id: string; mobile: boolean; aliases: Aliases; refresh: number };

function Entries({ id, aliases, mobile, refresh }: ViewProps) {
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [page, setPage] = useState(1);
  const [reload, setReload] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const params = new URLSearchParams({ page: String(page), limit: '50' });
  for (const [key, value] of Object.entries(filters)) {
    if (String(value).trim() && value !== false) params.set(key, String(value).trim());
  }
  const { data, error, loading } = useRead<LocalDNSEntries>(localDNSPaths.entries(id, params), refresh + reload);
  const active = [filters.exact, filters.query_type, filters.domain_set, filters.response_code, filters.client_contains.trim()].filter(Boolean).length;
  const pagination = data?.pagination;
  function goToPage(next: number) {
    if (scroll.current) scroll.current.scrollTop = 0;
    setPage(next);
  }
  function apply(next: typeof draft) {
    goToPage(1);
    setDraft(next); setFilters(next); setReload(n => n + 1);
  }
  function select(key: 'query_type' | 'domain_set' | 'response_code', label: string, options?: string[] | null) {
    const values = new Set([...(options ?? []), draft[key]]);
    values.delete('');
    return <select aria-label={label} value={draft[key]} onChange={e => apply({ ...draft, [key]: e.target.value })}>
      <option value="">全部{label}</option>{[...values].map(v => <option key={v}>{v}</option>)}
    </select>;
  }
  const reset = <button className="btn" type="button" onClick={() => apply(emptyFilters)}>重置</button>;
  return <section aria-label="解析记录">
    <form className="dns-filters" role="search" onSubmit={e => { e.preventDefault(); apply(draft); }}>
      <input type="search" placeholder="域名 / IP" aria-label="关键词" maxLength={253} value={draft.q} onChange={e => setDraft({ ...draft, q: e.target.value })} />
      {mobile && <>
        <button className="btn dns-filter-toggle" type="button" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen(v => !v)}>
          高级筛选{active > 0 && <span className="dns-filter-count">{active}</span>}<Icon name="down" size={14} />
        </button>
        {reset}
      </>}
      {(!mobile || advancedOpen) && <div className="dns-advanced-filters">
        <label><input type="checkbox" checked={draft.exact} onChange={e => apply({ ...draft, exact: e.target.checked })} />精确匹配</label>
        {select('query_type', '记录类型', ['A', 'AAAA', 'HTTPS', ...(data?.filters.query_types ?? [])])}
        {select('domain_set', '分流集', data?.filters.domain_sets)}
        {select('response_code', '响应码', data?.filters.response_codes)}
        <input type="search" placeholder="客户端 IP" aria-label="客户端过滤" maxLength={128} value={draft.client_contains} onChange={e => setDraft({ ...draft, client_contains: e.target.value })} />
        <button className="btn primary" type="submit">筛选</button>
      </div>}
      {!mobile && reset}
    </form>
    {error && <p role="alert" className="status-note error mb-3">解析记录读取失败 · {error}</p>}
    {loading && !data && <p role="status" className="empty compact">正在读取解析记录…</p>}
    {data && <Logs scroll={scroll} rows={data.logs ?? []} aliases={data.client_aliases ?? aliases} mobile={mobile} />}
    {pagination && <nav className="dns-pager" aria-label="解析记录分页">
      <span>共 {count(pagination.total_items)} 条</span>
      <button className="btn" disabled={loading || pagination.current_page <= 1} onClick={() => goToPage(pagination.current_page - 1)}>上一页</button>
      <span>{pagination.current_page} / {Math.max(1, pagination.total_pages)}</span>
      <button className="btn" disabled={loading || pagination.current_page >= pagination.total_pages} onClick={() => goToPage(pagination.current_page + 1)}>下一页</button>
    </nav>}
  </section>;
}

function Rankings({ id, aliases, mobile, refresh }: ViewProps) {
  const [kind, setKind] = useState<LocalDNSRankType>('client');
  const scroll = useRef<HTMLDivElement>(null);
  const { data, error, loading } = useRead<LocalDNSRank[] | LocalDNSLog[]>(localDNSPaths.rank(id, kind, 50), refresh);
  function selectRank(next: LocalDNSRankType) {
    if (next !== kind && scroll.current) scroll.current.scrollTop = 0;
    setKind(next);
  }
  const title = ranks[kind];
  return <section aria-label="排行统计">
    <div className="toolbar"><div className="tabs" role="group" aria-label="排行类型">
      {(Object.keys(ranks) as LocalDNSRankType[]).map(key => <button key={key} className={'tab ' + (key === kind ? 'active' : '')}
        aria-pressed={key === kind} onClick={() => selectRank(key)}>{ranks[key]}</button>)}
    </div></div>
    {error && <p role="alert" className="status-note error mb-3">排行读取失败 · {error}</p>}
    {loading && !data && <p role="status" className="empty compact">正在读取排行…</p>}
    {data && (!data.length ? <p className="empty compact">暂无排行数据</p>
      : kind === 'slowest' ? <Logs scroll={scroll} rows={data as LocalDNSLog[]} aliases={aliases} mobile={mobile} />
      : <div ref={scroll} className={mobile ? 'dns-mobile-scroll' : 'audit-card dns-rank-scroll'} role="region" aria-label={title + '排行'} tabIndex={0}>
        <ol className={mobile ? 'vm-cards dns-rank' : 'dns-rank'} aria-label={title + '排行'}>
          {(data as LocalDNSRank[]).map((item, i) => <li key={i} className={mobile ? 'vm-card' : ''}>
            <span className="mono">{i + 1}</span><div>{kind === 'client' ? client(item.key, aliases) : item.key}</div><strong>{count(item.count)} 次</strong>
          </li>)}
        </ol>
      </div>)}
  </section>;
}

type Change = { path: string; label: string; patch?: Partial<LocalDNSFeatures> };

function Controls({ id, data, disabled, change }: {
  id: string; data: LocalDNSDashboard; disabled: boolean; change: (op: Change) => void;
}) {
  const [confirm, setConfirm] = useState<Change>();
  const { features, overview: { capturing }, cache_settings: cache } = data;
  const feature = (label: string, patch: Partial<LocalDNSFeatures>) => change({ path: localDNSPaths.features(id), label, patch });
  return <div className="dns-controls">
    <section className="audit-card">
      <h2>解析功能</h2>
      {switches.map(([key, label]) => <label className="service-switch-row" key={key}>
        <span>{label}{features?.[key] == null && <small>状态未知</small>}</span>
        <input type="checkbox" role="switch" aria-label={label} disabled={disabled || features?.[key] == null}
          checked={features?.[key] ?? false} onChange={e => feature(label, { [key]: e.target.checked })} />
      </label>)}
      <label className="dns-policy">客户端策略<select disabled={disabled || !features?.client_policy} value={features?.client_policy ?? ''}
        onChange={e => feature('客户端策略', { client_policy: e.target.value as LocalDNSFeatures['client_policy'] })}>
        {!features?.client_policy && <option value="">状态未知</option>}
        <option value="normal">常规模式</option><option value="listed_proxy_only">仅列表内代理</option><option value="listed_direct">列表内直连</option>
      </select></label>
    </section>
    <div>
      <section className="audit-card">
        <div className="audit-head"><h2>查询日志</h2><span className={'badge' + (capturing ? '' : ' stopped')}>{captureLabel(capturing)}</span></div>
        <p className="note-right">容量 {count(data.querylog_stats?.capacity)} 条 · 丢弃 {count(data.querylog_status?.dropped_blocks)} 块</p>
        <div className="actions mt-3">
          <button className="btn" disabled={disabled || capturing == null} onClick={() => change({
            path: localDNSPaths.querylog(id, capturing ? 'stop' : 'start'), label: capturing ? '停止捕获' : '开始捕获',
          })}>{capturing ? '停止捕获' : '开始捕获'}</button>
          <button className="op-btn danger" disabled={disabled || capturing == null} onClick={() => setConfirm({ path: localDNSPaths.querylog(id, 'clear'), label: '清空日志' })}>清空日志</button>
        </div>
      </section>
      <section className="audit-card">
        <div className="audit-head"><h2>缓存池</h2>{cache && <span className="note-right">内存预算 {cache.cache_memory_mb} MiB</span>}</div>
        {cache?.restart_needed && <p className="dns-warn">缓存设置需要重启后生效</p>}
        {!cache?.caches?.length && <p className="note-right">{cache ? '暂无缓存池' : '缓存池状态不可用'}</p>}
        {cache?.caches?.map(pool => <article className="dns-pool" key={pool.key}>
          <div className="vm-card-top"><div><strong>{pool.tag || pool.key}</strong>
            <p className="note-right">{count(pool.entries)} / {count(pool.max_entries)} 条</p></div>
            <button className="op-btn danger" aria-label={'清空缓存池 ' + pool.key} disabled={disabled || !/^[a-z0-9_-]+$/.test(pool.key)}
              onClick={() => setConfirm({ path: localDNSPaths.flush(id, pool.key), label: '清空缓存池「' + pool.key + '」' })}>清空缓存</button>
          </div>
          <p className="note-right">{formatBytes(pool.bytes)} / {formatBytes(pool.budget_bytes)}{pool.budget_bytes > 0 && ' · ' + percent(pool.bytes / pool.budget_bytes)}</p>
          {pool.budget_bytes > 0 && <Meter label={pool.key + ' 内存占用'} value={pool.bytes / pool.budget_bytes} />}
        </article>)}
      </section>
    </div>
    {confirm && <Modal small title={confirm.label} close={() => setConfirm(undefined)}>
      <div className="modal-body"><p>确定要{confirm.label}吗？此操作无法撤销。</p></div>
      <div className="modal-foot justify-end"><button className="btn" onClick={() => setConfirm(undefined)}>取消</button>
        <button className="btn danger" disabled={disabled} onClick={() => { setConfirm(undefined); change(confirm); }}>确认清空</button></div>
    </Modal>}
  </div>;
}

export function LocalDNS({ service, mobile, edit }: { service: Service; mobile: boolean; edit: () => void }) {
  const [tab, setTab] = useState<typeof tabs[number]>('解析记录');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const { id } = service;
  const { data, time, error, loading } = useRead<LocalDNSDashboard>(localDNSPaths.dashboard(id), refresh, true);
  async function change({ path, label, patch }: Change) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); setNotice(undefined);
    try {
      await api<void>(path, patch ? 'PUT' : 'POST', patch, controller.signal);
      if (!controller.signal.aborted) setNotice({ error: false, text: label + ' · 操作成功' });
    } catch (e) {
      if (!controller.signal.aborted) setNotice({ error: true, text: label + ' · ' + message(e) });
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) { setRefresh(n => n + 1); setBusy(false); }
    }
  }
  const status = data?.status;
  const props = { id, mobile, refresh, aliases: data?.client_aliases ?? null };
  return <div className="localdns-panel">
    <header className="topbar">
      <div className="page-heading"><div>
        <h1 className="page-h">{service.name}<span className="auth-chip">LocalDNS</span><ConnectionBadge connected={!!data} error={error} /></h1>
        <p className="page-sub">{status ? [status.version, 'DNS ' + status.dns_listen, 'API ' + status.api_listen].join(' · ') : service.url} <Freshness at={time} error={error} /></p>
      </div></div>
      <div className="actions">
        <button className="btn" disabled={busy || loading} onClick={() => setRefresh(n => n + 1)}><Icon name="refresh" size={14} />刷新</button>
        <button className="btn" disabled={busy} onClick={edit}>配置</button>
      </div>
    </header>
    {error && <p className="status-note error mb-3" role="alert">{error}</p>}
    {data?.warnings.map(warning => <p className="status-note warning mb-3" role="status" key={warning}>{warning}</p>)}
    {data && <Stats data={data} />}
    <div className="tabs pve-view-tabs" role="group" aria-label="LocalDNS 视图">
      {tabs.map(name => <button className={'tab ' + (tab === name ? 'active' : '')} key={name} aria-pressed={tab === name}
        onClick={() => { setTab(name); setNotice(undefined); }}>{name}</button>)}
    </div>
    {busy ? <p role="status" className="status-note mb-3">正在执行操作…</p> : notice && <p role={notice.error ? 'alert' : 'status'}
      className={'status-note mb-3 ' + (notice.error ? 'error' : 'success')}>{notice.text}</p>}
    {tab === '解析记录' ? <Entries {...props} /> : tab === '排行统计' ? <Rankings {...props} />
      : data ? <Controls id={id} data={data} disabled={busy || loading || !!error} change={change} />
      : <p className="empty compact">{error ? '无法读取控制状态，请刷新后重试' : '正在读取开关与缓存…'}</p>}
  </div>;
}
