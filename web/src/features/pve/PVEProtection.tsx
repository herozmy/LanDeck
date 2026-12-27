import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { api, formatTime, message, type Guest, type PVEAccepted, type PVEBackup, type PVESnapshot, type PVEStorage, type PVETask } from '../../shared/api';
import { Modal } from '../../shared/Modal';

type Tab = 'snapshots' | 'backups';
type Task = { upid: string; nodePath: string; label: string; guest?: number; data?: PVETask; error?: string };
type Track = (task: Pick<Task, 'upid' | 'nodePath' | 'label' | 'guest'>) => void;
type Mutation = { path: string; method: 'POST' | 'PUT' | 'DELETE'; body: object; label: string; guest?: number };
const isActive = (task: Task) => task.data?.status !== 'stopped';
const needsPolling = (task: Task) => isActive(task) || !!task.data?.more_log;
const taskState = (task: Task) => isActive(task) ? '运行中' : task.data?.exitstatus === 'OK' ? '已完成' : '失败';
const date = (seconds?: number) => seconds ? formatTime(new Date(seconds * 1000).toISOString()) : '—';
const capacity = (bytes: number) => bytes ? (bytes >= 2 ** 30 ? (bytes / 2 ** 30).toFixed(1) + ' GiB' : (bytes / 2 ** 20).toFixed(1) + ' MiB') : '0 GiB';

export function usePVETasks() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [revision, setRevision] = useState(0);
  const polling = tasks.some(needsPolling);
  const changed = () => setRevision(previous => previous + 1);
  const track: Track = task => setTasks(previous => [task, ...previous.filter(item => item.upid !== task.upid || item.nodePath !== task.nodePath)]);
  const poll = useEffectEvent((signal: AbortSignal, pending: Set<string>) => {
    for (const task of tasks.filter(needsPolling)) {
      const { nodePath, upid } = task;
      const key = nodePath + '/' + upid;
      if (pending.has(key)) continue;
      pending.add(key);
      const update = (data?: PVETask, error?: string) => {
        if (signal.aborted) return;
        setTasks(previous => previous.map(item => item.upid === upid && item.nodePath === nodePath
          ? { ...item, data: data ?? item.data, error }
          : item));
        if (data?.status === 'stopped' && isActive(task)) changed();
      };
      const previous = task.data?.log ?? [];
      const query = previous.length ? '?start=' + previous.length : '';
      void api<PVETask>(nodePath + '/tasks/' + encodeURIComponent(upid) + query, 'GET', undefined, signal)
        .then(data => update({ ...data, log: previous.concat(data.log) }), error => update(undefined, message(error)))
        .finally(() => pending.delete(key));
    }
  });
  useEffect(() => {
    if (!polling) return;
    const request = new AbortController();
    const pending = new Set<string>();
    poll(request.signal, pending);
    const timer = window.setInterval(() => poll(request.signal, pending), 1_500);
    return () => { request.abort(); window.clearInterval(timer); };
  }, [polling]);
  return { tasks, revision, changed, track };
}

function TaskLog({ task }: { task: Task }) {
  return <section className="pve-task-log" aria-label="PVE 任务日志">
    <p className="pve-task-state" role="status">{task.label} · {taskState(task)}{task.data?.exitstatus && ' · ' + task.data.exitstatus}</p>
    {task.error && <p className="status-note warning" role="status">日志读取失败，正在重试 · {task.error}</p>}
    <pre className="log-box" aria-label="任务日志内容" tabIndex={0}>{task.data?.log.map(line => line.t).join('\n') || (isActive(task) ? '等待 PVE 输出日志…' : '暂无日志')}</pre>
  </section>;
}

export function PVETaskBanner({ tasks }: { tasks: Task[] }) {
  const [selected, setSelected] = useState<Task>();
  const detail = tasks.find(task => task.upid === selected?.upid && task.nodePath === selected.nodePath);
  if (!tasks.length) return null;
  const active = tasks.filter(isActive);
  return <div className="task-banner">
    {(active.length ? active : tasks.slice(0, 1)).map(task => <div className="task-banner-row" key={task.nodePath + '/' + task.upid}>
      <span role="status"><strong>{task.label}</strong> · {taskState(task)}{task.guest !== undefined && ' · VMID ' + task.guest}</span>
      <button className="op-btn" onClick={() => setSelected(task)}>查看日志</button>
    </div>)}
    {detail && <Modal title="PVE 任务日志" subtitle={detail.upid} close={() => setSelected(undefined)}>
      <div className="modal-body"><TaskLog task={detail} /></div>
    </Modal>}
  </div>;
}

