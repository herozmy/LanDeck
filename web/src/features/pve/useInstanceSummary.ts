import { useEffect, useState } from 'react';
import { api, servicePath, type DashboardData, type Node, type Service } from '../../shared/api';

export function useInstanceSummary(service: Service) {
  const [summary, setSummary] = useState<{ running: number; total: number }>();
  const base = servicePath(service.id) + '/pve/nodes';
  const enabled = service.adapter_type === 'pve' && service.has_credential;
  useEffect(() => {
    if (!enabled) return;
    let pending: AbortController | undefined;
    async function refresh() {
      if (pending) return;
      const controller = new AbortController();
      pending = controller;
      const { signal } = controller;
      try {
        const nodes = await api<Node[]>(base, 'GET', undefined, signal);
        const online = nodes.filter(node => node.status === 'online');
        if (!online.length) {
          if (!signal.aborted) setSummary(undefined);
          return;
        }
        const snapshots = await Promise.all(online.map(node =>
          api<DashboardData>(base + '/' + encodeURIComponent(node.node), 'GET', undefined, signal)));
        const guests = snapshots.flatMap(snapshot => snapshot.guests);
        if (!signal.aborted) setSummary({ running: guests.filter(guest => guest.status === 'running').length, total: guests.length });
      } catch {
        if (!signal.aborted) setSummary(undefined);
      } finally {
        controller.abort();
        pending = undefined;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => { pending?.abort(); window.clearInterval(timer); };
  }, [base, enabled]);
  return enabled ? summary : undefined;
}
