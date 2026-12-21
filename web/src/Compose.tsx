import { useCallback, useEffect, useRef, useState } from 'react';
import { api, message, servicePath, type ComposeProject, type ComposeRunResult, type Service } from './api';
import { Modal } from './ServiceForm';
import { Spinner } from './PVE';

type Action = 'pull' | 'up';
const actionNames: Record<Action, string> = { pull: 'Pull 拉取镜像', up: '启动部署' };

export function ComposeManager({ service, toast, refreshAudit }: {
  service: Service;
  toast: (text: string, kind?: 'error') => void;
  refreshAudit: () => Promise<void>;
}) {
  const [projects, setProjects] = useState<ComposeProject[]>();
  const [disabled, setDisabled] = useState('');
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [content, setContent] = useState('');
  const [saved, setSaved] = useState('');
  const [output, setOutput] = useState('');
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState<{ action: Action; locked: string[] }>();
  const gutter = useRef<HTMLPreElement>(null);
  const outputBox = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const box = outputBox.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [output]);
  const project = projects?.find(p => p.id === selected);
  const dirty = content !== saved;

  const loadFile = useCallback(async (id: string) => {
    setBusy('load'); setError('');
    try {
      const data = await api<{ content: string }>(servicePath(service.id) + '/compose/file?project=' + encodeURIComponent(id));
      setContent(data.content); setSaved(data.content);
    } catch (e) { setError(message(e)); }
    finally { setBusy(''); }
  }, [service.id]);

  useEffect(() => {
    void (async () => {
      try {
        const data = await api<{ projects: ComposeProject[] }>(servicePath(service.id) + '/compose/projects');
        setProjects(data.projects);
        if (data.projects.length) {
          setSelected(data.projects[0].id);
          await loadFile(data.projects[0].id);
        }
      } catch (e) {
        const text = message(e);
        if (text.includes('尚未配置 SSH')) setDisabled(text); else setError(text);
        setProjects([]);
      }
    })();
  }, [loadFile]);

  async function save() {
    if (!project) return;
    setBusy('save'); setError('');
    try {
      await api(servicePath(service.id) + '/compose/file', 'PUT', { project: project.id, content });
      setSaved(content);
      setOutput('校验通过，已保存。旧版备份为 ' + project.path + '.bak');
      toast('Compose 已保存 · ' + project.name);
      await refreshAudit();
    } catch (e) {
      const payload = (e as { payload?: { output?: string } }).payload;
      setError(message(e));
      if (payload?.output) setOutput(payload.output);
      toast('保存失败 · ' + message(e), 'error');
    } finally { setBusy(''); }
  }

  async function run(action: Action, confirmed: boolean) {
    if (!project) return;
    setBusy(action); setError(''); setConfirm(undefined);
    setOutput('正在执行 docker compose ' + (action === 'pull' ? 'pull' : 'up -d') + ' …');
    try {
      const result = await api<ComposeRunResult>(servicePath(service.id) + '/compose/' + action, 'POST',
        { project: project.id, confirmed }, undefined, action === 'pull' ? 11 * 60_000 : 6 * 60_000);
      setOutput(result.output || '完成（无输出）');
      toast(actionNames[action] + '完成 · ' + project.name);
    } catch (e) {
      const payload = (e as { payload?: { output?: string; needs_confirmation?: boolean; locked_containers?: string[] } }).payload;
      if (payload?.needs_confirmation) {
        setOutput('');
        setConfirm({ action, locked: payload.locked_containers ?? [] });
        return;
      }
      setError(message(e));
      if (payload?.output) setOutput(payload.output);
      toast(actionNames[action] + '失败', 'error');
    } finally {
      setBusy('');
      await refreshAudit();
    }
  }

  async function ps() {
    if (!project) return;
    setBusy('ps');
    try {
      const result = await api<ComposeRunResult>(servicePath(service.id) + '/compose/ps?project=' + encodeURIComponent(project.id));
      setOutput(result.output || '（无容器）');
    } catch (e) {
      const payload = (e as { payload?: { output?: string } }).payload;
      setError(message(e));
      if (payload?.output) setOutput(payload.output);
    } finally { setBusy(''); }
  }

  if (disabled) return <div className="compose-disabled">
    <p className="status-note warning" role="status">{disabled}</p>
    <p className="note-right">点右上角「配置」，在 SSH 区填写飞牛的 SSH 账号和密码（通常为 root）后，
      即可在这里编辑 Compose、Pull 镜像和启动部署。密码加密存储，LanDeck 将能以该账号在飞牛上执行
      docker compose 操作，仅限可信局域网。</p>
  </div>;
  if (!projects) return <p className="empty compact" role="status"><Spinner /> 正在读取 Compose 项目…</p>;
  if (!projects.length) return <>
    {error && <p className="status-note error mb-3" role="alert">{error}</p>}
    <p className="empty compact">允许的根目录下没有发现 compose 项目</p></>;

  const lines = content.split('\n').length;
  return <div className="compose-manager">
    {error && <p className="status-note error mb-3" role="alert">{error}</p>}
    <div className="toolbar compose-toolbar">
      <label className="compose-project-picker">项目
        <select aria-label="Compose 项目" value={selected} disabled={!!busy}
          onChange={e => {
            if (dirty && !window.confirm('当前文件有未保存修改，切换项目将丢弃这些修改，继续？')) return;
            setSelected(e.target.value); setOutput(''); void loadFile(e.target.value);
          }}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.dir}</option>)}
        </select>
      </label>
      {project && <span className="compose-meta mono">{project.path}
        {project.services.length > 0 && ' · 服务：' + project.services.join('、')}
        {project.locked_containers?.length ? ' · 核心锁定：' + project.locked_containers.join('、') : ''}
      </span>}
    </div>
    <div className="compose-editor">
      <pre className="compose-gutter" ref={gutter} aria-hidden="true">
        {Array.from({ length: lines }, (_, i) => i + 1).join('\n')}
      </pre>
      <textarea className="compose-text" aria-label="Compose 文件内容" spellCheck={false}
        value={content} disabled={busy === 'load'}
        onChange={e => setContent(e.target.value)}
        onScroll={e => { if (gutter.current) gutter.current.scrollTop = e.currentTarget.scrollTop; }} />
    </div>
    <div className="compose-actions">
      <button className="btn primary" disabled={!dirty || !!busy} onClick={() => void save()}>
        {busy === 'save' ? <><Spinner /> 校验保存中…</> : '保存（先校验）'}{dirty ? ' *' : ''}</button>
      <button className="btn" disabled={!!busy || dirty} title={dirty ? '先保存修改' : undefined}
        onClick={() => setConfirm({ action: 'pull', locked: project?.locked_containers ?? [] })}>
        {busy === 'pull' ? <><Spinner /> Pull 中…</> : 'Pull 拉取镜像'}</button>
      <button className="btn" disabled={!!busy || dirty} title={dirty ? '先保存修改' : undefined}
        onClick={() => setConfirm({ action: 'up', locked: project?.locked_containers ?? [] })}>
        {busy === 'up' ? <><Spinner /> 部署中…</> : '启动部署 up -d'}</button>
      <button className="btn" disabled={!!busy} onClick={() => void ps()}>容器状态 ps</button>
      {dirty && <span className="note-right">有未保存修改，保存后才能 Pull / 部署</span>}
    </div>
    {output && <pre className="compose-output" ref={outputBox} aria-label="命令输出">{output}</pre>}
    {confirm && project && <Modal small title={'确认' + actionNames[confirm.action]} close={() => setConfirm(undefined)}>
      <div className="modal-body">
        <p>项目 <strong>{project.name}</strong>（{project.dir}）</p>
        {confirm.action === 'pull'
          ? <p className="note-right">将拉取 compose 中声明的镜像新版，不会重启正在运行的容器；部署后才生效。</p>
          : <p className="note-right">将执行 docker compose up -d：按当前文件创建/更新容器，配置或镜像变化的容器会被重建，服务可能短暂中断。</p>}
        {confirm.locked.length > 0 &&
          <p className="note-right">该项目包含核心锁定容器（{confirm.locked.join('、')}），部署可能重启它们。</p>}
      </div>
      <div className="modal-foot justify-end">
        <button className="btn" onClick={() => setConfirm(undefined)}>取消</button>
        <button className="btn primary" onClick={() => void run(confirm.action, true)}>确认执行</button>
      </div>
    </Modal>}
  </div>;
}
