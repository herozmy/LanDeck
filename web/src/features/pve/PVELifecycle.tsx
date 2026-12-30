import { useState, type FormEvent, type ReactNode } from 'react';
import { api, message, type Guest, type PVEAccepted, type PVEProvisionOptions } from '../../shared/api';
import { Icon } from '../../shared/Icon';
import { Modal } from '../../shared/Modal';
import { capacity, usePVERead } from './PVEProtection';

interface LifecycleProps {
  nodePath: string;
  close: () => void;
  accepted: (upid: string | null, label: string) => void;
}

const guestTitle = (guest: Guest) => guest.kind.toUpperCase() + ' ' + guest.vmid + ' · ' + (guest.name || '未命名');
const vmidRange = { type: 'number', required: true, min: 100, max: 999999999 };
type Options = ReturnType<typeof usePVERead<PVEProvisionOptions>>;

function LifecycleForm({ title, subtitle, submit, path, close, accepted, danger, disabled, build, children }: Omit<LifecycleProps, 'nodePath'> & {
  title: string; subtitle: string; submit: string; path: string; danger?: boolean; disabled: boolean;
  build: (fields: FormData) => { body: object; label: string }; children: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || disabled) return;
    if (!event.currentTarget.checkValidity()) {
      const firstInvalid = event.currentTarget.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(':invalid');
      if (!firstInvalid) return setError('请检查表单中的必填项和输入格式');
      const details = firstInvalid.closest('details');
      if (details) details.open = true;
      firstInvalid.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      firstInvalid.focus();
      const label = firstInvalid.labels?.[0]?.firstChild?.textContent?.trim() || firstInvalid.name;
      const { validity } = firstInvalid;
      const reason = validity.badInput ? '请输入有效数字' : validity.valueMissing ? '不能为空'
        : validity.tooShort ? '至少需要 ' + firstInvalid.getAttribute('minlength') + ' 个字符'
        : validity.rangeUnderflow ? '不能小于 ' + firstInvalid.getAttribute('min')
        : validity.rangeOverflow ? '不能大于 ' + firstInvalid.getAttribute('max')
        : validity.stepMismatch ? '请输入整数' : '格式无效';
      setError(label + '：' + reason);
      return;
    }
    setError('');
    setPending(true);
    try {
      const { body, label } = build(new FormData(event.currentTarget));
      const { upid } = await api<PVEAccepted>(path, danger ? 'DELETE' : 'POST', body);
      accepted(upid, label);
    } catch (e) { setError(message(e)); setPending(false); }
  }
  return <Modal title={title} subtitle={subtitle} close={close} closeDisabled={pending} className="service-form-modal pve-lifecycle">
    <form noValidate onSubmit={send}>
      <div className="modal-body service-form-body">{children}</div>
      <div className="modal-foot">
        {error && <p className="feedback status-note error" role="alert">{error}</p>}
        <div className="foot-btns">
          <button type="button" className="btn" disabled={pending} onClick={close}>取消</button>
          <button type="submit" className={'btn ' + (danger ? 'danger' : 'primary')} disabled={pending || disabled}>
            {pending ? '正在提交…' : submit}
          </button>
        </div>
      </div>
    </form>
  </Modal>;
}

function OptionsStatus({ result }: { result: Options }) {
  if (!result) return <p role="status">正在读取节点选项…</p>;
  if (result.error) return <p className="status-note error" role="alert">{result.error}</p>;
  return result.data?.warnings?.map(warning => <p className="status-note warning" role="status" key={warning}>{warning}</p>);
}

function Choice({ label, choices, first, change }: {
  label: string; choices: [string, string]; first: boolean; change: (first: boolean) => void;
}) {
  return <div role="group" aria-label={label} className="seg">
    {choices.map((item, i) => <button type="button" key={item} aria-pressed={first === (i === 0)}
      className={first === (i === 0) ? 'active' : ''} onClick={() => change(i === 0)}>{item}</button>)}
  </div>;
}

