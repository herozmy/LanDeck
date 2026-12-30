import { useEffect, useId, useRef, useState, type Ref } from 'react';
import { serviceStatus, type Service } from '../shared/api';
import { Icon } from '../shared/Icon';

const tabs = ['pve', 'fnos', 'ros', 'linux'] as const;
type Adapter = typeof tabs[number];
const names = { services: '总览', pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS', linux: 'Linux' };

export function TopNav({ services, view, activeID, loaded, error, mobile, browse, open, add, search, settings, settingsRef }: {
  services: Service[]; view: keyof typeof names; activeID?: string; loaded: boolean; error: boolean; mobile: boolean;
  browse: () => void; open: (service: Service) => void; add: (adapter?: Adapter) => void;
  search: () => void; settings: () => void; settingsRef: Ref<HTMLButtonElement>;
}) {
  const [menu, setMenu] = useState<Adapter>();
  const [collapsed, setCollapsed] = useState(false);
  const groups = tabs.map(type => ({ type, items: services.filter(item => item.adapter_type === type) }))
    .filter(group => group.items.length);
  const dock = mobile && groups.length > 0;
  const menuOpen = groups.some(group => group.type === menu && group.items.length > 1);
  const nav = useRef<HTMLElement>(null);
  const menuID = useId();
  const scrollStart = useRef(0);
  useEffect(() => {
    setMenu(undefined);
    setCollapsed(false);
  }, [mobile, view, activeID, dock]);
  useEffect(() => {
    if (!dock || menuOpen) return;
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
  }, [dock, menuOpen, view, activeID]);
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
    {groups.map(({ type, items }) => {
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
            return <button key={service.id} aria-current={service.id === activeID ? 'page' : undefined}
              onClick={() => select(() => open(service))}>
              <span className={status.className} title={status.label}><span className="dot" /></span>
              {service.name}{service.id === activeID && <Icon name="check" size={16} />}
            </button>;
          })}
        </div>}
      </div>;
    })}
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
    {dock && collapsed && <button type="button" className="dock-handle" aria-label="展开导航栏"
      onClick={() => { scrollStart.current = window.scrollY; setCollapsed(false); }}>
      <span>{names[view]}</span>
    </button>}
  </>;
}
