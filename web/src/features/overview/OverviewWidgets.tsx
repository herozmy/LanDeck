import { useEffect, useState, type ReactNode } from 'react';
import { api, localDNSPaths, type LocalDNSDashboard, linuxPath, type LinuxDashboard, fnosPath, rosPath, formatLoadavg, formatTime, message, servicePath, type Audit, type DashboardData, type FNOSDashboard, type Node, type OverviewWidget, type ROSDashboard, type ROSTraffic,
  type Service, type SystemInfo, type Usage, type WidgetKind } from '../../shared/api';
import { auditActionLabel } from '../../shared/audit';
import { Freshness, Meter, percent, uptime } from '../../shared/metrics';
import { webURL } from '../../shared/links';
import { Modal } from '../../shared/Modal';
import { formatBytes } from '../../shared/format';
import { poolUsage } from '../fnos/data';
import { rosBytes, rosOnlineLeases, rosRate, rosTemperature, rosUsage, withROSTraffic } from '../ros/data';

export const widgetNames: Record<WidgetKind, string> = {
  service_card: '服务卡片',
  pve_node: 'PVE 节点资源', pve_guests: 'PVE 实例速览', pve_audit: 'PVE 操作动态',
  fnos_host: '飞牛主机资源', fnos_storage: '飞牛存储概况', fnos_docker: '飞牛 Docker 速览', fnos_audit: '飞牛操作动态',
  localdns_overview: 'LocalDNS 概览',
  linux_host: 'Linux 主机资源', linux_audit: 'Linux 操作动态',
  ros_host: 'RouterOS 主机资源', ros_ifaces: 'RouterOS 接口流量', ros_leases: 'RouterOS DHCP 租约', ros_audit: 'RouterOS 操作动态',
  host_summary: '主机网络概况', recent_audit: '最近日志动态',
  custom_links: '自定义快捷入口', custom_notes: '自定义备忘 / 拓扑',
};
const widgetDetails: Record<Exclude<WidgetKind, 'service_card'>, string> = {
  pve_node: '节点 CPU、内存和根存储', pve_guests: 'VM 和 LXC 运行状态', pve_audit: '关联 PVE 服务的操作记录',
  fnos_host: 'CPU、温度、负载和内存', fnos_storage: '存储池容量与磁盘 SMART',
  fnos_docker: '容器运行状态与核心锁定', fnos_audit: '关联飞牛 NAS 的操作记录',
  localdns_overview: '查询量、延迟、缓存、上游健康与日志捕获状态',
  linux_host: 'CPU、内存和根分区容量', linux_audit: '关联 Linux 服务器的操作记录',
  ros_host: 'CPU、内存和温度', ros_ifaces: '接口状态与上下行速率',
  ros_leases: '在线终端和地址', ros_audit: '关联 RouterOS 服务的操作记录',
  host_summary: '宿主负载、存储与平均探测延迟', recent_audit: '全站或指定服务的日志',
  custom_links: '添加常用内网或外网入口', custom_notes: '记录网络拓扑与运维事项',
};
const pveKinds: Exclude<WidgetKind, 'service_card'>[] = ['pve_node', 'pve_guests', 'pve_audit'];
const fnosKinds: Exclude<WidgetKind, 'service_card'>[] = ['fnos_host', 'fnos_storage', 'fnos_docker', 'fnos_audit'];
const rosKinds: Exclude<WidgetKind, 'service_card'>[] = ['ros_host', 'ros_ifaces', 'ros_leases', 'ros_audit'];
const customKinds: Exclude<WidgetKind, 'service_card'>[] = ['custom_links', 'custom_notes'];

const widgetCategories: {
  id: string; label: string; heading: string; kinds: Exclude<WidgetKind, 'service_card'>[];
  adapterType?: Service['adapter_type']; emptyBinding?: string;
}[] = [
  { id: 'services', label: '服务卡片', heading: '服务卡片', kinds: [] },
  {
    id: 'pve', label: 'PVE 模块', heading: 'PVE 模块（独立服务分组）', kinds: pveKinds, adapterType: 'pve',
    emptyBinding: '暂无 PVE 服务 · 添加 PVE 后可绑定实时节点与实例',
  },
  {
    id: 'fnos', label: '飞牛 NAS 模块', heading: '飞牛 NAS 模块', kinds: fnosKinds, adapterType: 'fnos',
    emptyBinding: '暂无飞牛 NAS 服务 · 添加服务后可绑定模块',
  },
  {
    id: 'ros', label: 'ROS 路由模块', heading: 'ROS 路由模块', kinds: rosKinds, adapterType: 'ros',
    emptyBinding: '暂无 RouterOS 服务 · 添加服务后可绑定模块',
  },
  {
    id: 'linux', label: 'Linux 模块', heading: 'Linux 模块', kinds: ['linux_host', 'linux_audit'], adapterType: 'linux',
    emptyBinding: '暂无 Linux 服务 · 添加服务后可绑定模块',
  },
  {
    id: 'localdns', label: 'LocalDNS 模块', heading: 'LocalDNS 模块', kinds: ['localdns_overview'], adapterType: 'localdns',
    emptyBinding: '暂无 LocalDNS 服务 · 添加服务后可绑定模块',
  },
  {
    id: 'general', label: '通用与主机', heading: '通用与主机模块', kinds: ['host_summary', 'recent_audit'],
  },
  {
    id: 'custom', label: '自由定制', heading: '自由定制卡片', kinds: customKinds,
  },
];
const isPVE = (kind: WidgetKind) => kind.startsWith('pve_');
const isFNOS = (kind: WidgetKind) => kind.startsWith('fnos_');
const isROS = (kind: WidgetKind) => kind.startsWith('ros_');
const adapterFor = (kind: WidgetKind) => kind === 'localdns_overview' ? 'localdns' : kind.startsWith('linux_') ? 'linux' : isROS(kind) ? 'ros' : isFNOS(kind) ? 'fnos' : isPVE(kind) ? 'pve' : undefined;
const isAudit = (kind: WidgetKind) => kind === 'pve_audit' || kind === 'fnos_audit' || kind === 'ros_audit' || kind === 'linux_audit' || kind === 'recent_audit';

