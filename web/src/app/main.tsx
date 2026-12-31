import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, fnosPath, message, overviewWidgetsPath, rosPath, servicePath, type DashboardData, type FNOSDashboard, type HealthInfo, type Node, type OverviewWidgets, type OverviewWidgetUpdate, type Audit, type ROSDashboard, type Service, type ServiceDraft, type SystemInfo } from '../shared/api';
import { CommandPalette, Toasts, useToasts, type PaletteItem } from '../shared/ui';
import { blank, ServiceForm } from '../features/services';
import { Modal } from '../shared/Modal';
import { serviceLinks } from '../shared/links';
import { PVE, usePVETasks } from '../features/pve';
import { HomeServices, SystemOverview } from '../features/overview';
import { TopNav } from '../layout/TopNav';
import { SettingsModal, type SettingsPage } from '../features/settings/SettingsModal';
import { FNOS } from '../features/fnos';
import { Linux } from '../features/linux';
import { ROS } from '../features/ros';
import './styles.css';

const LocalDNS = lazy(() => import('../features/localdns'));
const refreshInterval = 15_000;

function sameProbeTarget(a: ServiceDraft, b: ServiceDraft) {
  return a.url === b.url && a.probe_type === b.probe_type && a.insecure_skip_verify === b.insecure_skip_verify &&
    (a.adapter_type === 'localdns') === (b.adapter_type === 'localdns');
}

function pveHash(id?: string) {
  return id ? '#/pve/' + encodeURIComponent(id) : '#/pve';
}

function fnosHash(id: string) {
  return '#/fnos/' + encodeURIComponent(id);
}

function readRoute(hash: string): { view: 'services' | 'pve' | 'fnos' | 'ros' | 'linux' | 'localdns'; selectedID: string; canonical: string } {
  const [page, segment, ...rest] = hash.startsWith('#/') ? hash.slice(2).split('/') : [];
  if (page !== 'pve' && page !== 'fnos' && page !== 'ros' && page !== 'linux' && page !== 'localdns') return { view: 'services', selectedID: '', canonical: '#/' };
  let value = '';
  if (segment && !rest.length) {
    try { value = decodeURIComponent(segment); } catch { /* malformed fragment */ }
  }
  if (page !== 'pve' && !value && (segment || rest.length)) return { view: 'services', selectedID: '', canonical: '#/' };
  return { view: page, selectedID: value, canonical: '#/' + page + (value ? '/' + encodeURIComponent(value) : '') };
}

