import { useRef, useState } from 'react';
import { api, message, type ConfigBackup, type ConfigImportSummary } from '../../shared/api';
import { Modal } from '../../shared/Modal';

const maxBytes = 512 * 1024;

function isBackup(value: Partial<ConfigBackup> | null): value is ConfigBackup {
  return value?.schema_version === 1 && typeof value.exported_at === 'string' && Number.isFinite(Date.parse(value.exported_at)) &&
    Array.isArray(value.services) && Array.isArray(value.groups) && Array.isArray(value.pinned_ids) && Array.isArray(value.locks) &&
    Array.isArray(value.overview_widgets?.widgets) && Array.isArray(value.overview_widgets.mobile_widgets ?? []) &&
    !!value.telegram && typeof value.telegram === 'object';
}

export function ConfigBackupModal({ close, onImported, blocked }: {
  close: () => void; onImported: () => Promise<void>; blocked: string;
}) {
  const [busy, setBusy] = useState(false);
  const dismiss = () => { if (!busy) close(); };
  return <Modal title="备份与迁移" className="backup-modal" close={dismiss} closeDisabled={busy}>
    <ConfigBackupPanel close={dismiss} onImported={onImported} blocked={blocked} onBusyChange={setBusy} />
  </Modal>;
}

export function ConfigBackupPanel({ close, onImported, blocked, onBusyChange }: {
  close?: () => void; onImported: () => Promise<void>; blocked: string; onBusyChange?: (busy: boolean) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; config: ConfigBackup }>();
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<'export' | 'read' | 'import'>();
  const [error, setError] = useState('');
  const [result, setResult] = useState<ConfigImportSummary>();
  const replace = mode === 'replace';
  const config = file?.config;
  const canImport = config && !busy && !blocked && (!replace || confirmed);

  async function download() {
    setError(''); setBusy('export');
    try {
      const data = await api<ConfigBackup>('/api/config/export');
      const link = document.createElement('a');
      link.download = `landeck-config-${data.exported_at.slice(0, 10).replaceAll('-', '')}.json`;
      link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
      try { link.click(); } finally { URL.revokeObjectURL(link.href); }
    } catch (e) { setError('导出失败：' + message(e)); }
    finally { setBusy(undefined); }
  }

  async function selectFile(selected: File) {
    setFile(undefined); setResult(undefined); setError(''); setConfirmed(false); setMode('merge');
    if (!/\.json$/i.test(selected.name)) { setError('请选择 .json 备份文件。'); return; }
    if (selected.size > maxBytes) { setError('备份文件不能超过 512 KiB。'); return; }
    setBusy('read');
    try {
      const data = JSON.parse(await selected.text());
      if (!isBackup(data)) { setError('备份格式不完整或版本不受支持，请使用 LanDeck 导出的文件。'); return; }
      setFile({ name: selected.name, config: data });
    } catch { setError('无法读取备份，请检查文件是否为有效的 JSON。'); }
    finally { setBusy(undefined); }
  }

  async function submit() {
    if (!canImport) return;
    const body = { mode, confirmed: replace && confirmed, config };
    if (new Blob([JSON.stringify(body)]).size > maxBytes) { setError('导入请求超过 512 KiB，请减少备份内容。'); return; }
    setBusy('import'); onBusyChange?.(true); setError('');
    try {
      const summary = await api<ConfigImportSummary>('/api/config/import', 'POST', body);
      setResult(summary); setFile(undefined); setConfirmed(false); setMode('merge');
      await onImported();
    } catch (e) { setError('导入失败：' + message(e)); }
    finally { setBusy(undefined); onBusyChange?.(false); }
  }

  return <>
    <div className="modal-body backup-body">
      <section className="backup-export">
        <div><h3>导出配置</h3><p>仅导出脱敏配置，不含任何密码、Token 与 <code>master.key</code>。</p></div>
        <button className="btn" disabled={!!busy} onClick={download}>{busy === 'export' ? '正在导出…' : '下载 JSON'}</button>
      </section>
      <section className="backup-import">
        <h3>导入配置</h3>
        <div className="backup-file">
          <input ref={picker} hidden type="file" accept=".json,application/json" aria-label="选择备份文件" disabled={!!busy}
            onChange={event => {
              const selected = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (selected) void selectFile(selected);
            }} />
          <button className="btn" disabled={!!busy} onClick={() => picker.current?.click()}>{file ? '重新选择' : '选择文件'}</button>
          <span>{busy === 'read' ? '正在读取…' : file?.name ?? 'LanDeck 备份文件（.json，最大 512 KiB）'}</span>
        </div>
        {config && <>
          <dl className="backup-preview" aria-label="备份摘要" aria-live="polite">
            <div><dt>服务</dt><dd>{config.services.length}</dd></div>
            <div><dt>分组</dt><dd>{config.groups.length}</dd></div>
            <div><dt>首页模块</dt><dd>{config.overview_widgets.widgets.length + (config.overview_widgets.mobile_widgets?.length ?? 0)}</dd></div>
            <div><dt>核心锁</dt><dd>{config.locks.length}</dd></div>
          </dl>
          <fieldset disabled={!!busy}>
            <legend className="sr-only">导入方式</legend>
            <label className="check"><input type="radio" name="mode" value="merge" checked={!replace}
              onChange={() => { setMode('merge'); setConfirmed(false); }} />合并导入（保留现有配置）</label>
            <label className="check"><input type="radio" name="mode" value="replace" checked={replace}
              onChange={() => setMode('replace')} />覆盖导入（替换现有配置）</label>
            {replace && <div className="backup-warning">
              <p>备份中没有的服务和核心锁将被移除。连接设置发生变化的服务需重新填写凭证。</p>
              <label className="check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />我确认覆盖现有配置，此操作不可撤销</label>
            </div>}
          </fieldset>
        </>}
        {result && <div className="status-note success" role="status">
          <strong>导入成功</strong>
          <p>服务：新增 {result.added_services} 项，跳过 {result.skipped_services} 项，更新 {result.replaced_services} 项。</p>
          <p>当前共 {result.groups_count} 个分组、{result.locks_count} 个核心锁。</p>
          <p>{result.need_credentials_count ? `有 ${result.need_credentials_count} 个适配器需补填凭证，请编辑对应服务。` : '无需补填适配器凭证。'}</p>
        </div>}
        {(error || blocked) && <p className="status-note error" role="alert">{error || blocked}</p>}
      </section>
    </div>
    <div className="modal-foot justify-end">
      {close && <button className="btn" disabled={busy === 'import'} onClick={close}>{result ? '完成' : '取消'}</button>}
      {!result && <button className={'btn ' + (replace ? 'danger' : 'primary')} disabled={!canImport} onClick={submit}>
        {busy === 'import' ? '正在导入…' : replace ? '确认覆盖导入' : '合并导入'}
      </button>}
    </div>
  </>;
}
