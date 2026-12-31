import { useEffect, useId, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { serviceStatus, type Service } from '../shared/api';
import { Icon } from '../shared/Icon';
import { ActionSheet } from '../shared/ui';

const tabs = ['pve', 'fnos', 'ros', 'linux', 'localdns'] as const;
const tabSet = new Set<string>(tabs);
type Adapter = typeof tabs[number];
const names = { services: '总览', pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS', linux: 'Linux', localdns: 'LocalDNS' };

function statusHint(service: Service, label: string) {
  return label !== '在线' && <small>{service.probe_type === 'none' ? '未探活' : label}</small>;
}

export function TopNav({ services, view, activeID, loaded, error, mobile, browse, open, add, search, settings, settingsRef }: {
  services: Service[]; view: keyof typeof names; activeID?: string; loaded: boolean; error: boolean; mobile: boolean;
  browse: () => void; open: (service: Service) => void; add: (adapter?: Adapter) => void;
  search: () => void; settings: () => void; settingsRef: Ref<HTMLButtonElement>;
}) {
  const [menu, setMenu] = useState<Adapter>();
  const [moreOpen, setMoreOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const groups: { type: Adapter; items: Service[] }[] = [];
  for (const item of services) {
    if (!tabSet.has(item.adapter_type)) continue;
    const type = item.adapter_type as Adapter;
    let group = groups.find(g => g.type === type);
    if (!group) {
      group = { type, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  const dock = mobile && groups.length > 0;
  const hasMore = dock && groups.length > 3;
  const primary = hasMore ? groups.slice(0, 2) : groups;
  const overflow = hasMore ? groups.slice(2) : [];
  const moreActive = overflow.some(group => group.type === view);
  const moreLabel = moreActive ? names[view] : '更多';
  const menuOpen = primary.some(group => group.type === menu && group.items.length > 1);
  const nav = useRef<HTMLElement>(null);
  const menuID = useId();
  const scrollStart = useRef(0);
  useLayoutEffect(() => {
    setMenu(undefined);
    setMoreOpen(false);
    setCollapsed(false);
  }, [mobile, view, activeID, dock, hasMore]);
  useEffect(() => {
    if (!dock || menuOpen || moreOpen) return;
    let previous = Math.max(0, window.scrollY);
    scrollStart.current = previous;
    function scroll() {
      const y = Math.max(0, window.scrollY);
      if (y < previous) scrollStart.current = y;
      if (y < previous || y <= 16) setCollapsed(false);
      else if (y - scrollStart.current > 24) setCollapsed(true);
      previous = y;
    }
    window.addEventListener('scroll', scroll, { passive: true });
    return () => window.removeEventListener('scroll', scroll);
  }, [dock, menuOpen, moreOpen, view, activeID]);
  useEffect(() => {
    if (!menuOpen) { setMenu(undefined); return; }
    setCollapsed(false);
    function outside(event: Event) {
      if (!nav.current?.contains(event.target as Node)) setMenu(undefined);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      nav.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
      setMenu(undefined);
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [menuOpen]);

  function select(run: () => void) {
    nav.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
    setMenu(undefined);
    run();
  }
  const navigation = <nav className={'nav-tabs' + (mobile ? ' mobile-dock' : '') + (collapsed ? ' collapsed' : '')}
    aria-label="主导航" ref={nav} inert={dock && collapsed}>
    <button aria-current={view === 'services' ? 'page' : undefined} onClick={() => select(browse)}>
      {mobile && <Icon name="layout" size={20} />}总览
    </button>
    {primary.map(({ type, items }) => {
      const multiple = items.length > 1;
      const expanded = multiple && menu === type;
      return <div key={type} className="nav-group">
        <button disabled={!loaded} aria-current={view === type ? 'page' : undefined}
          aria-expanded={multiple ? expanded : undefined} aria-controls={expanded ? menuID : undefined}
          onClick={() => multiple ? setMenu(expanded ? undefined : type) : select(() => open(items[0]))}>
          {mobile && <Icon name={type} size={20} />}{names[type]}{multiple && !mobile && <Icon name="down" size={14} />}
        </button>
        {expanded && <div className="nav-popover" id={menuID}>
          {items.map(service => {
            const status = serviceStatus(service);
            return <button key={service.id} aria-label={service.name} aria-description={status.label}
              aria-current={service.id === activeID ? 'page' : undefined}
              onClick={() => select(() => open(service))}>
              <span className={status.className} title={status.label}><span className="dot" /></span>
              <span className="nav-service-name">{service.name}</span>
              {statusHint(service, status.label)}
              {service.id === activeID && <Icon name="check" size={16} />}
            </button>;
          })}
        </div>}
      </div>;
    })}
    {hasMore && <button type="button" className="dock-more" disabled={!loaded} aria-label={moreLabel}
      aria-description={`更多设备，共 ${overflow.length} 类`}
      aria-current={moreActive ? 'page' : undefined} aria-haspopup="dialog" aria-expanded={moreOpen}
      onClick={() => { setMenu(undefined); setMoreOpen(true); }}>
      <Icon name="menu" size={20} />{moreLabel}
      <span className="dock-badge" aria-hidden="true">{overflow.length}</span>
    </button>}
  </nav>;
  const connection = error ? '服务列表刷新失败' : loaded ? '已连接' : '正在连接';
  return <>
    <header className="app-header">
      <div className="nav-inner">
        <button type="button" className={'brand' + (error ? ' offline' : loaded ? '' : ' stopped')}
          title="返回总览" onClick={() => select(browse)}>
          <span className="dot" role="img" aria-label={connection} title={connection} />LanDeck
        </button>
        {!mobile && navigation}
        <div className="nav-actions">
          <button onClick={search} aria-label="搜索" title="搜索 (⌘K / Ctrl+K)" aria-haspopup="dialog" aria-keyshortcuts="Meta+k Control+k">
            <Icon name="search" /><span>搜索</span><kbd>⌘K</kbd>
          </button>
          <button className="nav-add" onClick={() => add()} aria-label="添加服务" title="添加服务" aria-haspopup="dialog"><Icon name="plus" /><span>添加</span></button>
          <button ref={settingsRef} onClick={settings} aria-label="设置" title="设置" aria-haspopup="dialog"><Icon name="settings" /><span>设置</span></button>
        </div>
      </div>
    </header>
    {dock && navigation}
    {hasMore && moreOpen && <ActionSheet title="更多设备" close={() => setMoreOpen(false)}>
      {overflow.map(({ type, items }) => <section key={type} className="dock-sheet-group">
        <h2><Icon name={type} size={16} />{names[type]} <span>{items.length} 台</span></h2>
        {items.map(service => {
          const status = serviceStatus(service);
          const active = service.id === activeID;
          return <button key={service.id} type="button" className={'sheet-btn ' + status.className}
            aria-label={service.name} aria-description={status.label} aria-current={active ? 'page' : undefined}
            onClick={() => { setMoreOpen(false); open(service); }}>
            <span className="dot" />
            <span className="dock-sheet-name">{service.name}</span>
            {statusHint(service, status.label)}
            {active && <Icon name="check" size={16} />}
          </button>;
        })}
      </section>)}
    </ActionSheet>}
    {dock && collapsed && <button type="button" className="dock-handle" aria-label="展开导航栏"
      onClick={() => { scrollStart.current = window.scrollY; setCollapsed(false); }}>
      <span>{names[view]}</span>
    </button>}
  </>;
}
