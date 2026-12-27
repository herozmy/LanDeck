import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fnosPath, message, type Service } from '../../shared/api';
import { Modal } from '../../shared/Modal';
import { ImageUpdateModal } from './FNOSImages';
import { FNOSDirectoryPicker } from './FNOSDirectoryPicker';

interface Project { name: string; folder: string; config_files: string; status: string; task: string; containers: { running: number; total: number } }
interface ComposeTask { project: string; action?: string; logs: string[]; done: boolean; error?: string }
type ProjectAction = 'start' | 'restart' | 'stop' | 'pull';
const projectActionNames: Record<string, string> = {
  start: '启动项目', restart: '重启项目', stop: '停止项目', pull: '更新镜像', deploy: '部署项目',
};
const example = ['services:', '  web:', '    image: nginx:alpine', '    ports:', '      - "8088:80"', '    restart: unless-stopped', ''].join('\n');

export function FNOSCompose({ service, changed, active, onDirtyChange }: {
  service: Service; changed: () => void; active: boolean; onDirtyChange?: (dirty: boolean) => void;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [content, setContent] = useState(example);
  const [saved, setSaved] = useState(example);
  const [revision, setRevision] = useState('');
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [task, setTask] = useState<ComposeTask | null>(null);
  const [confirm, setConfirm] = useState<'deploy' | 'discard' | ProjectAction>();
  const [browse, setBrowse] = useState(false);
  const [nextProject, setNextProject] = useState('');
  const loadID = useRef(0);
  const taskDone = useRef(false);
  const logs = useRef<HTMLPreElement>(null);
  const base = fnosPath(service.id);
  const current = projects.find(project => project.name === selected);
  const dirty = content !== saved;
  const busy = pending || !!task && !task.done;
  const readOnly = !!current && (current.containers.running > 0 || !!current.task || current.status === 'doing');

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const list = await api<Project[]>(base + '/compose', 'GET', undefined, signal);
    if (!signal?.aborted) setProjects(list);
  }, [base]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch(e => { if (!controller.signal.aborted) setError(message(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); loadID.current++; };
  }, [refresh]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let polling = false;
    const poll = async () => {
      if (document.hidden || polling) return;
      polling = true;
      try {
        const result = await api<ComposeTask | null>(base + '/compose-task', 'GET', undefined, controller.signal);
        if (controller.signal.aborted) return;
        setTask(result);
        if (result?.done && !taskDone.current) {
          taskDone.current = true;
          await refresh(controller.signal);
        }
      } catch (e) { if (!controller.signal.aborted) setError(message(e)); }
      finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(poll, 2_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort(); window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [active, base, refresh]);

  useEffect(() => { if (logs.current) logs.current.scrollTop = logs.current.scrollHeight; }, [task?.logs.length]);
  useEffect(() => {
    if (!dirty) return;
    onDirtyChange?.(true);
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => {
      onDirtyChange?.(false);
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty, onDirtyChange]);

  async function select(project: string) {
    const id = ++loadID.current;
    setError(''); setNotice('');
    if (!project) { setSelected(''); setName(''); setFolder(''); setContent(example); setSaved(example); setRevision(''); return; }
    setPending(true);
    try {
      const value = await api<{ content: string; revision: string }>(base + '/compose/' + encodeURIComponent(project));
      if (id !== loadID.current) return;
      setSelected(project); setName(project); setContent(value.content); setSaved(value.content); setRevision(value.revision);
    } catch (e) { if (id === loadID.current) setError(message(e)); }
    finally { if (id === loadID.current) setPending(false); }
  }

  function choose(project: string) {
    if (dirty) { setNextProject(project); setConfirm('discard'); }
    else void select(project);
  }

  async function save() {
    setPending(true); setError(''); setNotice('');
    try {
      const result = await api<{ revision: string }>(base + '/compose/' + encodeURIComponent(name), 'PUT',
        { content, revision, folder: selected ? '' : folder, create: !selected });
      setRevision(result.revision); setSaved(content); setSelected(name); setNotice('Compose 已保存，可以部署。');
      changed();
      await refresh();
    } catch (e) { setError(message(e)); }
    finally { setPending(false); }
  }

  async function deploy() {
    setPending(true); setError(''); setNotice('');
    try {
      await api(base + '/compose/' + encodeURIComponent(selected) + '/deploy', 'POST', { confirmed: true, revision });
      taskDone.current = false;
      setTask({ project: selected, done: false, logs: [] });
      changed();
    } catch (e) { setError(message(e)); }
    finally { setPending(false); setConfirm(undefined); }
  }

  async function power(action: Exclude<ProjectAction, 'pull'>) {
    setPending(true); setError(''); setNotice('');
    try {
      await api(base + '/compose/' + encodeURIComponent(selected) + '/power', 'POST', { action, confirmed: true });
      taskDone.current = false;
      setTask({ project: selected, action, done: false, logs: [] });
      changed();
    } catch (e) { setError(message(e)); }
    finally { setPending(false); setConfirm(undefined); }
  }

  return <section className="fnos-compose" aria-label="Docker Compose 项目">
    <div className="toolbar">
      <label>Compose 项目<select value={selected} disabled={loading || busy} onChange={e => choose(e.target.value)}>
        <option value="">新建项目</option>
        {projects.map(project => <option key={project.name} value={project.name}>{project.name} · {project.containers.running || 0}/{project.containers.total || 0} 运行中</option>)}
      </select></label>
      <button className="btn" disabled={loading || busy} onClick={() => { void refresh().catch(e => setError(message(e))); }}>刷新项目</button>
      {!!selected && <button className="btn" disabled={busy} onClick={() => choose(selected)}>重新读取</button>}
    </div>
    {loading && <p role="status">正在读取 Compose 项目…</p>}
    {error && <p className="status-note error" role="alert">{error}</p>}
    {notice && <p className="status-note success" role="status">{notice}</p>}
    {!selected && <div className="compose-fields">
      <label>项目名称<input value={name} disabled={busy} maxLength={128} pattern="[a-z0-9][a-z0-9_-]*" placeholder="my-app" onChange={e => setName(e.target.value)} /></label>
      <div className="compose-directory-field"><label>NAS 项目目录<input value={folder} disabled={busy} className="mono" placeholder="/vol1/1000/my-app" onChange={e => setFolder(e.target.value)} /></label><button className="btn" disabled={busy} onClick={() => setBrowse(true)}>浏览目录…</button></div>
      <p className="note-right">填写 NAS 上已有的独立目录，父目录须未被其他 Compose 项目使用。相对挂载路径以此目录为准。</p>
    </div>}
    {current && <p className="vm-sub mono">{current.config_files}</p>}
    {readOnly && <p className="status-note warning">项目正在运行或执行任务。请在飞牛中停止项目，刷新后编辑。</p>}
    <label className="compose-source">Compose YAML<textarea className="mono compose-editor" aria-label="Compose YAML" spellCheck={false}
      value={content} readOnly={readOnly} disabled={busy || loading} onChange={e => setContent(e.target.value)} /></label>
    <div className="actions">
      <button className="btn primary" disabled={busy || loading || readOnly || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(name) || !content.trim() || (!selected && !folder)} onClick={() => void save()}>{pending ? '提交中…' : '保存 Compose'}</button>
      <button className="btn" disabled={busy || loading || !selected || dirty || !revision || !!current?.task || current?.status === 'doing'} onClick={() => setConfirm('deploy')}>部署项目</button>
      {current && <button className="btn" disabled={busy || loading || dirty || !revision || !!current.task || current.status === 'doing'} onClick={() => setConfirm('pull')}>更新镜像</button>}
      {current && <button className="btn" disabled={busy || loading || !!current.task || current.status === 'doing' || current.containers.total > 0 && current.containers.running >= current.containers.total} onClick={() => setConfirm('start')}>启动项目</button>}
      {current && <button className="btn" disabled={busy || loading || !!current.task || current.status === 'doing' || current.containers.running === 0} onClick={() => setConfirm('restart')}>重启项目</button>}
      {current && <button className="btn danger" disabled={busy || loading || !!current.task || current.status === 'doing' || current.containers.running === 0} onClick={() => setConfirm('stop')}>停止项目</button>}
      {dirty && <span className="vm-sub" role="status">有未保存的修改</span>}
    </div>
    {task && <section className="compose-task" aria-label="Compose 部署日志">
      <p role="status">{task.project} · {task.done ? task.error ? '操作异常' : task.action === 'pull' ? '更新请求已提交' : '操作完成' : '正在' + (task.action ? projectActionNames[task.action as ProjectAction] : '部署') + '…'}</p>
      {task.done && task.action === 'pull' && !task.error && <p className="note-right">飞牛正在后台处理镜像更新，请在 Docker 镜像页查看进度；已有镜像升级会重建全部关联容器。</p>}
      {task.error && <p className="status-note error" role="alert">{task.error}</p>}
      <pre ref={logs} className="compose-logs" tabIndex={0}>{task.logs.join('\n') || '等待飞牛部署日志…'}</pre>
    </section>}
    {browse && <FNOSDirectoryPicker base={base} initial={folder} close={() => setBrowse(false)} choose={setFolder} changed={changed} />}
    {confirm === 'pull' && <ImageUpdateModal endpoint={base + '/compose/' + encodeURIComponent(selected) + '/pull'} revision={revision} close={() => setConfirm(undefined)} accepted={() => {
      taskDone.current = false; setTask({ project: selected, action: 'pull', done: false, logs: [] }); changed();
    }} />}
    {confirm && confirm !== 'pull' && <Modal small title={confirm === 'deploy' ? '确认部署 Compose' : confirm === 'discard' ? '放弃未保存修改' : '确认' + projectActionNames[confirm]} close={() => { if (!pending) setConfirm(undefined); }}>
      <div className="modal-body"><p>{confirm === 'deploy' ? '部署 ' + selected + '，飞牛将拉取镜像并创建或重建项目容器。' : confirm === 'discard' ? '切换后将丢弃当前编辑内容。' : confirm === 'stop' ? '停止项目 ' + selected + ' 中的全部容器。' : confirm === 'restart' ? '重启项目 ' + selected + ' 中的全部容器。' : '启动项目 ' + selected + ' 中尚未运行的容器。'}</p></div>
      <div className="modal-foot justify-end">
        <button className="btn" disabled={pending} onClick={() => setConfirm(undefined)}>取消</button>
        <button className={confirm === 'stop' || confirm === 'discard' ? 'btn danger' : 'btn primary'} disabled={pending} onClick={() => { if (confirm === 'deploy') void deploy(); else if (confirm === 'discard') { setConfirm(undefined); void select(nextProject); } else void power(confirm); }}>{pending ? '提交中…' : '确认'}</button>
      </div>
    </Modal>}
  </section>;
}
