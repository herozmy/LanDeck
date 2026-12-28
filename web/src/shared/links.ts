import type { Service } from './api';

export function webURL(raw: string) {
  try {
    const url = new URL(raw);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.href;
  } catch { /* Ignore invalid URLs in legacy data. */ }
}

export function serviceLinks(service: Service) {
  const local = webURL(service.url);
  const external = webURL(service.external_url);
  return { primary: local ?? external, alternate: local && external !== local ? external : undefined };
}