export function PVECloneModal({ guest, ...props }: LifecycleProps & { guest: Guest }) {
  const result = usePVERead<PVEProvisionOptions>(props.nodePath + '/provision-options?kind=' + guest.kind);
  const options = result?.data;
  const [fullClone, setFullClone] = useState(true);
  const full = !guest.template || fullClone;
  return <LifecycleForm {...props} title="克隆实例" subtitle={guestTitle(guest)} submit="确认克隆" disabled={!options}
    path={props.nodePath + '/' + guest.kind + '/' + guest.vmid + '/clone'} build={fields => {
      const newid = Number(fields.get('newid'));
      return { label: '克隆 ' + guest.kind.toUpperCase() + ' ' + guest.vmid + ' → ' + newid,
        body: { newid, name: fields.get('name'), full, storage: fields.get('storage') || undefined } };
    }}>
    <OptionsStatus result={result} />
    {options && <div>
      <section className="service-section"><div className="grid-2">
        <label>新 VMID<input name="newid" {...vmidRange} defaultValue={options.next_id} /></label>
        <label>{guest.kind === 'lxc' ? '新主机名' : '新名称'}<input name="name" maxLength={63}
          defaultValue={guest.name ? guest.name.slice(0, 57) + '-clone' : ''} /></label>
      </div></section>
      <section className="service-section">
        <h3 className="service-section-head">克隆方式{!guest.template && <small>完整克隆</small>}</h3>
        {guest.template && <Choice label="克隆方式" choices={['完整克隆', '链接克隆']} first={full} change={setFullClone} />}
        <label>目标存储<select name="storage" disabled={!full} key={String(full)}>
          <option value="">沿用源存储</option>
          {options.root_storages.map(s => <option key={s.storage}>{s.storage}</option>)}
        </select></label>
        {!full && <small>链接克隆依赖源模板，使用源存储。</small>}
      </section>
    </div>}
  </LifecycleForm>;
}

export function PVEDeleteModal({ guest, ...props }: LifecycleProps & { guest: Guest }) {
  const [text, setText] = useState('');
  const confirm = text.trim();
  const matches = !!confirm && (confirm === String(guest.vmid) || confirm === guest.name?.trim());
  const blocked = guest.locked || guest.status !== 'stopped';
  return <LifecycleForm {...props} title="删除实例" subtitle={guestTitle(guest)} submit="确认删除" danger disabled={!matches || blocked}
    path={props.nodePath + '/' + guest.kind + '/' + guest.vmid} build={fields => ({
      label: '删除 ' + guestTitle(guest), body: { confirmed: true, confirm_text: confirm, purge: fields.has('purge'),
        destroy_unreferenced_disks: fields.has('destroy_unreferenced_disks') },
    })}>
    <p className="status-note error" role="alert">{blocked ? '实例已锁定或未停止，无法删除。' : '将永久删除该实例及其磁盘，操作无法撤销。请先确认已有可用备份。'}</p>
    <div className="service-section">
      <label className="check"><input type="checkbox" name="purge" />同时清理关联备份与复制任务（purge）</label>
      <label className="check"><input type="checkbox" name="destroy_unreferenced_disks" defaultChecked />清理未引用的磁盘</label>
      <label>输入实例 VMID（{guest.vmid}）{guest.name && ' 或实例名称（' + guest.name + '）'}以确认
        <input name="confirm_text" required autoComplete="off" value={text} onChange={e => setText(e.target.value)} />
      </label>
    </div>
  </LifecycleForm>;
}

function BridgeSelect({ options }: { options: PVEProvisionOptions }) {
  return <label>网桥<select required name="bridge">{options.bridges.map(b =>
    <option key={b.iface} value={b.iface}>{[b.iface, b.cidr, b.comments].filter(Boolean).join(' · ')}</option>)}</select></label>;
}