function makeWidget(kind: WidgetKind, service?: Service, id = 'widget-' + crypto.getRandomValues(new Uint32Array(4)).join('-')): OverviewWidget {
  const title = kind === 'service_card' ? service?.name.replace(/\p{Cc}/gu, ' ').trim() : widgetNames[kind];
  return { id, kind, title: title || widgetNames[kind], span: kind === 'custom_notes' ? 'full' : '1',
    ...(service ? { service_id: service.id } : {}) };
}

function resolveService(widget: OverviewWidget, services: Service[], defaultPVE?: Service) {
  const adapter = adapterFor(widget.kind);
  return widget.service_id
    ? services.find(service => service.id === widget.service_id && (!adapter || service.adapter_type === adapter))
    : isPVE(widget.kind) ? defaultPVE : undefined;
}

export type Feed = {
  clusterHost?: Pick<DashboardData['host'], 'cpu' | 'memory'>; guests?: DashboardData['guests'];
  node?: Node; dashboard?: DashboardData; nas?: FNOSDashboard; router?: ROSDashboard; linux?: LinuxDashboard; localdns?: LocalDNSDashboard; audit?: Audit[]; error?: string; updatedAt?: number;
};
type Source = [type: 'cluster' | 'node' | 'audit' | 'fnos' | 'ros' | 'linux' | 'localdns', id: string, node?: string];
const sourceKey = (source: Source) => JSON.stringify(source);

function widgetSources(widget: OverviewWidget, service?: Service): Source[] {
  const sources: Source[] = [];
  if (isPVE(widget.kind) && service?.has_credential) sources.push(['node', service.id, widget.node || '']);
  if ((widget.kind === 'service_card' || widget.kind === 'localdns_overview') && service?.adapter_type === 'localdns') {
    sources.push(['localdns', service.id]);
  } else if (widget.kind === 'service_card' && service?.has_credential && service.adapter_type !== 'none') {
    sources.push([service.adapter_type === 'pve' ? 'cluster' : service.adapter_type, service.id]);
  }
  if (isFNOS(widget.kind) && !isAudit(widget.kind) && service?.has_credential) sources.push(['fnos', service.id]);
  if (widget.kind === 'linux_host' && service?.has_credential) sources.push(['linux', service.id]);
  if (isROS(widget.kind) && !isAudit(widget.kind) && service?.has_credential) sources.push(['ros', service.id]);
  if (isAudit(widget.kind) && (service || (widget.kind === 'recent_audit' && !widget.service_id))) sources.push(['audit', service?.id ?? '']);
  return sources;
}

