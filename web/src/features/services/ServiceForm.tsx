import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, localDNSPaths, message, servicePath, type LocalDNSTest, type LinuxTest, type FNOSHost, type ROSTest, type Service, type ServiceDraft, type TestResult } from '../../shared/api';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';

export const blank: ServiceDraft = {
  name: '', group: '', url: '', external_url: '', probe_type: 'http',
  insecure_skip_verify: false, adapter_type: 'none', description: '', sort_order: 0, auth_mode: 'token',
};

const serviceTypes = [
  { type: 'none', label: '普通服务', placeholder: '例如 家庭 Wiki', hint: '含协议和端口' },
  { type: 'pve', label: 'Proxmox VE', placeholder: '例如 Proxmox VE 主节点', hint: '8006 自动 HTTPS' },
  { type: 'fnos', label: '飞牛 NAS', placeholder: '例如 飞牛 NAS', hint: '推荐 https://IP:5667' },
  { type: 'ros', label: 'RouterOS', placeholder: '例如 RouterOS 主路由', hint: '推荐 www-ssl' },
  { type: 'linux', label: 'Linux', placeholder: '例如 家用服务器', hint: '默认端口 22' },
  { type: 'localdns', label: 'LocalDNS', placeholder: '例如 家庭 DNS', hint: '无需填写 API 路径' },
] as const;

const probes = [['http', 'HTTP / HTTPS'], ['tcp', 'TCP 端口'], ['none', '关闭探活']] as const;

function normalizeSSH(address: string) {
  const raw = address.trim();
  if (!raw || raw.includes('://')) return raw;
  return 'ssh://' + (raw.includes(':') && raw.indexOf(':') !== raw.lastIndexOf(':') && !raw.startsWith('[') ? '[' + raw + ']' : raw);
}

