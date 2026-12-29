import { useId, useState } from 'react';
import { serviceStatus, type Service } from '../../shared/api';
import { useReorder } from '../../shared/hooks/useReorder';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';

export type SettingsPage = 'menu' | 'audit' | 'notify' | 'backup';

export function SettingsModal({ version, dark, setTheme, services, saving, error, reorder, edit, open, close }: {
  version: string;
  dark: boolean; setTheme: (theme: 'light' | 'dark') => void; services: Service[]; saving: boolean; error: string;
  reorder: (ids: string[]) => void; edit: (service: Service) => void; open: (page: SettingsPage) => void; close: () => void;
}) {
  const [sorting, setSorting] = useState(false);
  const hint = useId();
  const sort = useReorder<HTMLUListElement>(services.map(service => service.id), sorting && !saving, reorder);
  return <Modal small className="settings-modal" title="设置" close={close}>
    <div className="modal-body">
      <div className="settings-row">
        <Icon name={dark ? 'moon' : 'sun'} />外观主题
        <div className="theme-switch" role="group" aria-label="外观主题">
          <button aria-pressed={dark} onClick={() => setTheme('dark')}>深色</button>
          <button aria-pressed={!dark} onClick={() => setTheme('light')}>浅色</button>
        </div>
      </div>
      <button className="settings-row" aria-expanded={sorting} disabled={saving || !services.length}
        onClick={() => { sort.reset(); setSorting(value => !value); }}>
        <Icon name="sort" />服务排序<Icon name={sorting ? 'down' : 'right'} size={16} />
      </button>
      {sorting && <section className="service-order" aria-label="服务排序">
        <p id={hint} aria-live="polite">{saving ? '正在保存排序…' : sort.picked ? '选择要移动到的位置' : '拖动手柄或依次点选两项。首页布局单独保存。'}</p>
        {error && <p className="status-note error" role="alert">{error}</p>}
        <ul ref={sort.container}>{services.map(service => {
          const status = serviceStatus(service);
          return <li key={service.id} data-service-id={service.id} {...sort.item(service.id)}>
            <button className="drag-handle" aria-describedby={hint} aria-label={'移动 ' + service.name} {...sort.handle(service.id)}>⋮⋮</button>
            <span className={status.className} title={status.label}><span className="dot" /></span>
            <span className="order-name">{service.name}</span>
            <button className="icon-action" aria-label={'编辑 ' + service.name} disabled={saving} onClick={() => edit(service)}><Icon name="edit" size={16} /></button>
          </li>;
        })}</ul>
      </section>}
      <button className="settings-row" aria-haspopup="dialog" onClick={() => open('audit')}><Icon name="history" />操作日志<Icon name="right" size={16} /></button>
      <button className="settings-row" aria-haspopup="dialog" onClick={() => open('notify')}><Icon name="send" />Telegram 通知<Icon name="right" size={16} /></button>
      <button className="settings-row" aria-haspopup="dialog" onClick={() => open('backup')}><Icon name="backup" />备份与迁移<Icon name="right" size={16} /></button>
      {version && <footer className="py-2 text-center text-xs text-(--text-3)">LanDeck v{version}</footer>}
    </div>
  </Modal>;
}
