import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, fnosPath, message, overviewWidgetsPath, rosPath, servicePath, type DashboardData, type FNOSDashboard, type Node, type OverviewWidgets, type OverviewWidgetUpdate, type Audit, type ROSDashboard, type Service, type ServiceDraft, type SystemInfo } from '../shared/api';
import { CommandPalette, type PaletteItem } from '../shared/ui';
import { blank, ServiceForm } from '../features/services';
import { Modal } from '../shared/Modal';
import { AuditLog } from '../shared/audit';
import { Spinner, uptime } from '../shared/metrics';
import { PVE, usePVETasks } from '../features/pve';
import { HomeServices, SystemOverview } from '../features/overview';
import { Sidebar } from '../layout/Sidebar';
import { FNOS } from '../features/fnos';
import { ROS } from '../features/ros';
import { TelegramNotifyModal } from '../features/notify';
import { ConfigBackupModal } from '../features/backup';
import './styles.css';

const refreshInterval = 15_000;

function pveHash(id?: string) {
  return id ? '#/pve/' + encodeURIComponent(id) : '#/pve';
}

function fnosHash(id: string) {
  return '#/fnos/' + encodeURIComponent(id);
}

function readRoute(hash: string) {
  const [page, segment, ...rest] = hash.startsWith('#/') ? hash.slice(2).split('/') : [];
  if (page !== 'pve' && page !== 'fnos' && page !== 'ros') return { view: 'services' as const, selectedID: '', canonical: '#/' };
  let value = '';
  if (segment && !rest.length) {
    try { value = decodeURIComponent(segment); } catch { /* malformed fragment */ }
  }
  if (page !== 'pve' && !value) return { view: 'services' as const, selectedID: '', canonical: '#/' };
  return { view: page, selectedID: value, canonical: page === 'pve' ? pveHash(value) : '#/' + page + '/' + encodeURIComponent(value) };
}

