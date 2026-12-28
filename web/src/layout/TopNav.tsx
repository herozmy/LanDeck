import { useEffect, useId, useRef, useState, type Ref } from 'react';
import { serviceStatus, type Service } from '../shared/api';
import { Icon } from '../shared/Icon';

const tabs = ['pve', 'fnos', 'ros'] as const;
type Adapter = typeof tabs[number];
const names = { services: '总览', pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS' };

export function TopNav({ services, view, activeID, loaded, error, mobile, browse, open, add, search, settings, settingsRef }: {
  services: Service[]; view: keyof typeof names; activeID?: string; loaded: boolean; error: boolean; mobile: boolean;
  browse: () => void; open: (service: Service) => void; add: (adapter?: Adapter) => void;
  search: () => void; settings: () => void; settingsRef: Ref<HTMLButtonElement>;
}) {
  const [menu, setMenu] = useState<Adapter | 'all'>();
  const nav = useRef<HTMLElement>(null);
  const menuID = useId();
  useEffect(() => { setMenu(undefined); }, [mobile, view, activeID]);
  useEffect(() => {
    if (!menu) return;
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
  }, [menu]);

  function select(run: () => void) {
    nav.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
    setMenu(undefined);
    run();
  }
  const overview = <button aria-current={view === 'services' ? 'page' : undefined} onClick={() => select(browse)}>总览</button>;
  function choices(type: Adapter, items: Service[]) {
    return items.length ? items.map(service => {
      const status = serviceStatus(service);
      return <button key={service.id} aria-current={service.id === activeID ? 'page' : undefined}
        onClick={() => select(() => open(service))}>
        <span className={status.className} title={status.label}><span className="dot" /></span>
        {service.name}{service.id === activeID && <Icon name="check" size={16} />}
      </button>;
    }) : <button disabled={!loaded} onClick={() => select(() => add(type))}>添加 {names[type]}</button>;
  }
  const connection = error ? '服务列表刷新失败' : loaded ? '已连接' : '正在连接';
  return <header className="app-header">
    <div className="nav-inner">
      <button type="button" className={'brand' + (error ? ' offline' : loaded ? '' : ' stopped')}
        title="返回总览" onClick={() => select(browse)}>
        <span className="dot" role="img" aria-label={connection} title={connection} />LanDeck
      </button>
      <nav className="nav-tabs" aria-label="主导航" ref={nav}>
        {mobile ? <>
          <button className="nav-current" aria-expanded={menu === 'all'} aria-controls={menu === 'all' ? menuID : undefined}
            onClick={() => setMenu(menu ? undefined : 'all')}>{names[view]}<Icon name="down" size={14} /></button>
          {menu === 'all' && <div className="nav-popover" id={menuID}>
            {overview}
            {tabs.map(type => <div key={type}>
              <p>{names[type]}</p>{choices(type, services.filter(item => item.adapter_type === type))}
            </div>)}
          </div>}
        </> : <>
          {overview}
          {tabs.map(type => {
            const items = services.filter(item => item.adapter_type === type);
            const multiple = items.length > 1;
            return <div key={type} className="nav-group">
              <button disabled={!loaded} aria-current={view === type ? 'page' : undefined}
                aria-expanded={multiple ? menu === type : undefined} aria-controls={menu === type ? menuID : undefined}
                title={!items.length ? '添加 ' + names[type] : undefined}
                onClick={() => multiple ? setMenu(menu === type ? undefined : type)
                  : select(() => items.length ? open(items[0]) : add(type))}>
                {names[type]}{multiple && <Icon name="down" size={14} />}
              </button>
              {multiple && menu === type && <div className="nav-popover" id={menuID}>{choices(type, items)}</div>}
            </div>;
          })}
        </>}
      </nav>
      <div className="nav-actions">
        <button onClick={search} aria-label="搜索" title="搜索 (⌘K / Ctrl+K)" aria-haspopup="dialog" aria-keyshortcuts="Meta+k Control+k">
          <Icon name="search" /><span>搜索</span><kbd>⌘K</kbd>
        </button>
        <button className="nav-add" onClick={() => add()} aria-label="添加服务" title="添加服务" aria-haspopup="dialog"><Icon name="plus" /><span>添加</span></button>
        <button ref={settingsRef} onClick={settings} aria-label="设置" title="设置" aria-haspopup="dialog"><Icon name="settings" /><span>设置</span></button>
      </div>
    </div>
  </header>;
}
