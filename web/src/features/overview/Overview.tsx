import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { formatLoadavg, formatTime, serviceStatus, type DesktopColumns, type FNOSDashboard, type OverviewWidget, type OverviewWidgets, type OverviewWidgetUpdate, type Service, type SystemInfo, type Usage } from '../../shared/api';
import { Freshness, Meter } from '../../shared/metrics';
import { useInstanceSummary } from '../pve/useInstanceSummary';
import { Modal } from '../../shared/Modal';
import { useReorder } from '../../shared/hooks/useReorder';
import { runningContainers } from '../fnos/data';
import { useWidgetFeeds, WidgetCard, WidgetEditor, WidgetPicker } from './OverviewWidgets';

const bytes = (value: number, unit: number) => (value / unit).toFixed(1).replace(/\.0$/, '');

function usageText(usage?: Usage) {
  if (!usage?.total) return '—';
  const [unit, label] = usage.total >= 2 ** 40 ? [2 ** 40, 'TiB'] : [2 ** 30, 'GiB'];
  return bytes(usage.used, unit) + ' / ' + bytes(usage.total, unit) + ' ' + label;
}

function Stat({ label, value, detail, ratio, color, tone, title }: {
  label: string; value: string; detail: ReactNode; ratio?: number; color?: string;
  tone?: 'usage' | 'health'; title?: string;
}) {
  return <div className="stat" title={title}>
    <p className="stat-k">{label}</p>
    <p className="stat-v">{value}</p>
    {ratio === undefined ? <div className="bar-bg" aria-hidden="true" /> : <Meter value={ratio} color={color} label={label} tone={tone} />}
    <p className="stat-sub">{detail}</p>
  </div>;
}

export function SystemOverview({ services, loaded, system, error }: {
  services: Service[]; loaded: boolean; system?: SystemInfo; error: string;
}) {
  const enabled = services.filter(service => service.probe_type !== 'none');
  const online = enabled.filter(service => service.probe?.status === 'online');
  const delay = online.length ? Math.round(online.reduce((sum, service) => sum + service.probe!.latency_ms, 0) / online.length) : undefined;
  const pending = enabled.filter(service => !service.probe).length;
  const cpu = system?.cpu_usage ?? undefined;
  const memory = system?.memory;
  const disk = system?.disk;
  return <section className="system-panel" aria-label="主机与服务指标">
    {error && <p className="status-note error mb-3" role="status">本机信息刷新失败 · {error}</p>}
    <div className="stats">
      <Stat label="CPU 使用率" value={cpu !== undefined ? Math.round(cpu * 100) + '%'
          : system?.loadavg?.length ? '负载 ' + formatLoadavg(system.loadavg.slice(0, 1)) : '暂无数据'}
        ratio={cpu} color="green"
        detail={<>{system ? system.cpu_cores + ' 核 · ' : ''}负载 {formatLoadavg(system?.loadavg)}</>} />
      <Stat label="内存使用" value={usageText(memory)} ratio={memory?.total ? memory.used / memory.total : undefined} color="amber"
        detail={memory?.total ? '可用 ' + bytes(memory.total - memory.used, 2 ** 30) + ' GiB' : '可用 —'} />
      <Stat label="数据存储" value={usageText(disk)} ratio={disk?.total ? disk.used / disk.total : undefined}
        title={disk?.path ? '数据目录 ' + disk.path : undefined}
        detail={disk?.total ? '可用 ' + bytes(disk.total - disk.used, disk.total >= 2 ** 40 ? 2 ** 40 : 2 ** 30) + (disk.total >= 2 ** 40 ? ' TiB' : ' GiB') : '可用 —'} />
      <Stat label="服务巡检" value={loaded ? online.length + ' / ' + enabled.length + ' 在线' : '—'}
        ratio={loaded ? (enabled.length ? online.length / enabled.length : 0) : undefined} color="green" tone="health"
        detail={<>平均延迟 {delay === undefined ? '—' : delay + ' ms'}{pending > 0 && ' · ' + pending + ' 项待探活'}</>} />
    </div>
    {system && <p className="system-freshness"><Freshness at={system.collected_at} error={error || undefined} /></p>}
  </section>;
}

