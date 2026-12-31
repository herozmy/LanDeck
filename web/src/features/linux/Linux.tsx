import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, formatLoadavg, linuxPath, message, type LinuxDashboard, type Service, type Usage } from '../../shared/api';
import { formatBytes } from '../../shared/format';
import { ConnectionBadge, Freshness, lockTitle, Meter, percent, uptime } from '../../shared/metrics';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';
import { ActionSheet, OverflowMenu, Toasts, useToasts, type MenuItem } from '../../shared/ui';
import { LinuxTerminal } from './LinuxTerminal';

const tabs = ['存储与网络', 'Systemd', 'Docker', '进程与端口', 'Web 终端'] as const;
type Scope = 'systemd' | 'docker';
type Operation = { label: string; target: string; endpoint: string; body: Record<string, string | boolean> };
type LogTarget = { label: string; endpoint: string; lines: number };
const capacity = (v: Usage) => v.total ? formatBytes(v.used) + ' / ' + formatBytes(v.total) : '—';

function Stats({ data }: { data: LinuxDashboard }) {
  const { os, arch, kernel, cpu_cores, cpu_percent, memory, swap, loadavg } = data.host;
  const root = data.disks.find(d => d.mount === '/');
  const disk = root ?? data.disks.reduce((sum, d) => ({ used: sum.used + d.used, total: sum.total + d.total }), { used: 0, total: 0 });
  const hostInfo = '内核 ' + kernel + ' · 运行 ' + uptime(data.host.uptime);
  function usage(label: string, value: Usage, detail: string, color?: string) {
    const summary = capacity(value) + detail;
    return <div className="stat"><p className="stat-k">{label}</p>
      <p className="stat-v">{value.total ? percent(value.used / value.total) : '—'}</p>
      {!!value.total && <Meter label={label} value={value.used / value.total} color={color} />}
      <p className="stat-sub" title={summary}>{summary}</p></div>;
  }
  return <section className="stats" aria-label="Linux 概况">
    <div className="stat"><p className="stat-k">宿主机 · {arch}</p><p className="stat-v" title={os}>{os}</p>
      <p className="stat-sub" title={hostInfo}>{hostInfo}</p></div>
    <div className="stat"><p className="stat-k">CPU · {cpu_cores} 核</p>
      <p className="stat-v">{cpu_percent == null ? '采样中' : percent(cpu_percent / 100)}</p>
      {cpu_percent != null && <Meter value={cpu_percent / 100} label="CPU 使用率" color="green" />}
      <p className="stat-sub">负载 {formatLoadavg(loadavg)}</p></div>
    {usage('内存', memory, swap.total ? ' · Swap ' + Math.round(swap.used / swap.total * 100) + '%' : '', 'amber')}
    {usage(root ? '根分区 /' : '磁盘汇总', disk, ' · ' + data.disks.length + ' 个挂载点')}
  </section>;
}

type CardInfo = { name: string; status: ReactNode; meta: string; locked?: boolean; usage?: number };
type RowAction = MenuItem & { tone?: 'start' | 'warn' };

function MobileCard({ name, status, meta, locked, usage, items }: CardInfo & { items?: RowAction[] }) {
  const [open, setOpen] = useState(false);
  return <>
    <article className={items ? 'vm-card clickable' : 'vm-card'}
      onClick={items ? () => { if (!window.getSelection()?.toString()) setOpen(true); } : undefined}>
      <div className="vm-card-top">
        <div className="vm-name">{name} {locked && <span className="lock-tag">核心锁定</span>}</div>
        <div className="vm-card-right">{status}
          {items && <button type="button" className="icon-action sheet-open" aria-haspopup="dialog" aria-label={'操作 ' + name}
            onClick={e => { e.stopPropagation(); setOpen(true); }}>⋯</button>}
        </div>
      </div>
      <p className="vm-card-meta">{meta}</p>
      {usage != null && <Meter label={name} value={usage} />}
    </article>
    {open && items && <ActionSheet title={name} subtitle={meta + (locked ? ' · 核心锁定' : '')} close={() => setOpen(false)}>
      {items.map(item => <button type="button" key={item.label} disabled={item.disabled} title={item.title}
        className={'sheet-btn' + (item.danger ? ' danger' : item.tone ? ' primary' : '')}
        onClick={() => { setOpen(false); item.run(); }}>{item.label}</button>)}
    </ActionSheet>}
  </>;
}