function usePVERead<T>(path: string, revision: number) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>();
  useEffect(() => {
    if (!path) return;
    const request = new AbortController();
    void api<T>(path, 'GET', undefined, request.signal).then(data => {
      if (!request.signal.aborted) setResult({ path, data });
    }, error => {
      if (!request.signal.aborted) setResult({ path, error: message(error) });
    });
    return () => request.abort();
  }, [path, revision]);
  return result?.path === path ? result : undefined;
}

function ReadState({ result, empty }: { result?: { data?: unknown[]; error?: string }; empty: string }) {
  if (result?.data?.length) return null;
  if (result?.error) return <p className="status-note error" role="alert">{result.error}</p>;
  return <p className="empty compact" role="status">{result ? empty : '正在读取…'}</p>;
}

function BackupList({ items, disabled, locked, submit, confirm }: {
  items: PVEBackup[]; disabled: boolean; locked?: boolean; submit: (mutation: Mutation) => void; confirm: (mutation: Mutation, detail: string) => void;
}) {
  function actions(backup: PVEBackup) {
    const body = { storage: backup.storage, volid: backup.volid };
    return <div className="op-group">
      <button className="op-btn" disabled={disabled || locked} onClick={() => submit({
        path: '/backups/protect', method: 'PUT', body: { ...body, protected: !backup.protected },
        label: backup.protected ? '取消备份保护' : '保护备份', guest: backup.vmid,
      })}>{backup.protected ? '取消保护' : '保护'}</button>
      <button className="op-btn danger" disabled={disabled || locked || backup.protected} onClick={() => confirm({
        path: '/backups', method: 'DELETE', body: { ...body, confirmed: true }, label: '删除备份', guest: backup.vmid,
      }, backup.volid)}>删除</button>
    </div>;
  }

  return <>
    <div className="backup-table"><table>
      <thead><tr><th>备份归档</th><th>VMID</th><th>大小</th><th>创建时间</th><th>保护</th><th>操作</th></tr></thead>
      <tbody>{items.map(backup => <tr key={backup.volid}>
        <td><strong className="archive-name mono">{backup.volid}</strong>
          {(backup.format || backup.notes) && <p className="vm-sub">{[backup.format, backup.notes].filter(Boolean).join(' · ')}</p>}</td>
        <td>{backup.vmid || '—'}</td><td>{capacity(backup.size)}</td><td>{date(backup.ctime)}</td>
        <td>{backup.protected ? <span className="lock-tag">已保护</span> : '—'}</td><td>{actions(backup)}</td>
      </tr>)}</tbody>
    </table></div>
    <div className="backup-cards">{items.map(backup => <article className="vm-card" key={backup.volid}>
      <strong className="archive-name mono">{backup.volid}</strong>
      <p className="vm-sub">{[backup.vmid && 'VMID ' + backup.vmid, backup.format, capacity(backup.size), date(backup.ctime)].filter(Boolean).join(' · ')}</p>
      {backup.notes && <p className="description">{backup.notes}</p>}
      {backup.protected && <span className="lock-tag">已保护</span>}
      {actions(backup)}
    </article>)}</div>
  </>;
}

function timestampName() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return 'hl_' + now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) +
    '_' + [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('');
}

interface ProtectionProps {
  nodePath: string; revision: number; tasks: Task[]; track: Track; changed: () => void; auditChanged: () => void;
}

