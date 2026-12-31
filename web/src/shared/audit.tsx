import { useState } from 'react';
import { formatTime, powerNames, type Audit, type Service } from './api';

const auditFilters = [
  ['all', '全部'], ['landeck', 'LanDeck'], ['pve', 'PVE'], ['fnos', '飞牛 NAS'], ['ros', 'RouterOS'], ['linux', 'Linux'], ['localdns', 'LocalDNS'], ['other', '其他'],
] as const;
type AuditFilter = typeof auditFilters[number][0];
type AuditCategory = Exclude<AuditFilter, 'all'>;

function adapterCategory(service: Service) {
  return service.adapter_type === 'none' ? 'other' : service.adapter_type;
}

export function classifyAudit(entry: Audit, services?: Service[]): AuditCategory {
  const { action, service_id, target = '' } = entry;
  if (!service_id || ['notify_config', 'notify_test', 'notify', 'config_import', 'update_apply', 'update_rollback'].includes(action)) return 'landeck';
  if (target.startsWith('localdns/') || action.startsWith('localdns_')) return 'localdns';
  if (target.startsWith('linux/') || /^(systemd_|docker_|process_signal$|terminal_open$|poweroff$)/.test(action)) return 'linux';
  const service = services?.find(s => s.id === service_id);
  if (service) return adapterCategory(service);

  if (['clone', 'delete', 'create_lxc', 'create_vm'].includes(action) || /^(snapshot|backup)_/.test(action) || target.includes('qemu/') || target.includes('lxc/')) return 'pve';
  if (/^(compose|image)_/.test(action) || target.includes('docker/')) return 'fnos';
  if (['toggle', 'static', 'comment', 'ping'].includes(action) || /(interface|lease|firewall)\//.test(target)) return 'ros';
  return 'other';
}

const auditActionNames: Record<string, string> = {
  localdns_features: '修改解析功能', localdns_querylog_start: '启动日志捕获', localdns_querylog_stop: '停止日志捕获',
  localdns_querylog_clear: '清空解析日志', localdns_cache_flush: '清空缓存池',
  systemd_start: '启动服务', systemd_stop: '停止服务', systemd_restart: '重启服务',
  docker_start: '启动容器', docker_stop: '停止容器', docker_restart: '重启容器',
  process_signal: '发送进程信号', terminal_open: 'SSH 终端会话', poweroff: '关机',
  ...powerNames, test: '测试连接', lock: '核心锁定', unlock: '解除锁定',
  clone: '克隆实例', delete: '删除实例', create_lxc: '创建 LXC 容器', create_vm: '创建虚拟机 VM',
  snapshot_create: '创建快照', snapshot_rollback: '回滚快照', snapshot_delete: '删除快照',
  restart: '重启', toggle: '切换启停', static: '转为静态租约', comment: '编辑租约备注', ping: 'Ping 诊断',
  backup_create: '创建备份', backup_protect: '更改备份保护', backup_delete: '删除备份',
  compose_save: '保存 Compose', compose_deploy: '部署 Compose', compose_pull: '更新 Compose 镜像',
  image_upgrade: '升级 Docker 镜像', image_remove: '删除 Docker 镜像', image_prune: '清理未使用镜像', compose_mkdir: '新建 NAS 子目录',
  notify_config: '保存通知配置', notify_test: '测试通知', notify: '故障通知',
  config_import: '导入配置',
  update_apply: '热更新 LanDeck', update_rollback: '恢复镜像版本',
};

export function auditActionLabel(entry: Audit) {
  if (entry.target?.startsWith('docker/')) {
    if (entry.action === 'start') return '启动';
    if (entry.action === 'stop') return '停止';
  }
  return auditActionNames[entry.action] ?? entry.action;
}

export function AuditLog({ entries, services, embedded = false }: { entries: Audit[]; services?: Service[]; embedded?: boolean }) {
  const [filter, setFilter] = useState<AuditFilter>('all');
  const groups: Partial<Record<AuditFilter, Audit[]>> = { all: entries, landeck: [] };
  if (services) {
    for (const service of services) groups[adapterCategory(service)] ??= [];
    for (const entry of entries) (groups[classifyAudit(entry, services)] ??= []).push(entry);
  }
  const active = groups[filter] ? filter : 'all';
  const shown = groups[active] ?? entries;
  return <section className={embedded ? undefined : 'audit-card'} aria-labelledby={embedded ? undefined : 'audit-title'}>
    {services && <div className="tabs mb-2" role="group" aria-label="日志来源">
      {auditFilters.map(([key, label]) => groups[key] && <button key={key} type="button" className={'tab ' + (active === key ? 'active' : '')}
        aria-pressed={active === key} onClick={() => setFilter(key)}>{label} ({groups[key].length})</button>)}
    </div>}
    <div className="audit-head">
      {!embedded && <h2 id="audit-title">日志</h2>}
      <span className="note-right" role={services ? 'status' : undefined}>最近 {shown.length} 条</span>
    </div>
    {!shown.length && <p className="note-right">{services ? '暂无该分类操作记录' : '暂无操作记录'}</p>}
    {shown.map(entry => <div className="audit-row" key={entry.id}>
      <span><time dateTime={entry.time} className="mono">{formatTime(entry.time)}</time> · {entry.service_name} · {auditActionLabel(entry)}{entry.source === 'telegram' && '（Telegram）'}{entry.target && ' · ' + (entry.action === 'config_import' ? (entry.target === 'replace' ? '覆盖' : '合并') : entry.target)}</span>
      <span>{entry.result}</span>
    </div>)}
  </section>;
}
