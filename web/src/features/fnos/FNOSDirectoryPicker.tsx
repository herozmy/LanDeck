import { useCallback, useEffect, useRef, useState } from 'react';
import { api, message } from '../../shared/api';
import { Modal } from '../../shared/Modal';
interface Directory { name: string; path: string; selectable: boolean; reason?: string }
interface DirectoryList { path: string; current?: Directory; directories: Directory[] }
export function FNOSDirectoryPicker({ base, initial, close, choose, changed }: {
  base: string; initial: string; close: () => void; choose: (path: string) => void; changed: () => void;
}) {
  const [list, setList] = useState<DirectoryList>({ path: '', directories: [] });
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async (path: string) => {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setLoading(true); setError('');
    try {
      const result = await api<DirectoryList>(base + '/directories?path=' + encodeURIComponent(path), 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) setList(result);
    } catch (e) { if (!controller.signal.aborted) setError(message(e)); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  }, [base]);
  useEffect(() => { void load(/^\/vol[1-9][0-9]*(\/|$)/.test(initial) ? initial : ''); return () => request.current?.abort(); }, [initial, load]);
  async function mkdir() {
    if (pending || !name.trim()) return; setPending(true); setError('');
    try {
      const result = await api<{ path: string }>(base + '/directories', 'POST', { path: list.path, name });
      setCreating(false); setName(''); changed(); await load(result.path);
    } catch (e) { setError(message(e)); }
    finally { setPending(false); }
  }
  const parts = list.path.split('/').filter(Boolean);
  return <Modal title="选择 NAS 项目目录" className="directory-picker" close={() => { if (!pending) close(); }}>
    <div className="modal-body">
      <p className="vm-sub">选择独立目录。已有 Compose 目录及其上下级不能作为新项目目录。</p>
      <nav className="directory-breadcrumb" aria-label="目录路径"><button className="btn" disabled={loading || pending} onClick={() => void load('')}>NAS 卷</button>
        {parts.map((part, i) => <button className="btn mono" disabled={loading || pending} key={i} onClick={() => void load('/' + parts.slice(0, i + 1).join('/'))}>{part}</button>)}</nav>
      <div className="actions"><button className="btn" disabled={!list.path || loading || pending} onClick={() => void load(parts.length === 1 ? '' : '/' + parts.slice(0, -1).join('/'))}>返回上级</button>
        <button className="btn" disabled={loading || pending} onClick={() => void load(list.path)}>刷新目录</button>
        <button className="btn" disabled={!list.path || loading || pending} onClick={() => setCreating(value => !value)}>新建子目录</button></div>
      {creating && <form className="directory-create" onSubmit={e => { e.preventDefault(); void mkdir(); }}><label>子目录名称<input autoFocus maxLength={255} value={name} disabled={pending} onChange={e => setName(e.target.value)} /></label>
        <button className="btn primary" disabled={pending || !name || name === '.' || name === '..' || name.includes(String.fromCharCode(92)) || /[/:*?"<>|\x00-\x1f]/.test(name)}>创建目录</button></form>}
      {error && <p className="status-note error" role="alert">{error}</p>}
      {loading ? <p role="status">正在读取目录…</p> : <>
        {list.current?.reason && <p className="status-note warning">{list.current.reason}</p>}
        <ul className="directory-list" aria-label="NAS 子目录">{list.directories.map(dir => <li key={dir.path}>
          <button className="directory-open" onClick={() => { setCreating(false); void load(dir.path); }} disabled={pending} aria-label={'打开目录 ' + dir.name}><span className="mono">{dir.name}</span><span aria-hidden="true">›</span></button>
          {dir.reason && <p className="vm-sub">{dir.reason}</p>}
        </li>)}</ul>
        {!list.directories.length && <p className="empty compact">没有子目录，可选择当前目录或新建子目录。</p>}
      </>}
    </div>
    <div className="modal-foot"><p className="mono directory-selected">{list.path || '请选择 NAS 卷'}</p><div className="actions"><button className="btn" disabled={pending} onClick={close}>取消</button>
      <button className="btn primary" disabled={pending || loading || !!error || !list.current?.selectable} onClick={() => { choose(list.path); close(); }}>选择此目录</button></div></div>
  </Modal>;
}
