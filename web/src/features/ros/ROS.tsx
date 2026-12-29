import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, message, rosPath, type ROSDashboard, type ROSRow, type ROSSystem, type ROSTraffic, type Service } from '../../shared/api';
import { ConnectionBadge, Freshness, lockTitle, Meter, percent } from '../../shared/metrics';
import { rosBytes, rosOnlineLeases, rosRate, rosTemperature, rosUsage, withROSTraffic } from './data';
import { formatBytes } from '../../shared/format';
import { serviceLinks } from '../../shared/links';
import { Modal } from '../../shared/Modal';
import { ActionSheet, Toasts, useToasts } from '../../shared/ui';

function routerWebURL(service: Service) {
  const { primary } = serviceLinks(service);
  if (!primary || service.external_url?.trim()) return primary;
  const url = new URL(primary);
  url.pathname = url.pathname.replace(/\/rest\/?$/, '');
  return url.href;
}

const tabs = ['接口与流量', 'DHCP 终端', '路由与策略', '诊断与日志'] as const;
const firewallKinds = ['filter', 'nat', 'mangle'] as const;
const firewallLabels = { filter: '过滤', nat: 'NAT', mangle: '标记与修改' };

type Column = [label: string, field: string | ((row: ROSRow) => ReactNode)];

function defaultCard(row: ROSRow, columns: Column[]) {
  return <dl className="ros-card-kv">{columns.map(([label, field]) => <div key={label}>
    <dt>{label}</dt><dd>{typeof field === 'function' ? field(row) : row[field] || '—'}</dd>
  </div>)}</dl>;
}

