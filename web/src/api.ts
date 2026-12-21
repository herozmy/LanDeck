export interface ServiceDraft {
  id?: string;
  name: string;
  group: string;
  url: string;
  external_url: string;
  probe_type: 'http' | 'tcp' | 'none';
  insecure_skip_verify: boolean;
  adapter_type: 'none' | 'pve' | 'fnos' | 'ros';
  description: string;
  sort_order: number;
  auth_mode?: 'token' | 'ticket' | 'password';
  token_id?: string;
  token_secret?: string;
  username?: string;
  password?: string;
  otp?: string;
  ssh_host?: string;
  ssh_port?: number;
  ssh_user?: string;
  ssh_compose_root?: string;
  ssh_password?: string;
  ssh_clear_password?: boolean;
  ssh_clear_host_key?: boolean;
  has_ssh_password?: boolean;
  ssh_host_key_sha256?: string;
}

export interface Service extends Omit<ServiceDraft, 'token_id' | 'token_secret' | 'username' | 'password' | 'otp' | 'ssh_password' | 'ssh_clear_password' | 'ssh_clear_host_key'> {
  id: string;
  has_credential: boolean;
  probe?: { status: 'online' | 'offline'; http_status?: number; latency_ms: number; checked_at: string };
}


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
export interface Audit { service_id?: string; id: string; time: string; service_name: string; action: string; target?: string; result: string }
export type Power = 'start' | 'shutdown' | 'reboot' | 'stop';
export const powerNames: Record<Power, string> = {start: '开机', shutdown: '关机', reboot: '重启', stop: '强停'};
export function formatLoadavg(values?: (number | string)[] | null) {
  const formatted: string[] = [];
  for (const value of values ?? []) {
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof number === 'number' && Number.isFinite(number)) formatted.push(number.toFixed(2));
  }
  return formatted.join(' / ') || '—';
}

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

const requestTimeoutMs = 30_000;
export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal,
  timeoutMs = requestTimeoutMs): Promise<T> {
  // Batch-A robustness: a hung request must not lock the UI forever.
  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const forwardAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });
  try {
    const response = await fetch(path, {
      method, signal: controller.signal,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const error = new Error(payload?.error || '请求失败（HTTP ' + response.status + '）') as
        Error & { payload?: unknown; status?: number };
      error.payload = payload;
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? undefined as T : response.json() as Promise<T>;
  } catch (e) {
    if (timedOut) throw new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒），请检查网络或服务状态后重试');
    throw e;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', forwardAbort);
  }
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
  starttime: number; endtime: number | null; more_log?: boolean; log: { n: number; t: string }[];
}
export interface PVEAccepted { upid: string | null }

export const overviewWidgetsPath = '/api/overview/widgets';
export type WidgetKind = 'service_card' | 'pve_node' | 'pve_guests' | 'pve_audit' | 'fnos_host' | 'fnos_storage' | 'fnos_docker' | 'fnos_audit' | 'ros_host' | 'ros_ifaces' | 'ros_leases' | 'ros_audit' | 'host_summary' | 'recent_audit' | 'custom_links' | 'custom_notes';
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
export type DesktopColumns = '2' | '3' | 'auto';
export type MobileColumns = '1' | '2';
export interface OverviewWidgets {
  trigger: 'sparse' | 'always';
  customized: boolean;
  widgets: OverviewWidget[];
  desktop_columns?: DesktopColumns;
  mobile_widgets: OverviewWidget[];
  mobile_customized?: boolean;
  mobile_columns?: MobileColumns;
}
export type OverviewWidgetUpdate = Partial<Pick<OverviewWidgets,
  'trigger' | 'widgets' | 'desktop_columns' | 'mobile_widgets' | 'mobile_columns'>>;

export interface FNOSHost {
  hostname: string; version: string; cpu_model?: string; cpu_cores: number;
  cpu_usage: number | null; cpu_temp: number | null; loadavg: number[] | null;
  uptime_seconds: number | null; memory: Usage;
}
export interface FNOSPool extends Usage {
  id: string; name: string; filesystem?: string; raid?: string; status?: string;
}
export interface FNOSDisk {
  name: string; model?: string; type?: string; pool?: string; size: number; temp: number | null;
  smart: 'passed' | 'failed' | 'unknown' | 'standby'; power_hours?: number;
}
export interface FNOSContainer {
  id: string; name: string; image: string; state: string; status: string; project?: string; locked: boolean;
}
export interface FNOSDashboard {
  host: FNOSHost; pools: FNOSPool[]; disks: FNOSDisk[]; containers: FNOSContainer[];
  warnings?: Partial<Record<'cpu' | 'memory' | 'uptime' | 'storage' | 'pool_state' | 'disks' | 'smart' | 'docker', string>>;
  collected_at: string;
}
export type FNOSPower = 'start' | 'stop' | 'restart';
export const fnosPath = (id: string) => servicePath(id) + '/fnos';

export const rosPath = (id: string) => servicePath(id) + '/ros';
export type ROSRow = Record<string, string | undefined>;
export interface ROSSystem { resource: ROSRow; identity: string; model: string; health: ROSRow[] }
export interface ROSTest extends ROSSystem {
  transport: 'http' | 'https';
  access: { known: boolean; writable: boolean; api: boolean; rest_api: boolean; test: boolean };
  warnings: string[];
}
export interface ROSTraffic { interfaces: ROSRow[]; warnings: string[] }
export interface ROSDashboard extends ROSTraffic {
  system: ROSSystem; addresses: ROSRow[]; dhcp_clients: ROSRow[];
  routes: ROSRow[]; leases: ROSRow[]; peers: ROSRow[];
  firewall: Record<'filter' | 'nat' | 'mangle', ROSRow[]>; logs: ROSRow[];
}

export interface ComposeProject {
  id: string; name: string; path: string; dir: string;
  services: string[]; locked_containers?: string[];
}
export interface ComposeRunResult { ok: boolean; output: string; error?: string }