function ProbeHistory({ service }: { service: Service }) {
  if (service.probe_type === 'none' || !service.probe_history?.length) return null;
  const recent = service.probe_history.slice(-30);
  const online = recent.filter(result => result.status === 'online').length;
  return <div className="probe-history" role="img" aria-label={`最近 ${recent.length} 次探活，${online} 次在线，柱越高延迟越长`}>
    {recent.map(({ checked_at, status, http_status, latency_ms }, index) => {
      const state = status === 'online' ? '在线' : '离线';
      const http = http_status ? ` · HTTP ${http_status}` : '';
      return <span key={checked_at + '-' + index} className={status} style={{ height: 6 + Math.min(10, Math.log2(latency_ms + 1)) }}
        title={`${formatTime(checked_at)} · ${state}${http} · ${latency_ms} ms`} />;
    })}
  </div>;
}

function ServiceCard({ widget, service, mobile, edit, openPVE, openFNOS, openROS, nas, nasError, controls, sortProps }: {
  widget: OverviewWidget; service: Service; mobile: boolean; edit: () => void; openPVE: () => void; openFNOS: () => void; openROS: () => void; nas?: FNOSDashboard; nasError?: string;
  controls?: ReactNode; sortProps?: React.ComponentProps<'article'>;
}) {
  const state = serviceStatus(service);
  const pve = service.adapter_type === 'pve';
  const fnos = service.adapter_type === 'fnos';
  const summary = useInstanceSummary(service);
  const probe = service.probe_type === 'none' ? undefined : service.probe;
  const highlight = fnos ? nas
    ? (nas.warnings?.storage ? '—' : nas.pools.length) + ' 存储池 · ' +
      (nas.warnings?.docker ? '—' : runningContainers(nas) + ' / ' + nas.containers.length) + ' 容器'
    : nasError ? 'NAS 状态不可用' : service.has_credential ? '正在读取 NAS…' : 'NAS 尚未配置凭证'
    : summary ? summary.running + ' / ' + summary.total + ' 实例运行'
    : service.probe_type === 'none' ? '无探活' : !probe ? '待探活'
    : probe.http_status ? 'HTTP ' + probe.http_status : service.probe_type.toUpperCase();
  return <article className="service-card" data-widget-id={widget.id} data-kind={widget.kind} data-span={widget.span} id={'service-card-' + service.id} tabIndex={-1} {...sortProps}>
    {mobile && controls}
    <div className="service-card-top">
      <h3><span className={'service-dot ' + state.className} data-adapter={service.adapter_type} aria-hidden="true"><span className="dot" /></span>{widget.title}</h3>
      <div className="service-card-status">
        <span className={'badge ' + state.className}>{service.probe_type === 'none' ? '待探活' : state.label}</span>
        {!mobile && controls}
      </div>
    </div>
    <p className="service-kpi">{highlight}</p>
    <p className="probe-meta service-meta" title={service.url}>
      <span className="mono service-url">{service.url}</span>
      <span>{service.probe_type === 'none' ? '已禁用探活' : service.probe_type.toUpperCase() + ' 探活'}</span>
      {probe && <><span>{probe.latency_ms} ms</span><time dateTime={probe.checked_at}>{formatTime(probe.checked_at)}</time></>}
    </p>
    <ProbeHistory service={service} />
    {service.description && <p className="description">{service.description}</p>}
    <footer className="service-card-footer">
      {!controls && <div className="service-card-edits">
        <button className="op-btn" onClick={edit}>编辑</button>
      </div>}
      <div className="service-card-links">
        {pve ? <button className="op-btn link-tone" onClick={openPVE}>PVE 控制</button> : fnos ? <button className="op-btn link-tone" onClick={openFNOS}>NAS 控制</button> : service.adapter_type === 'ros' ? <button className="op-btn link-tone" onClick={openROS}>RouterOS 控制</button> : <>
          {!service.url.startsWith('tcp:') && <a className="op-btn link-tone" href={service.url} target="_blank" rel="noreferrer">打开内网</a>}
          {service.external_url && <a className="op-btn link-tone" href={service.external_url} target="_blank" rel="noreferrer">打开外网</a>}
        </>}
      </div>
    </footer>
  </article>;
}

