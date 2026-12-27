import type { FNOSContainer, FNOSDashboard, Usage } from '../../shared/api';

export const abnormalContainer = (container: FNOSContainer) =>
  /unhealthy/i.test(container.status || '') || ['dead', 'restarting', 'paused'].includes(container.state);

export const runningContainers = (data: FNOSDashboard) =>
  data.containers.filter(container => container.state === 'running').length;

export const poolUsage = (data: FNOSDashboard): Usage => data.pools.reduce(
  (sum, pool) => ({ used: sum.used + pool.used, total: sum.total + pool.total }),
  { used: 0, total: 0 },
);
