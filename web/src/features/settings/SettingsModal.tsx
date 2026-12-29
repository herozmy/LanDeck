import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api, message, serviceStatus, type Audit, type HealthInfo, type Service, type UpdateAccepted, type UpdateInfo } from '../../shared/api';
import { AuditLog } from '../../shared/audit';
import { useReorder } from '../../shared/hooks/useReorder';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';
import { webURL } from '../../shared/links';
import { ConfigBackupPanel } from '../backup';
import { TelegramNotifyPanel } from '../notify';

export type SettingsPage = 'general' | 'audit' | 'notify' | 'backup' | 'update';

const tabs = [
  { id: 'general', label: '常规与排序', icon: 'settings', subtitle: '深浅色外观 · 服务排序' },
  { id: 'audit', label: '操作日志', icon: 'history', subtitle: '查看 LanDeck 与设备操作记录' },
  { id: 'notify', label: 'Telegram 通知', icon: 'send', subtitle: '故障提醒与 Bot 双向命令' },
  { id: 'backup', label: '备份与迁移', icon: 'backup', subtitle: '导出脱敏 JSON / 导入配置' },
  { id: 'update', label: '版本与更新', icon: 'refresh' },
] as const;

export function SettingsModal({ version, imageVersion, hotUpdated = false, dark, setTheme, services, saving, error, reorder, edit, close, mobile,
  activeTab = 'general', onTabChange, entries, auditLoading, auditError, onImported, blocked, onBusyChange }: {
  version: string; imageVersion?: string; hotUpdated?: boolean;
  dark: boolean; setTheme: (theme: 'light' | 'dark') => void; services: Service[]; saving: boolean; error: string;
  reorder: (ids: string[]) => void; edit: (service: Service) => void; close: () => void; mobile: boolean;
  activeTab?: SettingsPage; onTabChange: (tab: SettingsPage) => void; entries: Audit[]; auditLoading: boolean; auditError: string;
  onImported: () => Promise<void>; blocked: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const [mobileList, setMobileList] = useState(activeTab === 'general');
  const showList = mobile && mobileList;
  const active = tabs.find(tab => tab.id === activeTab)!;
  const [backupBusy, setBackupBusy] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo>();
  const [checking, setChecking] = useState(false);
  const [updateError, setUpdateError] = useState('');
  const [confirm, setConfirm] = useState<'apply' | 'rollback'>();
  const [stage, setStage] = useState<'' | 'download' | 'restart' | 'success'>('');
  const [restartTarget, setRestartTarget] = useState<{ version: string; hotUpdated: boolean }>();
  const checkRequest = useRef<AbortController | null>(null);
  const updateRequest = useRef<AbortController | null>(null);
  const busy = backupBusy || stage !== '';
  const currentVersion = update?.current_version ?? version;
  const isHotUpdated = update?.hot_updated ?? hotUpdated;
  const versionLabel = currentVersion ? '当前 v' + currentVersion.replace(/^v/, '') : '读取中…';
  const updateLabel = update?.has_update ? '发现新版本 v' + update.latest_version.replace(/^v/, '') : versionLabel;
  const currentImage = update?.image_version ?? imageVersion;
  const releaseURL = webURL(update?.release_url ?? '');
  const id = useId();
  const hint = id + '-order-hint';
  const sort = useReorder<HTMLUListElement>(services.map(service => service.id), activeTab === 'general' && !saving && !busy, reorder);
  const dismiss = () => { if (!busy) close(); };
  useLayoutEffect(() => { onBusyChange(busy); return () => onBusyChange(false); }, [busy, onBusyChange]);
  useEffect(() => () => { checkRequest.current?.abort(); updateRequest.current?.abort(); }, []);
  useEffect(() => { setConfirm(undefined); }, [activeTab]);
  useEffect(() => { if (!mobile) setMobileList(activeTab === 'general'); }, [mobile, activeTab]);

  useEffect(() => {
    if (!restartTarget) return;
    const controller = new AbortController();
    let active = true;
    let polling = false;
    let timer = 0;
    const timeout = window.setTimeout(() => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
      setRestartTarget(undefined);
      setStage('');
      setUpdateError('等待服务重启超时，请稍后手动刷新页面确认版本。');
    }, 30_000);
    const normalize = (value: string) => value.trim().replace(/^v/, '');
    async function poll() {
      if (!active || polling || document.hidden) return;
      polling = true;
      try {
        const health = await api<HealthInfo>('/api/health', 'GET', undefined, controller.signal, 2_000);
        if (active && health.status === 'ok' && normalize(health.version) === normalize(restartTarget!.version)
          && !!health.hot_updated === restartTarget!.hotUpdated) {
          active = false;
          window.clearTimeout(timeout);
          setRestartTarget(undefined);
          setStage('success');
        }
      } catch { /* Connection failures are expected while the service restarts. */ } finally {
        polling = false;
        if (active && !document.hidden) timer = window.setTimeout(() => { void poll(); }, 1_000);
      }
    }
    const visible = () => { window.clearTimeout(timer); if (!document.hidden) void poll(); };
    document.addEventListener('visibilitychange', visible);
    void poll();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [restartTarget]);

  useEffect(() => {
    if (stage !== 'success') return;
    let timer = 0;
    const reload = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => window.location.reload(), 1_000);
    };
    document.addEventListener('visibilitychange', reload);
    reload();
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', reload); };
  }, [stage]);

  async function checkUpdate() {
    if (checking || busy) return;
    const controller = new AbortController();
    checkRequest.current = controller;
    setChecking(true); setUpdate(undefined); setUpdateError(''); setConfirm(undefined);
    try {
      const result = await api<UpdateInfo>('/api/update/check', 'GET', undefined, controller.signal, 20_000);
      if (!controller.signal.aborted) setUpdate(result);
    } catch (e) { if (!controller.signal.aborted) setUpdateError(message(e)); } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  async function changeVersion(action: 'apply' | 'rollback') {
    if (busy || updateRequest.current) return;
    const controller = new AbortController();
    updateRequest.current = controller;
    const target = action === 'apply' ? update?.latest_version : currentImage;
    setConfirm(undefined); setUpdateError(''); setStage(action === 'apply' ? 'download' : 'restart');
    const waitForRestart = (targetVersion: string) => {
      setStage('restart');
      setRestartTarget({ version: targetVersion, hotUpdated: action === 'apply' });
    };
    try {
      const result = await api<UpdateAccepted>('/api/update/' + action, 'POST', { confirmed: true }, controller.signal, 135_000);
      if (!result.ok || !result.restarting || !result.version) throw new Error('服务未确认重启，请手动刷新确认状态');
      if (!controller.signal.aborted) waitForRestart(result.version);
    } catch (e) {
      if (!controller.signal.aborted) {
        if (target && !(e as { status?: number }).status && e instanceof TypeError) waitForRestart(target);
        else { setStage(''); setUpdateError(message(e)); }
      }
    } finally { updateRequest.current = null; }
  }

  function changeTab(tab: SettingsPage) {
    if (busy || (!showList && tab === activeTab)) return;
    if (mobile) setMobileList(false);
    sort.reset();
    onTabChange(tab);
  }
  const back = mobile && !showList && <button type="button" className="settings-back" aria-label="返回设置列表"
    autoFocus disabled={busy} onClick={() => { sort.reset(); setConfirm(undefined); setMobileList(true); }}>
    <Icon name="right" />设置
  </button>;
  return <Modal className="settings-modal" title={mobile && !showList ? active.label : '设置'} leading={back} close={dismiss} closeDisabled={busy}>
    <div className={showList ? 'settings-shell settings-ios-list' : 'settings-shell'}>
      {showList && <nav aria-label="设置分类">
        {[tabs.slice(0, 3), tabs.slice(3)].map(group => <div className="settings-ios-group" key={group[0].id}>
          {group.map(tab => <button key={tab.id} type="button" className="settings-ios-row" disabled={busy}
            autoFocus={tab.id === activeTab} aria-label={tab.label} aria-describedby={id + '-hint-' + tab.id} onClick={() => changeTab(tab.id)}>
            <span className={'settings-ios-icon ' + tab.id}><Icon name={tab.icon} /></span>
            <span className="settings-ios-label">{tab.label}
              <small id={id + '-hint-' + tab.id}>{tab.id === 'update' ? updateLabel + (isHotUpdated ? ' · 热更新' : '') : tab.subtitle}</small>
            </span>
            {tab.id === 'update' && update?.has_update && <span className="dot" aria-hidden="true" />}
            <Icon name="right" size={16} />
          </button>)}
        </div>)}
      </nav>}
      {!mobile && <nav className="settings-nav" role="tablist" aria-label="设置分类" aria-orientation="vertical">
        {tabs.map((tab, index) => <button key={tab.id} type="button" role="tab" id={id + '-tab-' + tab.id}
          aria-selected={activeTab === tab.id} aria-controls={id + '-panel-' + tab.id} tabIndex={activeTab === tab.id ? 0 : -1}
          disabled={busy} onClick={() => changeTab(tab.id)} onKeyDown={event => {
            if (busy) return;
            const destination = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
              : event.key === 'ArrowDown' ? (index + 1) % tabs.length : event.key === 'ArrowUp' ? (index + tabs.length - 1) % tabs.length : -1;
            if (destination < 0) return;
            event.preventDefault();
            changeTab(tabs[destination].id);
            document.getElementById(id + '-tab-' + tabs[destination].id)?.focus();
          }}><Icon name={tab.icon} size={17} />{tab.label}</button>)}
      </nav>}
      {!showList && (mobile ? [active] : tabs).map(tab => <section key={tab.id} className="settings-pane" id={id + '-panel-' + tab.id}
        role={mobile ? undefined : 'tabpanel'} aria-labelledby={mobile ? undefined : id + '-tab-' + tab.id} hidden={activeTab !== tab.id} tabIndex={0}>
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
                  <button className="icon-action" aria-label={'编辑 ' + service.name} disabled={saving || busy} onClick={() => edit(service)}><Icon name="edit" size={16} /></button>
                </li>;
              })}</ul>
            </>}
          </section>
        </div> : tab.id === 'update' ? <div className="modal-body">
          <section className="settings-update" aria-labelledby={id + '-update-title'} aria-busy={stage === 'download' || stage === 'restart'}>
            <h3 id={id + '-update-title'}>版本与更新</h3>
            <p>当前版本 {currentVersion ? 'v' + currentVersion.replace(/^v/, '') : '读取中…'}
              {isHotUpdated && <span> · 热更新（镜像 v{currentImage?.replace(/^v/, '') || '未知'}）</span>}</p>
            <div className="settings-update-actions">
              <button type="button" className="btn secondary" disabled={busy || checking} onClick={() => { void checkUpdate(); }}>
                {checking ? '正在检查…' : '检查更新'}</button>
              {isHotUpdated && <button type="button" className="btn secondary" disabled={busy || checking} onClick={() => setConfirm('rollback')}>恢复镜像版本</button>}
            </div>
            {update && <>
              <p role="status">{update.has_update ? '发现新版本 v' + update.latest_version.replace(/^v/, '') : '当前已是最新版本'}</p>
              {!update.supported && <p className="status-note warning">{update.unsupported_reason}</p>}
              {update.has_update && <>
                {update.notes && <p className="settings-update-notes">{update.notes}</p>}
                <div className="settings-update-actions">
                  {releaseURL?.startsWith('https://') && <a className="btn secondary" href={releaseURL} target="_blank" rel="noopener noreferrer">查看 GitHub Release</a>}
                  <button type="button" className="btn" disabled={busy || checking || !update.supported} onClick={() => setConfirm('apply')}>立即更新</button>
                </div>
              </>}
            </>}
            {confirm && <div className="status-note warning" role="group" aria-label={confirm === 'apply' ? '确认热更新' : '确认恢复镜像版本'}>
              <p>{confirm === 'apply' ? '更新至 v' + update?.latest_version.replace(/^v/, '') : '恢复至镜像 v' + currentImage?.replace(/^v/, '')}？服务将短暂重启，配置保持不变。</p>
              <div className="settings-update-actions">
                <button type="button" className="btn" onClick={() => { void changeVersion(confirm); }}>{confirm === 'apply' ? '确认更新' : '确认恢复'}</button>
                <button type="button" className="btn secondary" onClick={() => setConfirm(undefined)}>取消</button>
              </div>
            </div>}
            {stage && <p className={'status-note ' + (stage === 'success' ? 'success' : '')} role="status">
              {stage === 'download' ? '正在下载并校验…' : stage === 'restart' ? '正在重启服务…' : '版本切换成功，正在刷新页面…'}</p>}
            {updateError && <p className="status-note error" role="alert">{updateError}</p>}
          </section>
        </div> : tab.id === 'audit' ? <div className="modal-body">
          {auditLoading && <p className="note-right" role="status">正在读取日志…</p>}
          {auditError && <p className="status-note error" role="alert">日志读取失败 · {auditError}</p>}
          {(entries.length > 0 || (!auditLoading && !auditError)) && <AuditLog entries={entries} services={services} embedded />}
        </div> : tab.id === 'notify' ? <TelegramNotifyPanel />
          : <ConfigBackupPanel close={dismiss} onImported={onImported} blocked={blocked} onBusyChange={setBackupBusy} />)}
      </section>)}
      {version && (!mobile || showList) && <footer className="settings-version">
        <button type="button" disabled={busy} onClick={() => {
          changeTab('update');
          document.getElementById(id + '-tab-update')?.focus();
        }}>LanDeck v{version.replace(/^v/, '')}{!mobile && isHotUpdated && ' · 热更新'}</button>
      </footer>}
    </div>
  </Modal>;
}