const pageNames = { pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS', linux: 'Linux', localdns: 'LocalDNS', services: '服务总览' };

function DeviceEmpty({ view, loaded, error, configured, add }: {
  view: 'pve' | 'fnos' | 'ros' | 'linux' | 'localdns'; loaded: boolean; error: string; configured: boolean;
  add: (adapter: Service['adapter_type']) => void;
}) {
  const name = pageNames[view];
  const title = view === 'pve' ? 'PVE 虚拟化控制' : name + ' 控制';
  const label = view === 'fnos' ? name : ' ' + name;
  return <>
    <header className="topbar"><div className="page-heading"><h1 className="page-h">{title}</h1></div></header>
    {loaded && !error && !configured && view !== 'pve' ?
      <section className="empty"><h2>接入{label}</h2>
        <p>{view === 'localdns' ? '连接 LocalDNS，查看解析记录、分流统计和上游健康状态，管理解析功能与缓存。' : view === 'linux' ? '通过 SSH 连接 Linux 服务器，查看资源使用情况，管理服务与容器或打开终端。' : view === 'ros'
          ? '添加服务并选择 RouterOS 适配器，即可监控实时流量、DHCP 终端、路由表与防火墙规则。'
          : '添加服务并选择飞牛 NAS 适配器，即可查看存储池、磁盘 SMART 并管理 Docker 容器与 Compose。'}</p>
        <button className="btn primary" onClick={() => add(view)}>添加{label}</button>
      </section>
      : <p className="empty compact" role={error ? 'alert' : 'status'}>
        {error || (loaded ? name + ' 服务不存在' : '正在读取' + label + ' 服务…')}
      </p>}
  </>;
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
  const [ordering, setOrdering] = useState(false);
  const [orderError, setOrderError] = useState('');
  const [entries, setEntries] = useState<Audit[]>([]);
  const [hash, setHash] = useState(() => window.location.hash);
  const composeDirty = useRef(false);
  const onComposeDirtyChange = useCallback((dirty: boolean) => { composeDirty.current = dirty; }, []);
  const { view, selectedID, canonical } = readRoute(hash);
  const overview = view === 'services';
  const [overviewRefresh, setOverviewRefresh] = useState(0);
  const [panelVersion, setPanelVersion] = useState(0);
  const [form, setForm] = useState<ServiceDraft | Service>();
  const [system, setSystem] = useState<SystemInfo>();
  const [systemError, setSystemError] = useState('');
  const systemRequest = useRef<AbortController | null>(null);
  const [deleting, setDeleting] = useState<Service>();
  const [removing, setRemoving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [auditError, setAuditError] = useState('');
  const [settings, setSettings] = useState<SettingsPage>();
  const [health, setHealth] = useState<HealthInfo>();
  const settingsRef = useRef<HTMLButtonElement>(null);
  const settingsBusy = useRef(false);
  const onSettingsBusyChange = useCallback((busy: boolean) => { settingsBusy.current = busy; }, []);
  const [auditLoading, setAuditLoading] = useState(false);
  const { toasts, push: toast } = useToasts();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteObjects, setPaletteObjects] = useState<PaletteItem[]>([]);
  const [paletteLoading, setPaletteLoading] = useState(false);
  const paletteLoadedAt = useRef(0);
  const servicesRequest = useRef(0);
  const orderPending = useRef(false);
  const [themeChoice, setThemeChoice] = useState<'dark' | 'light' | undefined>(() => {
    const theme = localStorage.getItem('landeck-theme') ?? localStorage.getItem('homelable-theme');
    return theme === 'dark' || theme === 'light' ? theme : undefined;
  });
  const dark = themeChoice !== 'light';
  const devices = services.filter(s => s.adapter_type === view);
  const current = devices.find(s => s.id === selectedID) ?? (!selectedID || view === 'pve' ? devices[0] : undefined);
  const resolvedHash = view === 'pve' && loaded && selectedID && current?.id !== selectedID ? pveHash()
    : !selectedID && view !== 'pve' && current ? '#/' + view + '/' + encodeURIComponent(current.id) : canonical;

  const load = useCallback(async (signal?: AbortSignal) => {
    if (orderPending.current) return;
    const request = ++servicesRequest.current;
    try {
      const items = await api<Service[]>('/api/services', 'GET', undefined, signal);
      if (request === servicesRequest.current) { setServices(items); setError(''); setLoaded(true); }
    } catch (e) { if (request === servicesRequest.current && !signal?.aborted) setError(message(e)); }
  }, []);
  const loadSystem = useCallback(async () => {
    systemRequest.current?.abort();
    const controller = new AbortController();
    systemRequest.current = controller;
    const { signal } = controller;
    try {
      const data = await api<SystemInfo>('/api/system', 'GET', undefined, signal);
      if (!signal.aborted) { setSystem(data); setSystemError(''); }
    } catch (e) {
      if (!signal.aborted) setSystemError(message(e));
    } finally {
      if (systemRequest.current === controller) systemRequest.current = null;
    }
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
  function openSettings(page: SettingsPage) {
    if (settingsBusy.current) return;
    if (!settings) setHealth(undefined);
    setSettings(page);
    if (page === 'audit') void loadAudit();
  }
  const settingsOpen = !!settings;
  useEffect(() => {
    if (!settingsOpen) return;
    const controller = new AbortController();
    void api<HealthInfo>('/api/health', 'GET', undefined, controller.signal)
      .then(data => { if (!controller.signal.aborted) setHealth(data); })
      .catch(() => {});
    return () => controller.abort();
  }, [settingsOpen]);
  const settingsWasOpen = useRef(false);
  useLayoutEffect(() => {
    if (!settings && settingsWasOpen.current) settingsRef.current?.focus();
    settingsWasOpen.current = !!settings;
  }, [settings]);
  function closeSettings() { if (!settingsBusy.current) setSettings(undefined); }
  function openAudit() { openSettings('audit'); }
  async function refreshImportedConfig() {
    paletteLoadedAt.current = 0;
    setPaletteObjects([]);
    setLayout(false);
    setWidgetError('');
    await Promise.all([load(), loadWidgets()]);
    setOverviewRefresh(version => version + 1);
    setPanelVersion(version => version + 1);
  }
  async function loadAudit() {
    setAuditLoading(true);
    setAuditError('');
    try { setEntries(await api<Audit[]>('/api/audit')); }
    catch (e) { setAuditError(message(e)); }
    finally { setAuditLoading(false); }
  }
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
    const resize = () => setMobile(window.innerWidth < 768);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    const controllers = new Set<AbortController>();
    function refresh(includeWidgets = false) {
      const controller = new AbortController();
      controllers.add(controller);
      const requests: Promise<unknown>[] = [load(controller.signal)];
      if (includeWidgets) requests.push(loadWidgets(controller.signal));
      if (overview && !systemRequest.current) void loadSystem();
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
      systemRequest.current?.abort();
      systemRequest.current = null;
    };
  }, [load, loadSystem, loadWidgets, overview]);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach(meta => {
      meta.content = dark ? '#08090c' : '#f3f5f8';
    });
    if (themeChoice) localStorage.setItem('landeck-theme', themeChoice);
  }, [dark, themeChoice]);
  useEffect(() => {
    const label = pageNames[view];
    document.title = label + (current ? ' · ' + current.name : '') + ' · LanDeck';
  }, [view, current]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.target instanceof Element && e.target.closest('.linux-console')) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!document.querySelector('dialog[open], .action-sheet')) setPaletteOpen(open => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!paletteOpen || Date.now() - paletteLoadedAt.current < 30_000) return;
    let cancelled = false;
    setPaletteLoading(true);
    const jobs = services.filter(s => ['pve', 'fnos', 'ros'].includes(s.adapter_type)).map(async (service): Promise<PaletteItem[]> => {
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
  function openLinux(id: string) {
    navigate('#/linux/' + encodeURIComponent(id));
  }
  function openLocalDNS(id: string) {
    navigate('#/localdns/' + encodeURIComponent(id));
  }
  function openService(service: Service) {
    if (service.adapter_type === 'localdns') return openLocalDNS(service.id);
    if (service.adapter_type === 'linux') return openLinux(service.id);
    if (service.adapter_type === 'pve') return openPVE(service.id);
    if (service.adapter_type === 'fnos') return openFNOS(service.id);
    if (service.adapter_type === 'ros') return openROS(service.id);
    const { primary } = serviceLinks(service);
    if (primary) window.open(primary, '_blank', 'noopener,noreferrer');
    else setForm(service);
  }
  function add(adapter: Service['adapter_type'] = 'none') {
    setForm({ ...blank, adapter_type: adapter, probe_type: adapter === 'linux' ? 'tcp' : 'http',
      auth_mode: adapter === 'linux' ? 'ssh_key' : adapter === 'fnos' || adapter === 'ros' ? 'password' : 'token' });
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
    setProbing(true); setError('');
    try {
      const results = services.some(s => s.probe_type !== 'none') ? await api<Service[]>('/api/probes', 'POST') : null;
      setOverviewRefresh(version => version + 1);
      await Promise.all([load(), overview && loadSystem()]);
      toast(results ? '探活完成 · ' + results.filter(s => s.probe_type !== 'none').length + ' 项服务' : '已刷新');
    } catch (e) { setError(message(e)); }
    finally { setProbing(false); }
  }
  async function probeService(service: Service) {
    try {
      const result = await api<Service>(servicePath(service.id) + '/probe', 'POST', service.probe ? undefined : { if_pending: true });
      const { probe, probe_history } = result;
      if (!probe || result.id !== service.id || !sameProbeTarget(service, result)) return;
      // A list request started while probing can still contain the pending dot.
      if (loaded && !error) ++servicesRequest.current;
      setServices(items => items.map(item => {
        if (item.id !== service.id || !sameProbeTarget(item, service)) return item;
        if (item.probe && Date.parse(item.probe.checked_at) > Date.parse(probe.checked_at)) return item;
        return { ...item, probe, probe_history };
      }));
    } catch {
      // The save succeeded. The server may already have finished its own check.
      void load();
    }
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
      if ((view === 'fnos' || view === 'ros' || view === 'linux' || view === 'localdns') && deleting.id === selectedID) browse();
      setDeleting(undefined); setForm(current => current?.id === deleting.id ? undefined : current); toast('服务已删除');
    } catch (e) { setError(message(e)); }
    finally { setRemoving(false); }
  }

  const overviewReady = loaded && (!services.length || !!widgets);
  const activeWidgets = mobile ? widgets?.mobile_widgets : widgets?.widgets;
  const overviewLayout = services.length || activeWidgets?.length ? widgets : undefined;
  const themeLabel = dark ? '切换为浅色主题' : '切换为深色主题';
  const paletteItems: PaletteItem[] = [
    ...services.filter(service => service.adapter_type !== 'none' || serviceLinks(service).primary ||
      !service.url.trim() || /^tcp:/i.test(service.url.trim())).map(service => ({ id: 'service-' + service.id, label: service.name,
      hint: service.adapter_type === 'pve' ? 'PVE 服务' : service.adapter_type === 'fnos' ? '飞牛 NAS'
        : service.adapter_type === 'localdns' ? 'LocalDNS' : service.adapter_type === 'linux' ? 'Linux · SSH' : service.adapter_type === 'ros' ? 'RouterOS' : serviceLinks(service).primary ? '服务' : '编辑服务',
      group: '服务', run: () => openService(service) })),
    ...paletteObjects,
    { id: 'cmd-overview', label: '回到服务总览', hint: '命令', group: '命令', run: browse },
    { id: 'cmd-refresh', label: '刷新服务探活', hint: '命令', group: '命令', run: () => void runProbes() },
    { id: 'cmd-add', label: '添加服务', hint: '命令', group: '命令', run: () => add() },
    { id: 'cmd-theme', label: themeLabel, hint: '命令', group: '命令', run: () => setThemeChoice(dark ? 'light' : 'dark') },
    ...(services.length ? [{ id: 'cmd-layout', label: layout ? '完成布局' : '调整总览布局', hint: '命令', group: '命令',
      run: () => { if (browse()) setLayout(active => !active); } }] : []),
    { id: 'cmd-audit', label: '查看操作日志', hint: '命令', group: '命令', run: openAudit },
    { id: 'cmd-notify', label: '配置 Telegram 通知', hint: '命令', group: '命令', run: () => openSettings('notify') },
    { id: 'cmd-backup', label: '备份与迁移', hint: '命令', group: '命令', run: () => openSettings('backup') },
  ];
  return <div className="app">
    <a className="skip-link" href="#content" onClick={e => { e.preventDefault(); document.getElementById('content')?.focus(); }}>跳到主要内容</a>
    <TopNav services={services} view={view} activeID={current?.id}
      loaded={loaded} error={!!error} mobile={mobile} browse={browse} open={openService} add={add}
      search={() => setPaletteOpen(true)} settings={() => openSettings('general')} settingsRef={settingsRef} />
    <main id="content" className="main" tabIndex={-1}>
      {overview ? <>
        {error && <p role="alert" className="status-note error mb-3">{error}</p>}
        {widgetLoadError && <p role="alert" className="status-note error mb-3">{widgetLoadError}</p>}
        {overviewReady ? <HomeServices key={mobile ? 'mobile' : 'desktop'} mobile={mobile} services={services}
          add={add} openBackup={() => openSettings('backup')} layout={layout} setLayout={setLayout} probing={probing} runProbes={runProbes}
          widgetLayout={overviewLayout} overviewRefresh={overviewRefresh}
          saveWidgets={saveWidgets} savingWidgets={savingWidgets} widgetError={widgetError}
          openAudit={openAudit} system={system} systemError={systemError}
          edit={setForm} openPVE={openPVE} openFNOS={openFNOS} openROS={openROS} openLinux={openLinux} openLocalDNS={openLocalDNS} />
          : !error && !widgetLoadError && <p role="status" className="status-note">正在读取总览…</p>}
        {(!overviewReady || !overviewLayout) && <SystemOverview system={system} error={systemError} />}
      </> : view === 'localdns' && current ?
        <Suspense fallback={<p role="status" className="empty compact">正在加载 LocalDNS…</p>}>
          <LocalDNS key={current.id + '/' + panelVersion} mobile={mobile} service={current} edit={() => setForm(current)} />
        </Suspense>
      : view === 'linux' && current ?
        <Linux key={current.id + '/' + panelVersion} mobile={mobile} service={current} edit={() => setForm(current)} />
      : view === 'ros' && current ?
        <ROS key={current.id + '/' + panelVersion} service={current} edit={() => setForm(current)} />
      : view === 'fnos' && current ?
        <FNOS key={current.id + '/' + panelVersion} service={current} edit={() => setForm(current)}
          onDirtyChange={onComposeDirtyChange} />
      : view === 'pve' && loaded ?
        <PVE enhanced={enhanced} key={current?.id + '/' + panelVersion} service={current} edit={setForm} add={() => add('pve')} />
      : <DeviceEmpty view={view} loaded={loaded} error={error} configured={!!devices.length} add={add} />}
    </main>
    <Toasts toasts={toasts} />
    {settings && <SettingsModal version={health?.version?.trim() ?? ''} imageVersion={health?.image_version} hotUpdated={health?.hot_updated}
      dark={dark} setTheme={setThemeChoice} services={services} mobile={mobile}
      saving={ordering} error={orderError} reorder={reorder} edit={service => { closeSettings(); setForm(service); }}
      activeTab={settings} onTabChange={openSettings} close={closeSettings} onBusyChange={onSettingsBusyChange}
      entries={entries} auditLoading={auditLoading} auditError={auditError}
      onImported={refreshImportedConfig}
      blocked={composeDirty.current ? '请先保存或放弃 Compose 修改，再导入配置。' : ordering || savingWidgets ? '请等待排序或布局保存完成。' : ''} />}
    {paletteOpen && <CommandPalette items={paletteItems} loading={paletteLoading} close={() => setPaletteOpen(false)} />}
    {form && <ServiceForm initial={form} close={() => setForm(undefined)}
      remove={service => { setError(''); setDeleting(service); }} saved={service => {
      setForm(undefined); toast('服务已保存');
      ++servicesRequest.current;
      setServices(items => items.some(item => item.id === service.id)
        ? items.map(item => item.id === service.id ? service : item) : [...items, service]);
      if (!loaded || error) void load();
      if (service.probe_type !== 'none' && (!service.probe || (form.id && !sameProbeTarget(form, service)))) {
        void probeService(service);
      }
      setOverviewRefresh(version => version + 1);
      if (form.id && form.id !== current?.id) return;
      if (view === 'pve' && service.adapter_type === 'pve') {
        openPVE(service.id); setPanelVersion(version => version + 1);
      }
      if (!form.id && !devices.length && view !== 'pve' && service.adapter_type === view) openService(service);
      if (form.id && (view === 'fnos' || view === 'ros' || view === 'linux' || view === 'localdns')) {
        if (service.adapter_type === view) {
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
