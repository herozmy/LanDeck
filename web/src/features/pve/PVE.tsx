import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, formatLoadavg, message, powerNames, servicePath, type DashboardData, type Guest, type Node, type Power, type Service, type Usage } from '../../shared/api';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';
import { ConnectionBadge, Freshness, lockTitle, Meter, percent, Spinner, uptime } from '../../shared/metrics';
import { ActionSheet, OverflowMenu, Toasts, useToasts } from '../../shared/ui';
import { serviceLinks } from '../../shared/links';
import { PVECloneModal, PVECreateLXCModal, PVECreateVMModal, PVEDeleteModal } from './PVELifecycle';
import { PVEProtection, PVETaskBanner, type usePVETasks } from './PVEProtection';

type Filter = 'all' | 'running' | 'stopped';
type Transition = { action: Power; node: string; status: string; started: number; uptime?: number; sawStopped?: boolean };
type Transitions = Record<string, Transition>;
const transitionLimit = 30_000;
const guestKey = (guest: Guest) => guest.kind + '/' + guest.vmid;
const deleteLabel = (guest: Guest) => guest.locked ? '删除（锁定）' : guest.status === 'stopped' ? '删除' : '删除（请先停止）';
const filters: [Filter, string][] = [['all', '全部实例'], ['running', '运行中'], ['stopped', '已停止']];
const gib = (n: number) => (n / 2 ** 30).toFixed(1).replace(/\.0$/, '');
const mib = (n: number) => Math.round(n / 2 ** 20);
function UsageCard({ title, usage, color }: { title: string; usage?: Usage; color?: string }) {
  return <div className="stat"><p className="stat-k">{title}</p>
    <p className="stat-v">{usage?.total ? gib(usage.used) + ' / ' + gib(usage.total) + ' GiB' : '—'}</p>
    {usage?.total ? <Meter color={color} value={usage.used / usage.total} /> : null}
  </div>;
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
  return <><div className="vm-name">{guest.vmid} · {guest.name || '未命名'} {guest.template && <span className="kind-tag">模板</span>} {guest.locked && <span className="lock-tag">核心锁定</span>}</div>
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

function CreateInstanceMenu({ disabled, createLXC, createVM }: { disabled: boolean; createLXC: () => void; createVM: () => void }) {
  const [createMenu, setCreateMenu] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!createMenu) return;
    const outside = (event: Event) => {
      if (!menu.current?.contains(event.target as globalThis.Node)) setCreateMenu(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setCreateMenu(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [createMenu]);

  return <div className="overflow-menu" ref={menu}>
    <button type="button" className="btn primary" ref={trigger} disabled={disabled} aria-haspopup="menu" aria-expanded={createMenu}
      onClick={() => setCreateMenu(open => !open)}>＋ 新建实例 <Icon name="down" size={14} /></button>
    {createMenu && <div className="overflow-items" role="menu" aria-label="新建实例">
      <button type="button" className="overflow-item" role="menuitem" onClick={() => { setCreateMenu(false); createLXC(); }}>
        创建 LXC 容器<small>从节点 CT 模板快速部署</small>
      </button>
      <button type="button" className="overflow-item" role="menuitem" onClick={() => { setCreateMenu(false); createVM(); }}>
        创建虚拟机 VM<small>ISO 镜像与精简硬件向导</small>
      </button>
    </div>}
  </div>;
}

export function PVE({ service, edit, add, enhanced }: {
  service?: Service; edit: (s: Service) => void;
  enhanced: ReturnType<typeof usePVETasks>;
  add: () => void;
}) {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [selected, setSelected] = useState('');
  const [sheet, setSheet] = useState<{ node: string; key: string }>();
  const [lifecycle, setLifecycle] = useState<{ action: 'create-lxc' | 'create-vm' } | { action: 'clone' | 'delete'; key: string }>();
  const selectedRef = useRef('');
  const selectNode = useCallback((node: string) => {
    if (selectedRef.current !== node) { setSheet(undefined); setLifecycle(undefined); }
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
  const [transitions, setTransitions] = useState<Transitions>({});
  const { toasts, push: toast } = useToasts();
  const pending = useRef(new Set<string>());
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(() => new Set());
  const mounted = useRef(false);
  const [confirm, setConfirm] = useState<{ node: string; guest: Guest; action: Power | 'unlock' }>();
  const request = useRef<{ id: number; controller?: AbortController; foreground?: boolean }>({ id: 0 });
  const base = service ? servicePath(service.id) + '/pve/nodes' : '';
  const selectedNode = nodes.find(n => n.node === selected);
  const web = service ? serviceLinks(service).primary : undefined;
  const data = snapshot?.node === selected ? snapshot.data : undefined;
  const host = data?.host;
  const guests = data?.guests ?? [];
  const nodePath = selected ? base + '/' + encodeURIComponent(selected) : '';
  const selectedGuest = management?.node === selected ? guests.find(g => guestKey(g) === management.key) : undefined;
  const sheetGuest = sheet?.node === selected ? guests.find(g => guestKey(g) === sheet.key) : undefined;
  const lifecycleGuest = lifecycle && 'key' in lifecycle ? guests.find(g => guestKey(g) === lifecycle.key) : undefined;
  const protection = { nodePath, tasks: enhanced.tasks.filter(task => task.nodePath === nodePath),
    revision: enhanced.revision, track: enhanced.track, changed: enhanced.changed };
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
      setUpdatedAt(Date.now());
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

  const refreshAfterTask = useEffectEvent(() => {
    if (!request.current.foreground) void refresh(selected, true);
  });
  useEffect(() => { if (enhanced.revision > 0) refreshAfterTask(); }, [enhanced.revision]);

  const poll = useEffectEvent(() => {
    if (document.hidden) return;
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
      toast('部分实例的电源状态尚未确认，请查看 PVE 任务记录。', 'error');
    }, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [transitions, toast]);

  async function change(guest: Guest, action: Power | 'lock' | 'unlock', node = selected) {
    setSheet(undefined);
    const key = guestKey(guest);
    const power = action !== 'lock' && action !== 'unlock';
    if (pending.current.has(key) || (power && transitions[key])) return;
    pending.current.add(key);
    setSubmitting(new Set(pending.current));
    setConfirm(undefined); setError('');
    const endpoint = base + '/' + encodeURIComponent(node) + '/' + guest.kind + '/' + guest.vmid;
    try {
      if (power) {
        await api(endpoint + '/power', 'POST', { action, confirmed: action !== 'start' });
        if (!mounted.current) return;
        const transition = { action, node, status: guest.status, started: Date.now(), uptime: guest.uptime };
        setTransitions(current => ({ ...current, [key]: transition }));
        toast('PVE 已受理' + powerNames[action] + '请求');
      } else {
        const { locked } = await api<{ locked: boolean }>(endpoint + '/lock', 'PUT', { locked: action === 'lock', confirmed: action === 'unlock' });
        if (!mounted.current) return;
        setSnapshot(current => current && current.node === node ? {
          node, data: { ...current.data, guests: current.data.guests.map(item => guestKey(item) === key ? { ...item, locked } : item) },
        } : current);
        toast((guest.name || guest.vmid) + (locked ? ' 已开启核心锁定' : ' 已解除核心锁定'));
        void refresh(selectedRef.current, !request.current.foreground);
      }
    } catch (e) { if (mounted.current) toast(message(e), 'error'); }
    finally {
      pending.current.delete(key);
      if (mounted.current) setSubmitting(new Set(pending.current));
    }
  }

  function operationState(key?: string) {
    const transition = key ? transitions[key] : undefined;
    const sending = !!key && submitting.has(key);
    return { transition, sending, busy: !!transition || sending };
  }

  function openLifecycle(guest: Guest, action: 'clone' | 'delete') {
    setSheet(undefined);
    setLifecycle({ action, key: guestKey(guest) });
  }
  const lifecycleProps = {
    nodePath, close: () => setLifecycle(undefined),
    accepted(upid: string | null, label: string) {
      if (upid) enhanced.track({ nodePath, upid, label });
      if (!mounted.current || selectedRef.current !== selected) return;
      setLifecycle(undefined);
      void refresh(selected, true);
    },
  };

  function operations(guest: Guest) {
    const running = guest.status === 'running';
    const stopped = guest.status === 'stopped';
    const key = guestKey(guest);
    const { transition, sending, busy } = operationState(key);
    const lockAction = guest.locked ? () => setConfirm({ node: selected, guest, action: 'unlock' }) : () => void change(guest, 'lock');
    return <div className="op-group">
      {busy ? <button className={'op-btn busy ' + (transition?.action === 'start' ? 'starting' : transition ? 'warn' : '')} disabled>
        <Spinner />{sending ? '提交中…' : transition && powerNames[transition.action] + '中'}
      </button> : guest.template
        ? <button className="op-btn start" onClick={() => openLifecycle(guest, 'clone')}>克隆</button>
        : stopped
        ? <button className="op-btn start" disabled={guest.locked} title={guest.locked ? lockTitle : undefined}
          onClick={() => void change(guest, 'start')}>{guest.locked ? '开机（锁定）' : '开机'}</button>
        : running ? <button className="op-btn warn" disabled={guest.locked} title={guest.locked ? lockTitle : undefined}
          onClick={() => setConfirm({ node: selected, guest, action: 'reboot' })}>{guest.locked ? '重启（锁定）' : '重启'}</button> : null}
      <OverflowMenu label={(guest.name || guest.vmid) + ' 更多操作'} items={[
        ...(running && !guest.template ? [
          { label: guest.locked ? '关机（锁定）' : '关机', disabled: busy || guest.locked, title: guest.locked ? lockTitle : undefined,
            run: () => setConfirm({ node: selected, guest, action: 'shutdown' }) },
          { label: guest.locked ? '强停（锁定）' : '强停', danger: true, disabled: busy || guest.locked, title: guest.locked ? lockTitle : undefined,
            run: () => setConfirm({ node: selected, guest, action: 'stop' }) },
        ] : []),
        { label: guest.locked ? '解除锁定' : '核心锁定', disabled: sending, run: lockAction },
        { label: '快照 / 备份', run: () => setManagement({ node: selected, key }) },
        { label: '克隆', run: () => openLifecycle(guest, 'clone') },
        { label: deleteLabel(guest), danger: true, disabled: busy || guest.locked || !stopped, run: () => openLifecycle(guest, 'delete') },
      ]} />
    </div>;
  }

  const { sending, busy } = operationState(sheet?.key);
  function confirmSheet(action: Power | 'unlock') {
    if (!sheetGuest) return;
    setSheet(undefined);
    setConfirm({ node: selected, guest: sheetGuest, action });
  }

  return <>
    <header className="topbar">
      <div className="page-heading"><div><h1 className="page-h">
        {service ? <>{service.name} <span className="auth-chip">PVE</span>
          <ConnectionBadge connected={updatedAt !== undefined} error={error} loading={loading} />
        </> : 'PVE 虚拟化控制'}
        {syncing && <span className="sync-chip" role="status"><Spinner />正在同步电源状态{fast && ' (1.5s)'}</span>}
      </h1>
      {service && <p className="page-sub">{service.url}{selected && ' · 节点 ' + selected}{service.insecure_skip_verify && ' · 跳过自签证书校验'}{' '}<Freshness at={updatedAt} error={error || undefined} /></p>}</div></div>
      <div className="actions">
        {service && <>
          <button className="btn" aria-label="刷新" disabled={loading} onClick={() => { void refresh(selected); enhanced.changed(); }}>
            {syncing && <Spinner />}刷新
          </button>
          <button className="btn" onClick={() => edit(service)}>配置</button>
          {web && <a className="btn" href={web} target="_blank" rel="noreferrer">Web UI ↗</a>}
        </>}
      </div>
    </header>
    {syncing && <div className="progress-track" aria-hidden="true"><div className="progress-bar" /></div>}
    {!service ? <section className="empty"><h2>接入 Proxmox VE</h2><p>添加服务并选择 PVE 适配器，即可管理节点和实例。</p>
      <button className="btn primary" onClick={add}>添加 PVE 服务</button></section> : <>
      <div className={'node-controls' + (nodes.length === 1 ? ' single-node' : '')}>
        <label>宿主机节点<select value={selected} disabled={loading || !nodes.length} onChange={e => {
          selectNode(e.target.value); setManagement(undefined); setSnapshot(undefined); void refresh(e.target.value);
        }}>
          {!nodes.length && <option value="">暂无节点</option>}{nodes.map(n => <option key={n.node} value={n.node}>{n.node}{n.status === 'offline' ? ' · 离线' : ''}</option>)}
        </select></label>
      </div>
      {error && <p className="status-note error mb-3" role="alert">{error}{data && ' · 显示上次读取的数据'}</p>}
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
      <div className="toolbar pve-toolbar">
        <div className="tabs" role="group" aria-label="实例状态">
          {filters.map(([key, label]) => <button className={'tab ' + (filter === key ? 'active' : '')} key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {label} ({key === 'all' ? guests.length : guests.filter(g => filterStatus(g) === key).length})
          </button>)}
        </div>
        <input className="search" type="search" aria-label="搜索实例" placeholder="搜索 VMID、名称或类型" value={search} onChange={e => setSearch(e.target.value)} />
        <CreateInstanceMenu key={nodePath + ':' + selectedNode?.status} disabled={selectedNode?.status !== 'online'}
          createLXC={() => setLifecycle({ action: 'create-lxc' })} createVM={() => setLifecycle({ action: 'create-vm' })} />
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
          const style = 'vm-card clickable' + (transition ? ' card-transition' + (transition.action === 'start' ? '' : ' card-transition-warn') : '');
          return <article className={style} key={guestKey(g)} onClick={() => {
            if (!window.getSelection()?.toString()) setSheet({ node: selected, key: guestKey(g) });
          }}>
            <div className="vm-card-top"><div><GuestName guest={g} transition={transition} /></div>
              <div className="vm-card-right"><GuestStatus status={g.status} transition={transition} />
                <button type="button" className="icon-action sheet-open" aria-haspopup="dialog" aria-label={'操作 ' + (g.name || g.vmid)}
                  onClick={e => { e.stopPropagation(); setSheet({ node: selected, key: guestKey(g) }); }}>⋯</button>
              </div>
            </div>
            <div className="vm-card-meta"><span className="kind-tag">{g.kind.toUpperCase()}</span><span>{percent(g.cpu)} · {mib(g.mem)} / {mib(g.maxmem)} MiB</span></div>
          </article>;
        })}</div>
      </>}
      </>}
      {lifecycle?.action === 'create-vm' && selectedNode?.status === 'online' && <PVECreateVMModal {...lifecycleProps} node={selected} />}
      {lifecycle?.action === 'create-lxc' && selectedNode?.status === 'online' && <PVECreateLXCModal {...lifecycleProps} node={selected} />}
      {lifecycle?.action === 'clone' && lifecycleGuest && <PVECloneModal {...lifecycleProps} guest={lifecycleGuest} />}
      {lifecycle?.action === 'delete' && lifecycleGuest && <PVEDeleteModal {...lifecycleProps} guest={lifecycleGuest} />}
      {selectedGuest && <PVEProtection key={nodePath + '/' + guestKey(selectedGuest)} {...protection}
        guest={selectedGuest} close={() => setManagement(undefined)} />}
    </>}
    <Toasts toasts={toasts} />
    {sheetGuest && <ActionSheet title={sheetGuest.name || (sheetGuest.kind.toUpperCase() + ' ' + sheetGuest.vmid)}
      subtitle={[sheetGuest.kind.toUpperCase() + ' ' + sheetGuest.vmid,
        sheetGuest.status === 'running' ? '运行中' : sheetGuest.status === 'stopped' ? '已停止' : sheetGuest.status,
        sheetGuest.locked ? '核心锁定' : ''].filter(Boolean).join(' · ')}
      close={() => setSheet(undefined)}>
      {!sheetGuest.template && sheetGuest.status === 'stopped' &&
        <button type="button" className="sheet-btn primary" disabled={busy || sheetGuest.locked}
          onClick={() => void change(sheetGuest, 'start')}>{sheetGuest.locked ? '开机（锁定）' : '开机'}</button>}
      {!sheetGuest.template && sheetGuest.status === 'running' &&
        <button type="button" className="sheet-btn primary" disabled={busy || sheetGuest.locked}
          onClick={() => confirmSheet('reboot')}>{sheetGuest.locked ? '重启（锁定）' : '重启'}</button>}
      <button type="button" className={'sheet-btn' + (sheetGuest.template ? ' primary' : '')}
        onClick={() => openLifecycle(sheetGuest, 'clone')}>克隆</button>
      <button type="button" className="sheet-btn" onClick={() => {
        setSheet(undefined); setManagement({ node: selected, key: guestKey(sheetGuest) });
      }}>快照 / 备份</button>
      <button type="button" className="sheet-btn" disabled={sending}
        onClick={() => sheetGuest.locked ? confirmSheet('unlock') : void change(sheetGuest, 'lock')}>
        {sheetGuest.locked ? '解除核心锁定' : '核心锁定'}</button>
      {!sheetGuest.template && sheetGuest.status === 'running' && <>
        <button type="button" className="sheet-btn" disabled={busy || sheetGuest.locked}
          onClick={() => confirmSheet('shutdown')}>{sheetGuest.locked ? '关机（锁定）' : '关机'}</button>
        <button type="button" className="sheet-btn danger" disabled={busy || sheetGuest.locked}
          onClick={() => confirmSheet('stop')}>{sheetGuest.locked ? '强停（锁定）' : '强停'}</button>
      </>}
      <button type="button" className="sheet-btn danger" disabled={busy || sheetGuest.locked || sheetGuest.status !== 'stopped'}
        onClick={() => openLifecycle(sheetGuest, 'delete')}>{deleteLabel(sheetGuest)}</button>
    </ActionSheet>}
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