export function PVECreateLXCModal({ node, ...props }: LifecycleProps & { node: string }) {
  const result = usePVERead<PVEProvisionOptions>(props.nodePath + '/provision-options?kind=lxc');
  const options = result?.data;
  const [dhcp, setDHCP] = useState(true);
  const missing = !options ? '' : !options.templates.length ? '暂无可用 CT 模板，请先在 PVE 节点的存储中下载 CT 模板。'
    : !options.root_storages.length ? '暂无可用的 Rootfs 存储，请在 PVE 启用容器存储。'
    : !options.bridges.length ? '暂无可用网桥，请检查节点网络配置和读取权限。' : '';
  return <LifecycleForm {...props} title="创建 LXC 容器" subtitle={'节点 ' + node}
    path={props.nodePath + '/lxc'} submit="创建 LXC" disabled={!options || !!missing} build={fields => {
      const vmid = Number(fields.get('vmid'));
      const hostname = fields.get('hostname');
      const password = String(fields.get('password') || '');
      const ssh = String(fields.get('ssh_public_keys') || '').trim();
      if (!password.trim() && !ssh) throw new Error('请填写 Root 密码或 SSH 公钥');
      return { label: '创建 LXC ' + vmid + ' · ' + hostname, body: {
        vmid, hostname, ostemplate: fields.get('ostemplate'), storage: fields.get('storage'), rootfs_gb: Number(fields.get('rootfs_gb')),
        cores: Number(fields.get('cores')), memory_mb: Number(fields.get('memory_mb')), swap_mb: Number(fields.get('swap_mb')),
        bridge: fields.get('bridge'), ip_mode: dhcp ? 'dhcp' : 'static', ip_cidr: fields.get('ip_cidr') || undefined,
        gateway: fields.get('gateway') || undefined, password: password || undefined, ssh_public_keys: ssh || undefined,
        unprivileged: fields.has('unprivileged'), start: fields.has('start'),
      } };
    }}>
    <OptionsStatus result={result} />
    {missing && <p className="empty compact" role="status">{missing}</p>}
    {options && !missing && <div>
      <section className="service-section">
        <h3 className="service-section-head">基本与模板</h3>
        <div className="grid-2">
          <label>VMID<input name="vmid" {...vmidRange} defaultValue={options.next_id} /></label>
          <label>主机名<input name="hostname" required maxLength={63} placeholder="例如 debian-01" /></label>
        </div>
        <label>CT 模板<select required name="ostemplate">{options.templates.map(t =>
          <option key={t.volid} value={t.volid}>{t.name} · {capacity(t.size)} · {t.storage}</option>)}</select></label>
      </section>
      <section className="service-section">
        <h3 className="service-section-head">计算与存储</h3>
        <div className="pve-compute">
          <label>CPU 核数<input name="cores" type="number" required min={1} max={128} defaultValue={2} /></label>
          <label>内存 MiB<input name="memory_mb" type="number" required min={64} max={1048576} defaultValue={1024} /></label>
          <label>Swap MiB<input name="swap_mb" type="number" required min={0} max={1048576} defaultValue={512} /></label>
        </div>
        <div className="grid-2">
          <label>Rootfs 存储<select required name="storage">{options.root_storages.map(s =>
            <option key={s.storage}>{s.storage}</option>)}</select></label>
          <label>磁盘容量 GB<input name="rootfs_gb" type="number" required min={1} max={65536} defaultValue={8} /></label>
        </div>
      </section>
      <section className="service-section">
        <h3 className="service-section-head">网络与访问</h3>
        <BridgeSelect options={options} />
        <Choice label="IP 方式" choices={['DHCP', '静态 IP']} first={dhcp} change={setDHCP} />
        {!dhcp && <div className="grid-2">
          <label>IP/CIDR<input name="ip_cidr" required placeholder="192.168.1.20/24 或 IPv6 前缀" /></label>
          <label>网关（可选）<input name="gateway" /></label>
        </div>}
        <label>Root 密码<input name="password" type="password" autoComplete="new-password" minLength={5} />
          <small>密码至少 5 个字符。使用 SSH 公钥时可留空。</small></label>
      </section>
      <details className="service-advanced">
        <summary className="service-section-head"><span>SSH 公钥与高级开关</span><Icon name="down" size={16} /></summary>
        <div className="service-section">
          <label>SSH 公钥<textarea name="ssh_public_keys" rows={3} spellCheck={false} placeholder="每行一条公钥" /></label>
          <label className="service-switch-row">非特权容器<input name="unprivileged" type="checkbox" role="switch" defaultChecked /></label>
          <label className="service-switch-row">创建后自动启动<input name="start" type="checkbox" role="switch" defaultChecked /></label>
        </div>
      </details>
    </div>}
  </LifecycleForm>;
}

