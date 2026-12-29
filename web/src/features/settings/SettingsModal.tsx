import { useId, useState } from 'react';
import { serviceStatus, type Audit, type Service } from '../../shared/api';
import { AuditLog } from '../../shared/audit';
import { useReorder } from '../../shared/hooks/useReorder';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';
import { ConfigBackupPanel } from '../backup';
import { TelegramNotifyPanel } from '../notify';

export type SettingsPage = 'general' | 'audit' | 'notify' | 'backup';

const tabs = [
  { id: 'general', label: '常规与排序', icon: 'settings' },
  { id: 'audit', label: '操作日志', icon: 'history' },
  { id: 'notify', label: 'Telegram 通知', icon: 'send' },
  { id: 'backup', label: '备份与迁移', icon: 'backup' },
] as const;

export function SettingsModal({ version, dark, setTheme, services, saving, error, reorder, edit, close, mobile,
  activeTab = 'general', onTabChange, entries, auditLoading, auditError, onImported, blocked }: {
  version: string;
  dark: boolean; setTheme: (theme: 'light' | 'dark') => void; services: Service[]; saving: boolean; error: string;
  reorder: (ids: string[]) => void; edit: (service: Service) => void; close: () => void; mobile: boolean;
  activeTab?: SettingsPage; onTabChange: (tab: SettingsPage) => void; entries: Audit[]; auditLoading: boolean; auditError: string;
  onImported: () => Promise<void>; blocked: string;
}) {
  const [backupBusy, setBackupBusy] = useState(false);
  const id = useId();
  const hint = id + '-order-hint';
  const sort = useReorder<HTMLUListElement>(services.map(service => service.id), activeTab === 'general' && !saving, reorder);
  const dismiss = () => { if (!backupBusy) close(); };
  function changeTab(tab: SettingsPage) {
    if (backupBusy || tab === activeTab) return;
    sort.reset();
    onTabChange(tab);
  }
  return <Modal className="settings-modal" title="设置" close={dismiss} closeDisabled={backupBusy}>
    <div className="settings-shell">
      <nav className="settings-nav" role="tablist" aria-label="设置分类" aria-orientation={mobile ? 'horizontal' : 'vertical'}>
        {tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" id={id + '-tab-' + tab.id}
          aria-selected={activeTab === tab.id} aria-controls={id + '-panel-' + tab.id} tabIndex={activeTab === tab.id ? 0 : -1}
          disabled={backupBusy} onClick={() => changeTab(tab.id)} onKeyDown={event => {
            if (backupBusy) return;
            const previous = mobile ? 'ArrowLeft' : 'ArrowUp';
            const next = mobile ? 'ArrowRight' : 'ArrowDown';
            const destination = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : event.key === next ? (index + 1) % tabs.length : event.key === previous ? (index + tabs.length - 1) % tabs.length : -1;
            if (destination < 0) return;
            event.preventDefault();
            changeTab(tabs[destination].id);
            document.getElementById(id + '-tab-' + tabs[destination].id)?.focus();
          }}><Icon name={tab.icon} size={17} />{tab.label}</button>)}
      </nav>
      {tabs.map(tab => <section key={tab.id} className="settings-pane" role="tabpanel" id={id + '-panel-' + tab.id}
        aria-labelledby={id + '-tab-' + tab.id} hidden={activeTab !== tab.id} tabIndex={0}>
        {activeTab === tab.id && (tab.id === 'general' ? <div className="modal-body">
          <div className="settings-row">
            <Icon name={dark ? 'moon' : 'sun'} />外观主题
            <div className="theme-switch" role="group" aria-label="外观主题">
              <button aria-pressed={dark} onClick={() => setTheme('dark')}>深色</button>
              <button aria-pressed={!dark} onClick={() => setTheme('light')}>浅色</button>
            </div>
          </div>
          <section className="service-order" aria-label="服务排序">
            <h3><Icon name="sort" />服务排序</h3>
            {!services.length ? <p>暂无服务，添加服务后可在此调整排序。</p> : <>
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
            </>}
          </section>
        </div> : tab.id === 'audit' ? <div className="modal-body">
          {auditLoading && <p className="note-right" role="status">正在读取日志…</p>}
          {auditError && <p className="status-note error" role="alert">日志读取失败 · {auditError}</p>}
          {(entries.length > 0 || (!auditLoading && !auditError)) && <AuditLog entries={entries} services={services} embedded />}
        </div> : tab.id === 'notify' ? <TelegramNotifyPanel />
          : <ConfigBackupPanel close={dismiss} onImported={onImported} blocked={blocked} onBusyChange={setBackupBusy} />)}
      </section>)}
      {version && <footer className="settings-version">LanDeck v{version}</footer>}
    </div>
  </Modal>;
}
