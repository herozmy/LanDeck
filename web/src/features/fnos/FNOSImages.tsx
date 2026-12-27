import { useCallback, useEffect, useRef, useState } from 'react';
import { api, fnosPath, message, type FNOSContainer, type Service } from '../../shared/api';
import { Modal } from '../../shared/Modal';
import { formatBytes } from '../../shared/format';

interface DockerImage {
  id: string; repo_tags: string[] | null; size: number; upgradable: boolean;
  containers: FNOSContainer[]; container_count: number; status?: string; busy: boolean;
}
interface ImagePlan {
  revision?: string; token: string; blocked: boolean; requires_stop: boolean;
  images: { reference: string; action: 'imagePull' | 'imageUpgrade'; image_id?: string; containers: FNOSContainer[]; busy: boolean }[];
}
const active = (c: FNOSContainer) => !['exited', 'dead', 'created', 'stopped'].includes(c.state);
function Associations({ containers }: { containers: FNOSContainer[] }) {
  return containers.length ? <ul className="image-associations">{containers.map(c => <li key={c.id}>
    <span className="vm-name">{c.name}</span> <span className={'badge ' + (active(c) ? '' : 'stopped')}>{active(c) ? c.state === 'running' ? '运行中' : c.state || '状态未知' : '已停止'}</span>
    {c.locked && <span className="lock-tag">核心锁定</span>}
    <span className="vm-sub">{c.project ? '项目：' + c.project : '独立容器'} · {c.id.slice(0, 12)}</span>
  </li>)}</ul> : <span className="vm-sub">未使用</span>;
}

