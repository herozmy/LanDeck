import type { ROSDashboard, ROSRow, ROSSystem, ROSTraffic } from '../../shared/api';
import { formatBytes } from '../../shared/format';

export function rosUsage(resource: ROSRow, totalKey: string, freeKey: string) {
  const total = Number(resource[totalKey]);
  const free = Number(resource[freeKey]);
  return total > 0 && free >= 0 && free <= total ? { total, used: total - free } : undefined;
}

export function rosTemperature(system: ROSSystem) {
  for (const field of ['cpu-temperature', 'temperature', 'board-temperature']) {
    const value = system.health.find(row => row.name === field)?.value ?? system.health[0]?.[field];
    if (value && Number.isFinite(Number(value))) return value + ' °C';
  }
}

export function rosRate(value?: string) {
  if (!value || !Number.isFinite(Number(value))) return '—';
  const bits = Number(value);
  if (bits >= 1e9) return (bits / 1e9).toFixed(1) + ' Gbps';
  if (bits >= 1e6) return (bits / 1e6).toFixed(1) + ' Mbps';
  if (bits >= 1e3) return (bits / 1e3).toFixed(1) + ' kbps';
  return bits + ' bps';
}

export function rosOnlineLeases(leases: ROSRow[]) {
  return leases.filter(row => row.status === 'bound').length;
}

export const rosBytes = (value?: string) =>
  value && Number.isFinite(Number(value)) ? formatBytes(Number(value)) : '—';

export function withROSTraffic(data: ROSDashboard, traffic: ROSTraffic): ROSDashboard {
  return { ...data, interfaces: traffic.interfaces, warnings: [
    ...data.warnings.filter(warning => warning !== '无法读取 /interface' && warning !== '部分接口实时流量暂不可用'),
    ...traffic.warnings,
  ] };
}
