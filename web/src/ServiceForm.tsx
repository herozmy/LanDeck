import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, message, servicePath, type FNOSHost, type ROSTest, type Service, type ServiceDraft, type TestResult } from './api';

export const blank: ServiceDraft = {
  name: '', group: '', url: '', external_url: '', probe_type: 'http',
  insecure_skip_verify: false, adapter_type: 'none', description: '', sort_order: 0, auth_mode: 'token',
};

const templates: Pick<ServiceDraft, 'name' | 'adapter_type' | 'description'>[] = [
  { name: 'Proxmox VE', adapter_type: 'pve', description: '虚拟化主机' },
  { name: 'RouterOS 路由', adapter_type: 'ros', description: 'RouterOS v7 路由器' },
  { name: '飞牛 NAS', adapter_type: 'fnos', description: '飞牛私有云 NAS' },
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
  const titleID = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className={'modal ' + (small ? 'small-modal' : 'service-modal') + (className ? ' ' + className : '')}
    aria-labelledby={titleID} onCancel={e => { e.preventDefault(); close(); }}>
    <div className="modal-head">
      <div><h2 id={titleID}>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      <button type="button" className="close-btn" onClick={close} aria-label="关闭">×</button>
    </div>
    {children}
  </dialog>;
}

function rosSourceCIDR(value: string) {
  const match = /^([0-9a-f:.]+)(?:\/(\d{1,3}))?$/i.exec(value);
  if (!match) return;
  const [, ip, prefix] = match;
  const ipv6 = ip.includes(':');
  const limit = ipv6 ? 128 : 32;
  if (prefix !== undefined && Number(prefix) > limit) return;
  if (ipv6) {
    try { new URL('http://[' + ip + ']/'); }
    catch { return; }
  } else {
    const octets = ip.split('.');
    if (octets.length !== 4 || octets.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return;
  }
  return prefix === undefined ? ip + '/' + limit : value;
}

function escapeROSString(value: string) {
  return value.replace(/["\\$\x00-\x1f\x7f]/g, char =>
    '\\' + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

async function copyROS(text: string, preview: HTMLTextAreaElement | null) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (!preview) throw new Error();
  const previous = preview.value;
  try {
    preview.value = text;
    preview.select();
    if (!document.execCommand('copy')) throw new Error();
  } finally {
    preview.value = previous;
  }
}

function ROSCertificateStep({ label, script }: { label: string; script: string }) {
  const preview = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState<{ script: string; message: string }>();
  async function copy() {
    try {
      await copyROS(script, preview.current);
      setCopied({ script, message: '命令已复制。' });
    } catch {
      preview.current?.focus();
      preview.current?.select();
      setCopied({ script, message: '请手动复制已选中的命令。' });
    }
  }
  return <div className="ros-cert-step">
    <label>{label}<textarea className="mono" ref={preview} value={script} rows={2} readOnly /></label>
    <div className="actions">
      <button className="btn" type="button" disabled={!script} onClick={() => void copy()}>复制{label}</button>
      <span className="note-right" role="status">{copied?.script === script && copied.message}</span>
    </div>
  </div>;
}

function ROSCertificateGuide({ url, useCertificate }: { url: string; useCertificate: () => void }) {
  const [override, setOverride] = useState<string>();
  let hostname = '';
  try { hostname = new URL(url.trim()).hostname.replace(/^\[|\]$/g, ''); }
  catch { /* The router URL may still be incomplete. */ }
  const ip = (override ?? (rosSourceCIDR(hostname) ? hostname : '')).trim();
  const valid = !ip.includes('/') && !!rosSourceCIDR(ip);
  const ca = valid ? '/certificate add name=landeck-ca common-name=' + ip +
    ' key-usage=key-cert-sign,crl-sign days-valid=3650\n/certificate sign landeck-ca' : '';
  const server = valid ? '/certificate add name=landeck-https common-name=' + ip + ' subject-alt-name=IP:' + ip +
    ' days-valid=3650 key-usage=digital-signature,key-encipherment,tls-server\n/certificate sign landeck-https ca=landeck-ca' : '';
  return <details className="ros-cert-guide">
    <summary>首次开启 www-ssl？先签发自签证书</summary>
    <p className="status-note warning">在 RouterOS Terminal 中一次只粘贴一段。每次执行 /certificate sign 后，等到显示 progress: done 并返回提示符，再粘贴下一段或主配置脚本。</p>
    <label>路由器 IP<input className="mono" placeholder="例如 10.10.10.10" autoComplete="off" spellCheck={false}
      aria-invalid={!!ip && !valid} aria-describedby="ros-cert-ip-hint" value={override ?? ip}
      onChange={e => setOverride(e.target.value)} /></label>
    <p id="ros-cert-ip-hint" className="note-right">请填写用于 HTTPS 连接的 IPv4 或 IPv6 地址。</p>
    <ROSCertificateStep label="步骤 1 · CA 命令" script={ca} />
    <ROSCertificateStep label="步骤 2 · 服务端证书命令" script={server} />
    <button className="btn" type="button" onClick={useCertificate}>证书名填入 landeck-https</button>
  </details>;
}

function ROSGuide({ expanded, url, password, fill }: {
  expanded: boolean; url: string; password?: string; fill: (username: string, password: string) => void;
}) {
  const [writable, setWritable] = useState(false);
  const [source, setSource] = useState('');
  const [certificate, setCertificate] = useState('');
  const [feedback, setFeedback] = useState('');
  const [manualCopy, setManualCopy] = useState(false);
  const scriptRef = useRef<HTMLTextAreaElement>(null);
  const account = writable ? 'landeck-rw' : 'landeck-ro';
  const address = source.trim() ? rosSourceCIDR(source.trim()) : 'REPLACE_WITH_LANDECK_IP/32';
  const invalidSource = address === undefined;
  const cert = escapeROSString(certificate.trim());
  const certOption = cert ? ' certificate="' + cert + '"' : '';
  const policies = 'read,' + (writable ? 'write,' : '') + 'api,rest-api,test';
  // RouterOS group set keeps unlisted policies, so explicitly revoke write in RO and sensitive access in both modes.
  const updatedPolicies = policies + (writable ? '' : ',!write') + ',!policy,!sensitive';
  const userSettings = ' group=' + account + ' address=' + address;
  function configuration(secret?: string) {
    if (!address) return '';
    const passwordOption = secret ? ' password="' + escapeROSString(secret) + '"' : '';
    const findUser = '[/user find name=' + account + ']';
    const updateUser = '/user set ' + findUser + userSettings + passwordOption;
    return [
      ...(!secret ? ['{', ':if ([:len ' + findUser + '] = 0) do={ :error "Generate a password in LanDeck before creating the user" }'] : []),
      '/ip service set www-ssl' + certOption + ' address=' + address + ' disabled=no',
      ':if ([:len [/user group find name=' + account + ']] = 0) do={ /user group add name=' + account + ' policy=' + policies +
        ' } else={ /user group set [/user group find name=' + account + '] policy=' + updatedPolicies + ' }',
      secret ? ':if ([:len ' + findUser + '] = 0) do={ /user add name=' + account + userSettings + passwordOption +
        ' } else={ ' + updateUser + ' }' : updateUser,
      '/ip service disable www',
      ...(!secret ? ['}'] : []),
    ].join('\n');
  }
  const script = configuration(password);
  const scriptPreview = password && script ? configuration('密码已隐藏').split('\n').map(line => '# ' + line).join('\n') : script;

  useEffect(() => { if (manualCopy) { scriptRef.current?.focus(); scriptRef.current?.select(); } }, [manualCopy]);

  function generate() {
    setManualCopy(false);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let secret = '';
    // Discard the incomplete final range so every character is equally likely.
    while (secret.length < 24) {
      for (const byte of crypto.getRandomValues(new Uint8Array(24))) {
        if (byte < 248) secret += alphabet[byte % alphabet.length];
        if (secret.length === 24) break;
      }
    }
    fill(account, secret);
    setFeedback('已生成强密码并填入账号密码栏。');
  }

  async function copy() {
    if (!script) return;
    const reminder = source.trim() ? '' : '。请先将占位地址替换为 LanDeck 来源 IP / 网段，再执行脚本。';
    try {
      await copyROS(script, scriptRef.current);
      setFeedback('已复制 .rsc 脚本' + reminder);
    } catch {
      setManualCopy(true);
      setFeedback('请手动复制已选中的脚本' + reminder);
    }
  }

  return <details className="ros-guide mt-2" open={expanded}>
    <summary>RouterOS 落地安全配置提醒与教程</summary>
    <p className="status-note warning">禁用明文 www，启用 www-ssl。通过 address= 限制 LanDeck 来源地址，使用专用账号，避免使用 admin，勿授予 policy 或 sensitive。</p>
    <div className="seg" role="group" aria-label="RouterOS 权限方案">
      <button type="button" className={!writable ? 'active' : ''} aria-pressed={!writable}
        onClick={() => { setWritable(false); setFeedback(''); }}>只读观测 (推荐一期)</button>
      <button type="button" className={writable ? 'active' : ''} aria-pressed={writable}
        onClick={() => { setWritable(true); setFeedback(''); }}>可控运维 (含写权限)</button>
    </div>
    <ol>
      <li>确认 RouterOS 已有 HTTPS 服务证书，首次配置可按下方步骤签发。保留 WinBox 或 SSH 会话用于验证配置。</li>
      <li>填写 LanDeck 来源 IP 或网段，按需指定证书名。新建账号须先填写或生成密码；留空仅更新已有账号。复制脚本并通过 WinBox 或 SSH 执行。</li>
      <li>在 LanDeck 填入 https:// 路由器地址和 {account} 账号，测试连接后保存。</li>
    </ol>
    <ROSCertificateGuide url={url} useCertificate={() => { setCertificate('landeck-https'); setFeedback(''); }} />
    <div className="grid-2 ros-guide-fields">
      <div>
        <label>LanDeck 来源 IP / 网段<input className="mono" placeholder="例如 10.10.10.23 或 10.10.10.0/24"
          autoComplete="off" spellCheck={false} aria-invalid={invalidSource}
          aria-describedby={invalidSource ? 'ros-source-error' : undefined} value={source}
          onChange={e => { setSource(e.target.value); setFeedback(''); }} /></label>
        {invalidSource && <p id="ros-source-error" className="status-note error" role="alert">请输入有效的 IPv4、IPv6 或 CIDR 网段。</p>}
      </div>
      <label>www-ssl 证书名（可选）<input placeholder="留空不修改现有证书"
        autoComplete="off" spellCheck={false} value={certificate}
        onChange={e => { setCertificate(e.target.value); setFeedback(''); }} /></label>
    </div>
    <div className="actions">
      <button type="button" className="btn" onClick={generate}>生成随机强密码</button>
      <button type="button" className="btn" disabled={invalidSource} onClick={() => void copy()}>复制 .rsc 脚本</button>
    </div>
    <label>配置脚本实时预览<textarea ref={scriptRef} className="mono" rows={4} readOnly
      value={manualCopy ? script : scriptPreview} onBlur={() => setManualCopy(false)} /></label>
    <p role="status" className="note-right">{feedback}</p>
  </details>;
}

export function ServiceForm({ initial, close, saved, auditChanged, remove }: {
  initial: Service | ServiceDraft; close: () => void; saved: (service: Service) => void; auditChanged: () => void;
  remove?: (service: Service) => void;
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
  const [result, setResult] = useState<TestResult | FNOSHost | ROSTest>();
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const pve = value.adapter_type === 'pve';
  const fnos = value.adapter_type === 'fnos';
  const ros = value.adapter_type === 'ros';
  const mode = value.auth_mode === 'ticket' ? 'ticket' : 'token';
  const upgradesURL = pve && normalizePVEURL(value.url) !== value.url.trim();
  const currentURL = pve ? normalizePVEURL(value.url) : value.url.trim();
  const initialURL = 'has_credential' in initial
    ? (initial.adapter_type === 'pve' ? normalizePVEURL(initial.url) : initial.url) : '';
  // Mirror the backend: a saved credential is only reused when the transport
  // security is unchanged (TLS verification toggle and https -> http).
  const securityChanged = 'has_credential' in initial && initial.has_credential &&
    initial.adapter_type === value.adapter_type &&
    (initial.insecure_skip_verify !== value.insecure_skip_verify ||
      /^https:/i.test(initialURL) && /^http:/i.test(currentURL));
  const retained = 'has_credential' in initial && initial.has_credential && !securityChanged &&
    ((fnos || ros) && initial.adapter_type === value.adapter_type && initial.url === value.url.trim() ||
      pve && initial.adapter_type === 'pve' && initial.auth_mode === mode && normalizePVEURL(initial.url) === normalizePVEURL(value.url));
  const retainedHint = retained ? '已保存，留空沿用' : undefined;
  const plaintext = (pve || fnos || ros) && /^http:\/\//i.test(currentURL);
  const tlsWarning = (pve || fnos || ros) && (plaintext || value.insecure_skip_verify)
    ? fnos
      ? '警告：当前连接未验证服务器身份，飞牛密码、二次验证码与令牌可被局域网中间人窃取，飞牛的 RSA 登录加密不能防中间人。请改用 https://IP:5667 并校验证书，不要勾选跳过校验。'
      : ros
        ? plaintext
          ? '警告：HTTP 会以明文传输 Basic Auth 凭证，可被局域网中间人窃取。请改用 https:// 并在 RouterOS 启用 www-ssl，不要勾选跳过校验。'
          : '警告：跳过 TLS 校验后无法验证路由器身份，Basic Auth 凭证可被局域网中间人窃取。请校验证书，不要勾选跳过校验。'
        : '警告：当前连接未验证服务器身份，PVE Token / 登录密码可被局域网中间人窃取。请改用 https 并校验证书，不要勾选跳过校验。'
    : undefined;
  const urlDescribedBy = [tlsWarning && 'adapter-tls-warning', fnos && 'fnos-url-hint',
    upgradesURL && 'pve-https-hint'].filter(Boolean).join(' ') || undefined;

  useEffect(() => {
    const request = new AbortController();
    groupsRequest.current = request;
    api<string[]>('/api/groups', 'GET', undefined, request.signal)
      .then(items => { if (!request.signal.aborted) setGroups(items); })
      .catch(e => { if (!request.signal.aborted) setGroupError('分组读取失败 · ' + message(e)); });
    return () => request.abort();
  }, []);

  function payload(): Omit<ServiceDraft, 'sort_order'> {
    const { token_id, token_secret, username, password, otp, sort_order, ssh_password, ssh_clear_password, ssh_clear_host_key, ...service } = value;
    if (fnos) return { ...service, auth_mode: 'password', username, password, otp, ssh_password, ssh_clear_password, ssh_clear_host_key };
    if (ros) return { ...service, auth_mode: 'password', username, password };
    if (!pve) return service;
    return mode === 'token' ? { ...service, auth_mode: mode, token_id, token_secret } : { ...service, auth_mode: mode, username, password };
  }

  const update = <K extends keyof ServiceDraft,>(key: K, val: ServiceDraft[K]) => {
    setValue(current => ({ ...current, [key]: val }));
    setResult(undefined);
    setError('');
  };

  function selectAdapter(adapter_type: ServiceDraft['adapter_type']) {
    setValue(current => {
      const account = adapter_type === 'fnos' || adapter_type === 'ros';
      if (adapter_type === current.adapter_type || (!account && current.adapter_type !== 'fnos' && current.adapter_type !== 'ros')) {
        return { ...current, adapter_type };
      }
      return { ...current, adapter_type, username: undefined, password: undefined, otp: undefined,
        auth_mode: account ? 'password' : initial.auth_mode === 'ticket' ? 'ticket' : 'token' };
    });
    setResult(undefined); setError('');
  }

  async function test() {
    if (!form.current?.reportValidity()) return;
    setPending('test'); setError(''); setResult(undefined);
    try { setResult(await api<TestResult | FNOSHost | ROSTest>(ros ? '/api/ros/test' : fnos ? '/api/fnos/test' : '/api/pve/test', 'POST', payload())); }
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
    subtitle="配置导航入口、探活方式和控制权限"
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
                    selectAdapter(template.adapter_type);
                    setValue(current => ({ ...current, ...template, insecure_skip_verify: template.adapter_type === 'ros' || current.insecure_skip_verify }));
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
                <label>内网访问地址<input required inputMode="url" className="mono" placeholder={fnos ? "https://IP:5667" : "https://主机:端口"}
                  aria-describedby={urlDescribedBy} value={value.url} onChange={e => update('url', e.target.value)} /></label>
                {tlsWarning && <p className="status-note warning mt-1" id="adapter-tls-warning" role="alert">{tlsWarning}</p>}
                {fnos && <p className="note-right mt-1" id="fnos-url-hint">推荐 https://IP:5667（wss://）；http://IP:5666 为明文 ws://，不推荐</p>}
                {upgradesURL && <p className="note-right mt-1" id="pve-https-hint">测试和保存时，PVE 的 8006 端口会自动使用 HTTPS。</p>}
              </div>
              <label>探活方式<select value={value.probe_type} onChange={e => update('probe_type', e.target.value as ServiceDraft['probe_type'])}>
                <option value="http">HTTP / HTTPS</option><option value="tcp">TCP</option><option value="none">无</option>
              </select></label>
              <label>外网访问地址（可选）<input type="url" className="mono" value={value.external_url} onChange={e => update('external_url', e.target.value)} /></label>
              <label className="col-span-full">服务描述<input maxLength={1000} value={value.description} onChange={e => update('description', e.target.value)} /></label>
            </div>
            {!pve && !fnos && !ros && <label className="check mt-2"><input type="checkbox" checked={value.insecure_skip_verify} onChange={e => update('insecure_skip_verify', e.target.checked)} />跳过自签 TLS 证书校验</label>}
          </section>
          <section className="sec-box" aria-labelledby="adapter-heading">
            <div className="sec-title">
              <h3 id="adapter-heading">Web 控制适配器</h3>
              <select aria-label="适配器类型" value={value.adapter_type} onChange={e => selectAdapter(e.target.value as ServiceDraft['adapter_type'])}>
                <option value="none">类型：无</option><option value="pve">类型：PVE</option>
                <option value="fnos">类型：飞牛 NAS (fnOS)</option>
                <option value="ros">类型：RouterOS (REST API)</option>
              </select>
            </div>
            {securityChanged && (pve || fnos || ros) &&
              <p className="status-note warning" role="alert">连接安全设置已变更，已保存凭证不会沿用，请重新填写凭证。</p>}
            {(fnos || ros) && <>
              <div className="grid-2">
                <label>{ros ? 'RouterOS 用户名' : '管理员账号'}<input autoComplete="off" placeholder={retainedHint} required={!retained} maxLength={256}
                  value={value.username ?? ''} onChange={e => update('username', e.target.value)} /></label>
                <label>登录密码<input type="password" autoComplete="new-password" placeholder={retainedHint}
                  required={!retained || !!value.username} value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>
                {fnos && <label>二次验证码（可选）<input type="password" inputMode="numeric" autoComplete="one-time-code"
                  pattern="[0-9]{6}" maxLength={6} value={value.otp ?? ''} onChange={e => update('otp', e.target.value)} /></label>}
              </div>
              <label className="check mt-2"><input type="checkbox" checked={value.insecure_skip_verify}
                onChange={e => update('insecure_skip_verify', e.target.checked)} />跳过自签 TLS 证书校验</label>
              {fnos && <div className="ssh-box">
                <h4>SSH（可选，用于 Docker Compose 管理）</h4>
                <div className="grid-2">
                  <label>SSH 主机<input className="mono" autoComplete="off" placeholder="默认取内网访问地址的主机"
                    value={value.ssh_host ?? ''} onChange={e => update('ssh_host', e.target.value)} /></label>
                  <label>SSH 端口<input type="number" min={1} max={65535} placeholder="22"
                    value={value.ssh_port ?? ''} onChange={e => update('ssh_port', e.target.value ? Number(e.target.value) : undefined)} /></label>
                  <label>SSH 用户名<input autoComplete="off" placeholder="root"
                    value={value.ssh_user ?? ''} onChange={e => update('ssh_user', e.target.value)} /></label>
                  <label>SSH 密码<input type="password" autoComplete="new-password"
                    placeholder={'has_ssh_password' in initial && initial.has_ssh_password ? '已保存，留空沿用' : '填写后启用 Compose 管理'}
                    value={value.ssh_password ?? ''} onChange={e => update('ssh_password', e.target.value)} /></label>
                  <label className="col-span-full">Compose 根目录<input className="mono" autoComplete="off" placeholder="/vol1/1000/appdata"
                    value={value.ssh_compose_root ?? ''} onChange={e => update('ssh_compose_root', e.target.value)} /></label>
                </div>
                {'has_ssh_password' in initial && initial.has_ssh_password &&
                  <label className="check mt-2"><input type="checkbox" checked={!!value.ssh_clear_password}
                    onChange={e => update('ssh_clear_password', e.target.checked)} />清除已保存的 SSH 密码（停用 Compose 管理）</label>}
                {'ssh_host_key_sha256' in initial && initial.ssh_host_key_sha256 && <>
                  <p className="note-right mt-2 mono">已记录的主机指纹：{initial.ssh_host_key_sha256}</p>
                  <label className="check mt-1"><input type="checkbox" checked={!!value.ssh_clear_host_key}
                    onChange={e => update('ssh_clear_host_key', e.target.checked)} />
                    清除已记录的主机指纹（下次连接重新记录）</label>
                  {value.ssh_clear_host_key &&
                    <p className="note-right mt-1">警告：仅在确认飞牛重装/换机导致指纹变化时清除；若指纹变化源于中间人攻击，清除后 LanDeck 会信任攻击者主机并发送 SSH 密码。清除动作会记入审计日志。</p>}
                </>}
                <p className="note-right mt-1">SSH 密码加密存储、不回显；填写后 LanDeck 将能以该账号（通常 root）
                  通过 SSH 在飞牛上编辑 Compose、拉取镜像和启动部署。主机密钥首次连接时记录指纹，变化将拒绝连接。
                  仅限可信局域网使用。</p>
              </div>}
              {ros && <ROSGuide expanded={!value.id} url={value.url} password={value.password} fill={(username, password) => {
                setValue(current => ({ ...current, username, password }));
                setError(''); setResult(undefined);
              }} />}
            </>}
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
        {value.id && remove && 'has_credential' in initial && <section className="danger-zone" aria-labelledby="danger-heading">
          <div>
            <h3 id="danger-heading" className="sec-title">删除服务</h3>
            <p>删除此服务的配置与已保存凭证，总览服务卡片会一并移除。此操作不可撤销。</p>
          </div>
          <button className="btn danger-ghost danger-zone-btn" type="button" disabled={!!pending}
            onClick={() => remove(initial)}>删除服务</button>
        </section>}
      </div>
      <div className="modal-foot">
        <div className="feedback" aria-live="polite">
          {error && <p className="status-note error">{error}</p>}
          {result && 'access' in result && <>
            <p className="status-note success">测试连接成功 · {result.model || '未知型号'} · {result.resource.version || '未知版本'} · {result.transport.toUpperCase()} · {result.access.known ? result.access.writable ? '读写可控' : '只读观测' : '权限未确认'}</p>
            {result.warnings.map(warning => <p key={warning} className="status-note warning">{warning}</p>)}
          </>}
          {result && 'hostname' in result && <p className="status-note success">测试连接成功 · {[result.hostname, result.version].filter(Boolean).join(' · ')}</p>}
          {result && 'nodes' in result && <p className="status-note success">测试连接成功 · {result.nodes.map(n => n.node).join('、') || '无节点'} · {result.instance_count} 个实例{result.offline_nodes ? ' · ' + result.offline_nodes + ' 个离线节点未统计' : ''}</p>}
        </div>
        <div className="foot-btns">
          {(pve || fnos || ros) && <button className="btn" type="button" onClick={test} disabled={!!pending}>{pending === 'test' ? '正在测试…' : '测试连接'}</button>}
          <button className="btn" type="button" onClick={close} disabled={!!pending}>取消</button>
          <button className="btn primary" disabled={!!pending}>{pending === 'save' ? '正在保存…' : '保存服务'}</button>
        </div>
      </div>
    </form>
  </Modal>;
}