const columnsKey = 'landeck-overview-columns';

export function HomeServices({ mobile, services, layout, beginLayout, edit, openPVE, openFNOS, openROS,
  widgetLayout, saveWidgets, savingWidgets, widgetError, system, systemError, openAudit, children }: {
  children?: ReactNode;
  mobile: boolean; services: Service[]; layout: boolean; beginLayout: () => void;
  edit: (service: Service) => void; openPVE: (id: string) => void; openFNOS: (id: string) => void; openROS: (id: string) => void;
  widgetLayout: OverviewWidgets; saveWidgets: (value: OverviewWidgetUpdate) => Promise<boolean>;
  savingWidgets: boolean; widgetError: string; system?: SystemInfo; systemError: string; openAudit: () => void;
}) {
  const [localDesktopColumns] = useState<DesktopColumns>(() => {
    const stored = localStorage.getItem(columnsKey) ?? localStorage.getItem('homelable-overview-columns');
    return stored === '2' || stored === '3' ? stored : 'auto';
  });
  const desktopColumns = widgetLayout.desktop_columns ?? localDesktopColumns;
  const columns = mobile ? '1' : desktopColumns;
  const [dialog, setDialog] = useState<'picker' | 'copy' | { widget: OverviewWidget; adding: boolean; fromPicker: boolean }>();
  const byID = new Map(services.map(service => [service.id, service]));
  const configured = mobile ? widgetLayout.mobile_widgets : widgetLayout.widgets;
  const displayed = configured.filter(widget => widget.kind !== 'service_card' || byID.has(widget.service_id ?? ''));
  const homeServices = displayed.flatMap(widget => widget.kind === 'service_card' ? [byID.get(widget.service_id!)!] : []);
  const defaultPVE = homeServices.find(service => service.adapter_type === 'pve') ?? services.find(service => service.adapter_type === 'pve');
  const hint = useId();
  const { readWidget, readNAS } = useWidgetFeeds(displayed, services, defaultPVE);

  function commit(widgets: OverviewWidget[]) {
    return saveWidgets(mobile ? { mobile_widgets: widgets } : { widgets, trigger: widgetLayout.trigger });
  }
  const bySortId = new Map(displayed.map(widget => [widget.id, widget]));
  const sort = useReorder<HTMLElement>([...bySortId.keys()], layout && !savingWidgets, ids => {
    const ordered = ids.map(id => bySortId.get(id)!);
    let index = 0;
    void commit(configured.map(widget => bySortId.has(widget.id) ? ordered[index++] : widget));
  }, true);
  const { reset } = sort;

  const wasLayout = useRef(layout);
  useEffect(() => {
    reset();
    // Only close dialogs when leaving layout mode. Clearing whenever layout
    // is false also kills the picker showPicker just opened if this effect
    // from the pre-click render flushes after the click.
    if (wasLayout.current && !layout) setDialog(undefined);
    wasLayout.current = layout;
  }, [layout, reset]);
  useEffect(() => {
    if (!mobile) localStorage.setItem(columnsKey, desktopColumns);
  }, [desktopColumns, mobile]);

  function removeWidget(widget: OverviewWidget) {
    reset();
    void commit(configured.filter(item => item.id !== widget.id));
  }

  function showPicker() {
    beginLayout();
    setDialog('picker');
  }

  async function copyDesktop() {
    reset();
    const copy = widgetLayout.widgets.map(widget => ({
      ...widget,
      links: widget.links?.map(link => ({ ...link })),
      notes: widget.notes?.map(note => ({ ...note })),
    }));
    if (await commit(copy)) setDialog(undefined);
  }

  const attention: { key: string; text: string; open: () => void; locked?: boolean }[] = [];
  const seenAttention = new Set<string>();
  const addAttention = (key: string, text: string, open: () => void, locked = false) => {
    if (!seenAttention.has(key)) { seenAttention.add(key); attention.push({ key, text, open, locked }); }
  };
  for (const service of services) {
    if (service.probe_type !== 'none' && service.probe?.status === 'offline') {
      addAttention('offline:' + service.id, service.name + ' 离线', () =>
        service.adapter_type === 'pve' ? openPVE(service.id)
        : service.adapter_type === 'fnos' ? openFNOS(service.id)
        : service.adapter_type === 'ros' ? openROS(service.id)
        : document.getElementById('service-card-' + service.id)?.scrollIntoView({ block: 'center' }));
    }
  }
  if (system?.disk.total && system.disk.used / system.disk.total > 0.9) {
    addAttention('host-disk', '本机数据存储已用 ' + Math.round(system.disk.used / system.disk.total * 100) + '%', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  }
  for (const widget of displayed) {
    const { service, feed } = readWidget(widget);
    if (!service || !feed) continue;
    const open = () => service.adapter_type === 'pve' ? openPVE(service.id)
      : service.adapter_type === 'fnos' ? openFNOS(service.id) : openROS(service.id);
    if (feed.error) addAttention('feed:' + service.id, service.name + ' · ' + feed.error, open);
    if (feed.node && feed.node.status !== 'online') addAttention('node:' + service.id, service.name + ' 节点 ' + feed.node.node + ' 离线', open);
    const lockedGuests = feed.dashboard?.guests.filter(guest => guest.locked).length ?? 0;
    if (lockedGuests) addAttention('locked-pve:' + service.id, service.name + ' 有 ' + lockedGuests + ' 个实例核心锁定', open, true);
    if (feed.nas) {
      const nas = feed.nas;
      const smartFailed = nas.disks.filter(disk => disk.smart === 'failed').length;
      if (smartFailed) addAttention('smart:' + service.id, service.name + ' 有 ' + smartFailed + ' 块磁盘 SMART 异常', open);
      for (const pool of nas.pools) {
        if (pool.status && !['clean', 'active', 'online'].includes(pool.status)) {
          addAttention('pool:' + service.id + ':' + pool.id, service.name + ' 存储池 ' + pool.name + ' 状态 ' + pool.status, open);
        }
        if (pool.total && pool.used / pool.total > 0.9) {
          addAttention('pool-full:' + service.id + ':' + pool.id, service.name + ' 存储池 ' + pool.name + ' 已用 ' + Math.round(pool.used / pool.total * 100) + '%', open);
        }
      }
      for (const [key, warning] of Object.entries(nas.warnings ?? {})) {
        if (warning) addAttention('fnos-warn:' + service.id + ':' + key, service.name + ' · ' + warning, open);
      }
      const lockedContainers = nas.containers.filter(container => container.locked).length;
      if (lockedContainers) addAttention('locked-fnos:' + service.id, service.name + ' 有 ' + lockedContainers + ' 个容器核心锁定', open, true);
    }
    if (feed.router) {
      for (const warning of feed.router.warnings) addAttention('ros-warn:' + service.id + ':' + warning, service.name + ' · ' + warning, open);
      const lockedIfaces = feed.router.interfaces.filter(row => row.locked === 'true').length;
      if (lockedIfaces) addAttention('locked-ros:' + service.id, service.name + ' 有 ' + lockedIfaces + ' 个接口核心锁定', open, true);
    }
  }

  const alerts = attention.filter(item => !item.locked);
  const lockedItems = attention.filter(item => item.locked);
  const enabled = services.filter(service => service.probe_type !== 'none');
  const online = enabled.filter(service => service.probe?.status === 'online');
  const pending = enabled.filter(service => !service.probe).length;
  const delay = online.length ? Math.round(online.reduce((sum, service) => sum + service.probe!.latency_ms, 0) / online.length) : undefined;
  const healthBar = alerts.length === 0
    ? <section className="health-bar ok" aria-label="健康状态">
        <span className="health-ok-mark" aria-hidden="true">✓</span>
        <strong>全部正常</strong>
        <span>{enabled.length ? online.length + ' / ' + enabled.length + ' 服务在线' : '暂无探活服务'}
          {pending > 0 && ' · ' + pending + ' 项待探活'}
          {lockedItems.length > 0 && ' · ' + lockedItems.length + ' 处核心锁定'}</span>
        {system && <span className="health-fresh"><Freshness at={system.collected_at} error={systemError || undefined} /></span>}
      </section>
    : <section className="health-bar" aria-label="健康状态">
        <div className="health-seg alert">
          <span className="health-num">{alerts.length}</span>
          <div className="health-body"><h2>需要关注</h2>
            <ul>{alerts.slice(0, 3).map(item => <li key={item.key}>
              <button type="button" onClick={item.open}>{item.text}<span aria-hidden="true"> →</span></button>
            </li>)}{alerts.length > 3 && <li className="health-more">等 {alerts.length} 项</li>}</ul>
          </div>
        </div>
        <div className="health-seg pending">
          <span className="health-num">{lockedItems.length || pending}</span>
          <div className="health-body"><h2>{lockedItems.length || !pending ? '核心锁定' : '待探活'}</h2>
            {lockedItems.length
              ? <ul>{lockedItems.slice(0, 3).map(item => <li key={item.key}>
                  <button type="button" onClick={item.open}>{item.text}<span aria-hidden="true"> →</span></button>
                </li>)}</ul>
              : <p>{pending ? pending + ' 项服务等待首次探活' : '无锁定对象，探活已完成'}</p>}
            {lockedItems.length > 0 && pending > 0 && <p>另 {pending} 项服务待探活</p>}
          </div>
        </div>
        <div className="health-seg ok">
          <span className="health-num">{online.length}</span>
          <div className="health-body"><h2>其余正常</h2>
            <p>{enabled.length ? online.length + ' / ' + enabled.length + ' 服务在线' : '暂无探活服务'}
              {delay !== undefined && ' · 平均延迟 ' + delay + ' ms'}</p>
          </div>
        </div>
      </section>;

  return <section className="home-shell" aria-label="首页展示" data-layout={layout || undefined}>
    {layout && <div className="layout-bar">
      <p id={hint} className="sr-only">拖拽调整模块顺序，或依次点击两个移动手柄调整位置</p>
      <button className="btn primary widget-add" aria-haspopup="dialog" disabled={savingWidgets}
        onClick={showPicker}>＋ 添加模块</button>
      {mobile && widgetLayout.widgets.length > 0 &&
        <button className="btn" aria-haspopup="dialog" disabled={savingWidgets} onClick={() => setDialog('copy')}>从 PC 复制</button>}
      {!mobile && <div className="layout-columns" role="group" aria-label="PC 端列数">
        {(['2', '3', 'auto'] as const).map(value => <button key={value} type="button" aria-pressed={columns === value}
            disabled={savingWidgets} onClick={() => { if (value !== columns) { reset(); void saveWidgets({ desktop_columns: value }); } }}>
            {value === 'auto' ? '自动' : value + ' 列'}</button>)}
      </div>}
    </div>}
    {widgetError && !dialog && <p className="status-note error mb-3" role="alert">{widgetError}</p>}
    {!layout && healthBar}
    {children}
    {displayed.length ? <section ref={sort.container} className="service-grid" data-columns={columns} data-device={mobile ? 'mobile' : 'desktop'} aria-label="首页卡片">
      {displayed.map(widget => {
        const { id, title, span } = widget;
        const widthLabel = span === 'full' ? '通栏' : '1列';
        const sortProps = layout ? { ...sort.item(id), ...sort.source(id) } : undefined;
        const tools = layout && <div className="widget-tools">
          <button className="drag-handle" aria-label={'移动 ' + title} aria-describedby={hint} {...sort.handle(id)}>⋮⋮</button>
          {!mobile && <button className="op-btn widget-span" aria-label={'切换宽度：' + title + '，当前' + widthLabel}
            disabled={savingWidgets} onClick={() => void commit(configured.map(item =>
              item.id === id ? { ...item, span: span === '1' ? 'full' : '1' } : item))}>
            {widthLabel}
          </button>}
          <button className="op-btn" aria-haspopup="dialog" aria-label={'编辑：' + title} disabled={savingWidgets}
            onClick={() => setDialog({ widget, adding: false, fromPicker: false })}>编辑</button>
          <button className="close-btn" aria-label={'移出首页：' + title} title="移出首页" disabled={savingWidgets}
            onClick={() => removeWidget(widget)}>×</button>
        </div>;
        if (widget.kind === 'service_card') {
          const service = byID.get(widget.service_id!)!;
          const nas = service.adapter_type === 'fnos' ? readNAS(service.id) : undefined;
          return <ServiceCard key={JSON.stringify([id, service.id, service.adapter_type])} widget={widget} service={service} mobile={mobile} edit={() => edit(service)}
            openPVE={() => openPVE(service.id)} openFNOS={() => openFNOS(service.id)} openROS={() => openROS(service.id)}
            nas={nas?.nas} nasError={nas?.error} sortProps={sortProps} controls={tools} />;
        }
        return <WidgetCard key={id} widget={widget} mobile={mobile} {...readWidget(widget)} services={services} system={system} systemError={systemError}
          openPVE={openPVE} openFNOS={openFNOS} openROS={openROS} openAudit={openAudit} sortProps={sortProps} tools={tools} />;
      })}
    </section> : mobile ? <div className="home-empty mobile-home-empty">
      <strong>手机端首页暂未添加模块</strong>
      <span>当前为手机端独立布局，与 PC 端互不影响</span>
      <div className="home-empty-actions">
        {!layout && <button className="btn primary" aria-haspopup="dialog" disabled={savingWidgets} onClick={showPicker}>＋ 添加模块</button>}
        {!layout && widgetLayout.widgets.length > 0 && <button className="btn" disabled={savingWidgets}
          onClick={() => void copyDesktop()}>从 PC 端复制一份</button>}
      </div>
    </div> : <button className="home-empty" aria-haspopup="dialog" disabled={savingWidgets} onClick={showPicker}>
      <strong>首页暂未添加模块</strong>
      <span>{layout ? '添加首页模块' : '调整布局并添加首页模块'}</span>
    </button>}
    {layout && dialog === 'picker' && <WidgetPicker widgets={configured} services={services} defaultPVE={defaultPVE}
      saving={savingWidgets} error={widgetError} close={() => setDialog(undefined)}
      addService={widget => void commit([...configured, widget])} remove={removeWidget}
      pick={(widget, adding) => setDialog({ widget, adding, fromPicker: true })} />}
    {layout && dialog === 'copy' && <Modal small title="从 PC 端复制布局"
      close={() => { if (!savingWidgets) setDialog(undefined); }}>
      <div className="modal-body">
        <p>复制会将 PC 端模块及其顺序应用到手机端。</p>
        {widgetError && <p className="status-note error" role="alert">{widgetError}</p>}
      </div>
      <div className="modal-foot justify-end">
        <button className="btn" disabled={savingWidgets} onClick={() => setDialog(undefined)}>取消</button>
        <button className="btn primary" disabled={savingWidgets} onClick={() => void copyDesktop()}>确认复制</button>
      </div>
    </Modal>}
    {layout && dialog && dialog !== 'picker' && dialog !== 'copy' && <WidgetEditor mobile={mobile} key={dialog.widget.id} initial={dialog.widget} adding={dialog.adding}
      widgets={configured} services={services} defaultPVE={defaultPVE} saving={savingWidgets} error={widgetError}
      close={() => { if (!savingWidgets) setDialog(dialog.fromPicker ? 'picker' : undefined); }}
      editService={service => { setDialog(undefined); edit(service); }}
      save={async widget => {
        const next = dialog.adding ? [...configured, widget] : configured.map(item => item.id === widget.id ? widget : item);
        if (await commit(next)) setDialog(dialog.fromPicker && !dialog.adding ? 'picker' : undefined);
      }} />}
  </section>;
}