export function ImageUpdateModal({ endpoint, revision, close, accepted }: {
  endpoint: string; revision?: string; close: () => void; accepted: () => void;
}) {
  const [plan, setPlan] = useState<ImagePlan>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [stop, setStop] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setPlan(undefined); setStop(false); setError('');
    const path = revision === undefined ? endpoint.replace(/\/upgrade$/, '/preflight') : endpoint.replace(/\/pull$/, '/pull-preflight') + '?revision=' + encodeURIComponent(revision);
    void api<ImagePlan>(path, 'GET', undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) setPlan(value);
    }).catch(e => { if (!controller.signal.aborted) setError(message(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, revision, refresh]);
  async function submit() {
    if (!plan || pending || plan.blocked || plan.requires_stop && !stop) return;
    setPending(true); setError('');
    try {
      await api(endpoint, 'POST', { confirmed: true, ...(revision === undefined ? {} : { revision }), token: plan.token, stop_confirmed: stop });
      accepted(); close();
    } catch (e) { setError(message(e)); setPlan(undefined); }
    finally { setPending(false); }
  }
  return <Modal title="更新镜像 · 影响预检" className="image-preflight" close={() => { if (!pending) close(); }}>
    <div className="modal-body">
      <p>已有镜像升级会重建使用该镜像的全部容器，包含其他 Compose 项目和独立容器。</p>
      {loading && <p role="status">正在读取镜像和全部关联容器…</p>}
      {error && <p className="status-note error" role="alert">{error}</p>}
      {plan?.images.map(item => <section className="image-impact" key={item.reference}>
        <h3 className="vm-name mono">{item.reference}</h3>
        <p className="vm-sub">{item.action === 'imagePull' ? '首次拉取（imagePull）· 下载不重建容器' : '已有镜像升级（imageUpgrade）· 重建全部关联容器'}</p>
        {item.image_id && <p className="vm-sub mono">{item.image_id}</p>}
        <Associations containers={item.containers} />
        {item.busy && <p className="status-note warning">镜像正在下载或升级，请完成后重试。</p>}
      </section>)}
      {plan?.blocked && <p className="status-note error" role="alert">更新已阻断：受影响容器存在核心锁定，或镜像正在执行任务。请检查全部关联容器后重新预检。</p>}
      {plan?.requires_stop && <label className="check image-stop-confirm"><input type="checkbox" checked={stop} disabled={pending || plan.blocked} onChange={e => setStop(e.target.checked)} />先停止运行中的关联容器，升级后由飞牛重建容器</label>}
    </div>
    <div className="modal-foot justify-end">
      <button className="btn" disabled={pending || loading} onClick={() => setRefresh(value => value + 1)}>重新预检</button>
      <button className="btn" disabled={pending} onClick={close}>取消</button>
      <button className="btn primary" disabled={pending || loading || !plan || plan.blocked || plan.requires_stop && !stop} onClick={() => void submit()}>{pending ? '提交中…' : '确认更新'}</button>
    </div>
  </Modal>;
}

export function FNOSImages({ service, changed }: { service: Service; changed: () => void }) {
  const base = fnosPath(service.id);
  const [images, setImages] = useState<DockerImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [listError, setListError] = useState('');
  const [taskError, setTaskError] = useState('');
  const [modalError, setModalError] = useState('');
  const [notice, setNotice] = useState('');
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [upgrade, setUpgrade] = useState<DockerImage>();
  const [remove, setRemove] = useState<DockerImage | 'prune'>();
  const [task, setTask] = useState<{ project: string; action: string; done: boolean; error?: string; logs: string[] } | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setLoading(true);
    try { const value = await api<DockerImage[]>(base + '/images', 'GET', undefined, controller.signal); if (!controller.signal.aborted) { setImages(value); setListError(''); } }
    catch (e) { if (!controller.signal.aborted) setListError(message(e)); }
    finally { if (!controller.signal.aborted) { setLoading(false); request.current = null; } }
  }, [base]);
  useEffect(() => {
    void refresh();
    const controller = new AbortController(); let polling = false;
    const poll = async () => {
      if (document.hidden || polling) return; polling = true;
      try {
        const result = await api<typeof task>(base + '/compose-task', 'GET', undefined, controller.signal);
        if (!controller.signal.aborted) { setTask(result); setTaskError(''); }
      } catch (e) { if (!controller.signal.aborted) setTaskError(message(e)); }
      finally { polling = false; }
    };
    void poll();
    const timer = window.setInterval(poll, 2_000);
    document.addEventListener('visibilitychange', poll);
    const listTimer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 10_000);
    return () => {
      controller.abort(); request.current?.abort(); window.clearInterval(timer); window.clearInterval(listTimer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [base, refresh]);
  const busy = pending || !!task && !task.done;
  const query = search.trim().toLowerCase();
  const shown = images.filter(image => (filter === 'all' || filter === 'upgradable' && image.upgradable || filter === 'unused' && image.container_count === 0) &&
    [image.id, ...(image.repo_tags ?? [])].some(value => value.toLowerCase().includes(query)));
  const name = (image: DockerImage) => image.repo_tags?.join(', ') || image.id;
  const blockedDelete = (image: DockerImage) => image.busy || image.container_count > image.containers.length || image.containers.some(c => c.locked || active(c));
  const operations = (image: DockerImage) => <div className="op-group" role="group" aria-label={name(image) + ' 镜像操作'}>
    <button className="op-btn warn" disabled={busy || loading || !!listError || image.busy} onClick={() => setUpgrade(image)}>升级</button>
    <button className="op-btn danger" disabled={busy || loading || !!listError || blockedDelete(image)} title={blockedDelete(image) ? '存在运行中、核心锁定容器或镜像任务' : undefined} onClick={() => showRemoval(image)}>删除</button>
  </div>;
  function showRemoval(target: DockerImage | 'prune' | undefined) {
    setModalError('');
    setRemove(target);
  }
  async function deleteImages() {
    if (!remove || pending) return; setPending(true); setModalError(''); setNotice('');
    try {
      await api(base + (remove === 'prune' ? '/images/prune' : '/images/' + encodeURIComponent(remove.id) + '/remove'), 'POST', { confirmed: true });
      setNotice(remove === 'prune' ? '未使用镜像清理完成' : '镜像已删除'); showRemoval(undefined); changed(); await refresh();
    } catch (e) {
      const failure = message(e);
      if (remove === 'prune') await refresh();
      setModalError(failure);
    }
    finally { setPending(false); }
  }
  return <section className="fnos-images" aria-label="Docker 镜像管理">
    <div className="toolbar image-toolbar">
      <div className="tabs" role="group" aria-label="镜像筛选">{[['all', '全部'], ['upgradable', '可升级'], ['unused', '未使用']].map(([key, label]) =>
        <button key={key} className={'tab ' + (filter === key ? 'active' : '')} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}</div>
      <input className="search" type="search" aria-label="搜索镜像" placeholder="搜索名称、Tag 或 ID" value={search} onChange={e => setSearch(e.target.value)} />
      <button className="btn" disabled={loading || busy} onClick={() => void refresh()}>刷新镜像</button>
      <button className="btn danger" disabled={loading || busy || !!listError || images.some(image => image.busy)} onClick={() => showRemoval('prune')}>清理未使用镜像</button>
    </div>
    {loading && <p role="status">正在读取 Docker 镜像…</p>}
    {listError && <p className="status-note error" role="alert">{listError}</p>}
    {taskError && <p className="status-note warning" role="status">任务状态读取失败 · {taskError}</p>}
    {notice && <p className="status-note success" role="status">{notice}</p>}
    {!!shown.length && <>
      <div className="table-wrap image-table"><table aria-label="Docker 镜像"><thead><tr><th>镜像 / Tag / ID</th><th>体积</th><th>关联容器</th><th>更新状态</th><th>操作</th></tr></thead>
        <tbody>{shown.map(image => <tr key={image.id}><td><p className="vm-name mono">{name(image)}</p><p className="vm-sub mono">{image.id}</p></td><td>{formatBytes(image.size)}</td>
          <td><Associations containers={image.containers} /></td><td>{image.status || (image.upgradable ? '可升级' : '无已知更新')}</td><td>{operations(image)}</td></tr>)}</tbody></table></div>
      <div className="vm-cards image-cards">{shown.map(image => <article className="vm-card" key={image.id}>
        <p className="vm-name mono">{name(image)}</p><p className="vm-sub mono">{image.id}</p>
        <p className="vm-card-meta">{formatBytes(image.size)} · {image.status || (image.upgradable ? '可升级' : '无已知更新')}</p>
        <Associations containers={image.containers} />{operations(image)}
      </article>)}</div>
    </>}
    {!loading && !shown.length && <p className="empty compact" role="status">{images.length ? '没有匹配的镜像' : '暂无 Docker 镜像'}</p>}
    {task?.action === 'pull' && <section className="compose-task" aria-label="镜像更新日志"><p role="status">{task.done ? task.error ? '更新异常' : '更新请求已提交' : '正在更新镜像…'}</p>
      <p className="vm-sub">镜像实际下载和重建由飞牛后台执行，刷新列表查看进度。</p>{task.error && <p className="status-note error" role="alert">{task.error}</p>}<pre className="compose-logs" tabIndex={0}>{task.logs.join('\n') || '等待镜像更新日志…'}</pre></section>}
    {upgrade && <ImageUpdateModal endpoint={base + '/images/' + encodeURIComponent(upgrade.id) + '/upgrade'} close={() => setUpgrade(undefined)} accepted={() => { setNotice('镜像更新已提交'); setTask({ project: upgrade.id, action: 'pull', done: false, logs: [] }); changed(); }} />}
    {remove && <Modal small title={remove === 'prune' ? '确认清理未使用镜像' : '确认删除镜像'} close={() => { if (!pending) showRemoval(undefined); }}>
      <div className="modal-body"><p className="image-break">{remove === 'prune' ? '由飞牛清理未被容器使用的镜像。删除后需要重新下载，是否继续？' : name(remove) + '：删除后需要重新下载；关联的已停止容器可能无法再次启动。'}</p>
        {modalError && <p className="status-note error" role="alert">{modalError}</p>}</div>
      <div className="modal-foot justify-end"><button className="btn" disabled={pending} onClick={() => showRemoval(undefined)}>取消</button><button className="btn danger" disabled={pending} onClick={() => void deleteImages()}>{pending ? '提交中…' : '确认删除'}</button></div>
    </Modal>}
  </section>;
}
