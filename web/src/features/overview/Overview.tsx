import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { formatLoadavg, formatTime, serviceStatus, type DesktopColumns, type OverviewWidget, type OverviewWidgets, type OverviewWidgetUpdate, type Service, type SystemInfo, type Usage } from '../../shared/api';
import { Meter, Spinner, uptime } from '../../shared/metrics';
import { Icon } from '../../shared/Icon';
import { serviceLinks, webURL } from '../../shared/links';
import { Modal } from '../../shared/Modal';
import { useReorder } from '../../shared/hooks/useReorder';
import { poolUsage, runningContainers } from '../fnos/data';
import { rosUsage } from '../ros/data';
import { type Feed, useWidgetFeeds, WidgetCard, WidgetEditor, WidgetPicker } from './OverviewWidgets';

const bytes = (value: number, unit: number) => (value / unit).toFixed(1).replace(/\.0$/, '');

function usageText(usage?: Usage) {
  if (!usage?.total) return '—';
  const [unit, label] = usage.total >= 2 ** 40 ? [2 ** 40, 'TiB'] : [2 ** 30, 'GiB'];
  return bytes(usage.used, unit) + ' / ' + bytes(usage.total, unit) + ' ' + label;
}

function metric(label: string, value: string, ratio?: number, detail?: string, tone?: 'usage' | 'health') {
  return <div className="host-metric" title={detail || value}>
    <span>{label}</span><strong>{value}</strong>
    {ratio !== undefined && <Meter value={ratio} label={label} tone={tone} />}
  </div>;
}

export function SystemOverview({ system, error }: { system?: SystemInfo; error: string }) {
  const cpu = system?.cpu_usage;
  const info = [system?.hostname, system?.ip, system?.uptime_seconds != null && '运行 ' + uptime(system.uptime_seconds)].filter(Boolean).join(' · ');
  const { memory, disk } = system ?? {};
  return <section className="system-panel" id="host-metrics" aria-label="LanDeck 宿主机">
    {error && <p className="status-note error" role="status">本机信息刷新失败 · {error}</p>}
    <div className="host-strip">
      <div className="host-name" title={info}><Icon name="host" /><span>{info || 'LanDeck 宿主机'}</span></div>
      {metric('CPU', cpu != null ? Math.round(cpu * 100) + '%' : system?.loadavg?.length
        ? '负载 ' + formatLoadavg(system.loadavg.slice(0, 1)) : '—', cpu ?? undefined,
        system && `${system.cpu_cores} 核 · 负载 ${formatLoadavg(system.loadavg)}`)}
      {metric('内存', usageText(memory), memory?.total ? memory.used / memory.total : undefined)}
      {metric('存储', usageText(disk), disk?.total ? disk.used / disk.total : undefined, disk?.path && '数据目录 ' + disk.path)}
    </div>
  </section>;
}

function ProbeHistory({ service }: { service: Service }) {
  if (service.probe_type === 'none' || !service.probe_history?.length) return null;
  const recent = service.probe_history.slice(-30);
  const online = recent.filter(result => result.status === 'online').length;
  return <span className="probe-history" role="img" aria-label={`最近 ${recent.length} 次探活，${online} 次在线，柱越高延迟越长`}>
    {recent.map(({ checked_at, status, http_status, latency_ms }, index) => {
      const state = status === 'online' ? '在线' : '离线';
      const http = http_status ? ` · HTTP ${http_status}` : '';
      return <span key={checked_at + '-' + index} className={status} style={{ height: 6 + Math.min(10, Math.log2(latency_ms + 1)) }}
        title={`${formatTime(checked_at)} · ${state}${http} · ${latency_ms} ms`} />;
    })}
  </span>;
}

function shortcutIcon(name: string) {
  if (/wiki|文档|笔记|book/i.test(name)) return 'book';
  if (/plex|emby|jellyfin|影音|视频|音乐|media/i.test(name)) return 'play';
  if (/cloud|drive|网盘|云/i.test(name)) return 'cloud';
  if (/home|家居|家庭/i.test(name)) return 'home';
  return 'host';
}