export function useWidgetFeeds(widgets: OverviewWidget[], services: Service[], defaultPVE?: Service, refreshVersion = 0) {
  const sources = [...new Set(
    widgets.flatMap(widget => widgetSources(widget, resolveService(widget, services, defaultPVE)).map(sourceKey)),
  )].sort().join('\n');
  const trafficKeys = [...new Set(widgets.flatMap(widget => widget.kind === 'ros_ifaces'
    ? widgetSources(widget, resolveService(widget, services, defaultPVE)).map(sourceKey) : []))].sort().join('\n');
  const [feeds, setFeeds] = useState<Record<string, Feed>>({});
  useEffect(() => {
    if (!sources) return;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    const busyRouters = new Set<string>();
    function publish(key: string, value: Feed) {
      if (signal.aborted) return;
      // Keep the last good payload on error so cards show stale data with a
      // freshness note instead of blanking out.
      setFeeds(current => ({ ...current, [key]: value.error
        ? { ...current[key], ...value }
        : { ...current[key], ...value, error: undefined, updatedAt: Date.now() } }));
    }
    async function refresh() {
      if (pending) return;
      pending = true;
      // The cluster card and node widgets share in-flight reads for this poll only.
      const lists = new Map<string, Promise<Node[]>>();
      const dashboards = new Map<string, Promise<DashboardData>>();
      function read<T>(cache: Map<string, Promise<T>>, path: string) {
        if (!cache.has(path)) cache.set(path, api<T>(path, 'GET', undefined, signal));
        return cache.get(path)!;
      }
      await Promise.all(sources.split('\n').map(async key => {
        const [type, id, nodeName]: Source = JSON.parse(key);
        try {
          if (type === 'audit') {
            const audit = await api<Audit[]>('/api/audit' + (id ? '?service_id=' + encodeURIComponent(id) : ''), 'GET', undefined, signal);
            publish(key, { audit });
            return;
          }
          if (type === 'fnos') {
            const nas = await api<FNOSDashboard>(fnosPath(id) + '/dashboard', 'GET', undefined, signal);
            publish(key, { nas });
            return;
          }
          if (type === 'localdns') {
            const localdns = await api<LocalDNSDashboard>(localDNSPaths.dashboard(id), 'GET', undefined, signal);
            publish(key, { localdns });
            return;
          }
          if (type === 'linux') {
            const linux = await api<LinuxDashboard>(linuxPath(id) + '/dashboard', 'GET', undefined, signal);
            publish(key, { linux });
            return;
          }
          if (type === 'ros') {
            if (busyRouters.has(key)) return;
            busyRouters.add(key);
            try {
              const router = await api<ROSDashboard>(rosPath(id) + '/dashboard', 'GET', undefined, signal);
              publish(key, { router });
            } finally {
              busyRouters.delete(key);
            }
            return;
          }
          const path = servicePath(id) + '/pve/nodes';
          const nodes = await read(lists, path);
          const dashboardFor = (node: Node) => read(dashboards, path + '/' + encodeURIComponent(node.node));
          if (type === 'cluster') {
            const online = nodes.filter(node => node.status === 'online');
            if (!online.length) publish(key, { error: 'PVE 没有在线节点' });
            else {
              const snapshots = await Promise.all(online.map(dashboardFor));
              let cpu = 0;
              const memory = { used: 0, total: 0 };
              for (const { host } of snapshots) {
                cpu += host.cpu;
                memory.used += host.memory.used;
                memory.total += host.memory.total;
              }
              publish(key, { clusterHost: { cpu: cpu / snapshots.length, memory }, guests: snapshots.flatMap(snapshot => snapshot.guests) });
            }
            return;
          }
          const node = nodeName ? nodes.find(item => item.node === nodeName) : nodes[0];
          if (!node) {
            publish(key, { error: nodeName ? '找不到节点 ' + nodeName : 'PVE 没有可用节点' });
          } else if (node.status !== 'online') {
            publish(key, { node, error: node.node + ' 节点离线' });
          } else {
            const dashboard = await dashboardFor(node);
            publish(key, { node, dashboard });
          }
        } catch (e) {
          publish(key, { error: (type === 'audit' ? '日志读取失败' : type === 'fnos' ? '无法连接飞牛 NAS' : type === 'localdns' ? '无法连接 LocalDNS' : type === 'linux' ? '无法连接 Linux' : type === 'ros' ? '无法连接 RouterOS' : '无法连接 PVE') + ' · ' + message(e) });
        }
      }));
      pending = false;
    }
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    const trafficTimer = trafficKeys ? window.setInterval(() => {
      if (document.hidden) return;
      for (const key of trafficKeys.split('\n')) {
        if (busyRouters.has(key)) continue;
        const [, id]: Source = JSON.parse(key);
        busyRouters.add(key);
        void api<ROSTraffic>(rosPath(id) + '/traffic', 'GET', undefined, signal)
          .then(traffic => {
            if (!signal.aborted) setFeeds(current => {
              const feed = current[key];
              return feed?.router ? { ...current, [key]: { ...feed, router: withROSTraffic(feed.router, traffic) } } : current;
            });
          })
          .catch(() => { /* Keep the last sample until the next poll. */ })
          .finally(() => busyRouters.delete(key));
      }
    }, 2_000) : undefined;
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearInterval(trafficTimer);
    };
  }, [sources, trafficKeys, refreshVersion]);
  function readWidget(widget: OverviewWidget) {
    const service = resolveService(widget, services, defaultPVE);
    const sources = widgetSources(widget, service);
    const audit = sources.find(source => source[0] === 'audit');
    const node = sources.find(source => source[0] !== 'audit');
    const nodeFeed = node ? feeds[sourceKey(node)] : undefined;
    return { service, feed: audit ? { node: nodeFeed?.node, ...feeds[sourceKey(audit)] } : nodeFeed };
  }
  return { readWidget };
}

function size(bytes: number) {
  const [unit, label] = bytes >= 2 ** 40 ? [2 ** 40, 'TiB'] : [2 ** 30, 'GiB'];
  return (bytes / unit).toFixed(1).replace(/\.0$/, '') + ' ' + label;
}

function WidgetLoading({ text }: { text: string }) {
  return <div className="widget-loading" role="status">
    <span className="widget-status">{text}</span>
    <span className="skeleton-bar" aria-hidden="true" />
    <span className="skeleton-bar short" aria-hidden="true" />
    <span className="skeleton-bar" aria-hidden="true" />
  </div>;
}

function WidgetUsage({ label, usage, color }: { label: string; usage?: Usage; color?: string }) {
  return <div className="widget-metric">
    <div><span>{label}</span><strong>{usage?.total ? size(usage.used) + ' / ' + size(usage.total) : '—'}</strong></div>
    {usage?.total ? <Meter label={label} value={usage.used / usage.total} color={color} /> : null}
  </div>;
}

