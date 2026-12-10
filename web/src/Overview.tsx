import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { formatTime, serviceStatus, type OverviewWidget, type OverviewWidgets, type Service, type SystemInfo, type Usage } from './api';
import { Meter, useInstanceSummary } from './PVE';
import { Modal } from './ServiceForm';
import { useReorder } from './useReorder';
import { defaultWidgets, useWidgetFeeds, WidgetCard, WidgetEditor, WidgetPicker } from './OverviewWidgets';

const bytes = (value: number, unit: number) => (value / unit).toFixed(1).replace(/\.0$/, '');

function usageText(usage?: Usage) {
  if (!usage?.total) return '—';
  const [unit, label] = usage.total >= 2 ** 40 ? [2 ** 40, 'TiB'] : [2 ** 30, 'GiB'];
  return bytes(usage.used, unit) + ' / ' + bytes(usage.total, unit) + ' ' + label;
}

function Stat({ label, value, detail, ratio, color }: {
  label: string; value: string; detail: ReactNode; ratio?: number; color?: string;
}) {
  return <div className="stat">
    <p className="stat-k">{label}</p>
    <p className="stat-v">{value}</p>
    {ratio === undefined ? <div className="bar-bg" aria-hidden="true" /> : <Meter value={ratio} color={color} label={label} />}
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
      <Stat label="CPU 使用率" value={cpu === undefined ? '—' : Math.round(cpu * 100) + '%'} ratio={cpu} color="green"
        detail={<>{system ? system.cpu_cores + ' 核 · ' : ''}负载 {system?.loadavg?.map(n => n.toFixed(2)).join(' / ') || '—'}</>} />
      <Stat label="内存使用" value={usageText(memory)} ratio={memory?.total ? memory.used / memory.total : undefined} color="amber"
        detail={memory?.total ? '可用 ' + bytes(memory.total - memory.used, 2 ** 30) + ' GiB' : '可用 —'} />
      <Stat label="数据存储" value={usageText(disk)} ratio={disk?.total ? disk.used / disk.total : undefined} detail={disk?.path || '—'} />
      <Stat label="服务巡检" value={loaded ? online.length + ' / ' + enabled.length + ' 在线' : '—'}
        ratio={loaded ? (enabled.length ? online.length / enabled.length : 0) : undefined} color="green"
        detail={<>平均延迟 {delay === undefined ? '—' : delay + ' ms'}{pending > 0 && ' · ' + pending + ' 项待探活'}</>} />
    </div>
  </section>;
}

function ServiceCard({ service, edit, remove, openPVE, controls, sortProps }: {
  service: Service; edit: () => void; remove: () => void; openPVE: () => void;
  controls?: ReactNode; sortProps?: React.ComponentProps<'article'>;
}) {
  const state = serviceStatus(service);
  const pve = service.adapter_type === 'pve';
  const summary = useInstanceSummary(service);
  const probe = service.probe_type === 'none' ? undefined : service.probe;
  const highlight = summary ? summary.running + ' / ' + summary.total + ' 实例运行'
    : service.probe_type === 'none' ? '无探活' : !probe ? '待探活'
    : probe.http_status ? 'HTTP ' + probe.http_status : service.probe_type.toUpperCase();
  return <article className="service-card" id={'service-card-' + service.id} tabIndex={-1} {...sortProps}>
    <div className="service-card-top">
      <h3><span className={'service-dot ' + state.className} data-adapter={service.adapter_type} aria-hidden="true"><span className="dot" /></span>{service.name}</h3>
      <div className="service-card-status">
        <span className={'badge ' + state.className}>{service.probe_type === 'none' ? '待探活' : state.label}</span>
        {controls}
      </div>
    </div>
    <p className="service-kpi">{highlight}</p>
    <p className="page-sub mono">{service.url}</p>
    <p className="probe-meta">
      <span>{service.probe_type === 'none' ? '已禁用探活' : service.probe_type.toUpperCase() + ' 探活'}</span>
      {probe && <><span>{probe.latency_ms} ms</span><time dateTime={probe.checked_at}>{formatTime(probe.checked_at)}</time></>}
    </p>
    {service.description && <p className="description">{service.description}</p>}
    <footer className="service-card-footer">
      <div className="service-card-edits">
        <button className="op-btn" onClick={edit}>编辑</button><button className="op-btn" onClick={remove}>删除</button>
      </div>
      <div className="service-card-links">
        {pve ? <button className="op-btn link-tone" onClick={openPVE}>PVE 控制</button> : <>
          {!service.url.startsWith('tcp:') && <a className="op-btn link-tone" href={service.url} target="_blank" rel="noreferrer">打开内网</a>}
          {service.external_url && <a className="op-btn link-tone" href={service.external_url} target="_blank" rel="noreferrer">打开外网</a>}
        </>}
      </div>
    </footer>
  </article>;
}