function App() {
  const enhanced = usePVETasks();
  const [services, setServices] = useState<Service[]>([]);
  const [widgets, setWidgets] = useState<OverviewWidgets>();
  const [widgetError, setWidgetError] = useState('');
  const [widgetLoadError, setWidgetLoadError] = useState('');
  const [savingWidgets, setSavingWidgets] = useState(false);
  const widgetsRequest = useRef(0);
  const widgetsPending = useRef(false);
  const [layout, setLayout] = useState(false);
  const [mobile, setMobile] = useState(() => window.innerWidth < 768);
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const sidebarOpen = mobile ? drawer : desktopSidebarOpen;
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const drawerWasOpen = useRef(false);
  const [focusService, setFocusService] = useState<{ id: string }>();
  const [ordering, setOrdering] = useState(false);
  const [orderError, setOrderError] = useState('');
  const [entries, setEntries] = useState<Audit[]>([]);
  const [hash, setHash] = useState(() => window.location.hash);
  const composeDirty = useRef(false);
  const onComposeDirtyChange = useCallback((dirty: boolean) => { composeDirty.current = dirty; }, []);
  const { view, selectedID, canonical } = readRoute(hash);
  const overview = view === 'services';
  const [panelVersion, setPanelVersion] = useState(0);
  const [form, setForm] = useState<ServiceDraft | Service>();
  const [system, setSystem] = useState<SystemInfo>();
  const [systemError, setSystemError] = useState('');
  const [deleting, setDeleting] = useState<Service>();
  const [removing, setRemoving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [auditError, setAuditError] = useState('');
  const [auditOpen, setAuditOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteObjects, setPaletteObjects] = useState<PaletteItem[]>([]);
  const [paletteLoading, setPaletteLoading] = useState(false);
  const paletteLoadedAt = useRef(0);
  const servicesRequest = useRef(0);
  const orderPending = useRef(false);
  // Only a stored dark/light choice counts as manual; otherwise follow the
  // system and do not persist, so later system changes still apply.
  const [themeChoice, setThemeChoice] = useState<'dark' | 'light' | undefined>(() => {
    const theme = localStorage.getItem('landeck-theme') ?? localStorage.getItem('homelable-theme');
    return theme === 'dark' || theme === 'light' ? theme : undefined;
  });
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const dark = themeChoice ? themeChoice === 'dark' : systemDark;
  const pve = services.filter(s => s.adapter_type === 'pve');
  const current = pve.find(s => s.id === selectedID) ?? pve[0];
  const router = services.find(s => s.adapter_type === 'ros' && s.id === selectedID);
  const nas = services.find(s => s.adapter_type === 'fnos' && s.id === selectedID);
  const resolvedHash = view === 'pve' && loaded && selectedID && current?.id !== selectedID ? pveHash() : canonical;

  const load = useCallback(async (signal?: AbortSignal) => {
    if (orderPending.current) return;
    const request = ++servicesRequest.current;
    try {
      const items = await api<Service[]>('/api/services', 'GET', undefined, signal);
      if (request === servicesRequest.current) { setServices(items); setError(''); setLoaded(true); }
    } catch (e) { if (request === servicesRequest.current && !signal?.aborted) setError(message(e)); }
  }, []);
  const loadWidgets = useCallback(async (signal?: AbortSignal) => {
    if (widgetsPending.current) return;
    const request = ++widgetsRequest.current;
    try {
      const data = await api<OverviewWidgets>(overviewWidgetsPath, 'GET', undefined, signal);
      if (request === widgetsRequest.current) { setWidgets(data); setWidgetLoadError(''); }
    } catch (e) {
      if (request === widgetsRequest.current && !signal?.aborted) setWidgetLoadError(message(e));
    }
  }, []);
  async function saveWidgets(value: OverviewWidgetUpdate) {
    if (widgetsPending.current) return false;
    widgetsPending.current = true;
    ++widgetsRequest.current;
    setSavingWidgets(true); setWidgetError('');
    try {
      setWidgets(await api<OverviewWidgets>(overviewWidgetsPath, 'PUT', value));
      setWidgetLoadError('');
      return true;
    } catch (e) {
      setWidgetError(message(e));
      return false;
    } finally {
      widgetsPending.current = false;
      setSavingWidgets(false);
    }
  }
  function openAudit() {
    setAuditOpen(true);
    void loadAudit();
  }
  function openNotify() {
    setDrawer(false);
    setNotifyOpen(true);
  }
  function openBackup() {
    setDrawer(false);
    setBackupOpen(true);
  }
  async function refreshImportedConfig() {
    paletteLoadedAt.current = 0;
    setPaletteObjects([]);
    setLayout(false);
    setNotice('');
    setWidgetError('');
    await Promise.all([load(), loadWidgets(), loadAudit()]);
    setPanelVersion(version => version + 1);
  }
  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    setAuditError('');
    try { setEntries(await api<Audit[]>('/api/audit')); }
    catch (e) { setAuditError(message(e)); }
    finally { setAuditLoading(false); }
  }, []);
  useEffect(() => { if (view === 'pve') void loadAudit(); }, [view, loadAudit]);
  useEffect(() => {
    const sync = () => setHash(window.location.hash);
    window.addEventListener('hashchange', sync);
    sync();
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (hash !== resolvedHash && window.location.hash === hash) {
      window.history.replaceState(window.history.state, '', resolvedHash);
      setHash(resolvedHash);
    }
  }, [hash, resolvedHash]);
  useEffect(() => {
    if (!overview || !focusService || drawer) return;
    const card = document.getElementById('service-card-' + focusService.id);
    card?.focus();
    card?.scrollIntoView?.({ block: 'nearest' });
    setFocusService(undefined);
  }, [drawer, focusService, overview]);
  useEffect(() => {
    const resize = () => {
      const narrow = window.innerWidth < 768;
      setMobile(narrow);
      if (!narrow) setDrawer(false);
    };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (drawerWasOpen.current && !drawer && !focusService) sidebarToggleRef.current?.focus();
    drawerWasOpen.current = drawer;
  }, [drawer, focusService]);
  useEffect(() => {
    const controllers = new Set<AbortController>();
    let systemPending = false;
    function refresh(includeWidgets = false) {
      const controller = new AbortController();
      controllers.add(controller);
      const requests: Promise<unknown>[] = [load(controller.signal)];
      if (includeWidgets) requests.push(loadWidgets(controller.signal));
      if (overview && !systemPending) {
        systemPending = true;
        requests.push(api<SystemInfo>('/api/system', 'GET', undefined, controller.signal)
          .then(data => {
            if (!controller.signal.aborted) { setSystem(data); setSystemError(''); }
          })
          .catch(e => { if (!controller.signal.aborted) setSystemError(message(e)); })
          .finally(() => { systemPending = false; }));
      }
      void Promise.all(requests).finally(() => controllers.delete(controller));
    }
    let wasHidden = document.hidden;
    function visibilityChanged() {
      const visibleAgain = wasHidden && !document.hidden;
      wasHidden = document.hidden;
      if (visibleAgain) refresh(true);
    }
    refresh(true);
    document.addEventListener('visibilitychange', visibilityChanged);
    const id = window.setInterval(() => { if (document.hidden) wasHidden = true; else refresh(); }, refreshInterval);
    return () => {
      document.removeEventListener('visibilitychange', visibilityChanged);
      window.clearInterval(id);
      controllers.forEach(controller => controller.abort());
      systemPending = false;
    };
  }, [load, loadWidgets, overview]);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    if (themeChoice) localStorage.setItem('landeck-theme', themeChoice);
  }, [dark, themeChoice]);
  useEffect(() => {
    const label = view === 'pve' ? (current ? 'PVE · ' + current.name : 'PVE')
      : view === 'fnos' ? (nas ? '飞牛 NAS · ' + nas.name : '飞牛 NAS')
      : view === 'ros' ? (router ? 'RouterOS · ' + router.name : 'RouterOS')
      : '服务总览';
    document.title = label + ' · LanDeck';
  }, [view, current, nas, router]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(open => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!paletteOpen || Date.now() - paletteLoadedAt.current < 30_000) return;
    let cancelled = false;
    setPaletteLoading(true);
    const jobs = services.filter(s => s.adapter_type !== 'none').map(async (service): Promise<PaletteItem[]> => {
      try {
        if (service.adapter_type === 'fnos') {
          const data = await api<FNOSDashboard>(fnosPath(service.id) + '/dashboard');
          return data.containers.map(c => ({ id: 'fnos-' + service.id + '-' + c.id, label: c.name,
            hint: '容器 · ' + service.name + (c.locked ? ' · 核心锁定' : ''), group: '容器',
            run: () => openFNOS(service.id) }));
        }
        if (service.adapter_type === 'ros') {
          const data = await api<ROSDashboard>(rosPath(service.id) + '/dashboard');
          return data.interfaces.map((row, i) => ({ id: 'ros-' + service.id + '-' + i,
            label: row.name || row['default-name'] || '接口 ' + (i + 1),
            hint: '接口 · ' + service.name, group: '网络接口', run: () => openROS(service.id) }));
        }
        const base = servicePath(service.id) + '/pve/nodes';
        const nodes = await api<Node[]>(base);
        const dashboards = await Promise.all(nodes.map(node =>
          api<DashboardData>(base + '/' + encodeURIComponent(node.node)).catch(() => undefined)));
        return dashboards.flatMap(data => (data?.guests ?? []).map(guest => ({
          id: 'pve-' + service.id + '-' + guest.vmid, label: guest.name,
          hint: (guest.kind === 'lxc' ? '容器' : '虚拟机') + ' ' + guest.vmid + ' · ' + service.name + (guest.locked ? ' · 核心锁定' : ''),
          group: '虚拟机与容器', run: () => openPVE(service.id) })));
      } catch { return []; }
    });
    void Promise.all(jobs).then(groups => {
      if (cancelled) return;
      setPaletteObjects(groups.flat());
      paletteLoadedAt.current = Date.now();
      setPaletteLoading(false);
    });
    return () => { cancelled = true; };
    // openFNOS/openPVE/openROS are stable enough for this best-effort load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteOpen, services]);

  function navigate(next: string) {
    if (next !== window.location.hash) {
      if (composeDirty.current && !window.confirm('Compose YAML 有未保存的修改，确定离开并丢弃修改？')) return false;
      window.location.hash = next;
    }
    setDrawer(false);
    setHash(next);
    return true;
  }
  function browse() {
    return navigate('#/');
  }
  function openPVE(id: string) {
    navigate(pveHash(id));
  }
  function openFNOS(id: string) {
    navigate(fnosHash(id));
  }
  function openROS(id: string) {
    navigate('#/ros/' + encodeURIComponent(id));
  }
  function openService(service: Service) {
    if (service.adapter_type === 'pve') return openPVE(service.id);
    if (service.adapter_type === 'fnos') return openFNOS(service.id);
    if (service.adapter_type === 'ros') return openROS(service.id);
    const current = mobile ? widgets?.mobile_widgets : widgets?.widgets;
    if (current?.some(widget => widget.kind === 'service_card' && widget.service_id === service.id)) {
      if (browse()) setFocusService({ id: service.id });
    } else {
      setDrawer(false);
      setForm(service);
    }
  }
  function add(pveAdapter = false) {
    setDrawer(false);
    setForm({ ...blank, adapter_type: pveAdapter ? 'pve' : 'none' });
  }
  async function reorder(ids: string[]) {
    if (orderPending.current) return;
    orderPending.current = true;
    ++servicesRequest.current;
    setOrdering(true); setOrderError('');
    try {
      setServices(await api<Service[]>('/api/services/order', 'PUT', { ids }));
    } catch (e) { setOrderError(message(e)); }
    finally {
      orderPending.current = false;
      setOrdering(false);
      void load();
    }
  }
  async function runProbes() {
    setProbing(true); setError(''); setNotice('');
    try {
      const results = await api<Service[]>('/api/probes', 'POST');
      await load();
      setNotice('探活完成 · ' + results.filter(s => s.probe_type !== 'none').length + ' 项服务');
    } catch (e) { setError(message(e)); }
    finally { setProbing(false); }
  }
  async function remove() {
    if (!deleting || removing || widgetsPending.current) return;
    setRemoving(true); setError('');
    try {
      await api(servicePath(deleting.id), 'DELETE');
      ++servicesRequest.current;
      setServices(items => items.filter(s => s.id !== deleting.id));
      setWidgets(current => {
        if (!current) return current;
        const keep = (widget: OverviewWidgets['widgets'][number]) => widget.kind !== 'service_card' || widget.service_id !== deleting.id;
        return { ...current, widgets: current.widgets.filter(keep), mobile_widgets: current.mobile_widgets.filter(keep) };
      });
      void loadWidgets();
      if ((view === 'fnos' || view === 'ros') && deleting.id === selectedID) browse();
      setDeleting(undefined); setForm(current => current?.id === deleting.id ? undefined : current); setNotice('服务已删除');
    } catch (e) { setError(message(e)); }
    finally { setRemoving(false); }
  }

  const now = new Date();
  const greeting = now.getHours() < 6 ? '夜深了' : now.getHours() < 12 ? '早上好'
    : now.getHours() < 18 ? '下午好' : '晚上好';
  const todayLabel = new Intl.DateTimeFormat('zh-CN', { weekday: 'long', month: 'long', day: 'numeric' }).format(now);
  const themeLabel = dark ? '切换为浅色主题' : '切换为深色主题';
  const themeButton = <button className="btn theme-btn" onClick={() => setThemeChoice(dark ? 'light' : 'dark')} aria-label={themeLabel} title={themeLabel}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {dark ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m0-14.14-1.42 1.42m-11.3 11.3-1.42 1.42" /></>
        : <path d="M20.9 13.4A9 9 0 0 1 10.6 3.1a9 9 0 1 0 10.3 10.3Z" />}
    </svg>
  </button>;
  const sidebarButton = <button ref={sidebarToggleRef} type="button" className="btn sidebar-toggle"
    aria-label="切换侧边栏" aria-expanded={sidebarOpen} aria-controls={sidebarOpen ? 'service-sidebar' : undefined}
    aria-haspopup={mobile ? 'dialog' : undefined}
    onClick={() => mobile ? setDrawer(open => !open) : setDesktopSidebarOpen(open => !open)}>◧</button>;
  const sidebarProps = {
    services, overview, activeServiceID: view === 'pve' ? current?.id : router?.id ?? nas?.id,
    saving: ordering, error: orderError, browse, open: openService, add: () => add(), openNotify, openBackup, reorder,
  };
  const paletteItems: PaletteItem[] = [
    ...services.map(service => ({ id: 'service-' + service.id, label: service.name,
      hint: service.adapter_type === 'pve' ? 'PVE 服务' : service.adapter_type === 'fnos' ? '飞牛 NAS'
        : service.adapter_type === 'ros' ? 'RouterOS' : '服务',
      group: '服务', run: () => openService(service) })),
    ...paletteObjects,
    { id: 'cmd-overview', label: '回到服务总览', hint: '命令', group: '命令', run: browse },
    { id: 'cmd-refresh', label: '刷新服务探活', hint: '命令', group: '命令', run: () => void runProbes() },
    { id: 'cmd-add', label: '添加服务', hint: '命令', group: '命令', run: () => add() },
    { id: 'cmd-theme', label: themeLabel, hint: '命令', group: '命令', run: () => setThemeChoice(dark ? 'light' : 'dark') },
    { id: 'cmd-layout', label: layout ? '完成布局' : '调整总览布局', hint: '命令', group: '命令',
      run: () => { if (browse()) setLayout(active => !active); } },
    { id: 'cmd-audit', label: '查看操作日志', hint: '命令', group: '命令', run: openAudit },
    { id: 'cmd-notify', label: '配置 Telegram 通知', hint: '命令', group: '命令', run: openNotify },
    { id: 'cmd-backup', label: '备份与迁移', hint: '命令', group: '命令', run: openBackup },
  ];
  return <div className="app">
    <a className="skip-link" href="#content" onClick={e => { e.preventDefault(); document.getElementById('content')?.focus(); }}>跳到主要内容</a>
    {!mobile && desktopSidebarOpen && <Sidebar {...sidebarProps} />}
    <main id="content" className="main" tabIndex={-1}>
      {view === 'services' ? <>
        <header className="topbar">
          <div className="page-heading">
            {sidebarButton}
            <div><h1 className="page-h">{greeting}</h1>
              <p className="page-sub">{todayLabel}{system
                ? ' · ' + [system.hostname || '未知主机', system.ip || '—', system.uptime_seconds == null ? '—' : uptime(system.uptime_seconds)].join(' · ')
                : systemError ? ' · 本机信息读取失败' : ' · 正在读取本机信息…'}</p>
            </div>
          </div>
          <div className="actions service-actions">
            {themeButton}
            <button className="btn" aria-haspopup="dialog" onClick={openAudit}>日志</button>
            <button className="btn" aria-label="刷新服务" disabled={probing || !services.some(s => s.probe_type !== 'none')} onClick={() => void runProbes()}>{probing ? <><Spinner />正在探活…</> : '刷新服务'}</button>
            <button className={'btn' + (layout ? ' layout-active' : '')} aria-pressed={layout}
              disabled={!loaded || !widgets || savingWidgets} onClick={() => setLayout(active => !active)}>{layout ? '完成布局' : '调整布局'}</button>
          </div>
        </header>
        {error && <p role="alert" className="status-note error mb-3">{error}</p>}
        {notice && <p className="status-note success mb-3" role="status">{notice}</p>}
        {widgetLoadError && <p role="alert" className="status-note error mb-3">{widgetLoadError}</p>}
        {!(loaded && widgets) && <SystemOverview services={services} loaded={loaded} system={system} error={systemError} />}
        {loaded && widgets && <HomeServices key={mobile ? 'mobile' : 'desktop'} mobile={mobile} services={services} layout={layout} beginLayout={() => setLayout(true)}
          widgetLayout={widgets} saveWidgets={saveWidgets} savingWidgets={savingWidgets} widgetError={widgetError}
          openAudit={openAudit} system={system} systemError={systemError}
          edit={setForm} openPVE={openPVE} openFNOS={openFNOS} openROS={openROS}>
          <SystemOverview services={services} loaded={loaded} system={system} error={systemError} />
        </HomeServices>}
      </> : view === 'ros' ? router ?
        <ROS key={router.id + '/' + panelVersion} service={router} edit={() => setForm(router)}
          themeButton={themeButton} sidebarButton={sidebarButton} />
        : <>
          <header className="topbar"><div className="page-heading">{sidebarButton}<h1 className="page-h">RouterOS 控制</h1></div>{themeButton}</header>
          <p className="empty compact" role={error ? 'alert' : 'status'}>{error || (loaded ? 'RouterOS 服务不存在' : '正在读取 RouterOS 服务…')}</p>
        </> : view === 'fnos' ? nas ?
        <FNOS key={nas.id + '/' + panelVersion} service={nas} edit={() => setForm(nas)}
          onDirtyChange={onComposeDirtyChange} themeButton={themeButton} sidebarButton={sidebarButton} />
        : <>
          <header className="topbar"><div className="page-heading">{sidebarButton}<h1 className="page-h">飞牛 NAS 控制</h1></div>{themeButton}</header>
          <p className="empty compact" role={error ? 'alert' : 'status'}>{error || (loaded ? '飞牛 NAS 服务不存在' : '正在读取飞牛 NAS 服务…')}</p>
        </> : !loaded ? <>
        <header className="topbar"><div className="page-heading">{sidebarButton}<h1 className="page-h">PVE 虚拟化控制</h1></div></header>
        <p className="empty compact" role={error ? 'alert' : 'status'}>{error || '正在读取 PVE 服务…'}</p>
      </> :
      <PVE enhanced={enhanced} key={current?.id + '/' + panelVersion} service={current} services={pve} choose={openPVE} edit={setForm}
        add={() => add(true)} entries={entries} auditChanged={() => void loadAudit()} themeButton={themeButton} sidebarButton={sidebarButton} />}
      {view === 'pve' && auditError && <p role="alert" className="status-note error mt-3">日志读取失败 · {auditError}</p>}
    </main>
    {drawer && <Sidebar {...sidebarProps} close={() => setDrawer(false)} />}
    {paletteOpen && <CommandPalette items={paletteItems} loading={paletteLoading} close={() => setPaletteOpen(false)} />}
    {auditOpen && <Modal small title="日志" close={() => setAuditOpen(false)}>
      <div className="modal-body">
        {auditLoading && <p className="note-right" role="status">正在读取日志…</p>}
        {auditError && <p className="status-note error" role="alert">日志读取失败 · {auditError}</p>}
        {(entries.length > 0 || (!auditLoading && !auditError)) && <AuditLog entries={entries} embedded />}
      </div>
    </Modal>}
    {notifyOpen && <TelegramNotifyModal close={() => setNotifyOpen(false)} />}
    {backupOpen && <ConfigBackupModal close={() => setBackupOpen(false)} onImported={refreshImportedConfig}
      blocked={composeDirty.current ? '请先保存或放弃 Compose 修改，再导入配置。' : ordering || savingWidgets ? '请等待排序或布局保存完成。' : ''} />}
    {form && <ServiceForm initial={form} close={() => setForm(undefined)} auditChanged={() => void loadAudit()}
      remove={service => { setError(''); setDeleting(service); }} saved={service => {
      setForm(undefined); setNotice('服务已保存'); void load();
      if (view === 'pve' && service.adapter_type === 'pve') {
        openPVE(service.id); setPanelVersion(version => version + 1);
      }
      if (view === 'fnos' || view === 'ros') {
        if (service.adapter_type === view) {
          setServices(items => items.map(item => item.id === service.id ? service : item));
          setPanelVersion(version => version + 1);
        } else browse();
      }
    }} />}
    {deleting && <Modal small title="删除服务" close={() => { if (!removing) setDeleting(undefined); }}>
      <div className="modal-body"><p>删除「{deleting.name}」？服务配置与已保存凭证将被删除，总览服务卡片会一并移除，其他总览模块若关联此服务将显示不可用。此操作不可撤销。</p>{error && <p className="status-note error" role="alert">{error}</p>}</div>
      <div className="modal-foot justify-end"><button className="btn" disabled={removing} onClick={() => setDeleting(undefined)}>取消</button>
        <button className="btn danger" disabled={removing || savingWidgets} onClick={() => void remove()}>{removing ? '正在删除…' : '确认删除'}</button></div>
    </Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
