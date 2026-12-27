import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, fnosPath, formatLoadavg, message, type Audit, type FNOSContainer, type FNOSDashboard,
  type FNOSDisk, type FNOSPower, type Service, type Usage } from './api';
import { AuditLog, Freshness, lockTitle, Meter, percent, Spinner, uptime } from './PVE';
import { Modal } from './ServiceForm';
import { ActionSheet, OverflowMenu, Toasts, useToasts } from './ui';
import { FNOSCompose } from './FNOSCompose';
import { FNOSImages } from './FNOSImages';

const actions: Record<FNOSPower | 'lock' | 'unlock', string> = {
  start: '启动', restart: '重启', stop: '停止', lock: '锁定', unlock: '解锁',
};
const filters = [['all', '全部'], ['running', '运行中'], ['abnormal', '异常'], ['locked', '已锁定'], ['stopped', '已停止']] as const;
export const abnormalContainer = (c: FNOSContainer) =>
  /unhealthy/i.test(c.status || '') || ['dead', 'restarting', 'paused'].includes(c.state);
const smartLabels = { passed: '通过', failed: '异常', unknown: '未知', standby: '待机' };
const poolStatuses: Record<string, string> = {
  clean: '正常', active: '正常', online: '正常', degraded: '降级', inactive: '未运行',
  broken: '损毁', rebuilding: '重建中', resync: '同步中', reshape: '调整中',
};

export function nasBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const power = bytes > 0 ? Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes) / 10))) : 0;
  return (bytes / 1024 ** power).toFixed(power === 0 ? 0 : 1).replace(/\.0$/, '') + ' ' + units[power];
}

export const runningContainers = (data: FNOSDashboard) => data.containers.filter(c => c.state === 'running').length;
export const poolUsage = (data: FNOSDashboard): Usage => data.pools.reduce(
  (sum, p) => ({ used: sum.used + p.used, total: sum.total + p.total }), { used: 0, total: 0 });
const temperature = (value: number | null | undefined) => value == null ? '—' : value + ' °C';

