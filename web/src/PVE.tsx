import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, formatLoadavg, formatTime, message, powerNames, servicePath, type Audit, type DashboardData, type Guest, type Node, type Power, type Service, type Usage } from './api';
import { Modal } from './ServiceForm';
import { PVEProtection, PVETaskBanner, type usePVETasks } from './PVEProtection';

type Filter = 'all' | 'running' | 'stopped';
type Transition = { action: Power; node: string; status: string; started: number; uptime?: number; sawStopped?: boolean };
type Transitions = Record<string, Transition>;
const transitionLimit = 30_000;
const guestKey = (guest: Guest) => guest.kind + '/' + guest.vmid;
const filters: [Filter, string][] = [['all', '全部实例'], ['running', '运行中'], ['stopped', '已停止']];
const auditActionNames: Record<string, string> = {
  ...powerNames, test: '测试连接', lock: '核心锁定', unlock: '解除锁定',
  snapshot_create: '创建快照', snapshot_rollback: '回滚快照', snapshot_delete: '删除快照',
  restart: '重启', toggle: '切换启停', static: '转为静态租约', comment: '编辑租约备注', ping: 'Ping 诊断',
  backup_create: '创建备份', backup_protect: '更改备份保护', backup_delete: '删除备份',
  compose_save: '保存 Compose', compose_deploy: '部署 Compose', compose_pull: '更新 Compose 镜像',
  image_upgrade: '升级 Docker 镜像', image_remove: '删除 Docker 镜像', image_prune: '清理未使用镜像', compose_mkdir: '新建 NAS 子目录',
};
export function auditActionLabel(entry: Audit) {
  if (entry.target?.startsWith('docker/')) {
    if (entry.action === 'start') return '启动';
    if (entry.action === 'stop') return '停止';
  }
  return auditActionNames[entry.action] ?? entry.action;
}
export const percent = (n: number) => (n * 100).toFixed(1) + '%';
const gib = (n: number) => (n / 2 ** 30).toFixed(1).replace(/\.0$/, '');
const mib = (n: number) => Math.round(n / 2 ** 20);
export const uptime = (n: number) => {
  const days = Math.floor(n / 86400), hours = Math.floor(n / 3600) % 24;
  return days ? days + ' 天 ' + hours + ' 小时' : hours + ' 小时 ' + Math.floor(n / 60) % 60 + ' 分钟';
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

export function useInstanceSummary(service: Service) {
  const [summary, setSummary] = useState<{ running: number; total: number }>();
  const base = servicePath(service.id) + '/pve/nodes';
  const enabled = service.adapter_type === 'pve' && service.has_credential;
  useEffect(() => {
    if (!enabled) return;
    let pending: AbortController | undefined;
    async function refresh() {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const { signal } = controller;
      try {
        const nodes = await api<Node[]>(base, 'GET', undefined, signal);
        const online = nodes.filter(node => node.status === 'online');
        if (!online.length) {
          if (!signal.aborted) setSummary(undefined);
          return;
        }
        const snapshots = await Promise.all(online.map(node =>
          api<DashboardData>(base + '/' + encodeURIComponent(node.node), 'GET', undefined, signal)));
        const guests = snapshots.flatMap(snapshot => snapshot.guests);
        if (!signal.aborted) setSummary({ running: guests.filter(guest => guest.status === 'running').length, total: guests.length });
      } catch {
        if (!signal.aborted) setSummary(undefined);
      } finally {
        controller.abort();
        pending = undefined;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => { pending?.abort(); window.clearInterval(timer); };
  }, [base, enabled]);
  return enabled ? summary : undefined;
}

function UsageCard({ title, usage, color }: { title: string; usage?: Usage; color?: string }) {
  return <div className="stat"><p className="stat-k">{title}</p>
    <p className="stat-v">{usage?.total ? gib(usage.used) + ' / ' + gib(usage.total) + ' GiB' : '—'}</p>
    {usage?.total ? <Meter color={color} value={usage.used / usage.total} /> : null}
  </div>;
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

function updateTransitions(current: Transitions, guests: Guest[], requested: number) {
  let next = current;
  for (const guest of guests) {
    const key = guestKey(guest);
    const transition = current[key];
    if (!transition || transition.started > requested) continue;
    const { action } = transition;
    const rebooted = transition.sawStopped ||
      (transition.uptime !== undefined && guest.uptime !== undefined && guest.uptime < transition.uptime);
    const done = action === 'start' ? guest.status === 'running'
      : action === 'reboot' ? guest.status === 'running' && rebooted
      : guest.status === 'stopped';
    const rememberStop = action === 'reboot' && guest.status === 'stopped' && !transition.sawStopped;
    if (!done && !rememberStop) continue;
    if (next === current) next = { ...current };
    if (done) delete next[key];
    else next[key] = { ...transition, sawStopped: true };
  }
  return next;
}

function GuestName({ guest, transition }: { guest: Guest; transition?: Transition }) {
  return <><div className="vm-name">{guest.vmid} · {guest.name || '未命名'} {guest.locked && <span className="lock-tag">核心锁定</span>}</div>
    {(!!guest.cpus || transition) && <p className="vm-sub">{guest.cpus ? guest.cpus + ' vCPU' : ''}{guest.cpus && transition ? ' · ' : ''}
      {transition && '正在等待 PVE ' + (transition.action === 'start' ? '启动' : powerNames[transition.action]) + '完成…'}
    </p>}</>;
}

function GuestStatus({ status, transition }: { status: string; transition?: Transition }) {
  if (transition) return <span className={'badge ' + (transition.action === 'start' ? 'starting' : 'stopping')}>
    <Spinner />{powerNames[transition.action]}中…
  </span>;
  if (status === 'running') return <span className="badge"><span className="dot" />运行中</span>;
  return <span className="badge stopped">{status === 'stopped' ? '已停止' : status || '未知'}</span>;
}

export function AuditLog({ entries, embedded = false }: { entries: Audit[]; embedded?: boolean }) {
  return <section className={embedded ? undefined : 'audit-card'} aria-labelledby={embedded ? undefined : 'audit-title'}>
    <div className="audit-head">{!embedded && <h2 id="audit-title">日志</h2>}<span className="note-right">最近 {entries.length} 条</span></div>
    {!entries.length && <p className="note-right">暂无操作记录</p>}
    {entries.map(entry => <div className="audit-row" key={entry.id}>
      <span><time dateTime={entry.time} className="mono">{formatTime(entry.time)}</time> · {entry.service_name} · {auditActionLabel(entry)}{entry.target && ' · ' + entry.target}</span>
      <span>{entry.result}</span>
    </div>)}
  </section>;
}

export function PVE({ service, services, choose, edit, add, entries, auditChanged, themeButton, sidebarButton, enhanced }: {
  service?: Service; services: Service[]; choose: (id: string) => void; edit: (s: Service) => void;
  enhanced: ReturnType<typeof usePVETasks>;
  add: () => void; entries: Audit[]; auditChanged: () => void; themeButton: React.ReactNode; sidebarButton: React.ReactNode;
}) {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [selected, setSelected] = useState('');
  const selectedRef = useRef('');
  const selectNode = useCallback((node: string) => {
    selectedRef.current = node;
    setSelected(node);
  }, []);
  const [snapshot, setSnapshot] = useState<{ node: string; data: DashboardData }>();
  const [view, setView] = useState<'guests' | 'repository'>('guests');
  const [management, setManagement] = useState<{ node: string; key: string }>();
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number>();
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [transitions, setTransitions] = useState<Transitions>({});
  const [timedOut, setTimedOut] = useState(false);
  const pending = useRef(new Set<string>());
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(() => new Set());
  const mounted = useRef(false);
  const [confirm, setConfirm] = useState<{ node: string; guest: Guest; action: Power | 'unlock' }>();
  const request = useRef<{ id: number; controller?: AbortController; foreground?: boolean }>({ id: 0 });
  const base = service ? servicePath(service.id) + '/pve/nodes' : '';
  const selectedNode = nodes.find(n => n.node === selected);
  const data = snapshot?.node === selected ? snapshot.data : undefined;
  const host = data?.host;
  const guests = data?.guests ?? [];
  const nodePath = selected ? base + '/' + encodeURIComponent(selected) : '';
  const selectedGuest = management?.node === selected ? guests.find(g => guestKey(g) === management.key) : undefined;
  const protection = { nodePath, tasks: enhanced.tasks.filter(task => task.nodePath === nodePath),
    revision: enhanced.revision, track: enhanced.track, changed: enhanced.changed, auditChanged };
  const tracking = Object.values(transitions);
  const fast = tracking.length > 0;
  const syncing = loading || fast;
  const filterStatus = (guest: Guest) => transitions[guestKey(guest)]?.status ?? guest.status;
  const shown = guests.filter(g => (filter === 'all' || filter === filterStatus(g)) &&
    (g.vmid + ' ' + g.name + ' ' + g.kind).toLowerCase().includes(search.trim().toLowerCase()));

  const refresh = useCallback(async (node: string, quiet = false, trackedNodes: string[] = []) => {
    if (!base) return;
    const previous = request.current;
    const controller = new AbortController();
    const id = previous.id + 1;
    request.current = { id, controller, foreground: !quiet };
    previous.controller?.abort();
    if (quiet && previous.foreground) setLoading(false);
    if (!quiet) { setLoading(true); setError(''); }
    const requested = Date.now();
    const readNode = async (name: string) => {
      const data = await api<DashboardData>(base + '/' + encodeURIComponent(name), 'GET', undefined, controller.signal);
      if (request.current.id === id) setTransitions(current => updateTransitions(current, data.guests, requested));
      return data;
    };
    let otherNodes: Promise<unknown> | undefined;
    try {
      const list = await api<Node[]>(base, 'GET', undefined, controller.signal);
      if (request.current.id !== id) return;
      const next = list.find(item => item.node === node) ?? list.find(item => item.status === 'online') ?? list[0];
      setNodes(list);
      if (!quiet) selectNode(next?.node ?? '');
      otherNodes = Promise.allSettled(list.filter(item => item.node !== next?.node &&
        item.status !== 'offline' && trackedNodes.includes(item.node)).map(item => readNode(item.node)));
      const data = next && next.status !== 'offline' ? await readNode(next.node) : undefined;
      if (request.current.id !== id) return;
      selectNode(next?.node ?? '');
      setSnapshot(next && data ? { node: next.node, data } : undefined);
      if (data) setUpdatedAt(Date.now());
      setError('');
    } catch (e) {
      if (request.current.id === id) {
        setError(message(e));
        if (!quiet) setSnapshot(undefined);
      }
    } finally {
      await otherNodes;
      if (request.current.id === id) {
        request.current = { id };
        if (!quiet) setLoading(false);
      }
    }
  }, [base, selectNode]);

  useEffect(() => {
    if (!base) return;
    mounted.current = true;
    void refresh('');
    return () => {
      mounted.current = false;
      const previous = request.current;
      request.current = { id: previous.id + 1 };
      previous.controller?.abort();
    };
  }, [base, refresh]);

  const poll = useEffectEvent(() => {
    if (!loading && (!confirm || fast) && !request.current.controller) {
      void refresh(selected, true, tracking.map(item => item.node));
    }
  });
  useEffect(() => {
    if (!base) return;
    if (fast) poll();
    const timer = window.setInterval(() => poll(), fast ? 1_500 : 15_000);
    return () => window.clearInterval(timer);
  }, [base, fast]);

  useEffect(() => {
    const active = Object.values(transitions);
    if (!active.length) return;
    const deadline = Math.min(...active.map(item => item.started + transitionLimit));
    const timer = window.setTimeout(() => {
      const now = Math.max(Date.now(), deadline);
      setTransitions(current => Object.fromEntries(Object.entries(current).filter(([, item]) => item.started + transitionLimit > now)));
      setTimedOut(true);
    }, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [transitions]);

  async function change(guest: Guest, action: Power | 'lock' | 'unlock', node = selected) {
    const key = guestKey(guest);
    const power = action !== 'lock' && action !== 'unlock';
    if (pending.current.has(key) || (power && transitions[key])) return;
    pending.current.add(key);
    setSubmitting(new Set(pending.current));
    setConfirm(undefined); setError(''); setNote('');
    const endpoint = base + '/' + encodeURIComponent(node) + '/' + guest.kind + '/' + guest.vmid;
    try {
      if (power) {
        await api(endpoint + '/power', 'POST', { action, confirmed: action !== 'start' });
        if (!mounted.current) return;
        const transition = { action, node, status: guest.status, started: Date.now(), uptime: guest.uptime };
        setTransitions(current => ({ ...current, [key]: transition }));
        setTimedOut(false);
        setNote('PVE 已受理' + powerNames[action] + '请求');
      } else {
        const { locked } = await api<{ locked: boolean }>(endpoint + '/lock', 'PUT', { locked: action === 'lock', confirmed: action === 'unlock' });
        if (!mounted.current) return;
        setSnapshot(current => current && current.node === node ? {
          node, data: { ...current.data, guests: current.data.guests.map(item => guestKey(item) === key ? { ...item, locked } : item) },
        } : current);
        setNote((guest.name || guest.vmid) + (locked ? ' 已开启核心锁定' : ' 已解除核心锁定'));
        void refresh(selectedRef.current, !request.current.foreground);
      }
    } catch (e) { if (mounted.current) setError(message(e)); }
    finally {
      pending.current.delete(key);
      if (mounted.current) setSubmitting(new Set(pending.current));
      auditChanged();
    }
  }

  function operations(guest: Guest) {
    const running = guest.status === 'running';
    const stopped = guest.status === 'stopped';
    const key = guestKey(guest);
    const transition = transitions[key];
    const sending = submitting.has(key);
    const busy = !!transition || sending;
    return <div className="op-group">
      {busy ? <button className={'op-btn busy ' + (transition?.action === 'start' ? 'starting' : transition ? 'warn' : '')} disabled>
        <Spinner />{sending ? '提交中…' : transition && powerNames[transition.action] + '中'}
      </button> : stopped && <button className="op-btn start" disabled={guest.locked} onClick={() => void change(guest, 'start')}>{guest.locked ? '开机（锁定）' : '开机'}</button>}
      {running && (!busy || transition?.action === 'reboot') && <>
        {!busy && <button className="op-btn warn" disabled={guest.locked} title={guest.locked ? lockTitle : undefined} onClick={() => setConfirm({ node: selected, guest, action: 'reboot' })}>{guest.locked ? '重启（锁定）' : '重启'}</button>}
        <button className="op-btn" disabled={busy || guest.locked} title={guest.locked ? lockTitle : undefined} onClick={() => setConfirm({ node: selected, guest, action: 'shutdown' })}>{guest.locked ? '关机（锁定）' : '关机'}</button>
        <button className="op-btn danger danger-sep" disabled={busy || guest.locked} title={guest.locked ? lockTitle : undefined} onClick={() => setConfirm({ node: selected, guest, action: 'stop' })}>{guest.locked ? '强停（锁定）' : '强停'}</button>
      </>}
      <button className="op-btn" aria-pressed={guest.locked} disabled={sending} onClick={() => guest.locked ? setConfirm({ node: selected, guest, action: 'unlock' }) : void change(guest, 'lock')}>
        {guest.locked ? '解除锁定' : '核心锁定'}
      </button>
      <button className="op-btn" onClick={() => setManagement({ node: selected, key })}>快照 / 备份</button>
    </div>;
  }

  return <>
    <header className="topbar">
      <div className="page-heading">{sidebarButton}<div><h1 className="page-h">PVE 虚拟化控制{service && ' · ' + service.name}
        {host && <span className="auth-chip">{service?.auth_mode === 'token' ? 'Token' : 'Ticket'} 已连接</span>}
        {syncing && <span className="sync-chip" role="status"><Spinner />正在同步电源状态{fast && ' (1.5s)'}</span>}
      </h1>
      {service && <p className="page-sub">{service.url}{selected && ' · 节点 ' + selected}{service.insecure_skip_verify && ' · 跳过自签证书校验'}{' '}<Freshness at={updatedAt} error={error || undefined} /></p>}</div></div>
      <div className="actions">
        {themeButton}
        {service && <><button className="btn" onClick={() => edit(service)}>配置</button>
          <button className="btn" aria-label="刷新状态" disabled={loading} onClick={() => { void refresh(selected); enhanced.changed(); auditChanged(); }}>
            {syncing ? <><Spinner />同步中…</> : '刷新状态'}
          </button></>}
        <button className="btn" onClick={add}>＋ 添加服务</button>
      </div>
    </header>
    {syncing && <div className="progress-track" aria-hidden="true"><div className="progress-bar" /></div>}
    {!service ? <section className="empty"><h2>接入 Proxmox VE</h2><p>添加服务并选择 PVE 适配器，即可管理节点和实例。</p>
      <button className="btn primary" onClick={add}>添加 PVE 服务</button></section> : <>
      <div className="node-controls">
        {services.length > 1 && <label>控制服务<select value={service.id} onChange={e => choose(e.target.value)}>{services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
        <label>宿主机节点<select value={selected} disabled={loading || !nodes.length} onChange={e => {
          selectNode(e.target.value); setManagement(undefined); setSnapshot(undefined); setNote(''); void refresh(e.target.value);
        }}>
          {!nodes.length && <option value="">暂无节点</option>}{nodes.map(n => <option key={n.node} value={n.node}>{n.node}{n.status === 'offline' ? ' · 离线' : ''}</option>)}
        </select></label>
      </div>
      {error && <p className="status-note error mb-3" role="alert">{error}{data && ' · 显示上次读取的数据'}</p>}
      {note && <p className="status-note success mb-3" role="status">{note}</p>}
      {timedOut && <p className="status-note warning mb-3" role="status">部分实例的电源状态尚未确认，请查看 PVE 任务记录。</p>}
      <div className="stats">
        <div className="stat"><p className="stat-k">宿主机状态 {selectedNode && <span className={'dot ' + (selectedNode.status === 'online' ? '' : 'offline')} />}</p>
          <p className="stat-v">{selectedNode ? selectedNode.node + (selectedNode.status === 'online' ? ' 在线' : selectedNode.status === 'offline' ? ' 离线' : ' · ' + selectedNode.status) : '—'}</p>
          {host && <p className="stat-sub">运行 {uptime(host.uptime)}</p>}
        </div>
        <div className="stat"><p className="stat-k">CPU 负载</p><p className="stat-v">{host ? percent(host.cpu) : '—'}</p>
          {host && <Meter value={host.cpu} color="green" />}
          {host && <p className="stat-sub">系统负载 {formatLoadavg(host.loadavg)}</p>}
        </div>
        <UsageCard title="内存使用" usage={host?.memory} color="amber" />
        <UsageCard title="本地存储" usage={host?.rootfs} />
      </div>
      <PVETaskBanner key={'tasks:' + nodePath} tasks={protection.tasks} />
      <div className="tabs pve-view-tabs" role="group" aria-label="节点视图">
        <button className={'tab ' + (view === 'guests' ? 'active' : '')} aria-pressed={view === 'guests'} onClick={() => setView('guests')}>实例与快照</button>
        <button className={'tab ' + (view === 'repository' ? 'active' : '')} aria-pressed={view === 'repository'} onClick={() => setView('repository')}>备份仓库</button>
      </div>
      {view === 'repository' ? nodePath && selectedNode?.status !== 'offline'
        ? <PVEProtection key={'repository:' + nodePath} {...protection} />
        : <p className="empty compact" role="status">暂无可用节点</p> : <>
      <div className="toolbar">
        <div className="tabs" role="group" aria-label="实例状态">
          {filters.map(([key, label]) => <button className={'tab ' + (filter === key ? 'active' : '')} key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {label} ({key === 'all' ? guests.length : guests.filter(g => filterStatus(g) === key).length})
          </button>)}
        </div>
        <input className="search" type="search" aria-label="搜索实例" placeholder="搜索 VMID、名称或类型" value={search} onChange={e => setSearch(e.target.value)} />
      </div>
      {!shown.length ? <p className="empty compact" role="status">{loading ? '正在读取 PVE 状态…' : error ? '暂时无法显示实例' : selectedNode?.status === 'offline' ? '当前节点离线' : '没有匹配的实例'}</p> : <>
        <div className="table-wrap"><table>
          <thead><tr><th>VMID / 名称</th><th>类型</th><th>CPU / 内存</th><th>状态</th><th>安全控制操作</th></tr></thead>
          <tbody>{shown.map(g => {
            const transition = transitions[guestKey(g)];
            const style = transition ? 'row-transition' + (transition.action === 'start' ? '' : ' row-transition-warn') : undefined;
            return <tr className={style} key={guestKey(g)}><td><GuestName guest={g} transition={transition} /></td>
              <td><span className="kind-tag">{g.kind.toUpperCase()}</span></td>
              <td className="mono">{percent(g.cpu)} · {mib(g.mem)} / {mib(g.maxmem)} MiB</td>
              <td><GuestStatus status={g.status} transition={transition} /></td><td>{operations(g)}</td>
            </tr>;
          })}</tbody>
        </table></div>
        <div className="vm-cards">{shown.map(g => {
          const transition = transitions[guestKey(g)];
          const style = 'vm-card' + (transition ? ' card-transition' + (transition.action === 'start' ? '' : ' card-transition-warn') : '');
          return <article className={style} key={guestKey(g)}>
            <div className="vm-card-top"><div><GuestName guest={g} transition={transition} /></div><GuestStatus status={g.status} transition={transition} /></div>
            <div className="vm-card-meta"><span className="kind-tag">{g.kind.toUpperCase()}</span><span>{percent(g.cpu)} · {mib(g.mem)} / {mib(g.maxmem)} MiB</span></div>
            {operations(g)}
          </article>;
        })}</div>
      </>}
      </>}
      {selectedGuest && <PVEProtection key={nodePath + '/' + guestKey(selectedGuest)} {...protection}
        guest={selectedGuest} close={() => setManagement(undefined)} />}
    </>}
    <AuditLog entries={entries} />
    {confirm && <Modal small title={confirm.action === 'unlock' ? '解除核心锁定' : '确认' + powerNames[confirm.action]}
      close={() => setConfirm(undefined)}>
      <div className="modal-body">
        <p>{confirm.guest.kind.toUpperCase()} {confirm.guest.vmid} · {confirm.guest.name || '未命名'}</p>
        <p className="note-right">{confirm.action === 'unlock' ? '解除后可以对该实例执行电源、快照与备份变更操作。' :
          confirm.action === 'stop' ? '强停会立即中断实例，可能丢失尚未写入的数据。' :
          confirm.action === 'shutdown' ? 'PVE 将向实例发出优雅关机请求。' : '实例重启期间，其提供的服务会短暂中断。'}</p>
      </div>
      <div className="modal-foot justify-end"><button className="btn" onClick={() => setConfirm(undefined)}>取消</button>
        <button className={'btn ' + (confirm.action === 'stop' ? 'danger' : 'primary')}
          onClick={() => void change(confirm.guest, confirm.action, confirm.node)}>确认操作</button></div>
    </Modal>}
  </>;
}