function ROSTable({ title, rows, columns, searchable = false, renderCard, onCardClick, onSearchChange }: {
  title: string; rows: ROSRow[]; columns: Column[]; searchable?: boolean;
  renderCard?: (row: ROSRow, index: number) => ReactNode;
  onCardClick?: (row: ROSRow) => void; onSearchChange?: () => void;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const shown = searchable && needle
    ? rows.filter(row => Object.values(row).some(value => value?.toLowerCase().includes(needle)))
    : rows;
  return <section className="ros-section">
    <div className="ros-table-head">
      <h2 className="fnos-section-title">{title}</h2>
      {searchable && <span className="ros-table-search">
        <input className="search" type="search" aria-label={'搜索' + title} placeholder={'搜索' + title}
          value={query} onChange={e => { setQuery(e.target.value); onSearchChange?.(); }} />
        <span className="note-right" role="status">{shown.length} / {rows.length} 条</span>
      </span>}
    </div>
    {shown.length ? <>
      <div className="table-wrap ros-table" tabIndex={0} role="region" aria-label={title}>
        <table aria-label={title}>
          <thead><tr>{columns.map(([label]) => <th key={label} scope="col">{label}</th>)}</tr></thead>
          <tbody>{shown.map((row, i) => <tr key={row['.id'] ?? i}>
            {columns.map(([label, field]) => <td key={label}>{typeof field === 'function' ? field(row) : row[field] || '—'}</td>)}
          </tr>)}</tbody>
        </table>
      </div>
      <div className="ros-cards" role="region" aria-label={title + ' 卡片'}>
        {shown.map((row, i) => <article className={'vm-card ros-card' + (onCardClick ? ' clickable' : '')} key={row['.id'] ?? i}
          onClick={onCardClick ? () => { if (!window.getSelection()?.toString()) onCardClick(row); } : undefined}>
          {renderCard ? renderCard(row, i) : defaultCard(row, columns)}
        </article>)}
      </div>
    </> : <p className="empty compact">{rows.length ? '没有匹配的记录' : '暂无记录'}</p>}
  </section>;
}

type Operation = { title: string; target: string; path: string; method: 'POST' | 'PUT'; body?: { locked: boolean; confirmed?: boolean } | { disabled: boolean }; comment?: string };
type Sheet = { type: 'interface'; key: string } | { type: 'lease'; key: string }
  | { type: 'firewall'; key: string; kind: (typeof firewallKinds)[number] };

export function ROS({ service, edit }: {
  service: Service; edit: () => void;
}) {
  const [data, setData] = useState<ROSDashboard>();
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [error, setError] = useState('');
  const [tab, setTab] = useState<(typeof tabs)[number]>(tabs[0]);
  const [query, setQuery] = useState('');
  const [leaseFilter, setLeaseFilter] = useState('all');
  const [kind, setKind] = useState<(typeof firewallKinds)[number]>('filter');
  const [operation, setOperation] = useState<Operation>();
  const [sheet, setSheet] = useState<Sheet>();
  const [pending, setPending] = useState(false);
  const [target, setTarget] = useState('');
  const [count, setCount] = useState(3);
  const [pingRows, setPingRows] = useState<ROSRow[]>();
  const { toasts, push: toast } = useToasts();
  const request = useRef<AbortController>(null);
  const trafficRequest = useRef<AbortController>(null);
  const path = rosPath(service.id);
  const web = routerWebURL(service);

  const refresh = useCallback(async () => {
    request.current?.abort();
    trafficRequest.current?.abort();
    trafficRequest.current = null;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    try {
      const dashboard = await api<ROSDashboard>(path + '/dashboard', 'GET', undefined, signal);
      if (!signal.aborted) { setData(dashboard); setUpdatedAt(Date.now()); setError(''); }
    } catch (e) {
      if (!signal.aborted) setError(message(e));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [path]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!request.current && !document.hidden) void refresh();
    }, 15_000);
    const trafficTimer = window.setInterval(async () => {
      if (document.hidden || request.current || trafficRequest.current) return;
      const controller = new AbortController();
      trafficRequest.current = controller;
      try {
        const traffic = await api<ROSTraffic>(path + '/traffic', 'GET', undefined, controller.signal);
        if (!controller.signal.aborted) setData(current => current && withROSTraffic(current, traffic));
      } catch {
        // Keep the last sample during a temporary failure and retry on the next tick.
      } finally {
        if (trafficRequest.current === controller) trafficRequest.current = null;
      }
    }, 2_000);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(trafficTimer);
      request.current?.abort();
      trafficRequest.current?.abort();
    };
  }, [path, refresh]);

  async function submit(op: Operation) {
    if (pending) return;
    setPending(true);
    try {
      await api(path + op.path, op.method, op.comment === undefined ? op.body : { comment: op.comment });
      toast(op.title + '成功 · ' + op.target);
    } catch (e) {
      toast(message(e), 'error');
    } finally {
      setOperation(undefined);
      await refresh();
      setPending(false);
    }
  }

  async function ping(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setPending(true);
    setPingRows(undefined);
    try {
      setPingRows(await api<ROSRow[]>(path + '/ping', 'POST', { target, count }));
    } catch (e) {
      toast(message(e), 'error');
    } finally {
      await refresh();
      setPending(false);
    }
  }

  function toggleControls(row: ROSRow, base: string, label: string) {
    const locked = row.locked === 'true';
    const disabled = row.disabled === 'true';
    return <div className="op-group" role="group" aria-label={label + ' 操作'}>
      <button className={'op-btn ' + (disabled ? 'start' : 'danger')}
        disabled={pending || !!error || locked || row.dynamic === 'true'} title={locked ? lockTitle : undefined}
        onClick={() => setOperation({ title: disabled ? '启用' : '禁用', target: label, path: base + '/toggle', method: 'POST', body: { disabled: !disabled } })}>{disabled ? '启用' : '禁用'}</button>
      <button className="op-btn" disabled={pending || !!error} aria-pressed={locked}
        onClick={() => setOperation({ title: locked ? '解锁' : '锁定', target: label, path: base + '/lock', method: 'PUT', body: { locked: !locked, confirmed: locked } })}>{locked ? '解锁' : '锁定'}</button>
    </div>;
  }
  function confirmSheet(op: Operation) {
    setSheet(undefined);
    setOperation(op);
  }

  const system = data?.system;
  const resource = system?.resource ?? {};
  const memory = rosUsage(resource, 'total-memory', 'free-memory');
  const disk = rosUsage(resource, 'total-hdd-space', 'free-hdd-space');
  const cpu = resource['cpu-load'] ? Number(resource['cpu-load']) / 100 : undefined;
  const wanNames = new Set(data?.routes.filter(row => row.active === 'true' && row['dst-address'] === '0.0.0.0/0')
    .flatMap(row => [row.gateway, row['immediate-gw']?.split('%').at(-1)]));
  for (const client of data?.dhcp_clients ?? []) {
    if (client.status === 'bound' && data?.routes.some(row => row.active === 'true' &&
      row['dst-address'] === '0.0.0.0/0' && row.gateway === client.gateway)) wanNames.add(client.interface);
  }
  const wan = data?.interfaces.filter(row => wanNames.has(row.name));
  const wanRate = (field: string) => {
    const rates = wan?.flatMap(row => row[field] === undefined ? [] : [Number(row[field])]) ?? [];
    return rosRate(rates.length ? String(rates.reduce((sum, rate) => sum + rate, 0)) : undefined);
  };
  const leases = data?.leases.filter(row =>
    (leaseFilter === 'all' || (leaseFilter === 'bound' ? row.status === 'bound' : row.dynamic !== 'true')) &&
    [row.address, row['mac-address'], row['host-name'], row.comment].some(value => (value ?? '').toLowerCase().includes(query.trim().toLowerCase())));
  const sheetRow = sheet?.type === 'interface' && tab === '接口与流量' ? data?.interfaces.find(row => row.name === sheet.key)
    : sheet?.type === 'lease' && tab === 'DHCP 终端' ? leases?.find(row => row['.id'] === sheet.key)
    : sheet?.type === 'firewall' && tab === '路由与策略' && sheet.kind === kind ? data?.firewall[kind].find(row => row['.id'] === sheet.key) : undefined;
  const sheetTarget = sheet?.type === 'interface' ? sheetRow?.name || '接口'
    : sheet?.type === 'lease' ? sheetRow?.address || sheet.key : sheetRow?.comment || kind + ' ' + sheet?.key;
  const sheetBase = sheet ? (sheet.type === 'interface' ? '/interfaces/' : sheet.type === 'lease' ? '/leases/'
    : '/firewall/' + sheet.kind + '/') + encodeURIComponent(sheet.key) : '';
  const sheetLocked = sheetRow?.locked === 'true';
  const sheetDisabled = sheetRow?.disabled === 'true';
  useEffect(() => { if (sheet && !sheetRow) setSheet(undefined); }, [sheet, sheetRow]);
  const badge = (text: string, active: boolean) => <span className={'badge ' + (active ? '' : 'stopped')}>{text}</span>;

  return <div className="ros-panel">
    <header className="topbar">
      <div className="page-heading"><div>
        <h1 className="page-h">{service.name} <span className="auth-chip">RouterOS</span>
          <ConnectionBadge connected={!!data} error={error} loading={!data && !error} />
        </h1>
        <p className="page-sub">{[system?.identity, system?.model, resource.version, resource['architecture-name']].filter(Boolean).join(' · ') || service.url}{' '}<Freshness at={updatedAt} error={error || undefined} /></p>
      </div></div>
      <div className="actions">
        <button className="btn" disabled={pending} onClick={() => void refresh()}>刷新</button>
        <button className="btn" onClick={edit}>配置</button>
        {web && <a className="btn" href={web} target="_blank" rel="noreferrer">Web UI ↗</a>}
      </div>
    </header>
    {error && <p className="status-note error mb-3" role="alert">{error}{data && ' · 显示上次读取的数据'}</p>}
    <section className="stats" aria-label="RouterOS 概况">
      <div className="stat"><p className="stat-k">CPU</p><p className="stat-v">{cpu !== undefined && Number.isFinite(cpu) ? percent(cpu) : '—'}</p>
        {cpu !== undefined && Number.isFinite(cpu) && <Meter value={cpu} label="CPU 使用率" color="green" />}
        <p className="stat-sub">{[resource.cpu, resource.uptime && '运行 ' + resource.uptime].filter(Boolean).join(' · ')}</p></div>
      <div className="stat"><p className="stat-k">内存</p><p className="stat-v">{memory ? percent(memory.used / memory.total) : '—'}</p>
        {memory && <><Meter value={memory.used / memory.total} label="内存使用率" color="amber" /><p className="stat-sub">{formatBytes(memory.used)} / {formatBytes(memory.total)}</p></>}
        {disk && <p className="stat-sub">磁盘 {formatBytes(disk.used)} / {formatBytes(disk.total)}</p>}</div>
      <div className="stat"><p className="stat-k">WAN 实时速率</p><p className="stat-v" aria-label="下行速率">↓ {wanRate('rx-bits-per-second')}</p>
        <p className="stat-sub">↑ {wanRate('tx-bits-per-second')} 上行</p>
        {!!wan?.length && <p className="stat-sub">{wan.map(row => row.name).join('、')}</p>}</div>
      <div className="stat"><p className="stat-k">在线租约 / 温度</p><p className="stat-v">{data && !data.warnings.includes('无法读取 /ip/dhcp-server/lease') ? rosOnlineLeases(data.leases) + ' / ' + data.leases.length : '—'}</p>
        {system && rosTemperature(system) && <p className="stat-sub">{rosTemperature(system)}</p>}</div>
    </section>
    <div className="tabs pve-view-tabs" role="group" aria-label="RouterOS 视图">
      {tabs.map(label => <button key={label} className={'tab ' + (label === tab ? 'active' : '')} aria-pressed={label === tab} onClick={() => { setSheet(undefined); setTab(label); }}>{label}</button>)}
    </div>
    {data?.warnings.map(warning => <p className="status-note warning mb-3" key={warning}>{warning}</p>)}
    {!data ? <p className="empty compact" role="status">{error ? '暂时无法读取 RouterOS' : '正在读取 RouterOS…'}</p> :
      tab === '接口与流量' ? <>
        <ROSTable searchable title="网络接口" rows={data.interfaces} columns={[
          ['接口', row => <><strong>{row.name}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}</>],
          ['类型', 'type'], ['状态', row => badge(row.disabled === 'true' ? '已禁用' : row.running === 'true' ? '运行中' : '未运行', row.running === 'true' && row.disabled !== 'true')],
          ['实时 RX / TX', row => <span className="mono">{rosRate(row['rx-bits-per-second'])} / {rosRate(row['tx-bits-per-second'])}</span>],
          ['累计 RX / TX', row => <span className="mono">{rosBytes(row['rx-byte'])} / {rosBytes(row['tx-byte'])}</span>], ['备注', 'comment'],
          ['操作', row => row.name && toggleControls(row, '/interfaces/' + encodeURIComponent(row.name), row.name)],
        ]} onCardClick={row => { if (row.name) setSheet({ type: 'interface', key: row.name }); }} onSearchChange={() => setSheet(undefined)}
          renderCard={row => <><div className="vm-card-top"><div><strong>{row.name}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{[row.type, row.comment].filter(Boolean).join(' · ') || '—'}</p></div>
            <div className="vm-card-right">{badge(row.disabled === 'true' ? '已禁用' : row.running === 'true' ? '运行中' : '未运行', row.running === 'true' && row.disabled !== 'true')}
              {row.name && <button type="button" className="icon-action sheet-open" aria-haspopup="dialog" aria-label={'操作 ' + row.name}
                onClick={e => { e.stopPropagation(); setSheet({ type: 'interface', key: row.name! }); }}>⋯</button>}
            </div>
          </div><dl className="ros-card-kv"><div><dt>实时 RX / TX</dt><dd>↓ {rosRate(row['rx-bits-per-second'])} · ↑ {rosRate(row['tx-bits-per-second'])}</dd></div><div><dt>累计 RX / TX</dt><dd>{rosBytes(row['rx-byte'])} / {rosBytes(row['tx-byte'])}</dd></div></dl></>} />
        {!!data.peers.length && <ROSTable title="WireGuard 对端" rows={data.peers} columns={[
          ['接口', 'interface'], ['允许地址', 'allowed-address'], ['对端地址', 'current-endpoint-address'], ['最近握手', 'last-handshake'],
          ['累计 RX / TX', row => rosBytes(row.rx) + ' / ' + rosBytes(row.tx)], ['备注', 'comment'],
        ]} />}
      </> : tab === 'DHCP 终端' ? <>
        <div className="toolbar ros-toolbar">
          <input className="search" type="search" aria-label="搜索 DHCP 终端" placeholder="搜索 IP、MAC、主机名或备注" value={query} onChange={e => { setSheet(undefined); setQuery(e.target.value); }} />
          <label>租约筛选<select value={leaseFilter} onChange={e => { setSheet(undefined); setLeaseFilter(e.target.value); }}>
            <option value="all">全部</option><option value="bound">在线</option><option value="static">静态</option>
          </select></label>
        </div>
        <ROSTable title="DHCP 租约" rows={leases ?? []} columns={[
          ['终端', row => <><strong className="mono">{row.address}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{row['host-name']} <span className="mono">{row['mac-address']}</span></p></>],
          ['状态', row => (row.status === 'bound' ? '在线' : row.status || '未知') + ' · ' + (row.dynamic === 'true' ? '动态' : '静态')],
          ['到期时间', 'expires-after'], ['备注', 'comment'],
          ['操作', row => {
            const base = '/leases/' + encodeURIComponent(row['.id'] ?? '');
            const target = row.address || row['.id'] || '租约';
            const locked = row.locked === 'true';
            return row['.id'] && <div className="op-group">
              {row.dynamic === 'true' && <button className="op-btn" disabled={pending || !!error || locked}
                onClick={() => setOperation({ title: '转为静态', target, path: base + '/static', method: 'POST' })}>转为静态</button>}
              <button className="op-btn" disabled={pending || !!error || locked}
                onClick={() => setOperation({ title: '编辑备注', target, path: base + '/comment', method: 'PUT', comment: row.comment ?? '' })}>编辑备注</button>
              <button className="op-btn" disabled={pending || !!error} aria-pressed={locked}
                onClick={() => setOperation({ title: locked ? '解锁' : '锁定', target, path: base + '/lock', method: 'PUT', body: { locked: !locked, confirmed: locked } })}>{locked ? '解锁' : '锁定'}</button>
            </div>;
          }],
        ]} onCardClick={row => { if (row['.id']) setSheet({ type: 'lease', key: row['.id'] }); }} renderCard={row => <>
          <div className="vm-card-top"><div><strong className="mono">{row.address || '—'}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{[row['host-name'], row['mac-address']].filter(Boolean).join(' · ') || '—'}</p></div>
            <div className="vm-card-right">{badge((row.status === 'bound' ? '在线' : row.status || '未知') + ' · ' + (row.dynamic === 'true' ? '动态' : '静态'), row.status === 'bound')}
              {row['.id'] && <button type="button" className="icon-action sheet-open" aria-haspopup="dialog" aria-label={'操作 ' + (row.address || row['.id'])}
                onClick={e => { e.stopPropagation(); setSheet({ type: 'lease', key: row['.id']! }); }}>⋯</button>}
            </div>
          </div><dl className="ros-card-kv"><div><dt>到期时间</dt><dd>{row['expires-after'] || '—'}</dd></div><div><dt>备注</dt><dd>{row.comment || '—'}</dd></div></dl>
        </>} />
      </> : tab === '路由与策略' ? <>
        <ROSTable title="IP 地址" rows={data.addresses} columns={[[ '地址', 'address'], ['接口', 'interface'], ['网络', 'network']]} />
        <ROSTable title="DHCP 客户端" rows={data.dhcp_clients} columns={[[ '接口', 'interface'], ['地址', 'address'], ['网关', 'gateway'], ['状态', 'status']]} />
        <ROSTable title="路由表" rows={data.routes} columns={[[ '目的网络', 'dst-address'], ['网关', 'gateway'], ['距离', 'distance'], ['路由表', 'routing-table'],
          ['状态', row => badge(row.active === 'true' ? '活跃' : '未活跃', row.active === 'true')]]} />
        <div className="toolbar ros-toolbar"><label>防火墙规则类型<select value={kind} onChange={e => { setSheet(undefined); setKind(e.target.value as typeof kind); }}>
          {firewallKinds.map(value => <option key={value} value={value}>{firewallLabels[value]}</option>)}
        </select></label></div>
        <ROSTable searchable title="防火墙规则" rows={data.firewall[kind]} columns={[
          ['链 / 动作', row => <><strong>{row.chain} · {row.action}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{row.comment}</p></>],
          ['匹配', row => [row.protocol, row['src-address'], row['dst-address'], row['in-interface'], row['out-interface']].filter(Boolean).join(' · ') || '—'],
          ['状态', row => badge(row.disabled === 'true' ? '已禁用' : '已启用', row.disabled !== 'true')],
          ['操作', row => row['.id'] && toggleControls(row, '/firewall/' + kind + '/' + encodeURIComponent(row['.id']), row.comment || kind + ' ' + row['.id'])],
        ]} onCardClick={row => { if (row['.id']) setSheet({ type: 'firewall', key: row['.id'], kind }); }} onSearchChange={() => setSheet(undefined)}
          renderCard={row => <><div className="vm-card-top"><div><strong>{row.chain} · {row.action}</strong>{row.locked === 'true' && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{row.comment || '—'}</p></div>
            <div className="vm-card-right">{badge(row.disabled === 'true' ? '已禁用' : '已启用', row.disabled !== 'true')}
              {row['.id'] && <button type="button" className="icon-action sheet-open" aria-haspopup="dialog" aria-label={'操作 ' + (row.comment || kind + ' ' + row['.id'])}
                onClick={e => { e.stopPropagation(); setSheet({ type: 'firewall', key: row['.id']!, kind }); }}>⋯</button>}
            </div>
          </div><div className="ros-card-match mono">{[row.protocol, row['src-address'], row['dst-address'], row['in-interface'], row['out-interface']].filter(Boolean).join(' · ') || '—'}</div></>} />
      </> : <>
        <section className="ros-section">
          <h2 className="fnos-section-title">快速 Ping</h2>
          <form className="ros-toolbar" onSubmit={e => void ping(e)}>
            <label>目标 IP 或主机名<input value={target} onChange={e => setTarget(e.target.value)} required maxLength={253} /></label>
            <label>次数<input type="number" min={1} max={5} required value={count || ''} onChange={e => setCount(Number(e.target.value))} /></label>
            <button className="btn primary" disabled={pending}>开始 Ping</button>
          </form>
          {pingRows && <ROSTable title="Ping 结果" rows={pingRows} columns={[
            ['序号', 'seq'], ['主机', 'host'], ['耗时', 'time'], ['状态', 'status'], ['接收 / 发送', row => [row.received, row.sent].filter(Boolean).join(' / ') || '—'],
          ]} />}
        </section>
        <ROSTable searchable title="RouterOS 日志" rows={[...data.logs].reverse()} columns={[[ '时间', 'time'], ['主题', 'topics'], ['消息', 'message']]} renderCard={row => <><div className="ros-log-meta"><span className="mono">{row.time || '—'}</span><span>{row.topics || '—'}</span></div><p className="ros-card-log">{row.message || '—'}</p></>} />
      </>}
    {sheet && sheetRow && <ActionSheet title={sheetTarget}
      subtitle={[(sheet.type === 'interface' ? '网络接口' : sheet.type === 'lease' ? 'DHCP 租约' : firewallLabels[sheet.kind] + '规则'),
        sheetLocked ? '核心锁定' : ''].filter(Boolean).join(' · ')} close={() => setSheet(undefined)}>
      {sheet.type === 'lease' ? <>
        {sheetRow.dynamic === 'true' && <button type="button" className="sheet-btn primary" disabled={pending || !!error || sheetLocked}
          onClick={() => confirmSheet({ title: '转为静态', target: sheetTarget, path: sheetBase + '/static', method: 'POST' })}>转为静态</button>}
        <button type="button" className="sheet-btn" disabled={pending || !!error || sheetLocked}
          onClick={() => confirmSheet({ title: '编辑备注', target: sheetTarget, path: sheetBase + '/comment', method: 'PUT', comment: sheetRow.comment ?? '' })}>编辑备注</button>
      </> : <button type="button" className={'sheet-btn ' + (sheetDisabled ? 'primary' : 'danger')}
        disabled={pending || !!error || sheetLocked || sheetRow.dynamic === 'true'} title={sheetLocked ? lockTitle : undefined}
        onClick={() => confirmSheet({ title: sheetDisabled ? '启用' : '禁用', target: sheetTarget, path: sheetBase + '/toggle', method: 'POST', body: { disabled: !sheetDisabled } })}>{sheetDisabled ? '启用' : '禁用'}</button>}
      <button type="button" className="sheet-btn" disabled={pending || !!error} aria-pressed={sheetLocked}
        onClick={() => confirmSheet({ title: sheetLocked ? '解锁' : '锁定', target: sheetTarget, path: sheetBase + '/lock', method: 'PUT', body: { locked: !sheetLocked, confirmed: sheetLocked } })}>
        {sheet.type === 'lease' ? (sheetLocked ? '解锁' : '锁定') : (sheetLocked ? '解除核心锁定' : '核心锁定')}</button>
    </ActionSheet>}
    {operation && <Modal small title={'确认' + operation.title} close={() => { if (!pending) setOperation(undefined); }}>
      <form onSubmit={e => { e.preventDefault(); void submit(operation); }}>
        <div className="modal-body">
          <p>{operation.target}</p>
          {operation.comment !== undefined && <label>备注<input value={operation.comment} maxLength={256}
            onChange={e => setOperation({ ...operation, comment: e.target.value })} /></label>}
        </div>
        <div className="modal-foot justify-end">
          <button className="btn" type="button" disabled={pending} onClick={() => setOperation(undefined)}>取消</button>
          <button className="btn primary" disabled={pending}>{pending ? '正在提交…' : '确认操作'}</button>
        </div>
      </form>
    </Modal>}
    <Toasts toasts={toasts} />
  </div>;
}
