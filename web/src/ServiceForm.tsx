import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, message, servicePath, type Service, type ServiceDraft, type TestResult } from './api';

export const blank: ServiceDraft = {
  name: '', group: '', url: '', external_url: '', probe_type: 'http',
  insecure_skip_verify: false, adapter_type: 'none', description: '', sort_order: 0, auth_mode: 'token',
};

const templates: Pick<ServiceDraft, 'name' | 'adapter_type' | 'description'>[] = [
  { name: 'Proxmox VE', adapter_type: 'pve', description: '虚拟化主机' },
  { name: '媒体服务器', adapter_type: 'none', description: '' },
  { name: '无线接入点', adapter_type: 'none', description: '' },
];

function normalizePVEURL(address: string): string {
  const url = address.trim();
  return url.replace(/^http(?=:\/\/[^/?#]+:8006(?:[/?#]|$))/i, 'https');
}

export function Modal({ title, subtitle, close, children, small = false, className = '' }: {
  title: string; subtitle?: string; close: () => void; children: ReactNode; small?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={'modal ' + (small ? 'small-modal' : 'service-modal') + (className ? ' ' + className : '')}
    aria-labelledby="modal-title" onCancel={e => { e.preventDefault(); close(); }}>
    <div className="modal-head">
      <div><h2 id="modal-title">{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      <button type="button" className="close-btn" onClick={close} aria-label="关闭">×</button>
    </div>
    {children}
  </dialog>;
}

export function ServiceForm({ initial, close, saved, auditChanged }: {
  initial: Service | ServiceDraft; close: () => void; saved: (service: Service) => void; auditChanged: () => void;
}) {
  const [value, setValue] = useState<ServiceDraft>(() => {
    if (!('has_credential' in initial)) return initial;
    const { has_credential: _credential, probe: _probe, ...draft } = initial;
    return { ...draft, auth_mode: draft.auth_mode ?? 'token' };
  });
  const [pending, setPending] = useState<'test' | 'save' | 'group'>();
  const [groups, setGroups] = useState<string[]>([]);
  const [newGroup, setNewGroup] = useState<string>();
  const [groupError, setGroupError] = useState('');
  const groupsRequest = useRef<AbortController>(null);
  const [result, setResult] = useState<TestResult>();
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const pve = value.adapter_type === 'pve';
  const mode = value.auth_mode ?? 'token';
  const upgradesURL = pve && normalizePVEURL(value.url) !== value.url.trim();
  const retained = 'has_credential' in initial && initial.has_credential &&
    pve && initial.auth_mode === mode && normalizePVEURL(initial.url) === normalizePVEURL(value.url);

  useEffect(() => {
    const request = new AbortController();
    groupsRequest.current = request;
    api<string[]>('/api/groups', 'GET', undefined, request.signal)
      .then(items => { if (!request.signal.aborted) setGroups(items); })
      .catch(e => { if (!request.signal.aborted) setGroupError('分组读取失败 · ' + message(e)); });
    return () => request.abort();
  }, []);

  function payload(): Omit<ServiceDraft, 'sort_order'> {
    const { token_id, token_secret, username, password, sort_order, ...service } = value;
    if (!pve) return service;
    return mode === 'token' ? { ...service, token_id, token_secret } : { ...service, username, password };
  }

  const update = <K extends keyof ServiceDraft,>(key: K, val: ServiceDraft[K]) => {
    setValue(current => ({ ...current, [key]: val }));
    setResult(undefined);
    setError('');
  };

  async function test() {
    if (!form.current?.reportValidity()) return;
    setPending('test'); setError(''); setResult(undefined);
    try { setResult(await api<TestResult>('/api/pve/test', 'POST', payload())); }
    catch (e) { setError(message(e)); }
    finally { setPending(undefined); auditChanged(); }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    setPending('save'); setError('');
    try {
      saved(await api<Service>(value.id ? servicePath(value.id) : '/api/services', value.id ? 'PUT' : 'POST', payload()));
    } catch (e) { setError(message(e)); }
    finally { setPending(undefined); }
  }

  async function createGroup() {
    const name = newGroup?.trim();
    if (!name || pending) return;
    setPending('group'); setGroupError('');
    try {
      const items = await api<string[]>('/api/groups', 'POST', { name });
      groupsRequest.current?.abort();
      setGroups(items);
      update('group', name);
      setNewGroup(undefined);
      setGroupError('');
    } catch (e) { setGroupError(message(e)); }
    finally { setPending(undefined); }
  }

  return <Modal title={value.id ? '配置服务' : '添加服务'}
    subtitle="配置导航入口、探活方式和 PVE 控制权限"
    close={() => { if (!pending) close(); }}>
    <form ref={form} onSubmit={save}>
      <div className="modal-body">
        <fieldset className="service-fields" disabled={!!pending}>
          <section className="sec-box" aria-labelledby="basic-heading">
            <h3 id="basic-heading" className="sec-title">基础入口与探活</h3>
            <div className="grid-2">
              {!initial.id && initial.adapter_type === 'none' && <label className="col-span-full">常见家居模板
                <select value="" onChange={e => {
                  const template = templates.find(item => item.name === e.target.value);
                  if (template) {
                    setValue(current => ({ ...current, ...template }));
                    setResult(undefined); setError('');
                  }
                }}>
                  <option value="">手动配置</option>
                  {templates.map(template => <option key={template.name}>{template.name}</option>)}
                </select>
              </label>}
              <label>服务名称<input required maxLength={80} value={value.name} onChange={e => update('name', e.target.value)} /></label>
              <div className="group-field">
                <label>所属分组<select value={value.group} onChange={e => update('group', e.target.value)}>
                  <option value="">未分组</option>
                  {value.group && !groups.includes(value.group) && <option>{value.group}</option>}
                  {groups.map(group => <option key={group}>{group}</option>)}
                </select></label>
                {newGroup === undefined ? <button type="button" className="btn" onClick={() => setNewGroup('')}>＋ 新建分组</button> :
                  <div className="group-create">
                    <label>分组名称<input autoFocus maxLength={160} value={newGroup} onChange={e => { setNewGroup(e.target.value); setGroupError(''); }}
                      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void createGroup(); } }} /></label>
                    <div className="actions">
                      <button type="button" className="btn" onClick={() => { setNewGroup(undefined); setGroupError(''); }}>取消新建</button>
                      <button type="button" className="btn primary" disabled={!newGroup.trim()} onClick={() => void createGroup()}>保存分组</button>
                    </div>
                  </div>}
                {groupError && <p className="status-note error" role="alert">{groupError}</p>}
              </div>
              <div>
                <label>内网访问地址<input required inputMode="url" className="mono" placeholder="https://主机:端口"
                  aria-describedby={upgradesURL ? 'pve-https-hint' : undefined} value={value.url} onChange={e => update('url', e.target.value)} /></label>
                {upgradesURL && <p className="note-right mt-1" id="pve-https-hint">测试和保存时，PVE 的 8006 端口会自动使用 HTTPS。</p>}
              </div>
              <label>探活方式<select value={value.probe_type} onChange={e => update('probe_type', e.target.value as ServiceDraft['probe_type'])}>
                <option value="http">HTTP / HTTPS</option><option value="tcp">TCP</option><option value="none">无</option>
              </select></label>
              <label>外网访问地址（可选）<input type="url" className="mono" value={value.external_url} onChange={e => update('external_url', e.target.value)} /></label>
              <label className="col-span-full">服务描述<input maxLength={1000} value={value.description} onChange={e => update('description', e.target.value)} /></label>
            </div>
            {!pve && <label className="check mt-2"><input type="checkbox" checked={value.insecure_skip_verify} onChange={e => update('insecure_skip_verify', e.target.checked)} />跳过自签 TLS 证书校验</label>}
          </section>
          <section className="sec-box" aria-labelledby="adapter-heading">
            <div className="sec-title">
              <h3 id="adapter-heading">Web 控制适配器</h3>
              <select aria-label="适配器类型" value={value.adapter_type} onChange={e => update('adapter_type', e.target.value as ServiceDraft['adapter_type'])}>
                <option value="none">类型：无</option><option value="pve">类型：PVE</option>
              </select>
            </div>
            {pve && <>
              <div className="seg" role="group" aria-label="PVE 认证方式">
                <button type="button" className={mode === 'token' ? 'active' : ''} aria-pressed={mode === 'token'} onClick={() => update('auth_mode', 'token')}>方式 A · API Token</button>
                <button type="button" className={mode === 'ticket' ? 'active' : ''} aria-pressed={mode === 'ticket'} onClick={() => update('auth_mode', 'ticket')}>方式 B · 账号密码</button>
              </div>
              <div className="grid-2 auth-panels">
                <div className={'auth-panel ' + (mode === 'token' ? 'selected' : '')}>
                  <h4>方式 A · API Token <span className="pill">{mode === 'token' ? '已选中' : '备选切换'}</span></h4>
                  <label>Token ID<input className="mono" autoComplete="off" placeholder={retained && mode === 'token' ? '已保存，留空沿用' : 'root@pam!landeck'}
                    disabled={mode !== 'token'} required={mode === 'token' && !retained} value={value.token_id ?? ''} onChange={e => update('token_id', e.target.value)} /></label>
                  <label>Token Secret<input type="password" autoComplete="new-password" placeholder={retained && mode === 'token' ? '已保存，留空沿用' : ''}
                    disabled={mode !== 'token'} required={mode === 'token' && !retained} value={value.token_secret ?? ''} onChange={e => update('token_secret', e.target.value)} /></label>
                  <p>通过 API Token 请求 PVE，支持独立分配权限。</p>
                </div>
                <div className={'auth-panel ' + (mode === 'ticket' ? 'selected' : '')}>
                  <h4>方式 B · 账号密码 <span className="pill">{mode === 'ticket' ? '已选中' : '备选切换'}</span></h4>
                  <div>
                    <label>用户名与认证域（Realm）<input className="mono" autoComplete="off" placeholder={retained && mode === 'ticket' ? '已保存，留空沿用' : 'root'}
                      aria-describedby="pve-realm-hint" disabled={mode !== 'ticket'} required={mode === 'ticket' && !retained} value={value.username ?? ''} onChange={e => update('username', e.target.value)} /></label>
                    <p className="note-right mt-1" id="pve-realm-hint">可只填 root（默认补全 @pam），或填 user@pve。</p>
                  </div>
                  <label>后台登录密码<input type="password" autoComplete="new-password" placeholder={retained && mode === 'ticket' ? '已保存，留空沿用' : ''}
                    disabled={mode !== 'ticket'} required={mode === 'ticket' && !retained} value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>
                  <p>后端登录 PVE，并在会话过期前自动续期。</p>
                </div>
              </div>
              <div className="toggles">
                <label className="check"><input type="checkbox" checked={value.insecure_skip_verify} onChange={e => update('insecure_skip_verify', e.target.checked)} />跳过自签 TLS 证书校验</label>
                <span>凭证加密存储 · 实例可在控制中心开启核心锁定</span>
              </div>
            </>}
          </section>
        </fieldset>
      </div>
      <div className="modal-foot">
        <div className="feedback" aria-live="polite">
          {error && <p className="status-note error">{error}</p>}
          {result && <p className="status-note success">测试连接成功 · {result.nodes.map(n => n.node).join('、') || '无节点'} · {result.instance_count} 个实例{result.offline_nodes ? ' · ' + result.offline_nodes + ' 个离线节点未统计' : ''}</p>}
        </div>
        <div className="foot-btns">
          {pve && <button className="btn" type="button" onClick={test} disabled={!!pending}>{pending === 'test' ? '正在测试…' : '测试连接'}</button>}
          <button className="btn" type="button" onClick={close} disabled={!!pending}>取消</button>
          <button className="btn primary" disabled={!!pending}>{pending === 'save' ? '正在保存…' : '保存服务'}</button>
        </div>
      </div>
    </form>
  </Modal>;
}
