import { formatTime, powerNames, type Audit } from './api';

const auditActionNames: Record<string, string> = {
  ...powerNames, test: '测试连接', lock: '核心锁定', unlock: '解除锁定',
  snapshot_create: '创建快照', snapshot_rollback: '回滚快照', snapshot_delete: '删除快照',
  restart: '重启', toggle: '切换启停', static: '转为静态租约', comment: '编辑租约备注', ping: 'Ping 诊断',
  backup_create: '创建备份', backup_protect: '更改备份保护', backup_delete: '删除备份',
  compose_save: '保存 Compose', compose_deploy: '部署 Compose', compose_pull: '更新 Compose 镜像',
  image_upgrade: '升级 Docker 镜像', image_remove: '删除 Docker 镜像', image_prune: '清理未使用镜像', compose_mkdir: '新建 NAS 子目录',
  notify_config: '保存通知配置', notify_test: '测试通知', notify: '故障通知',
  config_import: '导入配置',
};

export function auditActionLabel(entry: Audit) {
  if (entry.target?.startsWith('docker/')) {
    if (entry.action === 'start') return '启动';
    if (entry.action === 'stop') return '停止';
  }
  return auditActionNames[entry.action] ?? entry.action;
}

export function AuditLog({ entries, embedded = false }: { entries: Audit[]; embedded?: boolean }) {
  return <section className={embedded ? undefined : 'audit-card'} aria-labelledby={embedded ? undefined : 'audit-title'}>
    <div className="audit-head">{!embedded && <h2 id="audit-title">日志</h2>}<span className="note-right">最近 {entries.length} 条</span></div>
    {!entries.length && <p className="note-right">暂无操作记录</p>}
    {entries.map(entry => <div className="audit-row" key={entry.id}>
      <span><time dateTime={entry.time} className="mono">{formatTime(entry.time)}</time> · {entry.service_name} · {auditActionLabel(entry)}{entry.source === 'telegram' && '（Telegram）'}{entry.target && ' · ' + (entry.action === 'config_import' ? (entry.target === 'replace' ? '覆盖' : '合并') : entry.target)}</span>
      <span>{entry.result}</span>
    </div>)}
  </section>;
}