export function PVECreateVMModal({ node, ...props }: LifecycleProps & { node: string }) {
  const result = usePVERead<PVEProvisionOptions>(props.nodePath + '/provision-options?kind=qemu');
  const options = result?.data;
  const missing = !options ? '' : !options.root_storages.length ? '暂无可用的磁盘存储，请在 PVE 启用虚拟机磁盘存储。'
    : !options.bridges.length ? '暂无可用网桥，请检查节点网络配置和读取权限。' : '';
  return <LifecycleForm {...props} title="创建虚拟机 VM" subtitle={'节点 ' + node}
    path={props.nodePath + '/qemu'} submit="创建 VM" disabled={!options || !!missing} build={fields => {
      const vmid = Number(fields.get('vmid'));
      const name = fields.get('name');
      return { label: '创建 VM ' + vmid + ' · ' + name, body: {
        vmid, name, iso: fields.get('iso') || undefined, storage: fields.get('storage'), disk_gb: Number(fields.get('disk_gb')),
        cores: Number(fields.get('cores')), memory_mb: Number(fields.get('memory_mb')), bridge: fields.get('bridge'),
        ostype: fields.get('ostype'), bios: fields.get('bios'), machine: fields.get('machine'), cpu: fields.get('cpu'),
        nic_model: fields.get('nic_model'), agent: fields.has('agent'), start: fields.has('start'),
      } };
    }}>
    <OptionsStatus result={result} />
    {missing && <p className="empty compact" role="status">{missing}</p>}
    {options && !missing && <div>
      <section className="service-section">
        <h3 className="service-section-head">基本与镜像</h3>
        <div className="grid-2">
          <label>VMID<input name="vmid" {...vmidRange} defaultValue={options.next_id} /></label>
          <label>虚拟机名称<input name="name" required maxLength={63} placeholder="例如 ubuntu-24" /></label>
        </div>
        <label>ISO 镜像<select name="iso">
          <option value="">暂不挂载 ISO</option>
          {options.isos?.map(t => <option key={t.volid} value={t.volid}>{t.name} · {capacity(t.size)} · {t.storage}</option>)}
        </select></label>
      </section>
      <section className="service-section">
        <h3 className="service-section-head">计算与磁盘</h3>
        <div className="grid-2">
          <label>CPU 核数<input name="cores" type="number" required min={1} max={128} defaultValue={2} /></label>
          <label>内存 MiB<input name="memory_mb" type="number" required min={256} max={1048576} defaultValue={2048} /></label>
          <label>磁盘存储<select required name="storage">{options.root_storages.map(s =>
            <option key={s.storage}>{s.storage}</option>)}</select></label>
          <label>磁盘容量 GB<input name="disk_gb" type="number" required min={1} max={65536} defaultValue={32} /></label>
        </div>
      </section>
      <section className="service-section">
        <h3 className="service-section-head">网络</h3>
        <BridgeSelect options={options} />
      </section>
      <details className="service-advanced">
        <summary className="service-section-head"><span>高级硬件</span><Icon name="down" size={16} /></summary>
        <div className="service-section">
          <div className="grid-2">
            <label>操作系统类型<select name="ostype">
              <option value="l26">Linux</option><option value="win11">Windows 11</option>
              <option value="win10">Windows 10</option><option value="other">其他</option>
            </select></label>
            <label>固件 BIOS<select name="bios">
              <option value="seabios">SeaBIOS</option><option value="ovmf">OVMF UEFI</option>
            </select><small>选择 OVMF 时将在同一存储自动创建 EFI 磁盘。</small></label>
            <label>机型<select name="machine"><option value="q35">Q35</option><option value="pc">i440fx</option></select></label>
            <label>CPU 类型<select name="cpu"><option value="host">Host</option><option>x86-64-v2-AES</option></select></label>
            <label>网卡模型<select name="nic_model"><option value="virtio">VirtIO</option><option value="e1000">Intel E1000</option></select></label>
          </div>
          <label className="service-switch-row">启用 QEMU Guest Agent<input name="agent" type="checkbox" role="switch" defaultChecked /></label>
          <label className="service-switch-row">创建后自动启动<input name="start" type="checkbox" role="switch" /></label>
        </div>
      </details>
    </div>}
  </LifecycleForm>;
}