const columnsKey = 'landeck-overview-columns';

export function HomeServices({ services, ids, layout, saving, showPicker, save, edit, remove, openPVE,
  widgetLayout, saveWidgets, savingWidgets, widgetError, system, systemError, openAudit }: {
  services: Service[]; ids: string[]; layout: boolean; saving: boolean;
  showPicker: () => void; save: (ids: string[]) => Promise<boolean>;
  edit: (service: Service) => void; remove: (service: Service) => void; openPVE: (id: string) => void;
  widgetLayout?: OverviewWidgets; saveWidgets: (value: OverviewWidgets) => Promise<boolean>;
  savingWidgets: boolean; widgetError: string; system?: SystemInfo; systemError: string; openAudit: () => void;
}) {
  const [columns, setColumns] = useState(() => {
    const stored = localStorage.getItem(columnsKey) ?? localStorage.getItem('homelable-overview-columns');
    return stored === '2' || stored === '3' ? stored : 'auto';
  });
  const [autoCapacity, setAutoCapacity] = useState(3);
  const [dialog, setDialog] = useState<'picker' | { widget: OverviewWidget; adding: boolean }>();
  const byID = new Map(services.map(service => [service.id, service]));
  const visible = ids.filter(id => byID.has(id));
  const pinnedPVE = visible.map(id => byID.get(id)!).find(service => service.adapter_type === 'pve');
  const defaultPVE = pinnedPVE ?? services.find(service => service.adapter_type === 'pve');
  const hint = useId();
  const capacity = columns === 'auto' ? autoCapacity : Number(columns);
  const configured = widgetLayout?.customized ? widgetLayout.widgets : defaultWidgets(pinnedPVE);
  const displayed = widgetLayout && (layout || (widgetLayout.trigger === 'always' ? widgetLayout.customized : visible.length < capacity)) ? configured : [];
  const readFeed = useWidgetFeeds(displayed, services, defaultPVE);

  function commit(widgets: OverviewWidget[], trigger = widgetLayout?.trigger ?? 'sparse') {
    return saveWidgets({ trigger, customized: true, widgets });
  }
  const sort = useReorder<HTMLElement>(visible, layout && !saving, next => void save(next), true);
  const bySortId = new Map(configured.map(widget => ['widget:' + widget.id, widget]));
  const widgetSort = useReorder<HTMLElement>([...bySortId.keys()], layout && !savingWidgets,
    next => void commit(next.map(id => bySortId.get(id)!)), true);
  const { container, reset: resetSort } = sort;
  const { container: widgetContainer, reset: resetWidgetSort } = widgetSort;
  const gridRef = useCallback((element: HTMLElement | null) => {
    container.current = element;
    widgetContainer.current = element;
  }, [container, widgetContainer]);

  useEffect(() => { resetSort(); resetWidgetSort(); }, [layout, resetSort, resetWidgetSort]);
  useEffect(() => {
    localStorage.setItem(columnsKey, columns);
  }, [columns]);
  const hasGrid = !!(visible.length || displayed.length);
  useEffect(() => {
    const grid = container.current;
    function measure() {
      // Mobile keeps the desktop fill threshold while displaying the cards in one column.
      const width = grid?.clientWidth || window.innerWidth - 254;
      setAutoCapacity(window.innerWidth < 768 ? 3 : Math.max(1, Math.floor((width + 12) / 262)));
    }
    measure();
    const observer = grid && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined;
    if (grid) observer?.observe(grid);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [container, hasGrid]);

  const empty = <button className="home-empty" aria-haspopup="dialog" disabled={saving} onClick={showPicker}>
    <strong>首页暂未选择显示服务</strong>
    <span>点击上方「显示服务」自由挑选展示到首页</span>
  </button>;
  return <section className="home-shell" aria-label="首页展示" data-layout={layout || undefined}>
    {layout && <div className="layout-bar">
      <p id={hint} className="sr-only">拖拽同类卡片调整顺序，或依次点击两个移动手柄调整位置</p>
      <div className="widget-layout-controls">
        <div className="widget-triggers" role="group" aria-label="补位触发条件">
          {(['sparse', 'always'] as const).map((value, i) => <button key={value} type="button"
            aria-pressed={widgetLayout?.trigger === value} disabled={!widgetLayout || savingWidgets}
            onClick={() => { if (widgetLayout?.trigger !== value) void commit(configured, value); }}>
            {i ? '始终显示' : '有空位时自动补'}
          </button>)}
        </div>
        <button className="btn primary widget-add" aria-haspopup="dialog" disabled={!widgetLayout || savingWidgets}
          onClick={() => setDialog('picker')}>＋ 添加补位模块</button>
      </div>
      <div className="layout-columns" role="group" aria-label="桌面列数">
        {['2', '3', 'auto'].map(value => <button key={value} type="button" aria-pressed={columns === value}
          onClick={() => { resetSort(); resetWidgetSort(); setColumns(value); }}>{value === 'auto' ? '自动' : value + ' 列'}</button>)}
      </div>
    </div>}
    {widgetError && (dialog === undefined || dialog === 'picker') && <p className="status-note error mb-3" role="alert">{widgetError}</p>}
    {hasGrid ? <section ref={gridRef} className="service-grid" data-columns={columns} aria-label="首页卡片">
      {!visible.length && empty}
      {visible.map(id => {
        const service = byID.get(id)!;
        return <ServiceCard key={id} service={service} edit={() => edit(service)} remove={() => remove(service)} openPVE={() => openPVE(id)}
          sortProps={layout ? { ...sort.item(id), ...sort.source(id) } : undefined}
          controls={layout && <div className="card-layout-tools">
            <button className="drag-handle" aria-label={'移动 ' + service.name} aria-describedby={hint} {...sort.handle(id)}>⋮⋮</button>
            <button className="close-btn" aria-label={'移出首页：' + service.name} title="移出首页" disabled={saving}
              onClick={() => { resetSort(); void save(visible.filter(item => item !== id)); }}>×</button>
          </div>} />;
      })}
      {displayed.map(widget => {
        const id = 'widget:' + widget.id;
        return <WidgetCard key={id} widget={widget} {...readFeed(widget)} services={services} system={system} systemError={systemError}
          openPVE={openPVE} openAudit={openAudit}
          sortProps={layout ? { ...widgetSort.item(id), ...widgetSort.source(id) } : undefined}
          tools={layout && <div className="widget-tools">
            <button className="drag-handle" aria-label={'移动 ' + widget.title} aria-describedby={hint} {...widgetSort.handle(id)}>⋮⋮</button>
            <button className="op-btn widget-span" aria-label={'切换宽度：' + widget.title + '，当前' + (widget.span === '1' ? '1列' : '通栏')}
              disabled={savingWidgets} onClick={() => void commit(configured.map(item =>
                item.id === widget.id ? { ...item, span: item.span === '1' ? 'full' : '1' } : item))}>
              {widget.span === '1' ? '1列' : '通栏'}
            </button>
            <button className="op-btn" aria-haspopup="dialog" aria-label={'编辑：' + widget.title} disabled={savingWidgets}
              onClick={() => setDialog({ widget, adding: false })}>编辑</button>
            <button className="close-btn" aria-label={'移除模块：' + widget.title} disabled={savingWidgets}
              onClick={() => { resetWidgetSort(); void commit(configured.filter(item => item.id !== widget.id)); }}>×</button>
          </div>} />;
      })}
    </section> : empty}
    {layout && dialog === 'picker' && <WidgetPicker widgets={configured} services={services} defaultPVE={defaultPVE} close={() => setDialog(undefined)}
      pick={widget => setDialog({ widget, adding: true })} />}
    {layout && dialog && dialog !== 'picker' && <WidgetEditor key={dialog.widget.id} initial={dialog.widget} adding={dialog.adding}
      services={services} defaultPVE={defaultPVE} saving={savingWidgets} error={widgetError}
      close={() => { if (!savingWidgets) setDialog(dialog.adding ? 'picker' : undefined); }}
      save={async widget => {
        const next = dialog.adding ? [...configured, widget] : configured.map(item => item.id === widget.id ? widget : item);
        if (await commit(next)) setDialog(undefined);
      }} />}
  </section>;
}

export function PinPicker({ services, ids, saving, error, close, save }: {
  services: Service[]; ids: string[]; saving: boolean; error: string;
  close: () => void; save: (ids: string[]) => void;
}) {
  const [selected, setSelected] = useState(ids);
  return <Modal small title="选择首页显示服务" close={close}>
    <form className="pin-form" onSubmit={e => {
      e.preventDefault();
      if (!saving) save(selected.filter(id => services.some(service => service.id === id)));
    }}>
      <div className="modal-body">
        {services.length ? <div className="pin-options">
          {services.map(service => <label className="pin-option" key={service.id}>
            <input type="checkbox" checked={selected.includes(service.id)} disabled={saving}
              onChange={e => {
                const checked = e.target.checked;
                setSelected(items => checked ? [...items, service.id] : items.filter(id => id !== service.id));
              }} />
            <strong>{service.name}</strong>
            <span>{service.url}</span>
          </label>)}
        </div> : <p className="page-sub">暂无服务，可通过「＋ 增加服务」添加。</p>}
        {error && <p className="status-note error mt-3" role="alert">{error}</p>}
      </div>
      <div className="modal-foot justify-end">
        <button type="button" className="btn" disabled={saving} onClick={close}>取消</button>
        <button className="btn primary" disabled={saving}>{saving ? '正在保存…' : '保存'}</button>
      </div>
    </form>
  </Modal>;
}