export function PVEProtection({ nodePath, revision, tasks, track, changed, auditChanged, guest, close }: ProtectionProps & {
  guest?: Guest; close?: () => void;
}) {
  const [tab, setTab] = useState<Tab>('snapshots');
  const [snapname, setSnapname] = useState('');
  const [storageChoice, setStorageChoice] = useState('');
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [confirmation, setConfirmation] = useState<{ mutation: Mutation; detail: string }>();
  const guestPath = guest ? '/' + guest.kind + '/' + guest.vmid : '';
  const showSnapshots = guest && tab === 'snapshots';
  const showBackups = !showSnapshots;
  const snapshotRows = usePVERead<PVESnapshot[]>(showSnapshots ? nodePath + guestPath + '/snapshots' : '', revision);
  const storages = usePVERead<PVEStorage[]>(showBackups ? nodePath + '/storages' : '', revision);
  const backupRows = usePVERead<PVEBackup[]>(showBackups ? nodePath + '/backups' + (guest ? '?vmid=' + guest.vmid : '') : '', revision);
  const target = storages?.data?.find(store => store.storage === storageChoice) ?? storages?.data?.[0];
  const activeBackup = guest && tasks.find(task => task.guest === guest.vmid && task.label === 'vzdump 备份');
  const disabled = pending || !!confirmation;

  async function submit(mutation: Mutation) {
    if (submitting.current || (guest?.locked && ['回滚快照', '删除快照', '删除备份', '保护备份', '取消备份保护'].includes(mutation.label))) return;
    submitting.current = true;
    setPending(true); setError(''); setFeedback(''); setConfirmation(undefined);
    try {
      const result = await api<PVEAccepted>(nodePath + mutation.path, mutation.method, mutation.body);
      if (result.upid) track({ upid: result.upid, nodePath, guest: mutation.guest, label: mutation.label });
      setFeedback(mutation.label + (result.upid ? '已提交' : '已完成'));
      changed();
    } catch (e) {
      setError(message(e));
    } finally {
      submitting.current = false;
      setPending(false);
      auditChanged();
    }
  }

  function confirm(mutation: Mutation, detail: string) {
    setError(''); setFeedback('');
    setConfirmation({ mutation, detail });
  }

  function createSnapshot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!guest) return;
    const values = new FormData(event.currentTarget);
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(snapname) || snapname.toLowerCase() === 'current') {
      setError('快照名称须以字母开头，最多 40 个字符，可使用字母、数字、下划线和连字符。current 为保留名称。');
      return;
    }
    void submit({ path: guestPath + '/snapshots', method: 'POST', label: '创建快照', guest: guest.vmid,
      body: { snapname, description: values.get('description'), ...(guest.kind === 'qemu' && { vmstate: values.has('vmstate') }) },
    });
  }

  function createBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!guest || !target) return;
    const values = new FormData(event.currentTarget);
    void submit({ path: guestPath + '/backups', method: 'POST', label: 'vzdump 备份', guest: guest.vmid,
      body: { storage: target.storage, mode: values.get('mode'), compress: values.get('compress'), notes: values.get('notes'), protected: values.has('protected') },
    });
  }

  const controls = <>
    {error && <p className="status-note error" role="alert">{error}</p>}
    {feedback && <p className="status-note success" role="status">{feedback}</p>}
  </>;
  const confirmationPanel = confirmation && <section className="status-note warning pve-confirm" aria-label={'确认' + confirmation.mutation.label}>
    <p><strong>确认{confirmation.mutation.label}？</strong> {confirmation.detail}</p>
    {confirmation.mutation.label === '回滚快照' && <p>实例将恢复到此快照，快照之后的更改会丢失。</p>}
    <div className="op-group">
      <button className="btn" autoFocus onClick={() => setConfirmation(undefined)}>取消</button>
      <button className="btn danger" disabled={guest?.locked && ['回滚快照', '删除快照', '删除备份'].includes(confirmation.mutation.label)}
        onClick={() => void submit(confirmation.mutation)}>确认操作</button>
    </div>
  </section>;

  const snapshots = showSnapshots && <div className="pve-protection-content">
    {guest.locked && <p className="status-note warning">已开启核心锁定，快照回滚与删除已禁用。仍可创建快照和 snapshot 模式备份。</p>}
    <form className="sec-box pve-protection-form" onSubmit={createSnapshot}>
      <div className="pve-section-head"><h3>创建快照</h3>
        <button className="op-btn" type="button" onClick={() => setSnapname(timestampName())}>填入时间戳名称</button></div>
      <div className="pve-fields">
        <label>快照名称<input required maxLength={40} pattern="[A-Za-z][A-Za-z0-9_\-]{0,39}" value={snapname} onChange={e => setSnapname(e.target.value)} /></label>
        <label>描述（选填）<input name="description" /></label>
      </div>
      {guest.kind === 'qemu' && <label className="check"><input name="vmstate" type="checkbox" />包含内存状态</label>}
      <div><button className="btn primary" disabled={disabled}>创建快照</button></div>
    </form>
    {controls}
    <section className="pve-protection-content"><h3>快照列表</h3>
      <ReadState result={snapshotRows} empty="暂无快照" />
      {snapshotRows?.data?.map(snapshot => <article className="pve-snapshot" key={snapshot.name}>
        <div><strong className="mono">{snapshot.name}</strong>{' '}
          {snapshot.name === 'current' ? <span className="kind-tag">当前状态</span> : <span className="kind-tag">{snapshot.vmstate ? '含内存' : '仅磁盘'}</span>}
          {(snapshot.snaptime || snapshot.parent) && <p className="vm-sub">{[snapshot.snaptime && date(snapshot.snaptime), snapshot.parent && '父快照 ' + snapshot.parent].filter(Boolean).join(' · ')}</p>}
          {snapshot.name !== 'current' && snapshot.description && <p className="description">{snapshot.description}</p>}
        </div>
        {snapshot.name !== 'current' && <div className="op-group">
          <button className="op-btn warn" disabled={disabled || guest.locked} onClick={() => confirm({
            path: guestPath + '/snapshots/' + encodeURIComponent(snapshot.name) + '/rollback', method: 'POST',
            body: { confirmed: true }, label: '回滚快照', guest: guest.vmid,
          }, snapshot.name)}>回滚</button>
          <button className="op-btn danger" disabled={disabled || guest.locked} onClick={() => confirm({
            path: guestPath + '/snapshots/' + encodeURIComponent(snapshot.name), method: 'DELETE',
            body: { confirmed: true }, label: '删除快照', guest: guest.vmid,
          }, snapshot.name)}>删除</button>
        </div>}
        {confirmation?.detail === snapshot.name && confirmationPanel}
      </article>)}
    </section>
  </div>;

  const backups = showBackups && <div className="pve-protection-content">
    <ReadState result={storages} empty="当前节点没有可用的备份存储" />
    {guest ? <>
      <form className="sec-box pve-protection-form" onSubmit={createBackup}>
        <h3>创建 vzdump 备份</h3>
        <div className="pve-fields">
          <label>目标存储<select required value={target?.storage ?? ''} onChange={e => setStorageChoice(e.target.value)}>
            {!target && <option value="">暂无可用存储</option>}
            {storages?.data?.map(store => <option value={store.storage} key={store.storage}>{store.storage} · 可用 {capacity(store.avail)}</option>)}
          </select></label>
          <label>备份模式<select key={String(guest.locked)} name="mode" defaultValue="snapshot">
            <option value="snapshot">snapshot · 快照</option><option value="suspend" disabled={guest.locked}>suspend · 挂起</option><option value="stop" disabled={guest.locked}>stop · 停机</option>
          </select></label>
          <label>压缩<select name="compress" defaultValue="zstd">
            <option>zstd</option><option>lzo</option><option>gzip</option><option value="0">0 · 无压缩</option>
          </select></label>
          <label>备注（选填）<input name="notes" /></label>
        </div>
        <label className="check"><input type="checkbox" name="protected" />保护此备份</label>
        <div><button className="btn primary" disabled={disabled || !target || !!(activeBackup && isActive(activeBackup))}>开始备份</button></div>
      </form>
      {activeBackup && <TaskLog task={activeBackup} />}
    </> : !!storages?.data?.length && <div className="storage-strip" aria-label="备份存储容量">
      {storages.data.map(store => <article className="stat" key={store.storage}>
        <p className="stat-k">{store.storage} · {store.type}</p>
        <p className="stat-v">{capacity(store.used)} / {capacity(store.total)}</p>
        {store.total > 0 && <progress aria-label={store.storage + ' 已用容量'} value={Math.min(store.used, store.total)} max={store.total} />}
        <p className="stat-sub">可用 {capacity(store.avail)}</p>
      </article>)}
    </div>}
    {controls}
    <section className="pve-protection-content"><h3>备份归档</h3>
      {confirmationPanel}
      <ReadState result={backupRows} empty="暂无备份归档" />
      {!!backupRows?.data?.length && <BackupList items={backupRows.data} disabled={disabled} locked={guest?.locked} submit={submit} confirm={confirm} />}
    </section>
  </div>;

  if (!guest || !close) return backups;
  return <Modal title="快照 / 备份" subtitle={guest.kind.toUpperCase() + ' ' + guest.vmid + ' · ' + (guest.name || '未命名')} close={close}>
    <div className="modal-body">
      <div className="tabs pve-view-tabs" role="group" aria-label="快照与备份">
        <button className={'tab ' + (tab === 'snapshots' ? 'active' : '')} aria-pressed={tab === 'snapshots'}
          onClick={() => { setTab('snapshots'); setConfirmation(undefined); setError(''); setFeedback(''); }}>快照管理</button>
        <button className={'tab ' + (tab === 'backups' ? 'active' : '')} aria-pressed={tab === 'backups'}
          onClick={() => { setTab('backups'); setConfirmation(undefined); setError(''); setFeedback(''); }}>vzdump 备份</button>
      </div>
      {snapshots}{backups}
    </div>
  </Modal>;
}