const devices = { pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS', linux: 'Linux', localdns: 'LocalDNS' };
function deviceKPI(service: Service, feed?: Feed) {
  if (service.adapter_type !== 'localdns' && !service.has_credential) return '尚未配置凭证';
  if (feed?.error) return '设备状态不可用';
  const { guests, nas, router, linux } = feed ?? {};
  if (feed?.localdns) return feed.localdns.status?.version || 'LocalDNS';
  if (linux) return linux.host.os;
  if (guests) return `${guests.filter(guest => guest.status === 'running').length} / ${guests.length} 实例运行`;
  if (nas) return (nas.warnings?.storage ? '—' : nas.pools.length) + ' 存储池 · ' +
    (nas.warnings?.docker ? '—' : runningContainers(nas) + ' / ' + nas.containers.length) + ' 容器';
  if (router) return `${router.interfaces.filter(row => row.running === 'true').length} / ${router.interfaces.length} 接口运行`;
  return '正在读取设备…';
}

function percentMetric(label: string, ratio?: number | null) {
  return ratio != null && Number.isFinite(ratio) ? metric(label, Math.round(ratio * 100) + '%', ratio) : metric(label, '—');
}

function runningMetric(label: string, running: number, total: number) {
  return metric(label, running + ' / ' + total, total ? running / total : undefined, undefined, 'health');
}

function deviceMetrics(service: Service, feed?: Feed) {
  if ((service.adapter_type !== 'localdns' && !service.has_credential) || !feed || feed.error) return <p role="status">{deviceKPI(service, feed)}</p>;
  const { clusterHost, guests, nas, router, linux } = feed;
  if (feed.localdns) {
    const { total_queries, average_duration_ms, healthy_upstreams, unhealthy_upstreams } = feed.localdns.overview;
    return <>
      {metric('总查询', total_queries?.toLocaleString('zh-CN') ?? '—')}
      {metric('平均延迟', average_duration_ms == null ? '—' : average_duration_ms.toFixed(2) + ' ms')}
      {healthy_upstreams == null || unhealthy_upstreams == null ? metric('健康上游', '—')
        : runningMetric('健康上游', healthy_upstreams, healthy_upstreams + unhealthy_upstreams)}
    </>;
  }
  if (linux) {
    const { cpu_percent, memory } = linux.host;
    const disk = linux.disks.find(d => d.mount === '/') ?? linux.disks[0];
    return <>
      {percentMetric('CPU', cpu_percent == null ? undefined : cpu_percent / 100)}
      {percentMetric('内存', memory.total ? memory.used / memory.total : undefined)}
      {percentMetric('磁盘', disk?.total ? disk.used / disk.total : undefined)}
    </>;
  }
  if (clusterHost && guests) {
    const { cpu, memory } = clusterHost;
    return <>
      {percentMetric('CPU', cpu)}
      {percentMetric('内存', memory.total ? memory.used / memory.total : undefined)}
      {runningMetric('实例', guests.filter(guest => guest.status === 'running').length, guests.length)}
    </>;
  }
  if (nas) {
    const storage = nas.warnings?.storage ? undefined : poolUsage(nas);
    return <>
      {percentMetric('CPU', nas.warnings?.cpu ? undefined : nas.host.cpu_usage)}
      {metric('存储', usageText(storage), storage?.total ? storage.used / storage.total : undefined)}
      {nas.warnings?.docker ? metric('容器', '—') : runningMetric('容器', runningContainers(nas), nas.containers.length)}
    </>;
  }
  if (router) {
    const { resource } = router.system;
    const memory = rosUsage(resource, 'total-memory', 'free-memory');
    const cpu = resource['cpu-load'];
    return <>
      {percentMetric('CPU', cpu ? Number(cpu) / 100 : undefined)}
      {percentMetric('内存', memory && memory.used / memory.total)}
      {router.warnings.includes('无法读取 /interface') ? metric('接口', '—')
        : runningMetric('接口', router.interfaces.filter(row => row.running === 'true').length, router.interfaces.length)}
    </>;
  }
}

function ServiceCard({ widget, mobile, service, feed, edit, open, controls, sortProps }: {
  widget: OverviewWidget; mobile: boolean; service: Service; feed?: Feed; edit: () => void; open: () => void;
  controls?: ReactNode; sortProps?: React.ComponentProps<'article'>;
}) {
  const type = service.adapter_type;
  const state = serviceStatus(service);
  const probe = service.probe_type === 'none' ? undefined : service.probe;
  const status = <span className={'probe-state ' + state.className} title={probe ?
    [formatTime(probe.checked_at), probe.http_status && 'HTTP ' + probe.http_status, probe.latency_ms + ' ms'].filter(Boolean).join(' · ') : state.label}>
    <span className="dot" />{state.label}{probe?.status === 'online' && ` · ${probe.latency_ms} ms`}
  </span>;
  const props = { 'data-widget-id': widget.id, 'data-kind': widget.kind, 'data-span': widget.span,
    id: 'service-card-' + service.id, ...sortProps };
  const editor = !controls && <button className="icon-action card-edit" aria-label="编辑" title={'编辑 ' + widget.title}
    aria-haspopup="dialog" onClick={edit}><Icon name="edit" size={15} /></button>;
  if (type === 'none') {
    const { primary, alternate } = serviceLinks(service);
    const color = [...service.id].reduce((sum, char) => sum * 31 + char.charCodeAt(0) | 0, 0);
    const content = <>
      <span className="device-icon" data-color={Math.abs(color) % 6}><Icon name={shortcutIcon(service.name)} size={21} /></span>
      <div className="shortcut-copy"><h3>{widget.title}</h3>{status}
        {!primary && <span className="no-link">无网页地址</span>}
        <ProbeHistory service={service} />
      </div>
    </>;
    return <article className="service-card shortcut" {...props}>
      {controls}
      {primary && !controls ? <a className="shortcut-main" href={primary} target="_blank" rel="noopener noreferrer"
        title={service.description || primary}>{content}</a> : <div className="shortcut-main" title={service.url}>{content}</div>}
      {!controls && alternate && <a className="icon-action alternate" href={alternate} target="_blank" rel="noopener noreferrer"
        aria-label="打开外网" title="打开外网"><Icon name="external" size={15} /></a>}
      {editor}
    </article>;
  }
  const label = type === 'fnos' ? 'NAS 控制' : devices[type] + ' 控制';
  const address = webURL(service.url);
  const host = <span className="mono service-url" title={service.url}>{address ? new URL(address).host : service.url}</span>;
  const opener = !controls && <button className="device-open" aria-label={label} title={service.description || label} onClick={open}>
    {!mobile && <ProbeHistory service={service} />}
  </button>;
  if (mobile) return <article className="service-card core-card" data-adapter={type} {...props}>
    {controls}
    <div className="device-strip-head">
      <Icon name={type} size={14} />
      <h3 title={widget.title}>{widget.title}</h3>
      {host}
      {feed?.error && probe?.status !== 'offline'
        ? <span className="probe-state warn"><span className="dot" />异常</span> : status}
    </div>
    <div className="device-strip-metrics">{deviceMetrics(service, feed)}</div>
    {opener}
    {editor}
  </article>;
  return <article className="service-card core-card" data-adapter={type} {...props}>
    {controls}
    <div className="device-head">
      <span className="device-icon"><Icon name={type} size={24} /></span>
      <div><span className="device-type">{devices[type]}</span><h3>{widget.title}</h3></div>
      {status}
    </div>
    <div className="device-strip-metrics desktop-device-metrics">{deviceMetrics(service, feed)}</div>
    <div className="device-foot">
      {host}
      <Icon name="arrow" size={17} />
    </div>
    {opener}
    {editor}
  </article>;
}

const columnsKey = 'landeck-overview-columns';

type HomeProps = {
  mobile: boolean; services: Service[]; layout: boolean; setLayout: (active: boolean) => void;
  probing: boolean; runProbes: () => void; overviewRefresh: number;
  edit: (service: Service) => void; openPVE: (id: string) => void; openFNOS: (id: string) => void; openROS: (id: string) => void; openLinux: (id: string) => void; openLocalDNS: (id: string) => void;
  saveWidgets: (value: OverviewWidgetUpdate) => Promise<boolean>;
  savingWidgets: boolean; widgetError: string; system?: SystemInfo; systemError: string; openAudit: () => void;
};

export function HomeServices({ add, openBackup, widgetLayout, ...props }: HomeProps & {
  add: (adapter?: Service['adapter_type']) => void; openBackup: () => void; widgetLayout?: OverviewWidgets;
}) {
  if (!widgetLayout) return <section className="empty welcome">
    <h1 className="page-h">欢迎使用 LanDeck</h1>
    <h2>快速接入</h2>
    <div className="welcome-actions">
      <button className="btn" onClick={() => add('pve')}><Icon name="pve" />接入 Proxmox VE</button>
      <button className="btn" onClick={() => add('fnos')}><Icon name="fnos" />接入飞牛 NAS</button>
      <button className="btn" onClick={() => add('ros')}><Icon name="ros" />接入 RouterOS</button>
      <button className="btn" onClick={() => add('linux')}><Icon name="linux" />接入 Linux</button>
      <button className="btn" onClick={() => add('localdns')}><Icon name="localdns" />接入 LocalDNS</button>
      <button className="btn" onClick={() => add('none')}><Icon name="plus" />添加普通服务</button>
    </div>
    <button className="btn" onClick={openBackup}><Icon name="backup" />从备份导入配置</button>
  </section>;

  return <HomeModules {...props} widgetLayout={widgetLayout} />;
}

function HomeModules({ mobile, services, layout, setLayout, probing, runProbes, overviewRefresh, edit, openPVE, openFNOS, openROS, openLinux, openLocalDNS,
  widgetLayout, saveWidgets, savingWidgets, widgetError, system, systemError, openAudit }: HomeProps & { widgetLayout: OverviewWidgets }) {
  const [localDesktopColumns] = useState<DesktopColumns>(() => {
    const stored = localStorage.getItem(columnsKey) ?? localStorage.getItem('homelable-overview-columns');
    return stored === '2' || stored === '3' ? stored : 'auto';
  });
  const desktopColumns = widgetLayout.desktop_columns ?? localDesktopColumns;
  const columns = mobile ? '1' : desktopColumns;
  const [dialog, setDialog] = useState<'picker' | 'copy' | 'alerts' | 'locks' | { widget: OverviewWidget; adding: boolean; fromPicker: boolean }>();
  const byID = new Map(services.map(service => [service.id, service]));
  const configured = mobile ? widgetLayout.mobile_widgets : widgetLayout.widgets;
  const displayed = configured.filter(widget => widget.kind !== 'service_card' || byID.has(widget.service_id ?? ''));
  const homeServices = displayed.flatMap(widget => widget.kind === 'service_card' ? [byID.get(widget.service_id!)!] : []);
  const defaultPVE = homeServices.find(service => service.adapter_type === 'pve') ?? services.find(service => service.adapter_type === 'pve');
  const hint = useId();
  const { readWidget } = useWidgetFeeds(displayed, services, defaultPVE, overviewRefresh);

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
    setLayout(true);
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

  type Detail = { text: string; open: () => void };
  const alerts = new Map<string, Detail>();
  const locks = new Map<string, Detail>();
  function addAttention(key: string, text: string, open: () => void) {
    alerts.set(key, { text, open });
  }
  function openDevice(service: Service) {
    if (service.adapter_type === 'pve') openPVE(service.id);
    else if (service.adapter_type === 'fnos') openFNOS(service.id);
    else if (service.adapter_type === 'localdns') openLocalDNS(service.id);
    else if (service.adapter_type === 'linux') openLinux(service.id);
    else if (service.adapter_type === 'ros') openROS(service.id);
    else edit(service);
  }
  for (const service of services) {
    if (service.probe_type !== 'none' && service.probe?.status === 'offline') {
      addAttention('offline:' + service.id, service.name + ' 离线', () => openDevice(service));
    }
  }
  if (system?.disk.total && system.disk.used / system.disk.total > 0.9) {
    addAttention('host-disk', '本机数据存储已用 ' + Math.round(system.disk.used / system.disk.total * 100) + '%',
      () => document.getElementById('host-metrics')?.scrollIntoView({ block: 'center' }));
  }
  for (const widget of displayed) {
    const { service, feed } = readWidget(widget);
    if (!service || !feed) continue;
    const open = () => openDevice(service);
    if (feed.error) addAttention('feed:' + service.id, service.name + ' · ' + feed.error, open);
    // Count only reported locks. A device can appear in multiple cards and node widgets.
    const address = webURL(service.url);
    const url = address && new URL(address);
    const target = service.adapter_type === 'linux' ? service.url.toLowerCase().replace(/:22$/, '').replace(/\.$/, '') : url ? url.origin + (service.adapter_type === 'ros' ? url.pathname.replace(/\/+$/, '').replace(/\/rest$/, '') : '') : service.id;
    const lock = (id: string, name: string) => locks.set(JSON.stringify([service.adapter_type, target, id]), { text: service.name + ' · ' + name, open });
    for (const guest of feed.guests ?? feed.dashboard?.guests ?? []) {
      if (guest.locked) lock(guest.kind + '/' + guest.vmid, `${guest.name} (${guest.vmid})`);
    }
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
      for (const row of nas.containers) if (row.locked) lock(row.id, row.name);
    }
    if (feed.localdns) {
      const count = feed.localdns.overview.unhealthy_upstreams;
      if (count) addAttention('localdns:' + service.id, service.name + ' 有 ' + count + ' 个上游异常或近期有错误', open);
      for (const warning of feed.localdns.warnings) addAttention('localdns:' + service.id + ':' + warning, service.name + ' · ' + warning, open);
    }
    if (feed.linux) {
      const { host, systemd, docker, warnings } = feed.linux;
      if (host.host_locked) lock('host', '主机电源');
      for (const row of systemd) if (row.locked) lock('systemd/' + row.unit, row.unit);
      for (const row of docker.containers) if (row.locked) lock('docker/' + row.id, row.name);
      for (const warning of warnings) addAttention('linux:' + service.id + ':' + warning, service.name + ' · ' + warning, open);
    }
    if (feed.router) {
      const { warnings, interfaces, leases, firewall } = feed.router;
      for (const warning of warnings) addAttention('ros-warn:' + service.id + ':' + warning, service.name + ' · ' + warning, open);
      for (const [kind, rows] of Object.entries({ interfaces, leases, ...firewall })) {
        for (const row of rows) if (row.locked === 'true') {
          const name = row.name || row.address || row.comment || row['.id'] || kind;
          lock(kind + '/' + (row['.id'] || name), name);
        }
      }
    }
  }

  const enabled = services.filter(service => service.probe_type !== 'none');
  const online = enabled.filter(service => service.probe?.status === 'online');
  const pending = enabled.filter(service => !service.probe).length;
  const delay = online.length ? Math.round(online.reduce((sum, service) => sum + service.probe!.latency_ms, 0) / online.length) : undefined;
  // Group only consecutive shortcuts. Editing always uses the original flat order
  // so that dragging, spans and the two saved layouts have identical semantics.
  const rows: (OverviewWidget | OverviewWidget[])[] = [];
  for (const widget of displayed) {
    if (!layout && widget.kind === 'service_card' && byID.get(widget.service_id!)?.adapter_type === 'none') {
      const last = rows.at(-1);
      if (Array.isArray(last)) last.push(widget);
      else rows.push([widget]);
    } else rows.push(widget);
  }
  function renderWidget(widget: OverviewWidget) {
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
      return <ServiceCard key={id} widget={widget} mobile={mobile} service={service} feed={readWidget(widget).feed}
        edit={() => edit(service)} open={() => openDevice(service)} sortProps={sortProps} controls={tools} />;
    }
    return <WidgetCard key={id} widget={widget} mobile={mobile} {...readWidget(widget)} services={services} system={system} systemError={systemError}
      openPVE={openPVE} openFNOS={openFNOS} openROS={openROS} openLinux={openLinux} openLocalDNS={openLocalDNS} openAudit={openAudit} sortProps={sortProps} tools={tools} />;
  }

  const layoutLabel = layout ? '完成布局' : '调整布局';
  return <section className="home-shell" aria-label="首页展示" data-layout={layout || undefined}>
    <header className="topbar overview-summary">
      <h1 className="page-h">服务总览</h1>
      <div className="summary-metrics">
        <span title={pending ? `${pending} 项待探活` : undefined}><span className="dot" />{online.length} / {enabled.length} 在线</span>
        <span><Icon name="pulse" size={16} />{delay === undefined ? '—' : delay + ' ms'} 平均延迟</span>
        <button disabled={!locks.size} title="总览设备中已读取的核心锁定对象" onClick={() => setDialog('locks')}>
          <Icon name="lock" size={14} />{locks.size} 核心锁定
        </button>
      </div>
      <div className="summary-actions">
        {alerts.size ? <button className="health-pill warn" aria-haspopup="dialog" onClick={() => setDialog('alerts')}>
          {alerts.size} 项待处理<Icon name="right" size={14} /></button>
          : <span className="health-pill"><Icon name="check" size={15} />全部正常</span>}
        <button className="icon-action" aria-label="刷新服务" title="刷新服务" disabled={probing} onClick={runProbes}>
          {probing ? <Spinner /> : <Icon name="refresh" size={16} />}</button>
        <button className="icon-action" aria-pressed={layout} title={layoutLabel} aria-label={layoutLabel} disabled={savingWidgets} onClick={() => setLayout(!layout)}>
          <Icon name={layout ? 'check' : 'layout'} size={16} /></button>
      </div>
    </header>
    <SystemOverview system={system} error={systemError} />
    {(dialog === 'alerts' || dialog === 'locks') && <Modal small title={dialog === 'alerts' ? '待处理' : '核心锁定'} close={() => setDialog(undefined)}>
      <div className="modal-body summary-details">
        {[...(dialog === 'alerts' ? alerts : locks)].map(([key, item]) => <button key={key} onClick={() => {
          setDialog(undefined); item.open();
        }}>{item.text}<Icon name="right" size={16} /></button>)}
        {!(dialog === 'alerts' ? alerts : locks).size && <p>暂无项目</p>}
      </div>
    </Modal>}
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
    {displayed.length ? <section ref={sort.container} className="service-grid" data-columns={columns} data-device={mobile ? 'mobile' : 'desktop'} aria-label="首页卡片">
      {rows.map(row => Array.isArray(row)
        ? <div className="shortcut-wall" key={'shortcuts-' + row[0].id}>{row.map(renderWidget)}</div>
        : renderWidget(row))}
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
    {layout && typeof dialog === 'object' && <WidgetEditor mobile={mobile} key={dialog.widget.id} initial={dialog.widget} adding={dialog.adding}
      widgets={configured} services={services} defaultPVE={defaultPVE} saving={savingWidgets} error={widgetError}
      close={() => { if (!savingWidgets) setDialog(dialog.fromPicker ? 'picker' : undefined); }}
      editService={service => { setDialog(undefined); edit(service); }}
      save={async widget => {
        const next = dialog.adding ? [...configured, widget] : configured.map(item => item.id === widget.id ? widget : item);
        if (await commit(next)) setDialog(dialog.fromPicker && !dialog.adding ? 'picker' : undefined);
      }} />}
  </section>;
}
