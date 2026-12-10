export interface ServiceDraft {
  id?: string;
  name: string;
  group: string;
  url: string;
  external_url: string;
  probe_type: 'http' | 'tcp' | 'none';
  insecure_skip_verify: boolean;
  adapter_type: 'none' | 'pve';
  description: string;
  sort_order: number;
  auth_mode?: 'token' | 'ticket';
  token_id?: string;
  token_secret?: string;
  username?: string;
  password?: string;
}

export interface Service extends ServiceDraft {
  id: string;
  has_credential: boolean;
  probe?: { status: 'online' | 'offline'; http_status?: number; latency_ms: number; checked_at: string };
}

export interface OverviewPins { pinned_ids: string[] }
export const overviewPinsPath = '/api/overview/pins';

export interface Node { node: string; status: string }
export interface TestResult { nodes: Node[]; instance_count: number; offline_nodes: number }
export interface Usage { used: number; total: number }
export interface SystemInfo {
  hostname: string; os: string; arch: string; ip: string;
  uptime_seconds: number | null; cpu_cores: number; cpu_usage: number | null; loadavg: number[] | null;
  memory: Usage; disk: Usage & { path: string }; collected_at: string;
}
export interface Guest {
  vmid: number; name: string; status: string; cpu: number; cpus: number;
  mem: number; maxmem: number; kind: 'qemu' | 'lxc'; locked: boolean;
  uptime?: number;
}
export interface DashboardData {
  host: { cpu: number; uptime: number; loadavg?: (string | number)[]; memory: Usage; rootfs: Usage };
  guests: Guest[];
}
export interface Audit { id: string; time: string; service_name: string; action: string; target?: string; result: string }
export type Power = 'start' | 'shutdown' | 'reboot' | 'stop';
export const powerNames: Record<Power, string> = {start: '开机', shutdown: '关机', reboot: '重启', stop: '强停'};
export const message = (e: unknown) => e instanceof Error ? e.message : '请求失败';
export const servicePath = (id: string) => '/api/services/' + encodeURIComponent(id);
export function serviceStatus(service: Service) {
  if (service.probe_type === 'none') return { label: '已禁用探活', className: 'stopped' };
  if (!service.probe) return { label: '待探活', className: 'stopped' };
  return service.probe.status === 'online' ? { label: '在线', className: '' } : { label: '离线', className: 'offline' };
}
export const formatTime = (time: string) => new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).format(new Date(time));

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method, signal,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error || '请求失败（HTTP ' + response.status + '）');
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export interface PVESnapshot {
  name: string; description?: string; snaptime?: number; vmstate?: boolean | 0 | 1; parent?: string;
}
export interface PVEStorage extends Usage {
  storage: string; type: string; avail: number; content: string; active: boolean; enabled: boolean;
}
export interface PVEBackup {
  storage: string; volid: string; vmid: number; size: number; ctime: number; format: string; notes: string; protected: boolean;
}
export interface PVETask {
  upid: string; status: string; exitstatus: string; type: string; id: string | number | null;
  starttime: number; endtime: number | null; log: { n: number; t: string }[];
}
export interface PVEAccepted { upid: string | null }

export const overviewWidgetsPath = '/api/overview/widgets';
export type WidgetKind = 'pve_node' | 'pve_guests' | 'pve_audit' | 'host_summary' | 'recent_audit' | 'custom_links' | 'custom_notes';
export interface OverviewWidget {
  id: string;
  kind: WidgetKind;
  title: string;
  span: '1' | 'full';
  service_id?: string;
  node?: string;
  links?: { label: string; url: string }[];
  notes?: { label: string; text: string }[];
}
export interface OverviewWidgets {
  trigger: 'sparse' | 'always';
  customized: boolean;
  widgets: OverviewWidget[];
}