export function WidgetCard({ widget, mobile, service, feed, services, system, systemError, openPVE, openFNOS, openROS, openLinux, openLocalDNS, openAudit, tools, sortProps }: {
  widget: OverviewWidget; mobile: boolean; service?: Service; feed?: Feed; services: Service[]; system?: SystemInfo; systemError: string;
  openPVE: (id: string) => void; openFNOS: (id: string) => void; openROS: (id: string) => void; openLinux: (id: string) => void; openLocalDNS: (id: string) => void; openAudit: () => void; tools?: ReactNode; sortProps?: React.ComponentProps<'article'>;
}) {
  const { kind, title } = widget;
  const pve = isPVE(kind);
  const fnos = isFNOS(kind);
  const ros = isROS(kind);
  const linux = kind.startsWith('linux_');
  const localdns = kind === 'localdns_overview';
  const custom = kind === 'custom_links' || kind === 'custom_notes';
  const missing = !service && (pve || fnos || ros || linux || localdns || widget.service_id);
  const node = feed?.node;
  const dashboard = feed?.dashboard;
  const host = dashboard?.host;
  const pveConsole = kind === 'pve_node' || kind === 'pve_guests';
  let subline = fnos || ros || linux || localdns ? service?.name : undefined;
  let sublineDetail: string | undefined;
  let footerSummary: string | undefined;
  let content: ReactNode;
  if (missing) {
    content = <p className="widget-status">{widget.service_id ? '关联服务已删除或不可用' : fnos ? '请选择飞牛 NAS 服务' : ros ? '请选择 RouterOS 服务' : localdns ? '请选择 LocalDNS 服务' : linux ? '请选择 Linux 服务' : '请选择 PVE 服务'}</p>;
  } else if (kind === 'custom_links') {
    content = <ul className="widget-rows">{(widget.links ?? []).map(({ label, url }, i) => {
      const href = webURL(url);
      return <li key={i}>{href
        ? <a href={href} target="_blank" rel="noreferrer"><strong>{label}</strong><span className="mono">{url} ↗</span></a>
        : <span>{label} · 入口地址无效</span>}</li>;
    })}{!widget.links?.length && <li className="widget-status">暂无快捷入口</li>}</ul>;
  } else if (kind === 'custom_notes') {
    content = <ul className="widget-rows widget-notes">{(widget.notes ?? []).map(({ label, text }, i) =>
      <li key={i}><strong>{label}</strong><span>{text}</span></li>)}
      {!widget.notes?.length && <li className="widget-status">暂无备忘</li>}</ul>;
  } else if (kind === 'host_summary') {
    const online = services.filter(item => item.probe_type !== 'none' && item.probe?.status === 'online');
    const latency = online.length ? Math.round(online.reduce((sum, item) => sum + item.probe!.latency_ms, 0) / online.length) + ' ms' : '—';
    subline = system && [system.hostname, system.ip].filter(Boolean).join(' · ');
    content = system ? <>
      <div className="widget-metrics">
        <div className="widget-metric"><div><span>系统负载</span><strong>{formatLoadavg(system.loadavg)}</strong></div></div>
        <WidgetUsage usage={system.disk} label="数据存储" />
        <div className="widget-metric"><div><span>平均探测延迟</span><strong>{latency}</strong></div></div>
      </div>
      <p className="widget-status"><Freshness at={system.collected_at} error={systemError || undefined} /></p>
    </> : <>{systemError ? <p className="widget-status">本机信息读取失败 · {systemError}</p> : <WidgetLoading text="正在读取本机信息…" />}</>;
  } else if (feed?.error && !feed.dashboard && !feed.nas && !feed.router && !feed.linux && !feed.localdns && !feed.audit) {
    content = <p className="widget-status" role="status">{feed.error}</p>;
  } else if (isAudit(kind)) {
    const nodeName = widget.node || node?.node;
    const entries = feed?.audit?.filter(entry => !nodeName || !entry.target?.includes('/') ||
      /^(qemu|lxc)\//.test(entry.target) || entry.target.startsWith(nodeName + '/')).slice(0, 3);
    content = <>
      {entries?.length ? <ul className="widget-rows widget-audit">{entries.map(entry => <li key={entry.id}>
        <time dateTime={entry.time}>{formatTime(entry.time)}</time> · {entry.service_name} · {auditActionLabel(entry)} · {entry.result}
      </li>)}</ul> : entries ? <p className="widget-status">暂无操作记录</p> : <WidgetLoading text="正在读取日志…" />}
    </>;
  } else if (localdns) {
    const data = feed?.localdns;
    if (!data) content = <WidgetLoading text="正在读取 LocalDNS…" />;
    else {
      const o = data.overview;
      sublineDetail = data.status?.version;
      footerSummary = o.capturing == null ? '捕获状态未知' : o.capturing ? '日志捕获中' : '捕获已停止';
      content = <div className="widget-metrics">
        <div className="widget-metric"><div><span>总查询 / 活跃客户端</span><strong>{o.total_queries?.toLocaleString('zh-CN') ?? '—'} / {o.client_count ?? '—'}</strong></div></div>
        <div className="widget-metric"><div><span>平均延迟</span><strong>{o.average_duration_ms == null ? '—' : o.average_duration_ms.toFixed(2) + ' ms'}</strong></div></div>
        <div className="widget-metric"><div><span>缓存条目 / 内存</span><strong>{o.cache_entries?.toLocaleString('zh-CN') ?? '—'} / {o.cache_bytes == null ? '—' : formatBytes(o.cache_bytes)}</strong></div>
          {o.cache_bytes != null && !!o.budget_bytes && <Meter label="缓存内存" value={o.cache_bytes / o.budget_bytes} />}</div>
        <div className="widget-metric"><div><span>上游健康 / 异常</span><strong className={o.unhealthy_upstreams ? 'dns-warn' : ''}>{o.healthy_upstreams ?? '—'} / {o.unhealthy_upstreams ?? '—'}</strong></div></div>
        {!!data.warnings.length && <p className="widget-status dns-warn">部分数据不可用</p>}
      </div>;
    }
  } else if (linux) {
    const data = feed?.linux;
    if (!data) {
      content = service?.has_credential ? <WidgetLoading text="正在读取 Linux…" /> : <p className="widget-status">Linux 尚未配置凭证</p>;
    } else {
      const { os, memory, cpu_percent, uptime: seconds } = data.host;
      sublineDetail = os;
      footerSummary = '运行 ' + uptime(seconds);
      content = <div className="widget-metrics">
        <div className="widget-metric"><div><span>CPU</span><strong>{cpu_percent == null ? '采样中' : percent(cpu_percent / 100)}</strong></div>
          {cpu_percent != null && <Meter value={cpu_percent / 100} label="CPU" />}</div>
        <WidgetUsage usage={memory} label="内存" />
        <WidgetUsage usage={data.disks.find(d => d.mount === '/')} label="根分区" />
      </div>;
    }
  } else if (ros) {
    const router = feed?.router;
    if (!router) {
      content = service?.has_credential ? <WidgetLoading text="正在读取 RouterOS…" /> : <p className="widget-status">RouterOS 尚未配置凭证</p>;
    } else if (kind === 'ros_host') {
      const { resource } = router.system;
      const memory = rosUsage(resource, 'total-memory', 'free-memory');
      sublineDetail = [router.system.model, resource.version].filter(Boolean).join(' · ');
      content = <div className="widget-metrics">
        <div className="widget-metric"><div><span>CPU</span><strong>{resource['cpu-load'] ? resource['cpu-load'] + '%' : '—'}</strong></div></div>
        <div className="widget-metric"><div><span>内存</span><strong>{memory ? formatBytes(memory.used) + ' / ' + formatBytes(memory.total) : '—'}</strong></div>
          {memory && <Meter label="RouterOS 内存" value={memory.used / memory.total} color="amber" />}</div>
        {rosTemperature(router.system) && <div className="widget-metric"><div><span>温度</span><strong>{rosTemperature(router.system)}</strong></div></div>}
      </div>;
    } else if (kind === 'ros_ifaces') {
      const warning = router.warnings.find(item => item === '无法读取 /interface');
      const interfaces = router.interfaces.filter(row => row.running === 'true')
        .sort((a, b) => Number(b.locked === 'true') - Number(a.locked === 'true') ||
          (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true }));
      footerSummary = warning ? undefined : '运行中 ' + interfaces.length + ' 个接口';
      content = interfaces.length ? <ul className="widget-running" aria-label="运行中接口" tabIndex={0}>
        {interfaces.map(row => <li key={row['.id'] ?? row.name}>
          <span className="dot" aria-hidden="true" />
          <div className="widget-running-detail">
            <strong title={row.name}>{row.name}</strong>
            {row.locked === 'true' && <span className="lock-tag">核心锁定</span>}
            {row.type && <span className="kind-tag widget-running-project" title={row.type}>{row.type}</span>}
          </div>
          <span className="widget-running-metric" title={'累计 RX ' + rosBytes(row['rx-byte']) + ' · TX ' + rosBytes(row['tx-byte'])}>
            ↓ {rosRate(row['rx-bits-per-second'])} · ↑ {rosRate(row['tx-bits-per-second'])}
          </span>
        </li>)}
      </ul> : <p className="widget-status">{warning || '暂无运行中接口'}</p>;
    } else {
      const warning = router.warnings.find(item => item === '无法读取 /ip/dhcp-server/lease');
      const leases = [...router.leases].sort((a, b) => Number(b.status === 'bound') - Number(a.status === 'bound'));
      const dynamic = leases.filter(row => row.dynamic === 'true').length;
      footerSummary = warning ? undefined : '在线 ' + rosOnlineLeases(leases) + ' / 共 ' + leases.length + ' 台';
      sublineDetail = warning ? undefined : '静态 ' + (leases.length - dynamic) + ' · 动态 ' + dynamic;
      content = leases.length ? <ul className="widget-running" aria-label="DHCP 租约" tabIndex={0}>
        {leases.map(row => {
          const label = row['host-name'] || row.comment || row['mac-address'] || row.address;
          return <li key={row['.id'] ?? row['mac-address'] ?? row.address}>
            <span className={'dot' + (row.status === 'bound' ? '' : ' stopped')} aria-hidden="true" />
            <div className="widget-running-detail">
              <strong title={label}>{label}</strong>
              <span className="kind-tag">{row.dynamic === 'true' ? '动态' : '静态'}</span>
            </div>
            <span className="widget-running-metric" title={'MAC ' + (row['mac-address'] || '—') + ' · 到期 ' + (row['expires-after'] || '—')}>
              {row.address}
            </span>
          </li>;
        })}
      </ul> : <p className="widget-status">{warning || '暂无 DHCP 租约'}</p>;
    }
  } else if (fnos) {
    const nas = feed?.nas;
    if (!nas) {
      content = service?.has_credential ? <WidgetLoading text="正在读取飞牛 NAS…" /> : <p className="widget-status">飞牛 NAS 尚未配置凭证</p>;
    } else if (kind === 'fnos_host') {
      const { cpu_usage, cpu_temp, cpu_cores, loadavg, memory, uptime_seconds } = nas.host;
      sublineDetail = uptime_seconds == null ? undefined : '运行 ' + uptime(uptime_seconds);
      content = <>
        <div className="widget-metrics">
          <div className="widget-metric"><div><span>CPU{cpu_cores ? ' · ' + cpu_cores + ' 核' : ''}</span>
            <strong>{cpu_usage == null ? '—' : percent(cpu_usage)}{cpu_temp == null ? '' : ' · ' + cpu_temp + ' °C'}</strong></div>
            {cpu_usage != null && <Meter label="CPU 使用率" value={cpu_usage} color="green" />}
          </div>
          <WidgetUsage label="内存" usage={memory} color="amber" />
          <div className="widget-metric"><div><span>负载</span><strong>{formatLoadavg(loadavg)}</strong></div></div>
        </div>
        {(nas.warnings?.cpu || nas.warnings?.memory) && <p className="widget-status">{nas.warnings.cpu || nas.warnings.memory}</p>}
      </>;
    } else if (kind === 'fnos_storage') {
      const totals = poolUsage(nas);
      const failed = nas.disks.filter(disk => disk.smart === 'failed').length;
      sublineDetail = nas.warnings?.storage ? '—' : nas.pools.length + ' 个存储池';
      content = <>
        <div className="widget-metrics">
          <WidgetUsage label="存储池使用量" usage={totals} />
          <div className="widget-metric"><div><span>磁盘</span><strong>{nas.warnings?.disks ? '不可用' : nas.disks.length + ' 块'}</strong></div></div>
          <div className="widget-metric"><div><span>SMART 异常</span><strong>{nas.warnings?.disks || nas.warnings?.smart ? '—' : failed + ' 块'}</strong></div></div>
        </div>
        {(nas.warnings?.storage || nas.warnings?.disks || nas.warnings?.smart) && <p className="widget-status">
          {nas.warnings.storage || nas.warnings.disks || nas.warnings.smart}</p>}
      </>;
    } else {
      const running = nas.containers.filter(c => c.state === 'running')
        .sort((a, b) => Number(b.locked) - Number(a.locked) || a.name.localeCompare(b.name));
      if (!nas.warnings?.docker) {
        sublineDetail = nas.containers.filter(c => c.locked).length + ' 个核心锁定';
        if (running.length) footerSummary = '当前运行 ' + running.length + ' 项';
      }
      content = nas.warnings?.docker ? <p className="widget-status">{nas.warnings.docker}</p> : <>
        {running.length ? <ul className="widget-running" aria-label="运行中容器" tabIndex={0}>
          {running.map(c => <li key={c.id}>
            <span className="dot" aria-hidden="true" />
            <div className="widget-running-detail">
              <strong title={c.name}>{c.name}</strong>
              {c.locked && <span className="lock-tag">核心锁定</span>}
              {c.project && <span className="kind-tag widget-running-project" title={c.project}>{c.project}</span>}
            </div>
            <span className="widget-running-metric" title={c.status || '运行中'}>{c.status || '运行中'}</span>
          </li>)}
        </ul> : <p className="widget-status">当前暂无运行中容器</p>}
      </>;
    }
  } else if (!service?.has_credential) {
    content = <p className="widget-status">PVE 服务尚未配置凭证</p>;
  } else if (!host || !dashboard) {
    content = <WidgetLoading text="正在读取 PVE 节点…" />;
  } else if (kind === 'pve_node') {
    subline = '运行 ' + uptime(host.uptime);
    content = <div className="widget-metrics">
      <div className="widget-metric"><div><span>节点 CPU</span><strong>{percent(host.cpu)}{host.loadavg?.length ? ' · 负载 ' + formatLoadavg(host.loadavg.slice(0, 1)) : ''}</strong></div>
        <Meter label="节点 CPU" value={host.cpu} color="green" /></div>
      <WidgetUsage label="节点内存" usage={host.memory} color="amber" />
      <WidgetUsage label="根存储 rootfs" usage={host.rootfs} />
    </div>;
  } else {
    const running = dashboard.guests.filter(guest => guest.status === 'running').sort((a, b) => a.vmid - b.vmid);
    const vms = dashboard.guests.filter(guest => guest.kind === 'qemu').length;
    subline = 'VM ' + vms + ' · LXC ' + (dashboard.guests.length - vms);
    sublineDetail = '运行中';
    if (running.length) footerSummary = '当前运行 ' + running.length + ' 项';
    content = <>
      {running.length ? <ul className="widget-running" aria-label="运行中实例" tabIndex={0}>
        {running.map(g => <li key={g.kind + '/' + g.vmid}>
          <span className="dot" aria-hidden="true" />
          <div className="widget-running-detail">
            <span className="kind-tag">{g.kind === 'qemu' ? 'VM' : 'LXC'} {g.vmid}</span>
            <strong title={g.name}>{g.name}</strong>
            {g.locked && <span className="lock-tag">锁定</span>}
          </div>
          <span className="widget-running-metric" title="CPU 使用率 · 内存用量">
            {Math.round(g.cpu * 100)}% · {formatBytes(g.mem)}
          </span>
        </li>)}
      </ul> : <p className="widget-status">当前暂无运行中实例</p>}
    </>;
  }

  return <article className="overview-widget" data-widget-id={widget.id} data-kind={kind} data-span={widget.span} {...sortProps}>
    {mobile && tools}
    <header className="widget-head">
      <h3>{title}{node && '（' + node.node + '）'}</h3>
      {(!mobile ? tools : undefined) ?? (!tools && (custom ? <span className="widget-custom">自定义</span> : node && <span className={'badge ' + (node.status === 'online' ? '' : 'offline')}>{node.status === 'online' ? '在线' : '离线'}</span>))}
    </header>
    {subline && <p className="widget-status widget-subline">
      <span title={subline}>{subline}</span>{sublineDetail && <span>{sublineDetail}</span>}
    </p>}
    {content}
    {((fnos || ros || linux || localdns) && service || pveConsole && service || isAudit(kind)) && <footer className="widget-footer">
      {footerSummary && <span className="widget-status">{footerSummary}</span>}
      <Freshness at={feed?.nas?.collected_at ?? feed?.updatedAt} error={feed?.error} />
      {localdns && service ? <button className="op-btn link-tone" onClick={() => openLocalDNS(service.id)}>LocalDNS 控制 →</button>
        : linux && service && !isAudit(kind) ? <button className="op-btn link-tone" onClick={() => openLinux(service.id)}>Linux 控制 →</button> : ros && service ? <button className="op-btn link-tone" onClick={() => openROS(service.id)}>RouterOS 控制 →</button> : fnos && service ? <button className="op-btn link-tone" onClick={() => openFNOS(service.id)}>NAS 控制 →</button> : pveConsole && service
        ? <button className="op-btn link-tone" onClick={() => openPVE(service.id)}>进入控制台 →</button>
        : <button className="op-btn link-tone" aria-haspopup="dialog" onClick={openAudit}>查看全部 →</button>}
    </footer>}
  </article>;
}