function normalizePVEURL(address: string): string {
  const url = address.trim();
  return url.replace(/^http(?=:\/\/[^/?#]+:8006(?:[/?#]|$))/i, 'https');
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

function ROSGuide({ url, password, fill }: {
  url: string; password?: string; fill: (username: string, password: string) => void;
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
    setFeedback('已生成强密码，用户名和密码已填入「基本配置」。');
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

  return <div className="ros-guide">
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
    <p role="status" className="note-right">{feedback}</p>
    <label>配置脚本实时预览<textarea ref={scriptRef} className="mono" rows={4} readOnly
      value={manualCopy ? script : scriptPreview} onBlur={() => setManualCopy(false)} /></label>
  </div>;
}

export function ServiceForm({ initial, close, saved, remove }: {
  initial: Service | ServiceDraft; close: () => void; saved: (service: Service) => void;
  remove?: (service: Service) => void;
}) {
  const [value, setValue] = useState<ServiceDraft>(() => {
    if (!('has_credential' in initial)) return initial;
    const { has_credential: _credential, probe: _probe, probe_history: _history, ...draft } = initial;
    return { ...draft, auth_mode: draft.auth_mode ?? (draft.adapter_type === 'linux' ? 'ssh_key' : 'token') };
  });
  const [pending, setPending] = useState<'test' | 'save' | 'group'>();
  const [tab, setTab] = useState<'basic' | 'script'>('basic');
  const body = useRef<HTMLDivElement>(null);
  const [groups, setGroups] = useState<string[]>([]);
  const [newGroup, setNewGroup] = useState<string>();
  const [groupError, setGroupError] = useState('');
  const groupsRequest = useRef<AbortController>(null);
  const [result, setResult] = useState<TestResult | FNOSHost | ROSTest | LinuxTest | LocalDNSTest>();
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const [discovered, setDiscovered] = useState('');
  const localdns = value.adapter_type === 'localdns';
  const linux = value.adapter_type === 'linux';
  const privateKey = linux && value.auth_mode !== 'password';
  const pve = value.adapter_type === 'pve';
  const fnos = value.adapter_type === 'fnos';
  const ros = value.adapter_type === 'ros';
  const selectedType = serviceTypes.find(item => item.type === value.adapter_type)!;
  const advancedOpen = !!initial.id && !!(initial.external_url || initial.description || initial.group || initial.probe_type !== 'http');
  const groupOptions = value.group && !groups.includes(value.group) ? [value.group, ...groups] : groups;
  const mode = value.auth_mode === 'ticket' ? 'ticket' : 'token';
  const upgradesURL = pve && normalizePVEURL(value.url) !== value.url.trim();
  const currentURL = linux ? normalizeSSH(value.url) : pve ? normalizePVEURL(value.url) : value.url.trim();
  const initialURL = 'has_credential' in initial
    ? (initial.adapter_type === 'pve' ? normalizePVEURL(initial.url) : initial.url) : '';
  // Mirror the backend: a saved credential is only reused when the transport
  // security is unchanged (TLS verification toggle and https -> http).
  const securityChanged = 'has_credential' in initial && initial.has_credential &&
    initial.adapter_type === value.adapter_type &&
    (initial.insecure_skip_verify !== value.insecure_skip_verify ||
      linux && (initial.ssh_host_fingerprint ?? '') !== (value.ssh_host_fingerprint ?? '').trim() ||
      /^https:/i.test(initialURL) && /^http:/i.test(currentURL));
  const retained = 'has_credential' in initial && initial.has_credential && !securityChanged &&
    (linux && initial.auth_mode === value.auth_mode && initial.url === currentURL ||
      (fnos || ros) && initial.adapter_type === value.adapter_type && initial.url === value.url.trim() ||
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
    const { token_id, token_secret, username, password, otp, passphrase, ssh_host_fingerprint, sort_order, ...service } = value;
    if (localdns) return { ...service, url: currentURL.replace(/\/+$/, ''), auth_mode: undefined };
    if (linux) return { ...service, url: currentURL, username, password, auth_mode: privateKey ? 'ssh_key' : 'password',
      ssh_host_fingerprint: ssh_host_fingerprint?.trim(), passphrase: privateKey ? passphrase : undefined };
    if (fnos) return { ...service, auth_mode: 'password', username, password, otp };
    if (ros) return { ...service, auth_mode: 'password', username, password };
    if (!pve) return service;
    return mode === 'token' ? { ...service, auth_mode: mode, token_id, token_secret } : { ...service, auth_mode: mode, username, password };
  }

  const update = <K extends keyof ServiceDraft,>(key: K, val: ServiceDraft[K]) => {
    setValue(current => ({ ...current, [key]: val }));
    setDiscovered('');
    setResult(undefined);
    setError('');
  };

  function showTab(next: typeof tab) {
    setTab(next);
    if (body.current) body.current.scrollTop = 0;
    form.current?.querySelector<HTMLButtonElement>('#service-tab-' + next)?.focus();
  }

  function selectAdapter(adapter_type: ServiceDraft['adapter_type']) {
    if (adapter_type !== 'ros') setTab('basic');
    setValue(current => {
      if (adapter_type !== current.adapter_type && (adapter_type === 'linux' || current.adapter_type === 'linux' || adapter_type === 'localdns' || current.adapter_type === 'localdns')) {
        const ssh = adapter_type === 'linux';
        return { ...current, adapter_type, username: undefined, password: undefined, otp: undefined, passphrase: undefined,
          token_id: undefined, token_secret: undefined, ssh_host_fingerprint: undefined, insecure_skip_verify: false,
          probe_type: ssh ? 'tcp' : 'http', auth_mode: adapter_type === 'localdns' ? undefined : ssh ? 'ssh_key' : adapter_type === 'pve' ? 'token' : 'password' };
      }
      const account = adapter_type === 'fnos' || adapter_type === 'ros';
      if (adapter_type === current.adapter_type || (!account && current.adapter_type !== 'fnos' && current.adapter_type !== 'ros')) {
        return { ...current, adapter_type };
      }
      return { ...current, adapter_type, username: undefined, password: undefined, otp: undefined,
        auth_mode: account ? 'password' : initial.auth_mode === 'ticket' ? 'ticket' : 'token' };
    });
    setResult(undefined); setError(''); setDiscovered('');
  }

  function sshMode(auth_mode: 'ssh_key' | 'password') {
    if (value.auth_mode === auth_mode) return;
    setValue(current => ({ ...current, auth_mode, password: undefined, passphrase: undefined }));
    setResult(undefined); setError(''); setDiscovered('');
  }

  async function test() {
    if (!form.current?.reportValidity()) return;
    setPending('test'); setError(''); setResult(undefined);
    setDiscovered('');
    try {
      const response = localdns
        ? await api<LocalDNSTest>(localDNSPaths.test, 'POST', { url: payload().url, insecure_skip_verify: value.insecure_skip_verify })
        : await api<TestResult | FNOSHost | ROSTest | LinuxTest>('/api/' + value.adapter_type + '/test', 'POST', payload());
      setResult(response);
      if ('ssh_host_fingerprint' in response && !value.ssh_host_fingerprint?.trim()) setDiscovered(response.ssh_host_fingerprint);
    } catch (e) {
      const pin = (e as { payload?: { ssh_host_fingerprint?: string } }).payload?.ssh_host_fingerprint;
      if (linux && pin && !value.ssh_host_fingerprint?.trim()) setDiscovered(pin);
      else setError(message(e));
    }
    finally { setPending(undefined); }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (pending || tab === 'script') return;
    if (linux && !value.insecure_skip_verify && !value.ssh_host_fingerprint?.trim()) {
      setError('请先测试连接并核对主机公钥指纹。'); return;
    }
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

  return <Modal title={value.id ? '配置服务' : '添加服务'} className="service-form-modal"
    subtitle="配置导航入口、探活方式和控制权限" closeDisabled={!!pending}
    close={() => { if (!pending) close(); }}>
    <form ref={form} onSubmit={save}>
      {ros && <div className="service-tabs" role="tablist" aria-label="RouterOS 配置">
        {(['basic', 'script'] as const).map(key =>
          <button key={key} type="button" role="tab" id={'service-tab-' + key} aria-controls={'service-' + key}
            aria-selected={tab === key} tabIndex={tab === key ? 0 : -1} disabled={!!pending} onClick={() => showTab(key)}
            onKeyDown={e => {
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                showTab(e.key === 'Home' ? 'basic' : e.key === 'End' ? 'script' : key === 'basic' ? 'script' : 'basic');
              }
            }}>{key === 'basic' ? '基本配置' : 'RouterOS 配置脚本'}</button>)}
      </div>}
      <div className="modal-body service-form-body" ref={body}>
        <fieldset className="service-fields" disabled={!!pending}>
          <div className="service-type-grid" role="group" aria-label="服务类型">
            {serviceTypes.map(({ type, label }) => <button key={type} type="button" value={type}
              aria-pressed={value.adapter_type === type} onClick={() => selectAdapter(type)}>
              <Icon name={type === 'none' ? 'host' : type} />{label}
            </button>)}
          </div>
          <div id="service-basic" role={ros ? 'tabpanel' : undefined} aria-labelledby={ros ? 'service-tab-basic' : undefined}
            hidden={tab !== 'basic'}>
            <section className="service-section" aria-labelledby="basic-heading">
              <h3 className="service-section-head" id="basic-heading">基本连接</h3>
              <div className="grid-2">
                <label>服务名称<input required maxLength={80} placeholder={selectedType.placeholder}
                  value={value.name} onChange={e => update('name', e.target.value)} /></label>
                <label><span className="service-url-label">{localdns ? '基础地址（Base URL）' : linux ? 'SSH 地址' : '内网访问地址'}<small>{selectedType.hint}</small></span>
                  <input required inputMode="url" className="mono" placeholder={localdns ? 'http://10.10.10.53:9099' : linux ? 'ssh://192.168.1.20:22' : fnos ? 'https://IP:5667' : 'https://主机:端口'}
                    aria-describedby={urlDescribedBy} value={value.url} onChange={e => update('url', e.target.value)} /></label>
              </div>
              {tlsWarning && <p className="status-note warning" id="adapter-tls-warning" role="alert">{tlsWarning}</p>}
              {fnos && <p className="note-right" id="fnos-url-hint">推荐 https://IP:5667（wss://）；http://IP:5666 为明文 ws://，不推荐</p>}
              {upgradesURL && <p className="note-right" id="pve-https-hint">测试和保存时，PVE 的 8006 端口会自动使用 HTTPS。</p>}
              {linux ? <>
                <label>主机公钥指纹（SHA-256）<input className="mono" autoComplete="off" spellCheck={false} placeholder="SHA256:…"
                  value={value.ssh_host_fingerprint ?? ''} onChange={e => update('ssh_host_fingerprint', e.target.value)} /></label>
                <label className="service-switch-row">
                  <span>跳过主机指纹校验<small>已填写的指纹始终严格校验</small></span>
                  <input type="checkbox" checked={value.insecure_skip_verify} onChange={e => update('insecure_skip_verify', e.target.checked)} />
                </label>
                {value.insecure_skip_verify && !value.ssh_host_fingerprint && <p role="alert" className="status-note warning">未验证主机身份，登录密码可能被窃取。建议先核对指纹。</p>}
              </> : <label className="service-switch-row">
                <span>跳过自签 TLS 证书校验<small>内网设备使用自签 HTTPS 证书时开启</small></span>
                <input type="checkbox" checked={value.insecure_skip_verify} onChange={e => update('insecure_skip_verify', e.target.checked)} />
              </label>}
            </section>
            {(pve || fnos || ros || linux) && <section className="service-section" aria-labelledby="auth-heading">
              <div className="service-section-head">
                <h3 id="auth-heading">控制认证</h3><small><Icon name="lock" size={13} />AES-256-GCM 加密存储</small>
              </div>
              {securityChanged && <p className="status-note warning" role="alert">连接安全设置已变更，已保存凭证不会沿用，请重新填写凭证。</p>}
              {linux ? <>
                <div className="seg" role="group" aria-label="SSH 认证方式">
                  <button type="button" className={privateKey ? 'active' : ''} aria-pressed={privateKey} onClick={() => sshMode('ssh_key')}>SSH 私钥</button>
                  <button type="button" className={!privateKey ? 'active' : ''} aria-pressed={!privateKey} onClick={() => sshMode('password')}>密码</button>
                </div>
                <div className="grid-2">
                  <label>SSH 用户名<input autoComplete="off" maxLength={256} placeholder={retainedHint ?? '例如 admin'} required={!retained || !!value.password || !!value.passphrase}
                    value={value.username ?? ''} onChange={e => update('username', e.target.value)} /></label>
                  {privateKey ? <label>私钥口令（可选）<input type="password" autoComplete="new-password" value={value.passphrase ?? ''}
                    onChange={e => update('passphrase', e.target.value)} /></label> : <label>登录密码<input type="password" autoComplete="new-password"
                    placeholder={retainedHint} required={!retained || !!value.username} value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>}
                </div>
                {privateKey && <label>SSH 私钥（PEM / OpenSSH）<textarea className="mono ssh-private-key" rows={4} autoComplete="off" spellCheck={false}
                  placeholder={retainedHint ?? '-----BEGIN OPENSSH PRIVATE KEY-----'} required={!retained || !!value.username || !!value.passphrase}
                  value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>}
                <p className="note-right">可访问 LanDeck 的人能以此账号打开终端。请使用受限账号，仅为所需操作配置免密 sudo。</p>
              </> : pve ? <>
                <div className="seg" role="group" aria-label="PVE 认证方式">
                  <button type="button" className={mode === 'token' ? 'active' : ''} aria-pressed={mode === 'token'} onClick={() => update('auth_mode', 'token')}>API Token（推荐）</button>
                  <button type="button" className={mode === 'ticket' ? 'active' : ''} aria-pressed={mode === 'ticket'} onClick={() => update('auth_mode', 'ticket')}>账号密码</button>
                </div>
                {mode === 'token' ? <>
                  <div className="grid-2">
                    <label>Token ID<input className="mono" autoComplete="off" placeholder={retainedHint ?? 'root@pam!landeck'}
                      required={!retained} value={value.token_id ?? ''} onChange={e => update('token_id', e.target.value)} /></label>
                    <label>Token Secret<input type="password" autoComplete="new-password" placeholder={retainedHint}
                      required={!retained} value={value.token_secret ?? ''} onChange={e => update('token_secret', e.target.value)} /></label>
                  </div>
                  <p className="note-right">API Token 可单独分配权限。</p>
                </> : <>
                  <div className="grid-2">
                    <label>用户名与认证域（Realm）<input className="mono" autoComplete="off" placeholder={retainedHint ?? 'root'}
                      aria-describedby="pve-realm-hint" required={!retained} value={value.username ?? ''} onChange={e => update('username', e.target.value)} /></label>
                    <label>后台登录密码<input type="password" autoComplete="new-password" placeholder={retainedHint}
                      required={!retained} value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>
                  </div>
                  <p className="note-right" id="pve-realm-hint">可只填 root（默认补全 @pam），或填 user@pve。</p>
                </>}
              </> : <>
                <div className="grid-2">
                  <label>{ros ? 'RouterOS 用户名' : '管理员账号'}<input autoComplete="off" placeholder={retainedHint} required={!retained} maxLength={256}
                    value={value.username ?? ''} onChange={e => update('username', e.target.value)} /></label>
                  <label>登录密码<input type="password" autoComplete="new-password" placeholder={retainedHint}
                    required={!retained || !!value.username} value={value.password ?? ''} onChange={e => update('password', e.target.value)} /></label>
                </div>
                {fnos && <label>二次验证码（2FA，可选）<input type="password" inputMode="numeric" autoComplete="one-time-code"
                  pattern="[0-9]{6}" maxLength={6} value={value.otp ?? ''} onChange={e => update('otp', e.target.value)} /></label>}
                {ros && <button type="button" className="service-guide-link" onClick={() => showTab('script')}>需要初始化 RouterOS？前往配置脚本 →</button>}
              </>}
            </section>}
            <details className="service-advanced" open={advancedOpen}>
              <summary className="service-section-head"><span>高级与分组</span>
                <small> · {value.probe_type === 'none' ? '关闭探活' : value.probe_type === 'tcp' ? '探活 TCP' : '探活 HTTP/S'} · {value.group || '未分组'}{value.external_url && ' · 已设外网地址'}</small>
                <Icon name="down" size={16} />
              </summary>
              <div className="service-section">
                <div>
                  <h4>探活方式</h4>
                  <div className="seg service-probes" role="group" aria-label="探活方式">
                    {probes.filter(([type]) => linux ? type !== 'http' : !localdns || type !== 'tcp').map(([type, label]) => <button key={type} type="button" aria-pressed={value.probe_type === type}
                      className={value.probe_type === type ? 'active' : ''} onClick={() => update('probe_type', type)}>{label}</button>)}
                  </div>
                </div>
                <div className="grid-2">
                  <label>外网访问地址（可选）<input type="url" className="mono" value={value.external_url}
                    onInvalid={e => { e.currentTarget.closest('details')!.open = true; }}
                    onChange={e => update('external_url', e.target.value)} /></label>
                  <label>服务描述（可选）<input maxLength={1000} value={value.description} onChange={e => update('description', e.target.value)} /></label>
                </div>
                <div>
                  <h4 id="service-group-heading">所属分组（可选）</h4>
                  <div className="group-chips" role="group" aria-labelledby="service-group-heading">
                    {['', ...groupOptions].map(group => <button type="button" key={group} aria-pressed={group === value.group}
                      onClick={() => update('group', group)}>{group || '未分组'}</button>)}
                    <button type="button" className="group-add" aria-expanded={newGroup !== undefined}
                      onClick={() => { setNewGroup(newGroup === undefined ? '' : undefined); setGroupError(''); }}>＋ 新建分组</button>
                  </div>
                </div>
                {newGroup !== undefined && <div className="group-create">
                  <input autoFocus aria-label="分组名称" placeholder="分组名称" maxLength={160} value={newGroup}
                    onChange={e => { setNewGroup(e.target.value); setGroupError(''); }}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void createGroup(); } }} />
                  <button type="button" className="btn primary" disabled={!newGroup.trim()} onClick={() => void createGroup()}>保存分组</button>
                  <button type="button" className="btn" onClick={() => { setNewGroup(undefined); setGroupError(''); }}>取消新建</button>
                </div>}
                {groupError && <p className="status-note error" role="alert">{groupError}</p>}
              </div>
            </details>
            {value.id && remove && 'has_credential' in initial && <section className="danger-zone" aria-labelledby="danger-heading">
              <div>
                <h3 id="danger-heading" className="service-section-head">删除服务</h3>
                <p>删除此服务的配置与已保存凭证，总览服务卡片会一并移除。此操作不可撤销。</p>
              </div>
              <button className="btn danger-ghost danger-zone-btn" type="button" disabled={!!pending}
                onClick={() => remove(initial)}>删除服务</button>
            </section>}
          </div>
          {ros && <div id="service-script" role="tabpanel" aria-labelledby="service-tab-script" hidden={tab !== 'script'}>
            <ROSGuide url={value.url} password={value.password} fill={(username, password) => {
              setValue(current => ({ ...current, username, password }));
              setError(''); setResult(undefined);
            }} />
          </div>}
        </fieldset>
      </div>
      {tab === 'script' ? <div className="modal-foot justify-end">
        <button type="button" className="btn primary" onClick={() => showTab('basic')}>返回基本配置</button>
      </div> : <div className="modal-foot">
        <div className="feedback" aria-live="polite">
          {error && <p className="status-note error">{error}</p>}
          {result && 'dns_listen' in result && <p className="status-note success">测试连接成功 · {result.version} · DNS {result.dns_listen} · {result.latency_ms} ms</p>}
          {result && 'access' in result && <>
            <p className="status-note success">测试连接成功 · {result.model || '未知型号'} · {result.resource.version || '未知版本'} · {result.transport.toUpperCase()} · {result.access.known ? result.access.writable ? '读写可控' : '只读观测' : '权限未确认'}</p>
            {result.warnings.map(warning => <p key={warning} className="status-note warning">{warning}</p>)}
          </>}
          {linux && discovered && <div className="status-note warning">
            请通过可信渠道核对指纹 <code>{discovered}</code>
            <button type="button" className="op-btn" disabled={!!pending} onClick={() => {
              setValue(current => ({ ...current, ssh_host_fingerprint: discovered, insecure_skip_verify: false }));
              setDiscovered(''); setError(''); setResult(undefined);
            }}>确认并填入指纹</button>
          </div>}
          {result && 'ssh_host_fingerprint' in result && <p className="status-note success">测试连接成功 · {result.hostname} · {result.os} · 内核 {result.kernel} · {result.arch}{result.docker && ' · Docker'}</p>}
          {result && 'hostname' in result && !('ssh_host_fingerprint' in result) && <p className="status-note success">测试连接成功 · {[result.hostname, result.version].filter(Boolean).join(' · ')}</p>}
          {result && 'nodes' in result && <p className="status-note success">测试连接成功 · {result.nodes.map(n => n.node).join('、') || '无节点'} · {result.instance_count} 个实例{result.offline_nodes ? ' · ' + result.offline_nodes + ' 个离线节点未统计' : ''}</p>}
        </div>
        <div className="foot-btns">
          {(pve || fnos || ros || linux || localdns) && <button className="btn" type="button" onClick={test} disabled={!!pending}>{pending === 'test' ? '正在测试…' : '测试连接'}</button>}
          <button className="btn" type="button" onClick={close} disabled={!!pending}>取消</button>
          <button className="btn primary" disabled={!!pending}>{pending === 'save' ? '正在保存…' : '保存服务'}</button>
        </div>
      </div>}
    </form>
  </Modal>;
}
