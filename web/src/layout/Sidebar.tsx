import { useEffect, useId, useRef, useState } from 'react';
import { serviceStatus, type Service } from '../shared/api';
import { useReorder } from '../shared/hooks/useReorder';

interface Props {
  services: Service[];
  overview: boolean;
  activeServiceID?: string;
  saving: boolean;
  error: string;
  browse: () => void;
  open: (service: Service) => void;
  add: () => void;
  openNotify: () => void;
  reorder: (ids: string[]) => void;
  close?: () => void;
}

export function Sidebar({ services, overview, activeServiceID, saving, error, browse, open, add, openNotify, reorder, close }: Props) {
  const [editing, setEditing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const sorting = editing && services.length > 0;
  const showingMenu = menuOpen && services.length > 0;
  const hint = useId();
  const menuID = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const sort = useReorder<HTMLUListElement>(services.map(service => service.id), sorting && !saving, reorder);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (!showingMenu) return;
    function outside(event: PointerEvent) {
      if (!footer.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setMenuOpen(false);
      action.current?.focus();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [showingMenu]);

  const glyph = (service: Service) => service.adapter_type === 'pve' ? 'P'
    : service.adapter_type === 'fnos' ? '飞' : service.adapter_type === 'ros' ? 'R'
    : (service.name.trim()[0] ?? '·').toUpperCase();
  const content = <>
    <div className="sidebar-head">
      <div className="brand"><span className="brand-icon">LD</span><div><p className="brand-title">LanDeck</p><p className="brand-sub">家庭网络枢纽</p></div></div>
      {close && <button type="button" className="close-btn" aria-label="关闭侧边栏" onClick={close}>×</button>}
    </div>
    <div className="sidebar-scroll">
      <nav className="nav-group" aria-label="服务导航">
        <button className={'nav-item ' + (overview ? 'active' : '')} aria-current={overview ? 'page' : undefined}
          aria-label="总览" title="总览" onClick={() => { setMenuOpen(false); browse(); }}>
          <span className="rail-icon" aria-hidden="true">▦</span><span className="nav-label">总览</span></button>
        <button className="nav-item" aria-haspopup="dialog" aria-label="通知" title="通知" onClick={() => { setMenuOpen(false); openNotify(); }}>
          <span className="rail-icon" aria-hidden="true">◇</span><span className="nav-label">通知</span></button>
      </nav>
      {services.length > 0 && <section aria-label="服务列表" className="nav-group sidebar-services">
        {sorting && <p id={hint} className="sidebar-sort-hint" aria-live="polite">
          {saving ? '正在保存排序…' : sort.picked ? '选择要移动到的位置' : '拖动手柄，或依次选择服务与目标位置'}
        </p>}
        {error && <p className="status-note error" role="alert">{error}</p>}
        <ul ref={sort.container} className="nav-group sidebar-list">
          {services.map(service => {
            const status = serviceStatus(service);
            const active = service.id === activeServiceID;
            const label = <>
              <span className="rail-icon" aria-hidden="true">{glyph(service)}</span>
              <span className={'sidebar-status ' + status.className} role="img" aria-label={status.label}><span className="dot" /></span>
              <span className="sidebar-service-name" title={service.name}>{service.name}</span>
            </>;
            return <li key={service.id} data-service-id={service.id} {...sort.item(service.id)}
              className={'sidebar-row' + (active ? ' active' : '')}>
              {sorting ? <>
                <span className="sidebar-service">{label}</span>
                <button className="drag-handle" aria-describedby={hint} aria-label={'移动 ' + service.name}
                  {...sort.handle(service.id)}>⋮⋮</button>
              </> : <button className="sidebar-service" aria-current={active ? 'page' : undefined}
                aria-label={service.name + '（' + status.label + '）'} title={service.name + ' · ' + status.label}
                onClick={() => { setMenuOpen(false); open(service); }}>{label}</button>}
            </li>;
          })}
        </ul>
      </section>}
    </div>
    <div className="sidebar-footer" ref={footer}>
      <button ref={action} className={'btn' + (services.length ? ' sidebar-action' : ' primary')} aria-expanded={services.length && !sorting ? showingMenu : undefined}
        aria-controls={showingMenu ? menuID : undefined}
        onClick={() => {
          if (sorting) { sort.reset(); setEditing(false); }
          else if (services.length) setMenuOpen(open => !open);
          else add();
        }} aria-label={sorting ? '完成排序' : services.length ? '服务操作' : '增加服务'}
        title={sorting ? '完成排序' : services.length ? '服务操作' : '增加服务'}>
        <span className="rail-icon" aria-hidden="true">{sorting ? '✓' : services.length ? '⋯' : '＋'}</span>
        <span className="nav-label">{sorting ? '完成排序' : services.length ? '服务操作 ▴' : '增加服务'}</span></button>
      {showingMenu && <div className="sidebar-menu" id={menuID}>
        <button className="nav-item" aria-haspopup="dialog" onClick={() => { setMenuOpen(false); action.current?.focus(); add(); }}>＋ 增加服务</button>
        <button className="nav-item" disabled={saving} onClick={() => {
          setMenuOpen(false); sort.reset(); setEditing(true); action.current?.focus();
        }}>⇅ 调整排序</button>
      </div>}
    </div>
  </>;

  if (close) return <dialog ref={dialog} id="service-sidebar" className="sidebar-drawer" aria-label="侧边栏"
    onCancel={event => {
      event.preventDefault();
      if (showingMenu) { setMenuOpen(false); action.current?.focus(); }
      else close();
    }}
    onClick={event => { if (event.target === event.currentTarget && !showingMenu) close(); }}>
    <div className="sidebar-panel">{content}</div>
  </dialog>;
  return <aside id="service-sidebar" className={'sidebar sidebar-panel' + (sorting ? ' sorting' : '')} aria-label="侧边栏">{content}</aside>;
}