export function WidgetPicker({ widgets, services, defaultPVE, saving, error, close, pick, addService, remove }: {
  widgets: OverviewWidget[]; services: Service[]; defaultPVE?: Service; close: () => void;
  saving: boolean; error: string;
  pick: (widget: OverviewWidget, adding: boolean) => void;
  addService: (widget: OverviewWidget) => void; remove: (widget: OverviewWidget) => void;
}) {
  const [category, setCategory] = useState('all');
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const visible = category === 'all' ? widgetCategories : widgetCategories.filter(group => group.id === category);

  return <Modal title="添加首页模块" className="widget-modal widget-picker-modal" close={close}>
    <div className="modal-body widget-picker" data-filtered={category !== 'all'}>
      <div className="widget-category-filters" role="group" aria-label="模块分类">
        <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>全部</button>
        {widgetCategories.map(group => <button key={group.id} type="button" aria-label={group.label}
          aria-pressed={category === group.id} onClick={() => setCategory(group.id)}>
          {group.label} <span>· {group.id === 'services' ? services.length : group.kinds.length}</span>
        </button>)}
      </div>
      {error && <p className="status-note error" role="alert">{error}</p>}
      {visible.map(group => {
        if (group.id === 'services') return <section key={group.id} aria-labelledby="widget-group-services">
          <h3 id="widget-group-services">{group.heading}</h3>
          {services.length ? <div className="widget-options service-options">
            {services.map(service => {
              const card = widgets.find(widget => widget.kind === 'service_card' && widget.service_id === service.id);
              return card ? <div className="service-option-added" key={service.id}>
                <strong>{service.name}</strong><span className="widget-option-add">✓ 已在首页</span>
                <span className="widget-option-detail">{service.url}</span>
                <div className="service-option-actions">
                  <button className="op-btn" type="button" aria-label={'编辑：' + service.name} disabled={saving}
                    onClick={() => pick(card, false)}>编辑</button>
                  <button className="op-btn" type="button" aria-label={'移出首页：' + service.name} disabled={saving}
                    onClick={() => remove(card)}>移出</button>
                </div>
              </div> : <button key={service.id} type="button" aria-label={'添加 ' + service.name} disabled={saving}
                onClick={() => addService(makeWidget('service_card', service))}>
                <strong>{service.name}</strong><span className="widget-option-add">＋ 添加</span>
                <span className="widget-option-detail">{service.url}</span>
              </button>;
            })}
          </div> : <p className="widget-status">暂无服务，可通过「＋ 增加服务」添加。</p>}
        </section>;
        const eligible = group.adapterType ? services.filter(service => service.adapter_type === group.adapterType) : [];
        const bound = eligible.find(service => service.id === bindings[group.id]) ??
          eligible.find(service => group.adapterType === 'pve' && service.id === defaultPVE?.id) ?? eligible[0];
        return <section key={group.id} aria-labelledby={'widget-group-' + group.id}
          className={group.adapterType ? 'widget-group-card' : undefined}>
          <header className="widget-group-heading">
            <h3 id={'widget-group-' + group.id}>{group.adapterType && <span className="dot" aria-hidden="true" />}{group.heading}</h3>
            {bound && <label className="widget-binding">绑定服务
              <select value={bound.id} onChange={e => {
                const id = e.target.value;
                setBindings(previous => ({ ...previous, [group.id]: id }));
              }}>
                {eligible.map(service => <option value={service.id} key={service.id}>{service.name}</option>)}
              </select>
            </label>}
          </header>
          {group.adapterType && !bound && <p className="widget-status">{group.emptyBinding}</p>}
          <div className="widget-options">
            {group.kinds.map(kind => {
              const custom = kind === 'custom_links' || kind === 'custom_notes';
              const label = (custom ? '＋ ' : '') + widgetNames[kind];
              return <button key={kind} type="button" className={custom ? 'custom-option' : undefined}
                aria-label={label} disabled={saving || !!group.adapterType && group.adapterType !== 'pve' && !bound} onClick={() => pick(makeWidget(kind, bound), true)}>
                <strong>{label}</strong><span className="widget-option-add" aria-hidden="true">＋ 添加</span>
                <span className="widget-option-detail">{widgetDetails[kind]}</span>
              </button>;
            })}
          </div>
        </section>;
      })}
    </div>
  </Modal>;
}

