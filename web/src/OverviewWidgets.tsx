import { useEffect, useState, type ReactNode } from 'react';
import { api, formatTime, message, servicePath, type Audit, type DashboardData, type Node, type OverviewWidget,
  type Service, type SystemInfo, type Usage, type WidgetKind } from './api';
import { auditActionNames, Meter, percent, uptime } from './PVE';
import { Modal } from './ServiceForm';

export const widgetNames: Record<WidgetKind, string> = {
  pve_node: 'PVE 节点资源', pve_guests: 'PVE 实例速览', pve_audit: 'PVE 操作动态',
  host_summary: '主机网络概况', recent_audit: '最近日志动态',
  custom_links: '自定义快捷入口', custom_notes: '自定义备忘 / 拓扑',
};
const widgetDetails: Record<WidgetKind, string> = {
  pve_node: '节点 CPU、内存和根存储', pve_guests: 'VM 和 LXC 运行状态', pve_audit: '关联 PVE 服务的操作记录',
  host_summary: '宿主负载、存储与平均探测延迟', recent_audit: '全站或指定服务的日志',
  custom_links: '添加常用内网或外网入口', custom_notes: '记录网络拓扑与运维事项',
};
const pveKinds: WidgetKind[] = ['pve_node', 'pve_guests', 'pve_audit'];
const customKinds: WidgetKind[] = ['custom_links', 'custom_notes'];

const widgetCategories: {
  id: string; label: string; heading: string; kinds: WidgetKind[];
  adapterType?: Service['adapter_type']; emptyBinding?: string;
}[] = [
  {
    id: 'pve', label: 'PVE 模块', heading: 'PVE 模块（独立服务分组）', kinds: pveKinds, adapterType: 'pve',
    emptyBinding: '暂无 PVE 服务 · 添加 PVE 后可绑定实时节点与实例',
  },
  {
    id: 'general', label: '通用与主机', heading: '通用与主机模块', kinds: ['host_summary', 'recent_audit'],
  },
  {
    id: 'custom', label: '自由定制', heading: '自由定制卡片', kinds: customKinds,
  },
];
const isPVE = (kind: WidgetKind) => kind.startsWith('pve_');
const isAudit = (kind: WidgetKind) => kind === 'pve_audit' || kind === 'recent_audit';

function makeWidget(kind: WidgetKind, service?: Service, id = 'widget-' + crypto.getRandomValues(new Uint32Array(4)).join('-')): OverviewWidget {
  return { id, kind, title: widgetNames[kind], span: kind === 'custom_notes' ? 'full' : '1',
    ...(service ? { service_id: service.id } : {}) };
}

export function defaultWidgets(service?: Service) {
  return service ? pveKinds.map(kind => makeWidget(kind, service, 'auto-' + kind)) : [];
}

function resolveService(widget: OverviewWidget, services: Service[], defaultPVE?: Service) {
  return widget.service_id
    ? services.find(service => service.id === widget.service_id && (!isPVE(widget.kind) || service.adapter_type === 'pve'))
    : isPVE(widget.kind) ? defaultPVE : undefined;
}

type Feed = { node?: Node; dashboard?: DashboardData; audit?: Audit[]; error?: string };
type Source = [type: 'node' | 'audit', id: string, node?: string];
const sourceKey = (source: Source) => JSON.stringify(source);

function widgetSources(widget: OverviewWidget, service?: Service): Source[] {
  const sources: Source[] = [];
  if (isPVE(widget.kind) && service?.has_credential) sources.push(['node', service.id, widget.node || '']);
  if (isAudit(widget.kind) && (service || (!isPVE(widget.kind) && !widget.service_id))) sources.push(['audit', service?.id ?? '']);
  return sources;
}

