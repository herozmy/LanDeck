import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, message, overviewPinsPath, overviewWidgetsPath, servicePath, type OverviewPins, type OverviewWidgets, type Audit, type Service, type ServiceDraft, type SystemInfo } from './api';
import { blank, Modal, ServiceForm } from './ServiceForm';
import { AuditLog, PVE, Spinner, uptime } from './PVE';
import { usePVETasks } from './PVEProtection';
import { HomeServices, PinPicker, SystemOverview } from './Overview';
import { Sidebar } from './Sidebar';
import './styles.css';

const refreshInterval = 15_000;

function pveHash(id?: string) {
  return id ? '#/pve/' + encodeURIComponent(id) : '#/pve';
}

function readRoute(hash: string) {
  const [page, segment, ...rest] = hash.startsWith('#/') ? hash.slice(2).split('/') : [];
  if (page !== 'pve') return { view: 'services' as const, selectedID: '', canonical: '#/' };
  let value = '';
  if (segment && !rest.length) {
    try { value = decodeURIComponent(segment); } catch { /* malformed fragment */ }
  }
  return { view: 'pve' as const, selectedID: value, canonical: pveHash(value) };
}

function App() {
  const enhanced = usePVETasks();
  const [services, setServices] = useState<Service[]>([]);
  const [pins, setPins] = useState<string[]>();
  const [widgets, setWidgets] = useState<OverviewWidgets>();
  const [widgetError, setWidgetError] = useState('');
  const [widgetLoadError, setWidgetLoadError] = useState('');
  const [savingWidgets, setSavingWidgets] = useState(false);
  const widgetsRequest = useRef(0);
  const widgetsPending = useRef(false);
  const [pinError, setPinError] = useState('');
  const [pinLoadError, setPinLoadError] = useState('');
  const [savingPins, setSavingPins] = useState(false);
  const [picker, setPicker] = useState(false);
  const [layout, setLayout] = useState(false);
  const pinsRequest = useRef(0);
  const pinsPending = useRef(false);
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
  const { view, selectedID, canonical } = readRoute(hash);
  const overview = view === 'services';
  const [pveVersion, setPVEVersion] = useState(0);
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
  const [auditLoading, setAuditLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const servicesRequest = useRef(0);
  const orderPending = useRef(false);
  const [dark, setDark] = useState(() => {
    const theme = localStorage.getItem('landeck-theme') ?? localStorage.getItem('homelable-theme');
    return theme === 'dark' || (theme === null && matchMedia('(prefers-color-scheme: dark)').matches);
  });
  const pve = services.filter(s => s.adapter_type === 'pve');
  const current = pve.find(s => s.id === selectedID) ?? pve[0];
  const resolvedHash = view === 'pve' && loaded && selectedID && current?.id !== selectedID ? pveHash() : canonical;

  const load = useCallback(async () => {
    if (orderPending.current) return;
    const request = ++servicesRequest.current;
    try {
      const items = await api<Service[]>('/api/services');
      if (request === servicesRequest.current) { setServices(items); setError(''); setLoaded(true); }
    } catch (e) { if (request === servicesRequest.current) setError(message(e)); }
  }, []);
  const loadPins = useCallback(async () => {
    if (pinsPending.current) return;
    const request = ++pinsRequest.current;
    try {
      const data = await api<OverviewPins>(overviewPinsPath);
      if (request === pinsRequest.current) { setPins(data.pinned_ids); setPinLoadError(''); }
    } catch (e) {
      if (request === pinsRequest.current) setPinLoadError(message(e));
    }
  }, []);
  async function savePins(ids: string[]) {
    if (pinsPending.current) return false;
    pinsPending.current = true;
    ++pinsRequest.current;
    setSavingPins(true); setPinError('');
    try {
      const data = await api<OverviewPins>(overviewPinsPath, 'PUT', { pinned_ids: ids });
      setPins(data.pinned_ids); setPinLoadError('');
      return true;
    } catch (e) {
      setPinError(message(e));
      return false;
    } finally {
      pinsPending.current = false;
      setSavingPins(false);
    }
  }
  const loadWidgets = useCallback(async () => {
    if (widgetsPending.current) return;
    const request = ++widgetsRequest.current;
    try {
      const data = await api<OverviewWidgets>(overviewWidgetsPath);
      if (request === widgetsRequest.current) { setWidgets(data); setWidgetLoadError(''); }
    } catch (e) {
      if (request === widgetsRequest.current) setWidgetLoadError(message(e));
    }
  }, []);
  async function saveWidgets(value: OverviewWidgets) {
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
  function openPicker() {
    setPinError('');
    setPicker(true);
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
    let pending: AbortController | undefined;
    function refresh() {
      void load();
      if (!overview || pending) return;
      void loadPins();
      void loadWidgets();
      const controller = new AbortController();
      pending = controller;
      api<SystemInfo>('/api/system', 'GET', undefined, controller.signal)
        .then(data => {
          if (!controller.signal.aborted) { setSystem(data); setSystemError(''); }
        })
        .catch(e => { if (!controller.signal.aborted) setSystemError(message(e)); })
        .finally(() => { pending = undefined; });
    }
    refresh();
    const id = window.setInterval(refresh, refreshInterval);
    return () => { pending?.abort(); window.clearInterval(id); };
  }, [load, loadPins, loadWidgets, overview]);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('landeck-theme', dark ? 'dark' : 'light');
  }, [dark]);

  function navigate(next: string) {
    if (window.location.hash !== next) window.location.hash = next;
    setHash(next);
  }
  function browse() {
    setDrawer(false);
    navigate('#/');
  }
  function openPVE(id: string) {
    setDrawer(false);
    navigate(pveHash(id));
  }
  function openService(service: Service) {
    if (service.adapter_type === 'pve') openPVE(service.id);
    else if (pins?.includes(service.id)) {
      browse();
      setFocusService({ id: service.id });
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
    if (!deleting || removing) return;
    setRemoving(true); setError('');
    try {
      await api(servicePath(deleting.id), 'DELETE');
      ++servicesRequest.current;
      setServices(items => items.filter(s => s.id !== deleting.id));
      setPins(ids => ids?.filter(id => id !== deleting.id));
      void loadPins();
      setDeleting(undefined); setNotice('服务已删除');
    } catch (e) { setError(message(e)); }
    finally { setRemoving(false); }
  }

  const themeLabel = dark ? '切换为浅色主题' : '切换为深色主题';
  const themeButton = <button className="btn theme-btn" onClick={() => setDark(d => !d)} aria-label={themeLabel} title={themeLabel}>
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
    services, overview, pveID: view === 'pve' ? current?.id : undefined,
    saving: ordering, error: orderError, browse, open: openService, add: () => add(), reorder,
  };
  return <div className="app">
    <a className="skip-link" href="#content" onClick={e => { e.preventDefault(); document.getElementById('content')?.focus(); }}>跳到主要内容</a>
    {!mobile && desktopSidebarOpen && <Sidebar {...sidebarProps} />}
    <main id="content" className="main" tabIndex={-1}>
      {view === 'services' ? <>
        <header className="topbar">
          <div className="page-heading">
            {sidebarButton}
            <div><h1 className="page-h">服务总览</h1>
              <p className="page-sub">{system
                ? [system.hostname || '未知主机', system.ip || '—', system.uptime_seconds == null ? '—' : uptime(system.uptime_seconds)].join(' · ')
                : systemError ? '本机信息读取失败' : '正在读取本机信息…'}</p>
            </div>
          </div>
          <div className="actions service-actions">
            {themeButton}
            <button className="btn" aria-haspopup="dialog" onClick={openAudit}>日志</button>
            <button className="btn" aria-label="刷新服务" disabled={probing || !services.some(s => s.probe_type !== 'none')} onClick={() => void runProbes()}>{probing ? <><Spinner />正在探活…</> : '刷新服务'}</button>
            <button className="btn primary" aria-haspopup="dialog" disabled={!loaded || !pins || savingPins} onClick={openPicker}>＋ 显示服务</button>
            <button className={'btn' + (layout ? ' layout-active' : '')} aria-pressed={layout}
              disabled={!pins || savingPins || savingWidgets} onClick={() => setLayout(active => !active)}>{layout ? '完成布局' : '调控布局'}</button>
          </div>
        </header>
        {error && <p role="alert" className="status-note error mb-3">{error}</p>}
        {notice && <p className="status-note success mb-3" role="status">{notice}</p>}
        <SystemOverview services={services} loaded={loaded} system={system} error={systemError} />
        {(pinLoadError || (pinError && !picker)) && <p role="alert" className="status-note error mb-3">{pinError && !picker ? pinError : pinLoadError}</p>}
        {loaded && pins && <HomeServices services={services} ids={pins} layout={layout} saving={savingPins}
          widgetLayout={widgets} saveWidgets={saveWidgets} savingWidgets={savingWidgets} widgetError={widgetError || widgetLoadError}
          openAudit={openAudit} system={system} systemError={systemError}
          showPicker={openPicker} save={savePins} edit={setForm} openPVE={openPVE}
          remove={service => { setError(''); setDeleting(service); }} />}
      </> : !loaded ? <>
        <header className="topbar"><div className="page-heading">{sidebarButton}<h1 className="page-h">PVE 虚拟化控制</h1></div></header>
        <p className="empty compact" role={error ? 'alert' : 'status'}>{error || '正在读取 PVE 服务…'}</p>
      </> :
      <PVE enhanced={enhanced} key={current?.id + '/' + pveVersion} service={current} services={pve} choose={openPVE} edit={setForm}
        add={() => add(true)} entries={entries} auditChanged={() => void loadAudit()} themeButton={themeButton} sidebarButton={sidebarButton} />}
      {view === 'pve' && auditError && <p role="alert" className="status-note error mt-3">日志读取失败 · {auditError}</p>}
    </main>
    {drawer && <Sidebar {...sidebarProps} close={() => setDrawer(false)} />}
    {auditOpen && <Modal small title="日志" close={() => setAuditOpen(false)}>
      <div className="modal-body">
        {auditLoading && <p className="note-right" role="status">正在读取日志…</p>}
        {auditError && <p className="status-note error" role="alert">日志读取失败 · {auditError}</p>}
        {(entries.length > 0 || (!auditLoading && !auditError)) && <AuditLog entries={entries} embedded />}
      </div>
    </Modal>}
    {picker && pins && <PinPicker services={services} ids={pins} saving={savingPins} error={pinError}
      close={() => { if (!pinsPending.current) { setPicker(false); setPinError(''); } }}
      save={async ids => { if (await savePins(ids)) setPicker(false); }} />}
    {form && <ServiceForm initial={form} close={() => setForm(undefined)} auditChanged={() => void loadAudit()} saved={service => {
      setForm(undefined); setNotice('服务已保存'); void load();
      if (view === 'pve' && service.adapter_type === 'pve') {
        openPVE(service.id); setPVEVersion(version => version + 1);
      }
    }} />}
    {deleting && <Modal small title="删除服务" close={() => { if (!removing) setDeleting(undefined); }}>
      <div className="modal-body"><p>删除「{deleting.name}」的服务配置？</p>{error && <p className="status-note error" role="alert">{error}</p>}</div>
      <div className="modal-foot justify-end"><button className="btn" disabled={removing} onClick={() => setDeleting(undefined)}>取消</button>
        <button className="btn danger" disabled={removing} onClick={() => void remove()}>{removing ? '正在删除…' : '确认删除'}</button></div>
    </Modal>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