export function WidgetEditor({ mobile, initial, adding, widgets, services, defaultPVE, saving, error, close, save, editService }: {
  mobile: boolean; initial: OverviewWidget; adding: boolean; widgets: OverviewWidget[]; services: Service[]; defaultPVE?: Service; saving: boolean; error: string;
  close: () => void; save: (widget: OverviewWidget) => void; editService: (service: Service) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const pve = isPVE(draft.kind);
  const adapter = adapterFor(draft.kind);
  const fnos = adapter === 'fnos';
  const ros = adapter === 'ros';
  const linux = adapter === 'linux';
  const localdns = adapter === 'localdns';
  const card = draft.kind === 'service_card';
  const target = resolveService(draft, services, defaultPVE);
  const nodesPath = pve && target?.has_credential ? servicePath(target.id) + '/pve/nodes' : '';
  const [nodesResult, setNodesResult] = useState<{ path: string; nodes?: Node[]; error?: string }>();
  const available = nodesResult?.path === nodesPath ? nodesResult : undefined;
  useEffect(() => {
    if (!nodesPath) return;
    const request = new AbortController();
    void api<Node[]>(nodesPath, 'GET', undefined, request.signal).then(nodes => {
      if (!request.signal.aborted) setNodesResult({ path: nodesPath, nodes });
    }, e => {
      if (!request.signal.aborted) setNodesResult({ path: nodesPath, error: message(e) });
    });
    return () => request.abort();
  }, [nodesPath]);

  const link = draft.kind === 'custom_links';
  const custom = link || draft.kind === 'custom_notes';
  const rows = link ? (draft.links ?? []).map(item => ({ label: item.label, value: item.url }))
    : (draft.notes ?? []).map(item => ({ label: item.label, value: item.text }));
  function updateRows(next: { label: string; value: string }[]) {
    setDraft(current => link
      ? { ...current, links: next.map(item => ({ label: item.label, url: item.value })) }
      : { ...current, notes: next.map(item => ({ label: item.label, text: item.value })) });
  }
  function editRow(index: number, field: 'label' | 'value', value: string) {
    updateRows(rows.map((row, i) => i === index ? { ...row, [field]: value } : row));
  }
  return <Modal title={adding ? '配置首页模块' : '编辑首页模块'} subtitle={widgetNames[draft.kind]} className="widget-modal" close={close}>
    <form className="widget-editor" onSubmit={e => { e.preventDefault(); if (!saving) save(draft); }}>
      <div className="modal-body">
        <div className="widget-editor-grid">
          <label>模块标题<input required maxLength={card ? 240 : 80} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          {!mobile && <label>桌面宽度<select value={draft.span} onChange={e => setDraft({ ...draft, span: e.target.value as OverviewWidget['span'] })}>
            <option value="1">1列</option><option value="full">通栏</option>
          </select></label>}
          {(card || adapter || draft.kind === 'recent_audit') && <label>关联服务<select required={card || fnos || ros || linux || localdns} value={draft.service_id ?? ''}
            onChange={e => setDraft({ ...draft, service_id: e.target.value || undefined, node: undefined })}>
            <option value="">{card ? '请选择服务' : fnos ? '请选择飞牛 NAS 服务' : ros ? '请选择 RouterOS 服务' : localdns ? '请选择 LocalDNS 服务' : linux ? '请选择 Linux 服务' : pve ? '自动选择 PVE 服务' : '全部服务'}</option>
            {draft.service_id && !target && <option value={draft.service_id}>原服务已删除或不可用</option>}
            {services.filter(service => !adapter || service.adapter_type === adapter).map(service =>
              <option key={service.id} value={service.id} disabled={card && widgets.some(widget =>
                widget.kind === 'service_card' && widget.id !== draft.id && widget.service_id === service.id)}>{service.name}</option>)}
          </select></label>}
          {pve && <label>PVE 节点<select value={draft.node ?? ''} onChange={e => setDraft({ ...draft, node: e.target.value || undefined })}>
            <option value="">自动选择首个节点</option>
            {draft.node && !available?.nodes?.some(node => node.node === draft.node) && <option value={draft.node}>{draft.node}</option>}
            {available?.nodes?.map(node => <option key={node.node} value={node.node}>{node.node}{node.status === 'online' ? '' : ' · 离线'}</option>)}
          </select></label>}
        </div>
        {card && target && <button type="button" className="btn mt-3" aria-haspopup="dialog" disabled={saving}
          onClick={() => editService(target)}>编辑服务配置</button>}
        {available?.error && <p className="widget-status">PVE 节点读取失败 · {available.error}</p>}
        {custom && <div className="widget-editor-rows">{rows.map((row, index) =>
          <div className="widget-editor-row" key={index}>
            <label>{link ? '名称' : '标签'}<input required maxLength={80} value={row.label} onChange={e => editRow(index, 'label', e.target.value)} /></label>
            <label>{link ? '地址' : '内容'}{link
              ? <input required type="url" placeholder="https://" value={row.value} onChange={e => editRow(index, 'value', e.target.value)} />
              : <textarea required maxLength={2000} value={row.value} onChange={e => editRow(index, 'value', e.target.value)} />}</label>
            <button type="button" className="close-btn" aria-label={'移除第 ' + (index + 1) + ' 行'}
              onClick={() => updateRows(rows.filter((_, i) => i !== index))}>×</button>
          </div>)}
          <button type="button" className="btn" onClick={() => updateRows([...rows, { label: '', value: '' }])}>
            {link ? '＋ 添加链接' : '＋ 添加备忘'}
          </button>
        </div>}
        {error && <p className="status-note error" role="alert">{error}</p>}
      </div>
      <div className="modal-foot justify-end">
        <button type="button" className="btn" onClick={close} disabled={saving}>取消</button>
        <button className="btn primary" disabled={saving || (card || fnos || ros || linux || localdns) && !target}>{saving ? '正在保存…' : '保存模块'}</button>
      </div>
    </form>
  </Modal>;
}