function NASStat({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return <div className="stat"><p className="stat-k">{label}</p><p className="stat-v">{value ?? '—'}</p>{children}</div>;
}

function UsageDetails({ label, usage, color }: { label: string; usage?: Usage; color?: string }) {
  return usage?.total ? <>
    <p className="stat-sub">已用 {nasBytes(usage.used)} / {nasBytes(usage.total)}</p>
    <Meter value={usage.used / usage.total} label={label} color={color} />
  </> : null;
}

function DiskSMART({ disk }: { disk: FNOSDisk }) {
  return <span className={'badge ' + (disk.smart === 'failed' ? 'offline' : disk.smart === 'passed' ? '' : 'stopped')}>
    {smartLabels[disk.smart] || '未知'}
  </span>;
}

function ContainerStatus({ container }: { container: FNOSContainer }) {
  const running = container.state === 'running';
  return <div><span className={'badge ' + (running ? '' : 'stopped')}><span className="dot" />
    {running ? '运行中' : ['exited', 'dead', 'created', 'stopped'].includes(container.state) ? '已停止' : container.state || '未知'}
  </span>{container.status && <p className="vm-sub">{container.status}</p>}</div>;
}

function ContainerName({ container }: { container: FNOSContainer }) {
  return <><p className="vm-name">{container.name} {container.locked && <span className="lock-tag">核心锁定</span>}</p>
    <p className="vm-sub mono" title={container.id}>{container.id.slice(0, 12)}{container.project && ' · ' + container.project}</p></>;
}

export function FNOS({ service, edit, themeButton, sidebarButton, onDirtyChange }: {
  service: Service; edit: () => void; themeButton: ReactNode; sidebarButton: ReactNode;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [data, setData] = useState<FNOSDashboard>();
  const [entries, setEntries] = useState<Audit[]>([]);
  const [error, setError] = useState('');
  const [auditError, setAuditError] = useState('');
  const [operationError, setOperationError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'storage' | 'docker' | 'compose' | 'images'>('storage');
  const [composeOpened, setComposeOpened] = useState(false);
  const [filter, setFilter] = useState<(typeof filters)[number][0]>('all');
  const [search, setSearch] = useState('');
  const [pendingRows, setPendingRows] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [sheet, setSheet] = useState<FNOSContainer>();
  const [confirm, setConfirm] = useState<{ containers: FNOSContainer[]; action: keyof typeof actions }>();
  const { toasts, push: toast } = useToasts();
  const pending = Object.keys(pendingRows).length > 0;
  const request = useRef<AbortController>(null);
  const auditRequest = useRef<AbortController>(null);
  const path = fnosPath(service.id);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const dashboard = await api<FNOSDashboard>(path + '/dashboard', 'GET', undefined, signal);
      if (!signal.aborted) { setData(dashboard); setError(''); }
    } catch (e) {
      if (!signal.aborted) setError(message(e));
    } finally {
      if (!signal.aborted) { request.current = null; setLoading(false); }
    }
  }, [path]);
  const refreshAudit = useCallback(async () => {
    auditRequest.current?.abort();
    const controller = new AbortController();
    auditRequest.current = controller;
    const { signal } = controller;
    try {
      const list = await api<Audit[]>('/api/audit?service_id=' + encodeURIComponent(service.id), 'GET', undefined, signal);
      if (!signal.aborted) { setEntries(list); setAuditError(''); }
    } catch (e) {
      if (!signal.aborted) setAuditError(message(e));
    }
  }, [service.id]);
  useEffect(() => {
    void refresh();
    void refreshAudit();
    const timer = window.setInterval(() => {
      if (!request.current && !document.hidden) void refresh();
    }, 15_000);
    return () => { window.clearInterval(timer); request.current?.abort(); auditRequest.current?.abort(); };
  }, [refresh, refreshAudit]);

  async function applyOne(container: FNOSContainer, action: keyof typeof actions): Promise<boolean> {
    const base = path + '/containers/' + encodeURIComponent(container.id);
    setPendingRows(rows => ({ ...rows, [container.id]: actions[action] + '中…' }));
    try {
      if (action === 'lock' || action === 'unlock') {
        await api(base + '/lock', 'PUT', { locked: action === 'lock', confirmed: action === 'unlock' });
        return false;
      }
      const result = await api<{ status?: string }>(base + '/power', 'POST', { action, confirmed: true });
      return result?.status === 'uncertain';
    } finally {
      setPendingRows(rows => { const next = { ...rows }; delete next[container.id]; return next; });
    }
  }
  async function change() {
    if (!confirm) return;
    const { containers: targets, action } = confirm;
    setConfirm(undefined); setSheet(undefined); setOperationError(''); setNotice('');
    const skipped = targets.filter(c => c.locked && action !== 'lock' && action !== 'unlock');
    const runnable = targets.filter(c => !skipped.includes(c));
    let ok = 0; let uncertain = 0; const failed: string[] = [];
    for (const container of runnable) {
      try { if (await applyOne(container, action)) uncertain++; else ok++; }
      catch (e) { failed.push(container.name + '：' + message(e)); }
    }
    const parts = [actions[action] + '完成 ' + ok + ' 个'];
    if (uncertain) parts.push('结果待核实 ' + uncertain + ' 个');
    if (skipped.length) parts.push('跳过核心锁定 ' + skipped.length + ' 个');
    if (failed.length) parts.push('失败 ' + failed.length + ' 个');
    const summary = targets.length === 1 && ok === 1
      ? (action === 'lock' || action === 'unlock'
        ? targets[0].name + ' · 已' + actions[action]
        : '飞牛已受理' + actions[action] + ' · ' + targets[0].name)
      : targets.length === 1 && uncertain === 1
        ? '重启结果待核实 · 刷新容器状态后再判断'
        : parts.join(' · ');
    if (failed.length) { setOperationError(summary + '（' + failed.join('；') + '）'); toast(summary, 'error'); }
    else if (uncertain) { setOperationError(summary); toast(summary, 'error'); }
    else { setNotice(summary); toast(summary); }
    setSelected(new Set());
    await Promise.all([refresh(), refreshAudit()]);
  }

  const host = data?.host;
  const warnings = data?.warnings ?? {};
  const storage = data && !warnings.storage ? poolUsage(data) : undefined;
  const containers = data?.containers ?? [];
  const running = data ? runningContainers(data) : 0;
  const query = search.trim().toLowerCase();
  const filterCount = (key: (typeof filters)[number][0]) => containers.filter(c =>
    key === 'all' ? true : key === 'running' ? c.state === 'running'
    : key === 'abnormal' ? abnormalContainer(c) : key === 'locked' ? c.locked : c.state !== 'running').length;
  const shown = containers.filter(c => (filter === 'all'
      || (filter === 'running' && c.state === 'running')
      || (filter === 'abnormal' && abnormalContainer(c))
      || (filter === 'locked' && c.locked)
      || (filter === 'stopped' && c.state !== 'running')) &&
    [c.id, c.name, c.image, c.project].some(value => value?.toLowerCase().includes(query)));
  const selectedContainers = containers.filter(c => selected.has(c.id));
  const selectedRunning = selectedContainers.filter(c => c.state === 'running');
  const selectedStopped = selectedContainers.filter(c => c.state !== 'running');
  const disableRunning = pending || !!error || selectedRunning.length === 0 || selectedRunning.every(c => c.locked);
  const allShownSelected = shown.length > 0 && shown.every(c => selected.has(c.id));
  function selectShown(checked: boolean) {
    setSelected(prev => {
      const next = new Set(prev);
      for (const { id } of shown) {
        if (checked) next.add(id); else next.delete(id);
      }
      return next;
    });
  }
  const toggleSelected = (id: string) => setSelected(prev => {
    const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next;
  });
  const warn = (value?: string) => value && <p className="status-note warning mb-3" role="status">{value}</p>;
  const operations = (container: FNOSContainer) => {
    const isRunning = container.state === 'running';
    const busy = pendingRows[container.id];
    const lockedTitle = container.locked ? lockTitle : undefined;
    return <div className="op-group" role="group" aria-label={container.name + ' 容器操作'}>
      {busy
        ? <button className="op-btn busy" disabled><Spinner />{busy}</button>
        : !isRunning
          ? <button className="op-btn start" disabled={!!error || container.locked} title={lockedTitle}
              onClick={() => setConfirm({ containers: [container], action: 'start' })}>{container.locked ? '启动（锁定）' : '启动'}</button>
          : <button className="op-btn warn" disabled={!!error || container.locked} title={lockedTitle}
              onClick={() => setConfirm({ containers: [container], action: 'restart' })}>{container.locked ? '重启（锁定）' : '重启'}</button>}
      <OverflowMenu label={container.name + ' 更多操作'} items={[
        ...(isRunning ? [{ label: container.locked ? '停止（锁定）' : '停止容器', danger: true,
          disabled: !!busy || !!error || container.locked, title: lockedTitle,
          run: () => setConfirm({ containers: [container], action: 'stop' as const }) }] : []),
        { label: container.locked ? '解除核心锁定' : '核心锁定', disabled: !!busy || !!error,
          run: () => setConfirm({ containers: [container], action: container.locked ? 'unlock' as const : 'lock' as const }) },
      ]} />
    </div>;
  };
  const selectBox = (container: FNOSContainer) =>
    <input type="checkbox" className="row-check" aria-label={'选择 ' + container.name}
      disabled={pending} checked={selected.has(container.id)} onChange={() => toggleSelected(container.id)} />;
  function confirmSheet(action: keyof typeof actions) {
    if (!sheet) return;
    setSheet(undefined);
    setConfirm({ containers: [sheet], action });
  }

  return <div className="fnos-panel">
    <header className="topbar">
      <div className="page-heading">{sidebarButton}<div>
        <h1 className="page-h">{service.name} <span className="auth-chip">fnOS</span>
          <span className={'badge ' + (error ? 'offline' : !data ? 'stopped' : '')} role="status">
            {loading ? <Spinner /> : <span className="dot" />}
            {error ? 'WebSocket 连接失败' : data ? 'WebSocket 已连接' : '正在连接 WebSocket…'}
          </span>
        </h1>
        <p className="page-sub">{[service.url, host?.version, host?.hostname].filter(Boolean).join(' · ')}</p>
        {data && <p className="page-sub"><Freshness at={data.collected_at} error={error || undefined} /></p>}
      </div></div>
      <div className="actions">
        {themeButton}
        <button className="btn" disabled={loading || pending} onClick={() => { void refresh(); void refreshAudit(); }}>刷新状态</button>
        <button className="btn" onClick={edit}>配置</button>
        <a className="btn" href={service.url} target="_blank" rel="noreferrer">打开 Web UI ↗</a>
      </div>
    </header>
    {error && <p className="status-note error mb-3" role="alert">{error}{data && ' · 显示上次读取的数据'}</p>}
    {operationError && <p className="status-note error mb-3" role="alert">{operationError}</p>}
    {notice && <p className="status-note success mb-3" role="status">{notice}</p>}
    <section className="stats" aria-label="NAS 概况">
      <NASStat label="CPU" value={host?.cpu_usage == null ? '—' : percent(host.cpu_usage)}>
        {host?.cpu_usage != null && <Meter value={host.cpu_usage} label="CPU 使用率" color="green" />}
        <p className="stat-sub">{[host?.cpu_cores ? host.cpu_cores + ' 核' : undefined, host?.cpu_temp == null ? undefined : temperature(host.cpu_temp)].filter(Boolean).join(' · ') || '—'}</p>
        <p className="stat-sub">负载 {formatLoadavg(host?.loadavg)}</p>
        {host?.uptime_seconds != null && <p className="stat-sub">运行 {uptime(host.uptime_seconds)}</p>}
        {warnings.cpu && <p className="stat-sub">{warnings.cpu}</p>}
      </NASStat>
      <NASStat label="内存" value={host?.memory.total ? percent(host.memory.used / host.memory.total) : '—'}>
        <UsageDetails label="内存" usage={host?.memory} color="amber" />
        {warnings.memory && <p className="stat-sub">{warnings.memory}</p>}
      </NASStat>
      <NASStat label="存储池" value={storage ? data!.pools.length + ' 个' : '—'}>
        <UsageDetails label="存储池总容量" usage={storage} />
      </NASStat>
      <NASStat label="Docker 容器" value={data && !warnings.docker ? running + ' / ' + containers.length : '—'}>
        <p className="stat-sub">运行中 / 总数</p>
      </NASStat>
    </section>
    <div className="tabs pve-view-tabs" role="group" aria-label="NAS 视图">
      <button className={'tab ' + (tab === 'storage' ? 'active' : '')} aria-pressed={tab === 'storage'} onClick={() => setTab('storage')}>存储池与磁盘</button>
      <button className={'tab ' + (tab === 'docker' ? 'active' : '')} aria-pressed={tab === 'docker'} onClick={() => setTab('docker')}>Docker 容器</button>
      <button className={'tab ' + (tab === 'images' ? 'active' : '')} aria-pressed={tab === 'images'} onClick={() => setTab('images')}>Docker 镜像</button>
      <button className={'tab ' + (tab === 'compose' ? 'active' : '')} aria-pressed={tab === 'compose'} onClick={() => { setComposeOpened(true); setTab('compose'); }}>Docker Compose</button>
    </div>
    {!data ? <p className="empty compact" role="status">{error ? '暂时无法读取 NAS 状态' : '正在读取 NAS 状态…'}</p> :
      tab === 'compose' || tab === 'images' ? null : tab === 'storage' ? <>
        <h2 className="fnos-section-title">存储池</h2>
        {warn(warnings.storage)}{warn(warnings.pool_state)}
        {data.pools.length ? <div className="fnos-pools">{data.pools.map(p => <article className="stat" key={p.id}>
          <p className="stat-k">{p.name}</p><p className="stat-v">{p.total ? nasBytes(p.total) : '—'}</p>
          <p className="stat-sub">{[p.raid, p.filesystem, p.status && (poolStatuses[p.status] ?? p.status)].filter(Boolean).join(' · ') || '状态未知'}</p>
          <UsageDetails label={p.name + ' 使用量'} usage={p} />
        </article>)}</div> : !warnings.storage && <p className="empty compact">暂无存储池</p>}
        <h2 className="fnos-section-title">物理磁盘</h2>
        {warn(warnings.disks)}{warn(warnings.smart)}
        {data.disks.length ? <>
          <div className="table-wrap fnos-table"><table aria-label="物理磁盘 SMART">
            <thead><tr><th>磁盘 / 型号</th><th>存储池</th><th>容量</th><th>温度</th><th>SMART</th><th>通电时长</th></tr></thead>
            <tbody>{data.disks.map(d => <tr key={d.name}><td><strong>{d.name}</strong><p className="vm-sub">{[d.model, d.type].filter(Boolean).join(' · ')}</p></td>
              <td>{d.pool || '—'}</td><td>{d.size ? nasBytes(d.size) : '—'}</td><td>{temperature(d.temp)}</td>
              <td><DiskSMART disk={d} /></td><td>{d.power_hours == null ? '—' : d.power_hours + ' 小时'}</td></tr>)}</tbody>
          </table></div>
          <div className="vm-cards">{data.disks.map(d => <article key={d.name} className="vm-card">
            <div className="vm-card-top"><div><p className="vm-name">{d.name}</p><p className="vm-sub">{d.model} {d.type}</p></div><DiskSMART disk={d} /></div>
            <p className="vm-card-meta">{[d.pool, d.size ? nasBytes(d.size) : undefined, temperature(d.temp),
              d.power_hours == null ? undefined : d.power_hours + ' 小时'].filter(Boolean).join(' · ')}</p>
          </article>)}</div>
        </> : !warnings.disks && <p className="empty compact">暂无物理磁盘</p>}
      </> : <>
        <div className="toolbar">
          <div className="tabs" role="group" aria-label="容器状态">{filters.map(([key, label]) =>
            <button className={'tab ' + (filter === key ? 'active' : '')} key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label} ({filterCount(key)})
            </button>)}</div>
          <input className="search" type="search" aria-label="搜索容器" placeholder="搜索名称、ID 或镜像" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        {selectedContainers.length > 0 && <div className="batch-bar" role="region" aria-label="批量操作">
          <strong>已选 {selectedContainers.length} 个</strong>
          <span className="batch-names">{selectedContainers.map(c => c.name).join('、')}</span>
          {selectedStopped.length > 0 && <button className="op-btn start" disabled={pending || !!error || selectedStopped.every(c => c.locked)}
            onClick={() => setConfirm({ containers: selectedStopped, action: 'start' })}>批量启动</button>}
          <button className="op-btn warn" disabled={disableRunning}
            onClick={() => setConfirm({ containers: selectedRunning, action: 'restart' })}>批量重启</button>
          <button className="op-btn danger" disabled={disableRunning}
            onClick={() => setConfirm({ containers: selectedRunning, action: 'stop' })}>批量停止</button>
          <button className="op-btn" onClick={() => setSelected(new Set())}>取消选择</button>
        </div>}
        {warn(warnings.docker)}
        {shown.length ? <>
          <div className="table-wrap fnos-table fnos-docker"><table aria-label="Docker 容器">
            <thead><tr><th className="check-col"><input type="checkbox" className="row-check" aria-label="全选当前列表"
              ref={box => { if (box) box.indeterminate = !allShownSelected && shown.some(c => selected.has(c.id)); }}
              disabled={pending} checked={allShownSelected} onChange={e => selectShown(e.target.checked)} /></th>
              <th>容器 / ID</th><th>镜像</th><th>状态</th><th>安全控制操作</th></tr></thead>
            <tbody>{shown.map(c => <tr key={c.id} className={selected.has(c.id) ? 'row-selected' : undefined}>
              <td className="check-col">{selectBox(c)}</td>
              <td><ContainerName container={c} /></td><td className="fnos-image">{c.image || '—'}</td>
              <td><ContainerStatus container={c} /></td><td>{operations(c)}</td></tr>)}</tbody>
          </table></div>
          <div className="vm-cards">{shown.map(c => <article className="vm-card" key={c.id}>
            <div className="vm-card-top"><label className="card-select">{selectBox(c)}</label><div><ContainerName container={c} /></div><ContainerStatus container={c} /></div>
            <p className="vm-sub mono fnos-image">{c.image}</p>
            <button type="button" className="btn sheet-open" aria-haspopup="dialog" onClick={() => setSheet(c)}>操作</button>
          </article>)}</div>
        </> : !warnings.docker && <p className="empty compact" role="status">{containers.length ? '没有匹配的容器' : '暂无 Docker 容器'}</p>}
      </>}
    {tab === 'images' && <FNOSImages key={service.id} service={service} changed={() => { void refresh(); void refreshAudit(); }} />}
    {composeOpened && <div hidden={tab !== 'compose'}><FNOSCompose key={service.id} service={service} active={tab === 'compose'}
      onDirtyChange={onDirtyChange} changed={() => { void refresh(); void refreshAudit(); }} /></div>}
    {auditError && <p className="status-note error mb-3" role="alert">日志读取失败 · {auditError}</p>}
    <AuditLog entries={entries} />
    {confirm && <Modal small title={'确认' + actions[confirm.action]} close={() => setConfirm(undefined)}>
      <div className="modal-body">
        <p>{confirm.containers.map(c => c.name).join('、') || '没有可执行的容器'}</p>
        {confirm.action === 'stop' && <p className="note-right">停止后容器提供的服务将立即中断，直到手动启动。</p>}
        {confirm.action === 'restart' && <p className="note-right">重启期间容器服务会短暂中断。</p>}
        {confirm.action === 'unlock' && <p className="note-right">解锁后可启动、停止或重启该容器。</p>}
        {confirm.containers.some(c => c.locked) && confirm.action !== 'lock' && confirm.action !== 'unlock' &&
          <p className="note-right">其中 {confirm.containers.filter(c => c.locked).length} 个已核心锁定，将自动跳过。</p>}
      </div>
      <div className="modal-foot justify-end">
        <button className="btn" onClick={() => setConfirm(undefined)}>取消</button>
        <button className={'btn ' + (confirm.action === 'stop' ? 'danger' : 'primary')}
          disabled={!confirm.containers.length}
          onClick={() => void change()}>确认操作</button>
      </div>
    </Modal>}
    {sheet && <ActionSheet title={sheet.name}
      subtitle={[sheet.image, sheet.state === 'running' ? '运行中' : '已停止', sheet.locked ? '核心锁定' : ''].filter(Boolean).join(' · ')}
      close={() => setSheet(undefined)}>
      {sheet.state !== 'running'
        ? <button type="button" className="sheet-btn primary" disabled={!!error || sheet.locked || !!pendingRows[sheet.id]}
            onClick={() => confirmSheet('start')}>{sheet.locked ? '启动（锁定）' : '启动容器'}</button>
        : <button type="button" className="sheet-btn primary" disabled={!!error || sheet.locked || !!pendingRows[sheet.id]}
            onClick={() => confirmSheet('restart')}>{sheet.locked ? '重启（锁定）' : '重启容器'}</button>}
      <button type="button" className="sheet-btn" disabled={!!error || !!pendingRows[sheet.id]}
        onClick={() => confirmSheet(sheet.locked ? 'unlock' : 'lock')}>
        {sheet.locked ? '解除核心锁定' : '核心锁定'}</button>
      {sheet.state === 'running' &&
        <button type="button" className="sheet-btn danger" disabled={!!error || sheet.locked || !!pendingRows[sheet.id]}
          onClick={() => confirmSheet('stop')}>{sheet.locked ? '停止（锁定）' : '停止容器'}</button>}
    </ActionSheet>}
    <Toasts toasts={toasts} />
  </div>;
}