export function useWidgetFeeds(widgets: OverviewWidget[], services: Service[], defaultPVE?: Service) {
  const sources = [...new Set(widgets.flatMap(widget => widgetSources(widget, resolveService(widget, services, defaultPVE)).map(sourceKey)))].sort().join('\n');
  const [feeds, setFeeds] = useState<Record<string, Feed>>({});
  useEffect(() => {
    if (!sources) return;
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    function publish(key: string, value: Feed) {
      if (!signal.aborted) setFeeds(current => ({ ...current, [key]: value }));
    }
    async function refresh() {
      if (pending) return;
      pending = true;
      await Promise.all(sources.split('\n').map(async key => {
        const [type, id, nodeName]: Source = JSON.parse(key);
        try {
          if (type === 'audit') {
            const audit = await api<Audit[]>('/api/audit' + (id ? '?service_id=' + encodeURIComponent(id) : ''), 'GET', undefined, signal);
            publish(key, { audit });
            return;
          }
          const path = servicePath(id) + '/pve/nodes';
          const nodes = await api<Node[]>(path, 'GET', undefined, signal);
          const node = nodeName ? nodes.find(item => item.node === nodeName) : nodes[0];
          if (!node) {
            publish(key, { error: nodeName ? '找不到节点 ' + nodeName : 'PVE 没有可用节点' });
          } else if (node.status !== 'online') {
            publish(key, { node, error: node.node + ' 节点离线' });
          } else {
            const dashboard = await api<DashboardData>(path + '/' + encodeURIComponent(node.node), 'GET', undefined, signal);
            publish(key, { node, dashboard });
          }
        } catch (e) {
          publish(key, { error: (type === 'audit' ? '日志读取失败' : '无法连接 PVE') + ' · ' + message(e) });
        }
      }));
      pending = false;
    }
    void refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [sources]);
  return (widget: OverviewWidget) => {
    const service = resolveService(widget, services, defaultPVE);
    const sources = widgetSources(widget, service);
    const audit = sources.find(source => source[0] === 'audit');
    const node = sources.find(source => source[0] === 'node');
    const nodeFeed = node ? feeds[sourceKey(node)] : undefined;
    return { service, feed: audit ? { node: nodeFeed?.node, ...feeds[sourceKey(audit)] } : nodeFeed };
  };
}

function size(bytes: number) {
  const [unit, label] = bytes >= 2 ** 40 ? [2 ** 40, 'TiB'] : [2 ** 30, 'GiB'];
  return (bytes / unit).toFixed(1).replace(/\.0$/, '') + ' ' + label;
}

function WidgetUsage({ label, usage, color }: { label: string; usage?: Usage; color?: string }) {
  return <div className="widget-metric">
    <div><span>{label}</span><strong>{usage?.total ? size(usage.used) + ' / ' + size(usage.total) : '—'}</strong></div>
    {usage?.total ? <Meter label={label} value={usage.used / usage.total} color={color} /> : null}
  </div>;
}

function safeWidgetURL(raw: string) {
  try {
    const url = new URL(raw);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.href;
  } catch { /* ignore invalid URLs in legacy data */ }
}

export function WidgetCard({ widget, service, feed, services, system, systemError, openPVE, openAudit, tools, sortProps }: {
  widget: OverviewWidget; service?: Service; feed?: Feed; services: Service[]; system?: SystemInfo; systemError: string;
  openPVE: (id: string) => void; openAudit: () => void; tools?: ReactNode; sortProps?: React.ComponentProps<'article'>;
}) {
  const { kind, title } = widget;
  const pve = isPVE(kind);
  const custom = customKinds.includes(kind);
  const missing = !service && (pve || widget.service_id);
  const node = feed?.node;
  const dashboard = feed?.dashboard;
  const host = dashboard?.host;
  let content: ReactNode;
  if (missing) {
    content = <p className="widget-status">{widget.service_id ? '关联服务已删除或不可用' : '请选择 PVE 服务'}</p>;
  } else if (kind === 'custom_links') {
    content = <ul className="widget-rows">{(widget.links ?? []).map(({ label, url }, i) => {
      const href = safeWidgetURL(url);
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
    content = system ? <>
      <p className="widget-status">{[system.hostname, system.ip].filter(Boolean).join(' · ')}</p>
      <div className="widget-metric"><div><span>系统负载</span><strong>{system.loadavg?.join(' / ') || '—'}</strong></div></div>
      <WidgetUsage usage={system.disk} label="数据存储" />
      <div className="widget-metric"><div><span>平均探测延迟</span><strong>{latency}</strong></div></div>
      {systemError && <p className="widget-status">本机信息刷新失败 · {systemError}</p>}
    </> : <p className="widget-status">{systemError ? '本机信息读取失败 · ' + systemError : '正在读取本机信息…'}</p>;
  } else if (feed?.error) {
    content = <p className="widget-status" role="status">{feed.error}</p>;
  } else if (isAudit(kind)) {
    const nodeName = widget.node || node?.node;
    const entries = feed?.audit?.filter(entry => !nodeName || !entry.target?.includes('/') ||
      /^(qemu|lxc)\//.test(entry.target) || entry.target.startsWith(nodeName + '/')).slice(0, 3);
    content = <>
      {entries?.length ? <ul className="widget-rows widget-audit">{entries.map(entry => <li key={entry.id}>
        <time dateTime={entry.time}>{formatTime(entry.time)}</time> · {entry.service_name} · {auditActionNames[entry.action] ?? entry.action} · {entry.result}
      </li>)}</ul> : <p className="widget-status">{entries ? '暂无操作记录' : '正在读取日志…'}</p>}
    </>;
  } else if (!service?.has_credential) {
    content = <p className="widget-status">PVE 服务尚未配置凭证</p>;
  } else if (!host || !dashboard) {
    content = <p className="widget-status">正在读取 PVE 节点…</p>;
  } else if (kind === 'pve_node') {
    content = <>
      <div className="widget-metric"><div><span>节点 CPU</span><strong>{percent(host.cpu)}{host.loadavg?.length ? ' · 负载 ' + host.loadavg[0] : ''}</strong></div>
        <Meter label="节点 CPU" value={host.cpu} color="green" /></div>
      <WidgetUsage label="节点内存" usage={host.memory} color="amber" />
      <WidgetUsage label="根存储 rootfs" usage={host.rootfs} />
      <p className="widget-status">节点运行时长 {uptime(host.uptime)}</p>
    </>;
  } else {
    const running = dashboard.guests.filter(guest => guest.status === 'running').length;
    const vms = dashboard.guests.filter(guest => guest.kind === 'qemu').length;
    content = <>
      <p className="service-kpi">{running} / {dashboard.guests.length} 实例运行</p>
      <p className="widget-status">VM {vms} · LXC {dashboard.guests.length - vms}</p>
    </>;
  }

  return <article className="overview-widget" data-widget-id={widget.id} data-kind={kind} data-span={widget.span} {...sortProps}>
    <header className="widget-head">
      <h3>{title}{node && '（' + node.node + '）'}</h3>
      {tools ?? (custom ? <span className="widget-custom">自定义</span> : node && <span className={'badge ' + (node.status === 'online' ? '' : 'offline')}>{node.status === 'online' ? '在线' : '离线'}</span>)}
    </header>
    {content}
    {(kind === 'pve_guests' && service || isAudit(kind)) && <footer className="widget-footer">
      {kind === 'pve_guests' && service
        ? <button className="op-btn link-tone" onClick={() => openPVE(service.id)}>进入控制台 →</button>
        : <button className="op-btn link-tone" aria-haspopup="dialog" onClick={openAudit}>查看全部 →</button>}
    </footer>}
  </article>;
}

export function WidgetPicker({ widgets, services, defaultPVE, close, pick }: {
  widgets: OverviewWidget[]; services: Service[]; defaultPVE?: Service; close: () => void;
  pick: (widget: OverviewWidget) => void;
}) {
  const [category, setCategory] = useState('all');
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const visible = category === 'all' ? widgetCategories : widgetCategories.filter(group => group.id === category);

  return <Modal title="添加自定义补位模块" className="widget-modal" close={close}>
    <div className="modal-body widget-picker" data-filtered={category !== 'all'}>
      <div className="widget-category-filters" role="group" aria-label="模块分类">
        <button type="button" aria-pressed={category === 'all'} onClick={() => setCategory('all')}>全部</button>
        {widgetCategories.map(group => <button key={group.id} type="button" aria-label={group.label} aria-description={group.kinds.length + " 个模块"}
          aria-pressed={category === group.id} onClick={() => setCategory(group.id)}>
          {group.label} <span>· {group.kinds.length}</span>
        </button>)}
        <span className="widget-extension-note">其他服务 · 后续扩展</span>
      </div>
      {visible.map(group => {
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
              const custom = customKinds.includes(kind);
              const label = (custom ? '＋ ' : '') + widgetNames[kind];
              return <button key={kind} type="button" className={custom ? 'custom-option' : undefined}
                aria-label={label} onClick={() => pick(makeWidget(kind, bound))}>
                <strong>{label}</strong><span className="widget-option-add" aria-hidden="true">＋ 添加</span>
                <span className="widget-option-detail">{widgetDetails[kind]}</span>
              </button>;
            })}
          </div>
        </section>;
      })}
      {!!widgets.length && <p className="widget-picker-summary">当前已启用补位（{widgets.length}） · {widgets.map(widget => widget.title).join(' · ')}</p>}
    </div>
  </Modal>;
}

export function WidgetEditor({ initial, adding, services, defaultPVE, saving, error, close, save }: {
  initial: OverviewWidget; adding: boolean; services: Service[]; defaultPVE?: Service; saving: boolean; error: string;
  close: () => void; save: (widget: OverviewWidget) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const pve = isPVE(draft.kind);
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
  return <Modal title={adding ? '配置补位模块' : '编辑补位模块'} subtitle={widgetNames[draft.kind]} className="widget-modal" close={close}>
    <form className="pin-form widget-editor" onSubmit={e => { e.preventDefault(); if (!saving) save(draft); }}>
      <div className="modal-body">
        <div className="widget-editor-grid">
          <label>模块标题<input required maxLength={80} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          <label>桌面宽度<select value={draft.span} onChange={e => setDraft({ ...draft, span: e.target.value as OverviewWidget['span'] })}>
            <option value="1">1列</option><option value="full">通栏</option>
          </select></label>
          {(pve || draft.kind === 'recent_audit') && <label>关联服务<select value={draft.service_id ?? ''}
            onChange={e => setDraft({ ...draft, service_id: e.target.value || undefined, node: undefined })}>
            <option value="">{pve ? '自动选择 PVE 服务' : '全部服务'}</option>
            {draft.service_id && !target && <option value={draft.service_id}>原服务已删除或不可用</option>}
            {services.filter(service => !pve || service.adapter_type === 'pve').map(service =>
              <option key={service.id} value={service.id}>{service.name}</option>)}
          </select></label>}
          {pve && <label>PVE 节点<select value={draft.node ?? ''} onChange={e => setDraft({ ...draft, node: e.target.value || undefined })}>
            <option value="">自动选择首个节点</option>
            {draft.node && !available?.nodes?.some(node => node.node === draft.node) && <option value={draft.node}>{draft.node}</option>}
            {available?.nodes?.map(node => <option key={node.node} value={node.node}>{node.node}{node.status === 'online' ? '' : ' · 离线'}</option>)}
          </select></label>}
        </div>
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
        <button className="btn primary" disabled={saving}>{saving ? '正在保存…' : '保存模块'}</button>
      </div>
    </form>
  </Modal>;
}