function Table<T>({ title, mobile, rows, columns, rowKey, card, actions, filters }: {
  title: string; mobile: boolean; rows: T[]; columns: [string, (row: T) => ReactNode][];
  rowKey: (row: T, index: number) => string | number; card: (row: T) => CardInfo; actions?: (row: T) => RowAction[];
  filters?: { label: string; placeholder: string; text: (row: T) => string; states: [string, (row: T) => boolean][] };
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('全部');
  const needle = query.trim().toLowerCase();
  const matches = filters?.states.find(([label]) => label === filter)?.[1];
  const shown = filters ? rows.filter(r => (!matches || matches(r)) && filters.text(r).toLowerCase().includes(needle)) : rows;
  function operations(row: T) {
    if (!actions) return null;
    const [primary, ...more] = actions(row);
    return <td><div className="op-group">
      <button className={'op-btn ' + primary.tone} disabled={primary.disabled} title={primary.title} onClick={primary.run}>{primary.label}</button>
      <OverflowMenu label={card(row).name + ' 更多操作'} items={more} />
    </div></td>;
  }
  return <section className="linux-section">
    <div className="toolbar">{filters ? <>
      <div className="tabs" role="group" aria-label={filters.label + '状态'}>
        {filters.states.map(([label, match]) => <button key={label} className={'tab ' + (filter === label ? 'active' : '')}
          aria-pressed={filter === label} onClick={() => setFilter(label)}>{label} ({rows.filter(match).length})</button>)}
      </div>
      <input type="search" className="search" aria-label={'搜索' + filters.label} placeholder={filters.placeholder}
        value={query} onChange={e => setQuery(e.target.value)} />
    </> : <h2>{title} <span className="note-right">{rows.length}</span></h2>}</div>
    {!shown.length ? <p className="empty compact" role="status">{rows.length ? '没有匹配的记录' : '暂无记录'}</p>
      : mobile ? <div className="vm-cards" role="region" aria-label={title + ' 卡片'}>
        {shown.map((row, index) => <MobileCard key={rowKey(row, index)} {...card(row)} items={actions?.(row)} />)}
      </div> : <div className="table-wrap linux-table" role="region" aria-label={title} tabIndex={0}>
        <table aria-label={title}>
          <thead><tr>{columns.map(([label]) => <th key={label} scope="col">{label}</th>)}{actions && <th scope="col">操作</th>}</tr></thead>
          <tbody>{shown.map((row, index) => <tr key={rowKey(row, index)}>
            {columns.map(([label, render]) => <td key={label}>{render(row)}</td>)}{operations(row)}
          </tr>)}</tbody>
        </table>
      </div>}
  </section>;
}

function Storage({ data, mobile }: { data: LinuxDashboard; mobile: boolean }) {
  return <>
    <Table mobile={mobile} title="磁盘挂载点" rows={data.disks} rowKey={d => d.device + d.mount}
      card={d => ({ name: d.mount, status: percent(d.used / d.total), usage: d.used / d.total,
        meta: [d.device, d.fstype, capacity(d)].join(' · ') })} columns={[
      ['挂载点', d => <strong className="mono">{d.mount}</strong>], ['设备', d => d.device], ['文件系统', d => d.fstype],
      ['已用 / 总量', capacity], ['使用率', d => <div className="linux-usage">{percent(d.used / d.total)}<Meter label={d.mount} value={d.used / d.total} /></div>],
    ]} />
    <Table mobile={mobile} title="网卡流量" rows={data.interfaces} rowKey={r => r.name}
      card={r => ({ name: r.name, status: '↓ ' + formatBytes(r.rx_rate) + '/s · ↑ ' + formatBytes(r.tx_rate) + '/s',
        meta: '累计接收 ' + formatBytes(r.rx_bytes) + ' · 发送 ' + formatBytes(r.tx_bytes) })} columns={[
      ['网卡', row => <strong>{row.name}</strong>], ['↓ 下行速率', row => formatBytes(row.rx_rate) + '/s'],
      ['↑ 上行速率', row => formatBytes(row.tx_rate) + '/s'], ['累计接收', row => formatBytes(row.rx_bytes)], ['累计发送', row => formatBytes(row.tx_bytes)],
    ]} />
  </>;
}

function unitStatus(r: LinuxDashboard['systemd'][number]) {
  return <span className={'badge ' + (r.active === 'active' ? '' : r.active === 'failed' ? 'offline' : 'stopped')}>
    {r.active} · {r.sub}</span>;
}

function containerStatus(r: LinuxDashboard['docker']['containers'][number]) {
  return <span className={'badge ' + (r.state === 'running' ? '' : 'stopped')}>{r.status || r.state}</span>;
}

function Logs({ path, target, close }: { path: string; target: LogTarget; close: () => void }) {
  const [logs, setLogs] = useState<string>();
  const [error, setError] = useState('');
  const [lines, setLines] = useState(target.lines);
  useEffect(() => {
    const request = new AbortController();
    setLogs(undefined); setError('');
    void api<{ logs: string }>(path + target.endpoint + '/logs?lines=' + lines, 'GET', undefined, request.signal)
      .then(data => { if (!request.signal.aborted) setLogs(data.logs); })
      .catch(e => { if (!request.signal.aborted) setError(message(e)); });
    return () => request.abort();
  }, [path, target, lines]);
  return <Modal title={target.label + ' 日志'} close={close} className="linux-logs">
    <div className="modal-body">
      <label>日志行数<select value={lines} onChange={e => setLines(Number(e.target.value))}>
        {[50, 100, 200, 500, ...(target.lines === 200 ? [1000] : [])].map(n => <option key={n} value={n}>最近 {n} 行</option>)}
      </select></label>
      {error ? <p role="alert" className="status-note error">{error}</p> : <pre className="mono" tabIndex={0}>{logs === undefined ? '正在读取日志…' : logs || '暂无日志'}</pre>}
    </div>
  </Modal>;
}

export function Linux({ service, edit, mobile }: { service: Service; edit: () => void; mobile: boolean }) {
  const path = linuxPath(service.id);
  const [data, setData] = useState<LinuxDashboard>();
  const [updated, setUpdated] = useState<number>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [tab, setTab] = useState<typeof tabs[number]>(tabs[0]);
  const [confirm, setConfirm] = useState<Operation>();
  const [logs, setLogs] = useState<LogTarget>();
  const { toasts, push } = useToasts();
  const request = useRef<AbortController>(null);
  const mutation = useRef<AbortController>(null);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = request.current = new AbortController();
    try {
      const next = await api<LinuxDashboard>(path + '/dashboard', 'GET', undefined, controller.signal);
      if (controller.signal.aborted) return;
      setData(next); setUpdated(Date.now()); setError('');
      if (!next.docker.available) setTab(current => current === tabs[2] ? tabs[0] : current);
    } catch (e) {
      if (!controller.signal.aborted) setError(message(e));
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [path]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden && !request.current && !mutation.current) void refresh();
    }, 5_000);
    return () => { window.clearInterval(timer); request.current?.abort(); mutation.current?.abort(); };
  }, [refresh]);

  async function submit(op: Operation, confirmed = false) {
    if (mutation.current) return;
    const controller = mutation.current = new AbortController();
    setPending(true);
    try {
      await api(path + op.endpoint, op.endpoint === '/lock' ? 'PUT' : 'POST', { ...op.body, confirmed }, controller.signal);
      push(op.label + '成功 · ' + op.target);
    } catch (e) {
      if (!controller.signal.aborted) push(message(e), 'error');
    } finally {
      if (!controller.signal.aborted) {
        setConfirm(undefined); await refresh(); setPending(false); mutation.current = null;
      }
    }
  }
  function lock(scope: Scope | 'host', target: string, locked: boolean, name: string) {
    const op = { label: locked ? '解除核心锁定' : '核心锁定', target: name, endpoint: '/lock', body: { scope, target, locked: !locked } };
    if (locked) setConfirm(op); else void submit(op);
  }
  const disabled = pending || !!error;
  const host = data?.host;
  function actions(scope: Scope, target: string, locked: boolean, name: string, running: boolean): RowAction[] {
    const endpoint = '/' + scope + '/' + encodeURIComponent(target);
    function action(action: string, label: string): RowAction {
      const op = { label, target: name, endpoint: endpoint + '/action', body: { action } };
      return { label, disabled: disabled || locked, title: locked ? lockTitle : undefined,
        run: () => action === 'start' ? void submit(op) : setConfirm(op) };
    }
    return [
      running ? { ...action('restart', '重启'), tone: 'warn' } : { ...action('start', '启动'), tone: 'start' },
      { label: locked ? '解除核心锁定' : '核心锁定', disabled, run: () => lock(scope, target, locked, name) },
      { label: '查看日志', run: () => setLogs({ label: name, endpoint, lines: scope === 'docker' ? 200 : 100 }) },
      running ? { ...action('stop', '停止'), danger: true } : action('restart', '重启'),
    ];
  }
  function signals(r: LinuxDashboard['processes'][number]): RowAction[] {
    return ['TERM', 'KILL'].map(signal => ({ label: signal, tone: signal === 'TERM' ? 'warn' : undefined,
      danger: signal === 'KILL', disabled: r.pid <= 1 || disabled, run: () => setConfirm({ label: '发送 ' + signal,
        target: r.command + '（PID ' + r.pid + '）', endpoint: '/processes/' + r.pid + '/signal', body: { signal } }) }));
  }
  return <div className="linux-panel">
    <header className="topbar">
      <div className="page-heading"><div>
        <h1 className="page-h">{service.name}<span className="auth-chip">Linux</span>
          <ConnectionBadge connected={!!data} error={error} />{host?.host_locked && <span className="lock-tag">主机核心锁定</span>}</h1>
        <p className="page-sub">{host?.hostname && host.hostname + ' · '}{service.url} <Freshness at={updated} error={error} staleAfter={15000} /></p>
      </div></div>
      <div className="actions">
        <button className="btn" disabled={pending} onClick={() => void refresh()}><Icon name="refresh" size={14} />刷新</button>
        <OverflowMenu label="电源" text={<>电源<Icon name="down" size={14} /></>} items={[
          ...(['reboot', 'poweroff'] as const).map(action => {
            const label = action === 'reboot' ? '重启主机' : '关机';
            return { label, danger: true, disabled: disabled || !host || host.host_locked, title: host?.host_locked ? lockTitle : undefined,
              run: () => setConfirm({ label, target: service.name, endpoint: '/power', body: { action } }) };
          }),
          { label: host?.host_locked ? '解除主机核心锁定' : '锁定主机电源', disabled: disabled || !host,
            run: () => lock('host', '', !!host?.host_locked, service.name) },
        ]} />
        <button className="btn" disabled={pending} onClick={edit}>配置</button>
      </div>
    </header>
    {error && <p className="status-note error mb-3" role="alert">{error}</p>}
    {data && <Stats data={data} />}
    <div className="tabs pve-view-tabs" role="group" aria-label="Linux 视图">
      {tabs.filter(label => label !== tabs[2] || data?.docker.available).map(label =>
        <button key={label} className={'tab ' + (label === tab ? 'active' : '')} aria-pressed={label === tab}
          onClick={() => setTab(label)}>{label}</button>)}
    </div>
    {data?.warnings.map(warning => <p className="status-note warning mb-3" key={warning}>{warning}</p>)}
    {tab === tabs[4] ? <LinuxTerminal path={path} /> : !data ? !error && <p className="empty compact" role="status">正在读取主机信息…</p>
      : tab === tabs[0] ? <Storage data={data} mobile={mobile} /> : tab === tabs[1] ?
      <Table key="systemd" mobile={mobile} title="Systemd 服务" rows={data.systemd} rowKey={r => r.unit}
        filters={{ label: '服务', placeholder: '搜索服务或描述', text: r => r.unit + ' ' + r.description,
          states: [['全部', () => true], ['运行中', r => r.sub === 'running'], ['失败', r => r.active === 'failed']] }}
        card={r => ({ name: r.unit, locked: r.locked, status: unitStatus(r), meta: [r.load, r.description].filter(Boolean).join(' · ') })}
        actions={r => actions('systemd', r.unit, r.locked, r.unit, r.active === 'active')} columns={[
          ['单元', r => <><strong>{r.unit}</strong>{r.locked && <span className="lock-tag">核心锁定</span>}<p className="vm-sub">{r.description}</p></>],
          ['加载', r => r.load], ['状态', unitStatus],
        ]} /> : tab === tabs[2] ?
      <Table key="docker" mobile={mobile} title="Docker 容器" rows={data.docker.containers} rowKey={r => r.id}
        filters={{ label: '容器', placeholder: '搜索名称、ID 或镜像', text: r => [r.name, r.image, r.id].join(' '),
          states: [['全部', () => true], ['运行中', r => r.state === 'running'], ['已停止', r => r.state !== 'running']] }}
        card={r => ({ name: r.name, locked: r.locked, status: containerStatus(r), meta: r.image + ' · ' + r.id.slice(0, 12) })}
        actions={r => actions('docker', r.id, r.locked, r.name, r.state === 'running')} columns={[
          ['容器', r => <><strong>{r.name}</strong>{r.locked && <span className="lock-tag">核心锁定</span>}<p className="vm-sub mono">{r.id.slice(0, 12)}</p></>],
          ['镜像', r => r.image], ['状态', containerStatus],
        ]} /> : <>
        <Table mobile={mobile} title="CPU 占用最高的进程" rows={data.processes} rowKey={r => r.pid + '/' + r.command}
          card={r => ({ name: r.command, status: <span className="badge">CPU {r.cpu}%</span>,
            meta: 'PID ' + r.pid + ' · ' + r.user + ' · 内存 ' + r.mem + '% · 驻留 ' + formatBytes(r.rss_bytes) })}
          actions={signals} columns={[
            ['进程', r => <strong>{r.command}</strong>], ['PID', r => r.pid], ['用户', r => r.user], ['CPU', r => r.cpu + '%'],
            ['内存', r => r.mem + '%'], ['驻留内存', r => formatBytes(r.rss_bytes)],
          ]} />
        <Table mobile={mobile} title="监听端口" rows={data.ports} rowKey={(r, i) => r.local + i}
          card={r => ({ name: r.local, status: <span className="kind-tag">{r.proto.toUpperCase()}</span>,
            meta: (r.process || '—') + ' · PID ' + (r.pid || '—') })} columns={[
            ['协议', r => r.proto.toUpperCase()], ['本地地址', r => r.local], ['PID', r => r.pid || '—'], ['进程', r => r.process || '—'],
          ]} />
      </>}
    {logs && <Logs path={path} target={logs} close={() => setLogs(undefined)} />}
    {confirm && <Modal small title={confirm.label} closeDisabled={pending} close={() => setConfirm(undefined)}>
      <div className="modal-body"><p>确认对「{confirm.target}」执行{confirm.label}？</p>
        {confirm.endpoint === '/power' && <p className="status-note warning">此操作将中断该主机上的所有服务和终端连接。</p>}
        {confirm.body.signal === 'KILL' && <p className="status-note warning">强制终止可能导致未保存的数据丢失。</p>}
      </div>
      <div className="modal-foot justify-end"><button className="btn" disabled={pending} onClick={() => setConfirm(undefined)}>取消</button>
        <button className="btn danger" disabled={pending} onClick={() => void submit(confirm, true)}>{pending ? '正在执行…' : '确认' + confirm.label}</button></div>
    </Modal>}
    <Toasts toasts={toasts} />
  </div>;
}
