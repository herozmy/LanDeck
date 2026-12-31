export type AdapterType = 'none' | 'pve' | 'fnos' | 'ros' | 'linux' | 'localdns';

export interface ServiceDraft {
  id?: string;
  name: string;
  group: string;
  url: string;
  external_url: string;
  probe_type: 'http' | 'tcp' | 'none';
  insecure_skip_verify: boolean;
  adapter_type: AdapterType;
  description: string;
  sort_order: number;
  auth_mode?: 'token' | 'ticket' | 'password' | 'ssh_key';
  ssh_host_fingerprint?: string;
  passphrase?: string;
  token_id?: string;
  token_secret?: string;
  username?: string;
  password?: string;
  otp?: string;
}

export interface ProbeResult {
  status: 'online' | 'offline';
  http_status?: number;
  latency_ms: number;
  checked_at: string;
}

export interface Service extends Omit<ServiceDraft, 'token_id' | 'token_secret' | 'username' | 'password' | 'otp' | 'passphrase'> {
  id: string;
  has_credential: boolean;
  probe?: ProbeResult;
  probe_history?: ProbeResult[];
}


export interface Node { node: string; status: string }
export interface TestResult { nodes: Node[]; instance_count: number; offline_nodes: number }
export interface Usage { used: number; total: number }
export interface SystemInfo {
  hostname: string; os: string; arch: string; ip: string;
  uptime_seconds: number | null; cpu_cores: number; cpu_usage: number | null; loadavg: number[] | null;
  memory: Usage; disk: Usage & { path: string }; collected_at: string;
}
export interface HealthInfo { status: string; version: string; image_version?: string; hot_updated?: boolean }
export interface UpdateInfo {
  current_version: string; image_version: string; hot_updated: boolean; latest_version: string; latest_tag: string;
  has_update: boolean; release_url: string; notes: string; published_at: string; asset_name: string; asset_size: number;
  supported: boolean; unsupported_reason: string;
}
export interface UpdateAccepted { ok: boolean; version: string; restarting: boolean }
export interface Guest {
  vmid: number; name: string; status: string; cpu: number; cpus: number;
  mem: number; maxmem: number; kind: 'qemu' | 'lxc'; locked: boolean; template?: boolean;
  uptime?: number;
}
export interface DashboardData {
  host: { cpu: number; uptime: number; loadavg?: (string | number)[]; memory: Usage; rootfs: Usage };
  guests: Guest[];
}
export interface Audit { service_id?: string; id: string; time: string; service_name: string; action: string; source?: string; target?: string; result: string }
export interface TelegramNotifyConfig {
  enabled: boolean;
  commands_enabled: boolean;
  allow_control: boolean;
  chat_id: string;
  api_base: string;
  failure_threshold: number;
  notify_recovery: boolean;
  resource_alert_enabled: boolean;
  cpu_threshold: number;
  memory_threshold: number;
  storage_threshold: number;
  resource_consecutive: number;
  resource_cooldown_minutes: number;
  has_token: boolean;
}
export interface TelegramNotifyDraft extends Omit<TelegramNotifyConfig, 'has_token'> {
  bot_token: string;
}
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
const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
export const formatTime = (time: string) => timeFormatter.format(new Date(time));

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
export interface PVETemplate { storage: string; volid: string; name: string; size: number }
export interface PVEBridge { iface: string; active: boolean; cidr?: string; comments?: string }
export interface PVEProvisionOptions {
  next_id: number; root_storages: PVEStorage[]; templates: PVETemplate[]; isos?: PVETemplate[]; bridges: PVEBridge[]; warnings?: string[];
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
export type WidgetKind = 'service_card' | 'pve_node' | 'pve_guests' | 'pve_audit' | 'fnos_host' | 'fnos_storage' | 'fnos_docker' | 'fnos_audit' | 'ros_host' | 'ros_ifaces' | 'ros_leases' | 'ros_audit' | 'linux_host' | 'linux_audit' | 'localdns_overview' | 'host_summary' | 'recent_audit' | 'custom_links' | 'custom_notes';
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

export interface ConfigBackup {
  schema_version: 1;
  exported_at: string;
  services: Omit<Service, 'has_credential' | 'probe' | 'probe_history'>[];
  groups: string[];
  pinned_ids: string[];
  overview_widgets: OverviewWidgets;
  locks: string[];
  telegram: Omit<TelegramNotifyConfig, 'has_token'>;
}
export interface ConfigImportSummary {
  added_services: number;
  skipped_services: number;
  replaced_services: number;
  need_credentials_count: number;
  groups_count: number;
  locks_count: number;
}

export type LocalDNSRankType = 'client' | 'domain' | 'domain_set' | 'slowest';
export type LocalDNSLogAction = 'start' | 'stop' | 'clear';
const localDNSBase = (id: string) => '/api/localdns/' + encodeURIComponent(id);
export const localDNSPaths = {
  test: '/api/localdns/test',
  dashboard: (id: string) => localDNSBase(id) + '/dashboard',
  entries: (id: string, query: URLSearchParams) => localDNSBase(id) + '/querylog/entries?' + query,
  rank: (id: string, kind: LocalDNSRankType, limit: number) => localDNSBase(id) + '/querylog/rank/' + kind + '?limit=' + limit,
  features: (id: string) => localDNSBase(id) + '/features',
  querylog: (id: string, action: LocalDNSLogAction) => localDNSBase(id) + '/querylog/' + action,
  flush: (id: string, key: string) => localDNSBase(id) + '/caches/' + encodeURIComponent(key) + '/flush',
};
export interface LocalDNSTest { version: string; online: boolean; dns_listen: string; api_listen: string; latency_ms: number }
export interface LocalDNSFeatures {
  request_blocking: boolean; block_special_qtypes: boolean; adguard: boolean; block_aaaa: boolean;
  full_cache: boolean; route_cache: boolean; client_policy: 'normal' | 'listed_proxy_only' | 'listed_direct';
}
export interface LocalDNSDashboard {
  status: {
    version: string; allocator: string; dns_listen: string; api_listen: string; cache_entries: number;
    stats: { total: number; cache_hits: number; errors: number; domestic: number; foreign: number; foreign_ecs: number;
      fakeip: number; blocked: number; adguard_blocked: number; rewritten: number; overload_rejected: number; local: number };
    upstream_stats: { tag: string; group: string; protocol: string; addr: string; requests: number; errors: number;
      timeouts: number; state: string; suspended_for_s: number; suspend_reason: string; unhealthy: boolean;
      srtt_ms: number; latency_p50_ms: number; latency_p90_ms: number; latency_p99_ms: number;
      last_error: string; last_error_unix: number; recent_errors: { time: number; error: string }[] | null }[] | null;
  } | null;
  overview: {
    total_queries: number | null; average_duration_ms: number | null; client_count: number | null;
    cache_entries: number | null; cache_bytes: number | null; budget_bytes: number | null;
    healthy_upstreams: number | null; unhealthy_upstreams: number | null; capturing: boolean | null;
  };
  querylog_status: { capturing: boolean | null; dropped_blocks: number } | null;
  querylog_stats: { total_queries: number; average_duration_ms: number; live_domain_count: number; client_count: number;
    domain_count: number; capacity: number; capturing: boolean | null } | null;
  cache_settings: { cache_memory_mb: number; default_mb: number; restart_needed: boolean; caches: {
    key: string; tag: string; entries: number; bytes: number; budget_bytes: number; max_entries: number; stale_ttl: number; save_interval: number;
  }[] | null } | null;
  features: Partial<LocalDNSFeatures> | null; client_aliases: Record<string, string> | null; warnings: string[];
}
export interface LocalDNSLog {
  query_time: number; client_ip: string; query_name: string; query_type: string; query_class: string; domain_set: string;
  response_code: string; duration_ms: number; trace_id: string; cache: boolean; answers: { data: string }[] | null;
  learning: string; upstream_attempt: string;
}
export interface LocalDNSEntries {
  logs: LocalDNSLog[] | null; client_aliases: Record<string, string> | null;
  pagination: { current_page: number; total_pages: number; total_items: number; limit: number };
  filters: { query_types: string[] | null; domain_sets: string[] | null; response_codes: string[] | null };
}
export interface LocalDNSRank { key: string; count: number }

export const linuxPath = (id: string) => servicePath(id) + '/linux';
interface LinuxInfo { hostname: string; os: string; arch: string; kernel: string }
export interface LinuxTest extends LinuxInfo { docker: boolean; ssh_host_fingerprint: string }
export interface LinuxDashboard {
  host: LinuxInfo & { uptime: number; loadavg: number[] | null; cpu_percent: number | null; cpu_cores: number;
    memory: Usage; swap: Usage; host_locked: boolean };
  disks: (Usage & { device: string; mount: string; fstype: string })[];
  interfaces: { name: string; rx_bytes: number; tx_bytes: number; rx_rate: number; tx_rate: number }[];
  systemd: { unit: string; load: string; active: string; sub: string; description: string; locked: boolean }[];
  docker: { available: boolean; containers: { id: string; name: string; image: string; state: string; status: string; locked: boolean }[] };
  processes: { pid: number; user: string; cpu: number; mem: number; rss_bytes: number; command: string }[];
  ports: { proto: string; local: string; pid: number; process: string }[];
  warnings: string[];
}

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
  id: string; name: string; image: string; image_id?: string; state: string; status: string; project?: string; locked: boolean;
}
export interface FNOSLogSnapshot {
  container_id: string; tail: number; logs: string; lines: number; truncated: boolean; fetched_at: string;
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
