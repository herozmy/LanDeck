import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SourceTextModule } from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';

const dist = new URL('../dist/', import.meta.url);
const html = readFileSync(new URL('index.html', dist), 'utf8');

// Run the built ESM graph in each window, including lazy chunks that import the entry.
function startApp(dom) {
  const { document, location } = dom.window;
  const entry = document.querySelector('script[type="module"][src]');
  assert.ok(entry, 'missing module entry in dist/index.html');
  const modules = new Map();
  function resolve(specifier, parent) {
    const url = new URL(specifier, parent?.identifier ?? location.href);
    assert.equal(url.origin, location.origin);
    if (!modules.has(url.href)) {
      const code = readFileSync(new URL('.' + url.pathname, dist), 'utf8');
      modules.set(url.href, new SourceTextModule(code, {
        identifier: url.href, context: dom.getInternalVMContext(),
        initializeImportMeta(meta) { meta.url = url.href; },
        importModuleDynamically: load,
      }));
    }
    return modules.get(url.href);
  }
  async function load(specifier, parent) {
    const mod = resolve(specifier, parent);
    if (mod.status === 'unlinked') await mod.link(resolve);
    await mod.evaluate();
    return mod;
  }
  return load(entry.src);
}

const testServices = [
  { id: 'pve-1', name: '第一台', group: '机柜' },
  { id: 'pve-2', name: '第二台', group: '实验室' },
].map((service, sort_order) => ({ ...service, sort_order, adapter_type: 'pve', url: 'https://pve.invalid:8006',
  probe_type: 'http', auth_mode: 'token', has_credential: true, external_url: '', description: '' }));

function fixture(t, hash = '#/', { holdCatalog, holdProbe, holdSystem, holdAudit, auditFailure, holdImport, holdImportedConfig, importFailure,
  widgetFailure, auditEntries = [], viewportWidth = 1024, initialStorage = {}, backup,
  health = { status: 'ok', version: '1.2.3' }, extraUpdate, captureNavigation = false,
  extraPVE, extraFNOS, extraROS, extraLinux, extraLocalDNS, mirrorDesktopToMobile = false, initialWidgets = { trigger: 'sparse', customized: true, widgets: [] },
  pveNodes = [{ node: 'pve', status: 'online' }], initialServices = testServices, initialPins = initialServices.map(s => s.id), initialGroups = [...new Set(initialServices.map(s => s.group).filter(Boolean))] } = {}) {
  const jsdomErrors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => jsdomErrors.push(error));
  const dom = new JSDOM(html, { url: 'http://localhost:8080/' + hash, runScripts: 'outside-only',
    ...(captureNavigation ? { virtualConsole } : {}) });
  const { window } = dom;
  t.after(() => window.close());
  const { document } = window;
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  const intervals = new Map();
  const deadlines = new Map();
  let timerID = 0;
  let deadlineID = 0;
  const nativeTimeout = window.setTimeout.bind(window);
  const nativeClear = window.clearTimeout.bind(window);
  window.setInterval = (callback, ms) => {
    intervals.set(++timerID, { callback, ms });
    return timerID;
  };
  window.clearInterval = id => intervals.delete(id);
  window.setTimeout = (callback, ms, ...args) => {
    if (ms < 1_000 || ms === undefined) return nativeTimeout(callback, ms, ...args);
    deadlines.set(--deadlineID, { callback, ms });
    return deadlineID;
  };
  window.clearTimeout = id => { if (id < 0) deadlines.delete(id); else nativeClear(id); };
  Object.defineProperty(window, 'innerWidth', { value: viewportWidth, writable: true });
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLElement.prototype.setPointerCapture = function () {};

  let services = structuredClone(initialServices);
  const groups = [...initialGroups];
  let widgetLayout = structuredClone(initialWidgets);
  // Mock the widgets API after server-side migration of the supplied legacy pins.
  if (!widgetLayout.widgets.some(widget => widget.kind === 'service_card')) {
    const cards = initialPins.map(id => ({
      id: 'home-' + id, kind: 'service_card', title: services.find(service => service.id === id).name, span: '1', service_id: id,
    }));
    const pve = cards.find(card => services.find(service => service.id === card.service_id).adapter_type === 'pve');
    if (!widgetLayout.customized && widgetLayout.trigger === 'sparse' && pve && !widgetLayout.widgets.length) {
      widgetLayout.widgets = [
        ['pve_node', 'PVE 节点资源'], ['pve_guests', 'PVE 实例速览'], ['pve_audit', 'PVE 操作动态'],
      ].map(([kind, title]) => ({ id: 'auto-' + kind, kind, title, span: '1', service_id: pve.service_id }));
    }
    widgetLayout.widgets.unshift(...cards);
  }
  widgetLayout.mobile_widgets ??= mirrorDesktopToMobile ? structuredClone(widgetLayout.widgets) : [];
  widgetLayout.mobile_columns ??= '1';
  const guests = [
    { vmid: 100, name: 'Router', kind: 'qemu', status: 'running', uptime: 500, locked: false },
    { vmid: 101, name: 'Media', kind: 'lxc', status: 'stopped', uptime: 0, locked: false },
  ].map(g => ({ ...g, cpu: 0, cpus: 2, mem: 0, maxmem: 512 }));
  const host = { cpu: 0, uptime: 2000, memory: { used: 0, total: 10 }, rootfs: { used: 0, total: 10 } };
  const calls = [];
  let failDashboard = false;
  let systemReads = 0;
  let imported = false;
  let notifyConfig = { enabled: false, commands_enabled: false, allow_control: false, chat_id: '', api_base: '', failure_threshold: 2, notify_recovery: true, has_token: true };
  window.fetch = async (url, options) => {
    // JSDOM runs Vite's modulepreload fallback. Resolve the same built assets as startApp.
    if (url.startsWith(window.location.origin + '/assets/') && !options?.method) {
      return new Response(readFileSync(new URL('.' + new URL(url).pathname, dist)));
    }
    const { method, body } = options;
    calls.push({ url, method, signal: options.signal, body });
    const payload = body && JSON.parse(body);
    let data;
    let status = 200;
    if (url === '/api/health') {
      data = await (typeof health === 'function' ? health() : health);
    } else if (extraUpdate && url.startsWith('/api/update/')) {
      ({ data, status = 200 } = await extraUpdate({ url, method, payload }));
    } else if (backup && url === '/api/config/export') {
      data = backup;
    } else if (backup && url === '/api/config/import') {
      if (holdImport) await holdImport;
      if (importFailure) throw new window.Error(importFailure);
      const replace = payload.mode === 'replace';
      const incoming = payload.config.services.map(s => ({ ...s, has_credential: s.id === 'pve-1' }));
      services = replace ? incoming : [...services, ...incoming.filter(s => !services.some(old => old.id === s.id))];
      widgetLayout = payload.config.overview_widgets;
      imported = true;
      data = { added_services: 1, skipped_services: replace ? 0 : 1, replaced_services: replace ? 1 : 0,
        need_credentials_count: 1, groups_count: 3, locks_count: 1 };
    } else if (url === '/api/notify/telegram') {
      if (method === 'PUT') {
        const { bot_token, ...settings } = payload;
        notifyConfig = { ...notifyConfig, ...settings, has_token: bot_token?.trim() ? true : notifyConfig.has_token };
      }
      data = { ...notifyConfig };
    } else if (url === '/api/notify/telegram/test') {
      data = { ok: true, message: '测试消息已发送' };
    } else if (url === '/api/services') {
      if (method === 'POST') {
        const service = { ...payload, id: 'new-' + services.length, sort_order: services.length, has_credential: false };
        services.push(service);
        if (service.group && !groups.includes(service.group)) groups.push(service.group);
        data = service;
        status = 201;
      } else {
        if (holdCatalog) await holdCatalog;
        if (imported && holdImportedConfig) await holdImportedConfig;
        data = services;
      }
    } else if (method === 'DELETE' && /^\/api\/services\/[^/]+$/.test(url)) {
      const id = decodeURIComponent(url.split('/').at(-1));
      services = services.filter(service => service.id !== id);
      const keep = widget => widget.kind !== 'service_card' || widget.service_id !== id;
      widgetLayout.widgets = widgetLayout.widgets.filter(keep);
      widgetLayout.mobile_widgets = widgetLayout.mobile_widgets.filter(keep);
      status = 204;
    } else if (url === '/api/services/order') {
      services = payload.ids.map((id, sort_order) => ({ ...services.find(s => s.id === id), sort_order }));
      data = services;
    } else if (method === 'PUT' && /^\/api\/services\/[^/]+$/.test(url)) {
      const service = services.find(item => item.id === decodeURIComponent(url.split('/').at(-1)));
      service.name = payload.name;
      service.url = payload.url;
      service.probe_type = payload.probe_type;
      service.insecure_skip_verify = payload.insecure_skip_verify;
      data = service;
    } else if (url === '/api/overview/widgets') {
      if (widgetFailure) throw new window.Error(widgetFailure);
      if (method === 'PUT') {
        widgetLayout = { ...widgetLayout, ...payload };
        if (payload.widgets) widgetLayout.customized = true;
        if (payload.mobile_widgets) widgetLayout.mobile_customized = true;
      }
      data = widgetLayout;
    } else if (method === 'POST' && url.startsWith('/api/services/') && url.endsWith('/probe')) {
      const service = { ...services.find(item => item.id === decodeURIComponent(url.split('/').at(-2))) };
      if (holdProbe) await holdProbe;
      const probe = { status: 'online', latency_ms: 4, checked_at: '2026-12-31T03:00:00Z' };
      data = { ...service, probe, probe_history: [probe] };
    } else if (url === '/api/probes') {
      data = services;
    } else if (url === '/api/groups') {
      if (method === 'POST' && !groups.includes(payload.name)) groups.push(payload.name);
      data = groups;
    } else if (url === '/api/audit' || url.startsWith('/api/audit?')) {
      if (holdAudit) await holdAudit;
      if (auditFailure) throw new window.Error(auditFailure);
      const serviceID = new URL(url, window.location.href).searchParams.get('service_id');
      data = serviceID ? auditEntries.filter(entry => entry.service_id === serviceID) : auditEntries;
    } else if (url === '/api/system') {
      if (holdSystem) await holdSystem;
      data = {
        hostname: 'landeck-test', os: 'linux', arch: 'amd64', ip: '192.168.1.20',
        uptime_seconds: 3600, cpu_cores: 4, cpu_usage: ++systemReads / 10, loadavg: [0.3, 0.2, 0.1],
        memory: { used: 2 ** 30, total: 4 * 2 ** 30 },
        disk: { path: '/data', used: 2 ** 30, total: 16 * 2 ** 30 }, collected_at: '2026-12-09T10:00:00Z',
      };
    } else if (url.endsWith('/nodes')) {
      data = pveNodes;
    } else if (url.endsWith('/nodes/pve')) {
      if (failDashboard) {
        failDashboard = false;
        throw new window.Error('临时连接失败');
      }
      data = { host, guests };
    } else if (extraFNOS && (url.includes('/fnos/') || url === '/api/fnos/test')) {
      ({ data, status = 200 } = await extraFNOS({ url, method, payload }));
    } else if (extraLocalDNS && url.startsWith('/api/localdns/')) {
      ({ data, status = 200 } = await extraLocalDNS({ url, method, payload }));
    } else if (extraLinux && url.includes('/linux/')) {
      ({ data, status = 200 } = await extraLinux({ url, method, payload }));
    } else if (extraROS && url.includes('/ros/')) {
      ({ data, status = 200 } = await extraROS({ url, method, payload }));
    } else if (url.endsWith('/power')) {
      status = 202;
      data = { status: 'accepted' };
    } else if (extraPVE && url.startsWith('/api/services/') && url.includes('/pve/nodes/')) {
      ({ data, status = 200 } = await extraPVE({ url, method, payload }));
    } else {
      throw new window.Error('Unexpected fetch: ' + url);
    }
    return { ok: status < 400, status, json: async () => structuredClone(data) };
  };
  for (const [key, value] of Object.entries(initialStorage)) window.localStorage.setItem(key, value);
  const startup = startApp(dom);
  t.after(() => startup);
  return { window, document, intervals, deadlines, guests, calls, jsdomErrors, widgetLayout: () => structuredClone(widgetLayout), failNextDashboard: () => { failDashboard = true; } };
}

async function until(check, name) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(name);
}

function button(scope, text) {
  const matches = [...scope.querySelectorAll('button')];
  const result = matches.find(btn => btn.textContent.trim() === text || btn.getAttribute('aria-label') === text);
  assert.ok(result, 'missing button: ' + text);
  return result;
}

function assertHostPanelAfter(element) {
  const document = element.ownerDocument;
  assert.equal(document.querySelectorAll('.system-panel').length, 1);
  assert.equal(document.querySelectorAll('#host-metrics').length, 1);
  assert.ok(element.nextElementSibling?.matches('#host-metrics.system-panel'));
}

async function openSettings(document) {
  await until(() => document.querySelector('.nav-actions'), 'navigation loaded');
  button(document.querySelector('.nav-actions'), '设置').click();
  await until(() => document.querySelector('.settings-modal[open]'), 'settings opened');
  return document.querySelector('.settings-modal');
}

async function openSorting(document) {
  const settings = await openSettings(document);
  if (settings.querySelector('.settings-ios-list')) button(settings, '常规与排序').click();
  await until(() => settings.querySelector('.service-order'), 'service order displayed');
  return settings;
}

async function openNavigation(document, label) {
  const nav = document.querySelector('.nav-tabs');
  button(nav, label).click();
  await until(() => nav.querySelector('.nav-popover'), 'navigation choices open');
  return nav.querySelector('.nav-popover');
}

function row(document, name) {
  const result = [...document.querySelectorAll('tbody tr')].find(item => item.textContent.includes(name));
  assert.ok(result, 'missing guest: ' + name);
  return result;
}

async function openGuestSheet(card) {
  const opener = card.querySelector('.sheet-open');
  assert.ok(opener?.matches('.icon-action[aria-haspopup="dialog"]'));
  assert.match(opener.getAttribute('aria-label'), /^操作 /);
  assert.ok(opener.closest('.vm-card-top .vm-card-right')?.querySelector('.badge'));
  assert.ok(card.classList.contains('clickable'));
  assert.ok(!card.querySelector('.overflow-menu, .op-group, .btn.sheet-open'));
  opener.click();
  const sheet = () => card.ownerDocument.querySelector('.action-sheet[role="dialog"]');
  await until(sheet, 'guest action sheet opens');
  return sheet();
}

async function fastTick(app) {
  const findTimer = () => [...app.intervals.values()].find(item => item.ms === 1_500);
  await until(findTimer, 'missing 1.5 second polling interval');
  await delay(0);
  const before = app.calls.filter(call => call.url.endsWith('/nodes/pve')).length;
  findTimer().callback();
  await until(() => app.calls.filter(call => call.url.endsWith('/nodes/pve')).length > before, 'fast tick fetched node details');
}

test('overview lists services in order, keeps system polling and opens audit from settings', async t => {
  const { promise: holdCatalog, resolve: releaseCatalog } = Promise.withResolvers();
  const app = fixture(t, '#/', {
    holdCatalog, viewportWidth: 390, mirrorDesktopToMobile: true,
    auditEntries: [
      { id: 'audit-1', time: '2026-12-09T10:00:00Z', service_name: '第一台', action: 'lock', result: '已开启核心锁定' },
      { id: 'audit-2', time: '2026-12-09T09:00:00Z', service_name: '第二台', source: 'telegram', action: 'reboot', result: 'PVE 已受理' },
    ],
  });
  const { window, document, intervals, calls } = app;
  const system = () => document.querySelector('.system-panel');
  await until(() => document.querySelector('main [role=status]'), 'overview loading');
  assertHostPanelAfter(document.querySelector('main [role=status]'));
  releaseCatalog();
  await until(() => system()?.textContent.includes('10%') && document.querySelectorAll('.service-card').length === 2,
    'system information and all services loaded');
  const shell = document.querySelector('.home-shell');
  assert.equal(shell.querySelectorAll('.overview-summary').length, 1);
  assertHostPanelAfter(shell.querySelector('.overview-summary'));
  assert.ok(shell.querySelector('.system-panel ~ .service-grid'));
  assert.ok(!document.querySelector('.health-bar, .system-freshness, .freshness, .stats'));
  assert.doesNotMatch(document.body.textContent, /服务巡检|更新于/);
  assert.equal(shell.querySelector('.health-pill').textContent, '全部正常');
  assert.match(shell.querySelector('.summary-metrics').textContent, /0 \/ 2 在线.*平均延迟.*0 核心锁定/);
  assert.deepEqual([...system().querySelectorAll('[role="meter"]')].map(node => node.getAttribute('aria-valuenow')), ['10', '25', '6']);
  assert.match(system().querySelector('.host-name').textContent, /landeck-test · 192\.168\.1\.20 · 运行 1 小时/);
  await until(() => shell.querySelector('.device-strip-metrics')?.textContent.includes('实例1 / 2'), 'PVE instance count loaded');
  const card = shell.querySelector('.core-card');
  assert.equal(card.dataset.adapter, 'pve');
  assert.equal(card.querySelector('.probe-state').textContent, '待探活');
  assert.match(card.querySelector('.mono').textContent, /pve\.invalid/);
  assert.ok(button(card, '编辑'));
  assert.ok(button(card, 'PVE 控制'));
  assert.doesNotMatch(document.body.textContent, /已接入服务显示|固定到首页|已固定/);
  assert.ok(!document.querySelector('.audit-card'));
  assert.ok(!calls.some(call => call.url === '/api/audit'));
  assert.ok(calls.some(call => call.method === 'GET' && call.url === '/api/overview/widgets'));
  assert.ok(!calls.some(call => call.url === '/api/groups'));
  assert.doesNotMatch(document.querySelector('main').textContent, /已保存分组|服务分组|管理分组|机柜|实验室/);
  assert.ok(!document.querySelector('.sidebar, .mobile-nav'));

  const toolbar = document.querySelector('.summary-actions');
  assert.deepEqual([...toolbar.querySelectorAll('.icon-action')].map(item => item.getAttribute('aria-label')), ['刷新服务', '调整布局']);
  assert.ok(document.documentElement.classList.contains('dark'), 'default is dark even on light systems');
  assert.equal(window.localStorage.getItem('landeck-theme'), null);
  const settings = await openSettings(document);
  await until(() => button(settings, '版本与更新').querySelector('small').textContent === '当前 v1.2.3', 'settings show the server version');
  assert.equal(settings.querySelector('footer.settings-version'), null);
  assert.deepEqual(calls.filter(c => c.url === '/api/health').map(c => c.method), ['GET']);
  assert.equal(settings.querySelector('h2').textContent, '设置');
  assert.deepEqual([...settings.querySelectorAll('.settings-ios-row')].map(row => row.getAttribute('aria-label')),
    ['常规与排序', '操作日志', 'Telegram 通知', '备份与迁移', '版本与更新']);
  assert.equal(settings.querySelector('.settings-update'), null);
  button(settings, '常规与排序').click();
  await until(() => settings.querySelector('.service-order'), 'general settings opened');
  assert.equal(settings.querySelectorAll('.service-order li').length, 2);
  button(settings, '浅色').click();
  await until(() => !document.documentElement.classList.contains('dark'), 'light theme enabled');
  assert.equal(window.localStorage.getItem('landeck-theme'), 'light');
  assert.equal(button(settings, '浅色').getAttribute('aria-pressed'), 'true');
  button(settings, '深色').click();
  await until(() => document.documentElement.classList.contains('dark'), 'dark theme restored');
  assert.equal(window.localStorage.getItem('landeck-theme'), 'dark');
  const polls = [...intervals.values()].filter(item => item.ms === 15_000);
  assert.equal(polls.length, 2, 'system and shared dashboard polling');
  polls.forEach(poll => poll.callback());
  await until(() => system().textContent.includes('20%'), 'system poll refreshed the CPU KPI');
  await backToSettings(settings);
  button(settings, '操作日志').click();
  await until(() => document.querySelector('dialog[open] .audit-row'), 'audit fetched and displayed in a modal');
  const dialog = document.querySelector('dialog[open]');
  assert.equal(dialog, settings);
  assert.equal(dialog.querySelector('h2').textContent, '操作日志');
  assert.ok(button(dialog, '返回设置列表'));
  assert.equal(document.querySelectorAll('dialog').length, 1);
  assert.match(dialog.textContent, /第一台.*已开启核心锁定/);
  assert.match(dialog.textContent, /第二台.*重启（Telegram）.*PVE 已受理/);
  assert.equal(calls.filter(call => call.url === '/api/audit').length, 1);
  dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('dialog'), 'Escape closes audit modal');
  assert.ok(!document.querySelector('.audit-row'));
  button(toolbar, '刷新服务').click();
  await until(() => calls.some(call => call.url === '/api/probes' && call.method === 'POST'), 'refresh runs probes');
  button(document.querySelector('.nav-actions'), '添加服务').click();
  await until(() => document.querySelector('.service-modal[open] form'), 'header opens service form');
  assert.ok(!document.querySelector('.sidebar-drawer'));
});

function auditEntry(result, service_id, action, target) {
  return { id: result, time: '2026-12-09T10:00:00Z', service_id, service_name: service_id || 'LanDeck', action, target, result };
}

function auditResults(scope) {
  return [...scope.querySelectorAll('.audit-row > span:last-child')].map(span => span.textContent);
}

function auditURLs(calls) {
  return calls.filter(call => call.url.startsWith('/api/audit')).map(call => call.url);
}

async function openAudit(document) {
  await until(() => document.querySelector('.overview-summary'), 'overview ready');
  button(await openSettings(document), '操作日志').click();
  await until(() => document.querySelector('dialog[open] .audit-head'), 'audit loaded');
  return document.querySelector('dialog[open]');
}

test('desktop settings use one accessible dialog and fetch audit only on its tab', async t => {
  const { document, window, calls } = fixture(t);
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  const settings = await openSettings(document);
  const nav = settings.querySelector('[role=tablist]');
  assert.equal(nav.getAttribute('aria-label'), '设置分类');
  assert.equal(nav.getAttribute('aria-orientation'), 'vertical');
  let visitedAudit = false;
  for (const label of ['常规与排序', 'Telegram 通知', '备份与迁移', '版本与更新', '常规与排序', '操作日志', 'Telegram 通知', '备份与迁移']) {
    const tab = button(nav, label);
    tab.click();
    await until(() => tab.getAttribute('aria-selected') === 'true', label + ' selected');
    assert.equal(document.querySelector('dialog[open]'), settings, 'dialog is not remounted');
    assert.equal(document.querySelectorAll('dialog').length, 1);
    assert.equal(settings.querySelector('footer.settings-version'), null);
    assert.equal(settings.querySelectorAll('[role=tab][aria-selected=true]').length, 1);
    assert.equal(settings.querySelectorAll('[role=tab][tabindex="0"]').length, 1);
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    assert.equal(panel.getAttribute('role'), 'tabpanel');
    assert.equal(panel.getAttribute('aria-labelledby'), tab.id);
    assert.equal(panel.hidden, false);
    if (label === '版本与更新') await until(() => panel.textContent.includes('当前版本 v1.2.3'), 'current version loaded');
    assert.equal(settings.querySelectorAll('[role=tabpanel]:not([hidden])').length, 1);
    visitedAudit ||= label === '操作日志';
    assert.deepEqual(auditURLs(calls), visitedAudit ? ['/api/audit'] : []);
  }
  assert.equal(calls.filter(call => call.url === '/api/health').length, 1, 'tab switches do not refetch the version');
  assert.equal(document.querySelector('.notify-modal, .backup-modal'), null, 'panels do not mount nested modals');
  button(nav, '常规与排序').click();
  await until(() => settings.querySelector('.drag-handle'), 'sorting visible');
  const general = button(nav, '常规与排序');
  general.focus();
  general.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  await until(() => button(nav, '版本与更新').getAttribute('aria-selected') === 'true', 'End selects last tab');
  assert.equal(document.activeElement, button(nav, '版本与更新'));
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
  await until(() => general.getAttribute('aria-selected') === 'true', 'Home selects first tab');
  assert.equal(document.activeElement, general);
  general.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
  await until(() => button(nav, '版本与更新').getAttribute('aria-selected') === 'true', 'arrow keys wrap tabs');
  assert.equal(document.activeElement, button(nav, '版本与更新'));
  button(settings, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'settings closed');
  assert.equal(document.activeElement, button(document.querySelector('.nav-actions'), '设置'));
});

async function backToSettings(settings) {
  button(settings, '返回设置列表').click();
  await until(() => settings.querySelectorAll('.settings-ios-group').length === 2, 'settings groups restored');
  assert.equal(settings.querySelector('h2').textContent, '设置');
  assert.equal(settings.querySelector('.settings-pane, .settings-back, .settings-nav, [role=tablist]'), null);
}

test('mobile settings drill into groups, refresh audit on entry and show update status', async t => {
  const { document, window, calls } = fixture(t, '#/', { viewportWidth: 767,
    health: { status: 'ok', version: '1.2.3', hot_updated: true },
    extraUpdate: () => ({ data: { ...availableUpdate, hot_updated: true } }) });
  const settings = await openSettings(document);
  await until(() => button(settings, '版本与更新').querySelector('small').textContent === '当前 v1.2.3 · 热更新', 'version loaded');
  assert.equal(settings.querySelector('.settings-nav, [role=tablist], .settings-pane, .settings-back'), null);
  assert.deepEqual([...settings.querySelectorAll('.settings-ios-group')].map(group =>
    [...group.querySelectorAll('button')].map(row => row.getAttribute('aria-label'))),
    [['常规与排序', '操作日志', 'Telegram 通知'], ['备份与迁移', '版本与更新']]);
  assert.deepEqual([...settings.querySelectorAll('.settings-ios-row small')].map(el => el.textContent),
    ['深浅色外观 · 服务排序', '查看 LanDeck 与设备操作记录', '故障提醒与 Bot 双向命令', '导出脱敏 JSON / 导入配置', '当前 v1.2.3 · 热更新']);
  assert.deepEqual(auditURLs(calls), []);
  for (const [label, selector] of [['常规与排序', '.service-order'], ['Telegram 通知', '.notify-body'], ['备份与迁移', '.backup-body'],
    ['操作日志', '.audit-head'], ['操作日志', '.audit-head'], ['版本与更新', '.settings-update']]) {
    button(settings, label).click();
    await until(() => settings.querySelector(selector), label + ' opens');
    assert.equal(settings.querySelector('h2').textContent, label);
    assert.equal(settings.querySelector('.settings-ios-group, [role=tablist], [role=tabpanel]'), null);
    assert.equal(document.querySelector('dialog[open]'), settings);
    if (label === '版本与更新') {
      button(settings, '检查更新').click();
      await until(() => settings.textContent.includes('发现新版本'), 'new version available');
    }
    await backToSettings(settings);
    assert.equal(document.activeElement, button(settings, label));
  }
  assert.deepEqual(auditURLs(calls), ['/api/audit', '/api/audit']);
  assert.equal(calls.filter(call => call.url === '/api/health').length, 1);
  const update = button(settings, '版本与更新');
  assert.ok(update.querySelector('.dot'));
  assert.equal(update.querySelector('small').textContent, '发现新版本 v1.2.4 · 热更新');
  update.click();
  await until(() => settings.querySelector('.settings-update'), 'update row reopens update');
  await backToSettings(settings);
  window.innerWidth = 768;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => settings.querySelector('.settings-nav') && settings.querySelector('.settings-update'), 'desktop panes restored');
  assert.equal(button(settings, '版本与更新').getAttribute('aria-selected'), 'true');
  assert.equal(settings.querySelector('.settings-ios-group, .settings-back'), null);
});

test('mobile overview and command palette open audit directly with a way back to settings', async t => {
  const { document } = fixture(t, '#/', { viewportWidth: 390, mirrorDesktopToMobile: true,
    initialWidgets: { trigger: 'sparse', customized: false, widgets: [] } });
  await until(() => document.querySelector('[data-kind=pve_audit] .widget-footer button'), 'audit widget loaded');
  for (const entry of ['widget', 'palette']) {
    if (entry === 'widget') button(document.querySelector('[data-kind=pve_audit]'), '查看全部 →').click();
    else {
      button(document.querySelector('.nav-actions'), '搜索').click();
      await until(() => document.querySelector('.palette-item'), 'command palette ready');
      [...document.querySelectorAll('.palette-item')].find(item => item.querySelector('.palette-label')?.textContent === '查看操作日志').click();
    }
    await until(() => document.querySelector('.settings-modal[open] .audit-head'), 'audit opened directly');
    const settings = document.querySelector('.settings-modal');
    assert.equal(settings.querySelector('h2').textContent, '操作日志');
    assert.equal(settings.querySelector('.settings-ios-group, .settings-nav'), null);
    await backToSettings(settings);
    button(settings, '关闭').click();
    await until(() => !document.querySelector('dialog'), 'settings closed');
  }
});

async function assertMobileSettingsBusy(window, settings, title) {
  const width = window.innerWidth;
  window.innerWidth = 390;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => settings.querySelector('.settings-back'), 'mobile subpage stays open');
  assert.equal(settings.querySelector('h2').textContent, title);
  for (const label of ['返回设置列表', '关闭']) {
    const action = button(settings, label);
    assert.ok(action.disabled);
    action.click();
  }
  window.innerWidth = width;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => settings.querySelector('.settings-nav'), 'desktop navigation restored');
  assert.equal(button(settings, title).getAttribute('aria-selected'), 'true');
}

for (const auditFailure of ['', '审计暂不可用']) {
  test(`audit tab preserves loading and ${auditFailure ? 'error' : 'empty'} states`, async t => {
    const { promise: holdAudit, resolve } = Promise.withResolvers();
    t.after(resolve);
    const { document, calls } = fixture(t, '#/', { holdAudit, auditFailure });
    const settings = await openSettings(document);
    assert.deepEqual(auditURLs(calls), []);
    button(settings, '操作日志').click();
    await until(() => settings.querySelector('[role=status]')?.textContent === '正在读取日志…', 'audit loading shown');
    assert.equal(settings.querySelector('.audit-head'), null);
    resolve();
    if (auditFailure) {
      await until(() => settings.querySelector('[role=alert]')?.textContent === '日志读取失败 · 审计暂不可用', 'audit error shown');
      assert.equal(settings.querySelector('.audit-head'), null);
    } else {
      await until(() => settings.textContent.includes('暂无该分类操作记录'), 'empty audit shown');
      assert.ok(button(settings, 'LanDeck (0)'));
    }
    assert.equal(document.querySelectorAll('dialog').length, 1);
  });
}

test('Ctrl/Cmd+K opens unified settings directly on audit', async t => {
  const { document, window, calls } = fixture(t);
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  for (const [index, modifier] of ['ctrlKey', 'metaKey'].entries()) {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', [modifier]: true, bubbles: true }));
    await until(() => document.querySelector('.palette'), 'command palette opened');
    const command = [...document.querySelectorAll('.palette-item')].find(item => item.querySelector('.palette-label')?.textContent === '查看操作日志');
    assert.ok(command);
    command.click();
    await until(() => document.querySelector('.settings-modal[open] .audit-head'), 'audit opened directly');
    const settings = document.querySelector('.settings-modal');
    assert.equal(button(settings, '操作日志').getAttribute('aria-selected'), 'true');
    assert.equal(settings.querySelector('.service-order'), null);
    assert.equal(document.querySelectorAll('dialog').length, 1);
    assert.equal(document.querySelector('.palette'), null);
    assert.equal(calls.filter(call => call.url === '/api/audit').length, index + 1);
    assert.equal(settings.querySelector('footer.settings-version'), null);
    button(settings, '关闭').click();
    await until(() => !document.querySelector('dialog'), 'settings closed');
  }
});

test('global audit filters by system action, service adapter and deleted service history', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: '文档', adapter_type: 'none' };
  const auditEntries = [
    auditEntry('通知配置', 'pve-1', 'notify_config'),
    auditEntry('连接节点', 'pve-1', 'test'),
    auditEntry('通知测试', 'nas-1', 'notify_test'),
    auditEntry('连接飞牛', 'nas-1', 'test'),
    auditEntry('故障通知', 'edge', 'notify'),
    auditEntry('连接路由', 'edge', 'test'),
    auditEntry('配置导入', 'wiki', 'config_import', 'replace'),
    auditEntry('普通服务', 'wiki', 'ping'),
    auditEntry('无服务 ID', undefined, 'lock', 'docker/web'),
    auditEntry('旧克隆', 'removed', 'clone'),
    auditEntry('旧删除', 'removed', 'delete'),
    auditEntry('旧创建', 'removed', 'create_lxc'),
    auditEntry('旧创建 VM', 'removed', 'create_vm'),
    auditEntry('旧快照', 'removed', 'snapshot_create'),
    auditEntry('旧备份', 'removed', 'backup_delete'),
    auditEntry('旧虚拟机', 'removed', 'start', 'node/qemu/101'),
    auditEntry('旧容器', 'removed', 'stop', 'node/lxc/102'),
    auditEntry('旧项目', 'removed', 'compose_deploy'),
    auditEntry('旧镜像', 'removed', 'image_remove'),
    auditEntry('旧 Docker', 'removed', 'lock', 'nas/docker/web'),
    auditEntry('旧租约', 'removed', 'static'),
    auditEntry('旧接口', 'removed', 'lock', 'router/interface/ether1'),
    auditEntry('未知操作', 'removed', 'test'),
  ];
  const { document, calls } = fixture(t, '#/', { initialServices: [...testServices, nasService, routerService, wiki],
    initialPins: [], auditEntries });
  const dialog = await openAudit(document);
  const all = auditEntries.map(entry => entry.result);
  assert.deepEqual(auditResults(dialog), all);
  assert.deepEqual([...dialog.querySelectorAll('.tabs button')].map(tab => tab.textContent),
    ['全部 (23)', 'LanDeck (5)', 'PVE (9)', '飞牛 NAS (4)', 'RouterOS (3)', '其他 (2)']);
  for (const [label, results] of [
    ['LanDeck', ['通知配置', '通知测试', '故障通知', '配置导入', '无服务 ID']],
    ['PVE', ['连接节点', '旧克隆', '旧删除', '旧创建', '旧创建 VM', '旧快照', '旧备份', '旧虚拟机', '旧容器']],
    ['飞牛 NAS', ['连接飞牛', '旧项目', '旧镜像', '旧 Docker']],
    ['RouterOS', ['连接路由', '旧租约', '旧接口']],
    ['其他', ['普通服务', '未知操作']],
    ['全部', all],
  ]) {
    const tab = button(dialog, label + ' (' + results.length + ')');
    tab.click();
    await until(() => tab.getAttribute('aria-pressed') === 'true', label + ' selected');
    assert.deepEqual(auditResults(dialog), results);
    if (label === 'PVE') assert.match(dialog.textContent, /克隆实例.*删除实例.*创建 LXC 容器.*创建虚拟机 VM/);
    assert.equal(dialog.querySelector('.audit-head').textContent, '最近 ' + results.length + ' 条');
  }
  assert.deepEqual(auditURLs(calls), ['/api/audit']);
  button(dialog, '关闭').click();
  await until(() => !document.querySelector('dialog[open]'), 'audit closed');
  auditEntries.unshift(auditEntry('新记录', 'pve-1', 'reboot'));
  const reopened = await openAudit(document);
  await until(() => auditResults(reopened)[0] === '新记录', 'reopening audit fetches new entries');
  assert.deepEqual(auditURLs(calls), ['/api/audit', '/api/audit']);
});

test('global audit keeps configured and historical categories and hides unused ones', async t => {
  const { document } = fixture(t, '#/', { auditEntries: [auditEntry('旧飞牛', 'deleted', 'start', 'docker/web')] });
  const dialog = await openAudit(document);
  assert.deepEqual([...dialog.querySelectorAll('.tabs button')].map(tab => tab.textContent),
    ['全部 (1)', 'LanDeck (0)', 'PVE (0)', '飞牛 NAS (1)']);
  button(dialog, 'PVE (0)').click();
  await until(() => dialog.textContent.includes('暂无该分类操作记录'), 'empty category message');
  assert.equal(dialog.querySelector('.audit-head').textContent, '最近 0 条');
  assert.deepEqual(auditResults(dialog), []);
});

test('PVE loads, refreshes and switches devices without displaying or fetching audit', async t => {
  const { document, calls } = fixture(t, '#/pve/pve-2');
  await until(() => document.querySelector('tbody tr'), 'PVE dashboard ready');
  assert.equal(document.querySelector('.audit-card, .audit-head'), null);
  button(document.querySelector('.topbar'), '刷新').click();
  await until(() => calls.filter(call => call.url.endsWith('/nodes/pve')).length === 2, 'PVE dashboard refreshed');
  button(await openNavigation(document, 'PVE'), '第一台').click();
  await until(() => document.querySelector('h1')?.textContent.includes('第一台') && document.querySelector('tbody tr'), 'switched PVE service');
  assert.equal(document.querySelector('.audit-card, .audit-head'), null);
  assert.deepEqual(auditURLs(calls), []);
});

test('shortcut wall links directly to web services and separates editing from navigation', async t => {
  const checked_at = '2026-12-09T10:00:00Z';
  const definitions = [
    { id: 'web', name: 'Wiki', external_url: 'https://wiki.example', probe_type: 'http',
      probe: { status: 'online', http_status: 200, latency_ms: 18, checked_at } },
    { id: 'tcp', name: 'SSH', url: 'tcp://ssh.example:22', probe_type: 'tcp',
      probe: { status: 'offline', latency_ms: 5, checked_at } },
    { id: 'none', name: 'Bookmark', probe_type: 'none' },
  ];
  const initialServices = definitions.map(service => ({ ...testServices[0], adapter_type: 'none', url: 'http://wiki.example', ...service }));
  const { document, calls } = fixture(t, '#/', { initialServices });
  await until(() => document.querySelectorAll('.service-card').length === 3, 'generic cards loaded');
  const cards = [...document.querySelectorAll('.service-card')];
  assert.equal(document.querySelectorAll('.shortcut-wall .shortcut').length, 3);
  assert.deepEqual(cards.map(card => card.querySelector('.probe-state').textContent), ['在线 · 18 ms', '离线', '已禁用探活']);
  assert.match(cards[0].querySelector('.probe-state').title, /HTTP 200/);
  assert.deepEqual([...cards[0].querySelectorAll('a')].map(link => link.href), ['http://wiki.example/', 'https://wiki.example/']);
  for (const link of cards[0].querySelectorAll('a')) {
    assert.equal(link.target, '_blank');
    assert.ok(link.relList.contains('noreferrer'));
    assert.equal(link.querySelector('button'), null);
  }
  assert.ok(cards[0].querySelector('a.shortcut-main h3'));
  assert.equal(cards[1].querySelectorAll('a').length, 0);
  assert.match(cards[1].textContent, /无网页地址/);
  assert.match(document.querySelector('.summary-metrics').textContent, /1 \/ 2 在线.*18 ms/);
  button(document, '1 项待处理').click();
  await until(() => document.querySelector('dialog[open]')?.textContent.includes('SSH 离线'), 'offline item in details');
  button(document.querySelector('dialog'), '关闭').click();
  await until(() => !document.querySelector('dialog'), 'details dismissed');
  button(cards[0], '编辑').click();
  await until(() => document.querySelector('.service-modal input[required]')?.value === 'Wiki', 'edit opens configuration');
  assert.equal(document.querySelector('.probe-history'), null);
  assert.ok(!calls.some(call => call.url.includes('/pve/')));
});

test('summary exposes services waiting for their first probe', async t => {
  const pending = { ...testServices[0], id: 'pending', name: '待探活入口', probe: undefined };
  const { document } = fixture(t, '#/', { initialServices: [pending], initialPins: [pending.id] });
  await until(() => document.querySelector('.summary-metrics')?.textContent.includes('0 / 1 在线'), 'summary loaded');
  assert.equal(document.querySelector('.health-pill').textContent.trim(), '全部正常');
  assert.equal(document.querySelector('.summary-metrics span').getAttribute('title'), '1 项待探活');
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('mobile service cards show only the last 30 probes with status, time and latency', async t => {
  const history = Array.from({ length: 32 }, (_, i) => ({
    status: 'online', http_status: 200, latency_ms: i, checked_at: new Date(Date.UTC(2026, 11, 9, 10, i)).toISOString(),
  }));
  history[30] = { ...history[30], status: 'offline', http_status: 503, latency_ms: 500 };
  const tcp = { status: 'online', latency_ms: 0, checked_at: history[0].checked_at };
  const web = { ...testServices[0], id: 'web', adapter_type: 'none', probe: history.at(-1), probe_history: history };
  const { document } = fixture(t, '#/', { viewportWidth: 375, mirrorDesktopToMobile: true, initialServices: [
    web, { ...web, id: 'tcp', probe_type: 'tcp', probe: tcp, probe_history: [tcp] },
    { ...web, id: 'disabled', probe_type: 'none' }, { ...web, id: 'empty', probe_history: [] },
  ] });
  await until(() => document.querySelectorAll('.service-card').length === 4, 'mobile cards loaded');
  const chart = document.querySelector('#service-card-web .probe-history');
  assert.match(chart.getAttribute('aria-label'), /最近 30 次探活，29 次在线/);
  const bars = chart.querySelectorAll('span');
  assert.equal(bars.length, 30);
  assert.match(bars[0].title, /\d\d:\d\d:\d\d · 在线 · HTTP 200 · 2 ms$/);
  assert.equal(bars[28].className, 'offline');
  assert.match(bars[28].title, /离线 · HTTP 503 · 500 ms$/);
  assert.equal(bars[29].className, 'online');
  assert.match(bars[29].title, /在线 · HTTP 200 · 31 ms$/);
  assert.ok(parseFloat(bars[28].style.height) > parseFloat(bars[29].style.height));
  assert.match(document.querySelector('#service-card-tcp .probe-history span').title, /在线 · 0 ms$/);
  assert.equal(document.querySelectorAll('.probe-history').length, 2);
});

test('hash navigation survives reload and browser history', async t => {
  const home = fixture(t);
  const { window, document } = home;
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  assert.equal(window.location.hash, '#/');

  button(document.getElementById('service-card-pve-2'), 'PVE 控制').click();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'selected service loaded');
  assert.equal(window.location.hash, '#/pve/pve-2');
  const nav = document.querySelector('.nav-tabs');
  assert.equal(button(nav, 'PVE').getAttribute('aria-current'), 'page');
  assert.equal(document.querySelectorAll('.node-controls select').length, 1, 'only node picker stays in PVE');
  const choices = await openNavigation(document, 'PVE');
  assert.equal(button(choices, '第二台').getAttribute('aria-current'), 'page');
  button(choices, '第一台').focus();
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !document.querySelector('.nav-popover'), 'Escape closes choices');
  assert.equal(document.activeElement, button(nav, 'PVE'));
  await openNavigation(document, 'PVE');
  document.querySelector('main').dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  await until(() => !document.querySelector('.nav-popover'), 'outside click closes choices');
  button(await openNavigation(document, 'PVE'), '第一台').click();
  await until(() => document.querySelector('h1')?.textContent.includes('第一台'), 'selected service changed');
  assert.equal(window.location.hash, '#/pve/pve-1');
  window.history.back();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'back restored selected service');
  window.history.back();
  await until(() => window.location.hash === '#/' && document.querySelectorAll('.service-card').length === 2, 'back restored full overview');
  window.history.forward();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'forward restored selected service');

  button(document, 'LanDeck').click();
  await until(() => window.location.hash === '#/' && document.querySelectorAll('.service-card').length === 2,
    'brand returns to overview');

  const restored = fixture(t, '#/pve/pve-2');
  await until(() => restored.calls.some(call => call.url === '/api/services/pve-2/pve/nodes'), 'PVE service restored from URL');
  assert.ok(!restored.calls.some(call => call.url.startsWith('/api/services/pve-1/pve/')));
  restored.document.querySelector('.skip-link').click();
  assert.equal(restored.window.location.hash, '#/pve/pve-2');
});

test('legacy group hashes return to the full overview and unknown PVE IDs fall back', async t => {
  const group = fixture(t, '#/group/' + encodeURIComponent('实验室'));
  await until(() => group.window.location.hash === '#/' && group.document.querySelectorAll('.service-card').length === 2,
    'old group link displays all services');
  assert.ok(!group.calls.some(call => call.url === '/api/groups'));

  let releaseCatalog;
  const holdCatalog = new Promise(resolve => { releaseCatalog = resolve; });
  const pve = fixture(t, '#/pve/deleted', { holdCatalog });
  await until(() => pve.calls.some(call => call.url === '/api/services'), 'catalog requested');
  assert.equal(pve.window.location.hash, '#/pve/deleted');
  releaseCatalog();
  await until(() => pve.window.location.hash === '#/pve', 'unknown PVE service fell back');
  await until(() => pve.calls.some(call => call.url === '/api/services/pve-1/pve/nodes'), 'default PVE service loaded');
});

test('fresh installs show setup and backup actions, with only the desktop overview tab', async t => {
  const { document, window } = fixture(t, '#/', { initialServices: [], viewportWidth: 768 });
  await until(() => document.querySelector('.welcome'), 'empty catalog loaded');
  const welcome = document.querySelector('.welcome');
  assertHostPanelAfter(welcome);
  assert.equal(welcome.querySelector('h1').textContent, '欢迎使用 LanDeck');
  assert.equal(welcome.querySelector('h2').textContent, '快速接入');
  assert.equal(document.querySelector('.home-empty, .service-options'), null);
  const header = document.querySelector('.app-header');
  assert.equal(header.querySelector('.brand').textContent, 'LanDeck');
  assert.equal(header.querySelector('.brand').tagName, 'BUTTON');
  assert.ok(header.querySelector('.brand .dot[aria-label=已连接]'));
  assert.equal(document.querySelector('aside, .sidebar, .sidebar-drawer'), null);
  assert.doesNotMatch(document.body.textContent, /服务操作/);
  assert.deepEqual([...header.querySelectorAll('nav button')].map(btn => btn.textContent), ['总览']);
  assert.deepEqual([...header.querySelectorAll('.nav-actions button')].map(btn => btn.getAttribute('aria-label')), ['搜索', '添加服务', '设置']);
  const settings = await openSettings(document);
  assert.match(settings.querySelector('.service-order').textContent, /暂无服务/);
  assert.equal(settings.querySelector('.drag-handle'), null);
  button(settings, 'Telegram 通知').click();
  await until(() => settings.querySelector('.notify-body input'), 'notifications open without services');
  assert.equal(button(settings, 'Telegram 通知').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelectorAll('dialog[open]').length, 1);
  button(settings, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'notifications close');
  const adapter = () => document.querySelector('dialog[open] .service-type-grid [aria-pressed=true]');
  for (const [name, type] of [['接入 Proxmox VE', 'pve'], ['接入飞牛 NAS', 'fnos'], ['接入 RouterOS', 'ros'], ['接入 Linux', 'linux'], ['接入 LocalDNS', 'localdns'], ['添加普通服务', 'none']]) {
    button(welcome, name).click();
    await until(() => adapter()?.value === type, name + ' selects the adapter');
    button(document.querySelector('dialog'), '关闭').click();
    await until(() => !document.querySelector('dialog'), 'setup closed');
  }
  window.innerWidth = 767;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !document.querySelector('.nav-tabs'), 'no dock without adapters');
  assert.equal(header.querySelector('.nav-current'), null);
  assert.equal(header.querySelectorAll('.nav-actions button').length, 3);
  button(document.querySelector('.welcome'), '从备份导入配置').click();
  await until(() => document.querySelector('.settings-modal[open] .backup-body'), 'mobile restore opens backup settings');
  assert.equal(document.querySelector('.settings-modal h2').textContent, '备份与迁移');
  await backToSettings(document.querySelector('.settings-modal'));
});

test('setup remains available when the empty catalog cannot load its widget layout', async t => {
  const { document } = fixture(t, '#/', { initialServices: [], widgetFailure: '布局暂不可用' });
  await until(() => document.querySelector('.welcome') && document.querySelector('main [role=alert]'), 'setup and warning');
  assert.match(document.querySelector('main [role=alert]').textContent, /布局暂不可用/);
  assert.ok(button(document, '接入 Proxmox VE'));
  assert.equal(document.querySelector('.home-empty'), null);
});

test('host metrics stay below the error when services have no loaded layout', async t => {
  const { document } = fixture(t, '#/', { widgetFailure: '布局暂不可用' });
  await until(() => document.querySelector('main [role=alert]'), 'layout failed');
  assertHostPanelAfter(document.querySelector('main [role=alert]'));
});

test('device routes distinguish an unconfigured adapter from an unknown instance', async t => {
  for (const [service, title, action, detail] of [
    [nasService, '接入飞牛 NAS', '添加飞牛 NAS', /磁盘 SMART.*Docker 容器与 Compose/],
    [routerService, '接入 RouterOS', '添加 RouterOS', /实时流量、DHCP 终端、路由表与防火墙规则/],
  ]) {
    const route = '#/' + service.adapter_type;
    let release;
    const holdCatalog = new Promise(resolve => { release = resolve; });
    const { document, window } = fixture(t, route, { holdCatalog });
    await until(() => document.querySelector('.empty.compact')?.textContent.includes('正在读取'), 'awaiting catalog');
    assert.equal(document.querySelector('.empty button'), null);
    release();
    await until(() => document.querySelector('.empty h2')?.textContent === title, 'adapter guide');
    assert.equal(window.location.hash, route);
    assert.match(document.querySelector('.empty p').textContent, detail);
    button(document.querySelector('.empty'), action).click();
    await until(() => document.querySelector('.service-modal[open] .service-type-grid [aria-pressed=true]')?.value === service.adapter_type,
      'guide opens correct form');
    const invalid = fixture(t, route + '/missing', { initialServices: [service] });
    await until(() => invalid.document.querySelector('.empty')?.textContent.includes('服务不存在'), 'invalid ID warning');
    assert.equal(invalid.document.querySelector('.empty button'), null);
    assert.equal(invalid.window.location.hash, route + '/missing');
  }
});

test('first device setup adds its dock tab, opens the saved device and removes it only after confirmation', async t => {
  for (const [type, label, action] of [['fnos', '飞牛 NAS', '添加飞牛 NAS'], ['ros', 'RouterOS', '添加 RouterOS']]) {
    const { document, window, calls } = fixture(t, '#/' + type, {
      initialServices: [], viewportWidth: 390, extraFNOS: () => ({ data: nasDashboard }), extraROS: () => ({ data: rosDashboard }),
    });
    await until(() => document.querySelector('.empty .btn'), 'device setup ready');
    assert.ok(!document.querySelector('nav'));
    button(document.querySelector('.empty'), action).click();
    const form = () => document.querySelector('dialog.service-modal[open]');
    await until(form, 'new device form');
    setField(window, form().querySelector('input[required]'), '测试设备');
    setField(window, form().querySelector('input[inputmode=url]'), 'https://device.invalid');
    setField(window, form().querySelector('input[autocomplete=off]'), 'test-user');
    setField(window, form().querySelector('input[autocomplete=new-password]'), 'test-only');
    button(form(), '保存服务').click();
    await until(() => window.location.hash === '#/' + type + '/new-0' &&
      document.querySelector('.page-h .badge')?.textContent === '已连接', 'saved device selected');
    assert.equal(document.querySelector('.mobile-dock [aria-current=page]').textContent, label);
    assert.equal(document.querySelectorAll('.mobile-dock button').length, 2);
    assert.match(document.querySelector('.toast.success').textContent, /服务已保存/);
    button(document.querySelector('.topbar'), '配置').click();
    await until(form, 'edit device');
    button(form(), '删除服务').click();
    await until(() => document.querySelector('dialog.small-modal[open]'), 'confirm deletion');
    assert.ok(!calls.some(call => call.method === 'DELETE'));
    button(document.querySelector('dialog.small-modal'), '确认删除').click();
    await until(() => document.querySelector('.welcome') && !document.querySelector('.mobile-dock'), 'last device removed');
    assert.match(document.querySelector('.toasts').textContent, /服务已删除/);
  }
});

test('ordinary services keep the module picker without adding a mobile dock', async t => {
  const { document } = fixture(t, '#/', {
    initialServices: [{ ...testServices[0], adapter_type: 'none' }], viewportWidth: 390,
  });
  await until(() => document.querySelector('.mobile-home-empty'), 'mobile layout is empty');
  assert.equal(document.querySelector('.mobile-dock, .nav-current, .welcome'), null);
  assert.ok(button(document, '从 PC 端复制一份'));
});

test('service sorting updates desktop tabs, mobile dock and more groups by first adapter occurrence', async t => {
  const { document, window } = fixture(t, '#/', {
    initialServices: [nasService, { ...testServices[1], adapter_type: 'none' }, routerService, testServices[0],
      { ...routerService, id: 'edge-2', name: '备用路由' }, linuxService],
    initialPins: [],
  });
  const labels = selector => [...document.querySelectorAll(selector)].map(node => node.textContent);
  await until(() => document.querySelector('.app-header .nav-group'), 'desktop navigation ready');
  const settings = await openSorting(document);
  button(settings, '移动 机房主机').click();
  await until(() => button(settings, '移动 机房主机').getAttribute('aria-pressed') === 'true', 'Linux selected');
  button(settings, '移动 机柜飞牛').click();
  await until(() => settings.querySelector('.service-order li')?.dataset.serviceId === linuxService.id, 'Linux moved first');
  button(settings, '关闭').click();
  await until(() => !settings.isConnected, 'settings closed');
  assert.deepEqual(labels('.app-header .nav-group > button'), ['Linux', '飞牛 NAS', 'RouterOS', 'PVE']);

  window.innerWidth = 390;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => document.querySelector('.mobile-dock'), 'mobile dock ready');
  assert.deepEqual(labels('.mobile-dock .nav-group > button'), ['Linux', '飞牛 NAS']);
  button(document.querySelector('.mobile-dock'), '更多').click();
  await until(() => document.querySelector('.dock-sheet-group'), 'more devices sheet opens');
  assert.deepEqual(labels('.dock-sheet-group h2'), ['RouterOS 2 台', 'PVE 1 台']);
  assert.deepEqual(labels('.dock-sheet-name'), ['主路由', '备用路由', '第一台']);
});

test('mobile dock shows all three device types directly even with multiple instances', async t => {
  const { document } = fixture(t, '#/', {
    viewportWidth: 390, initialServices: [...testServices, nasService, routerService],
  });
  await until(() => document.querySelector('.mobile-dock'), 'dock ready');
  const dock = document.querySelector('.mobile-dock');
  assert.deepEqual([...dock.children].map(slot => slot.textContent), ['总览', 'PVE', '飞牛 NAS', 'RouterOS']);
  assert.equal(dock.querySelector('[aria-haspopup=dialog], .dock-badge'), null);
});

test('mobile dock groups extra types in a sheet and opens a Linux instance in one step', async t => {
  const { document, window } = fixture(t, '#/', {
    viewportWidth: 390, extraLinux: () => ({ data: linuxDashboard() }), extraROS: () => ({ data: rosDashboard }),
    initialServices: [...testServices, nasService, routerService, { ...linuxService, probe_type: 'none' },
      { ...linuxService, id: 'linux-2', name: '备份主机', probe: { status: 'online' } },
      { ...linuxService, id: 'linux-3', name: '开发主机', probe: { status: 'offline' } }],
  });
  await until(() => document.querySelector('.mobile-dock'), 'dock ready');
  const dock = document.querySelector('.mobile-dock');
  const more = button(dock, '更多');
  assert.equal(dock.children.length, 4);
  assert.deepEqual([...dock.children].slice(0, 3).map(slot => slot.textContent), ['总览', 'PVE', '飞牛 NAS']);
  assert.equal(dock.lastElementChild, more);
  assert.ok(more.matches('[aria-haspopup=dialog][aria-expanded=false]:not([aria-current])'));
  assert.ok(more.querySelector('svg'));
  assert.equal(more.querySelector('.dock-badge').textContent, '2');

  await openNavigation(document, 'PVE');
  more.click();
  const sheet = () => document.querySelector('.action-sheet[role=dialog][aria-label="更多设备"]');
  await until(sheet, 'more devices sheet opens');
  assert.equal(dock.querySelector('.nav-popover'), null);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  const groups = [...sheet().querySelectorAll('.dock-sheet-group')];
  assert.deepEqual(groups.map(group => group.querySelector('h2').textContent), ['RouterOS 1 台', 'Linux 3 台']);
  assert.deepEqual(groups.map(group => [...group.querySelectorAll('button')].map(btn => btn.textContent)),
    [['主路由待探活'], ['机房主机未探活', '备份主机', '开发主机离线']]);
  assert.equal(sheet().querySelectorAll('button .dot').length, 4);
  assert.ok(button(sheet(), '开发主机').querySelector('.offline .dot'));
  assert.equal(document.activeElement, button(sheet(), '主路由'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true }));
  assert.equal(document.activeElement, button(sheet(), '取消'));
  button(sheet(), '备份主机').click();
  await until(() => window.location.hash === '#/linux/linux-2' && document.querySelector('.linux-panel') && !sheet(),
    'selected Linux host opens directly');
  assert.equal(dock.querySelector('[aria-current=page]'), more);
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  assert.match(more.textContent, /^Linux/);
  more.click();
  await until(sheet, 'reopen from active type');
  assert.ok(button(sheet(), '备份主机').matches('[aria-current=page]'));
  assert.equal(sheet().querySelectorAll('button svg').length, 1);
  assert.ok(button(sheet(), '备份主机').querySelector('svg'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await until(() => !sheet(), 'Escape dismisses the dock sheet');
  more.click();
  await until(sheet, 'reopen to switch device types');
  button(sheet(), '主路由').click();
  await until(() => window.location.hash === '#/ros/edge' && !sheet() && more.textContent.startsWith('RouterOS'),
    'a pending probe does not block RouterOS navigation');
  assert.equal(dock.querySelector('[aria-current=page]'), more);
});

test('dock sheet closes on instance and breakpoint changes and desktop keeps every adapter', async t => {
  const { document, window } = fixture(t, '#/linux/linux-1', {
    viewportWidth: 390, extraLinux: () => ({ data: linuxDashboard() }),
    initialServices: [testServices[0], nasService, routerService, linuxService, { ...linuxService, id: 'linux-2', name: '备份主机' }],
  });
  const sheet = () => document.querySelector('.action-sheet');
  await until(() => document.querySelector('.linux-panel'), 'Linux ready');
  button(document.querySelector('.mobile-dock'), 'Linux').click();
  await until(sheet, 'open sheet before changing instance');
  window.location.hash = '#/linux/linux-2';
  await until(() => !sheet() && document.querySelector('.page-h')?.textContent.includes('备份主机'), 'instance change closes sheet');
  button(document.querySelector('.mobile-dock'), 'Linux').click();
  await until(sheet, 'open sheet before resizing');
  window.innerWidth = 1440;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => document.querySelector('.app-header .nav-tabs') && !sheet(), 'desktop navigation restored');
  const nav = document.querySelector('.app-header .nav-tabs');
  assert.deepEqual([...nav.children].map(slot => slot.textContent), ['总览', 'PVE', '飞牛 NAS', 'RouterOS', 'Linux']);
  assert.equal(document.querySelector('.mobile-dock, .dock-badge, .nav-tabs [aria-haspopup=dialog]'), null);
  assert.equal(button(nav, 'Linux').getAttribute('aria-current'), 'page');
  assert.ok(button(await openNavigation(document, 'Linux'), '备份主机').matches('[aria-current=page]'));
  window.innerWidth = 390;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => document.querySelector('.mobile-dock [aria-haspopup=dialog][aria-expanded=false]'), 'mobile dock starts closed');
  assert.equal(document.querySelector('.nav-popover, .action-sheet'), null);
});

test('mobile dock switches instances, collapses on downward scroll and expands on return or navigation', async t => {
  const { document, window } = fixture(t, '#/pve/pve-1', { viewportWidth: 320 });
  await until(() => document.querySelector('.mobile-dock') && document.querySelector('tbody tr'), 'dock ready');
  const dock = document.querySelector('nav.mobile-dock[aria-label="主导航"]');
  assert.equal(document.querySelector('.app-header nav, .nav-current'), null);
  assert.deepEqual([...dock.querySelectorAll('button')].map(item => item.textContent), ['总览', 'PVE']);
  assert.equal(dock.querySelectorAll('button svg').length, 2);
  const scroll = y => {
    window.scrollY = y;
    window.dispatchEvent(new window.Event('scroll'));
  };
  scroll(12); scroll(24);
  await delay(10);
  assert.ok(!dock.classList.contains('collapsed'));
  scroll(25);
  await until(() => dock.matches('.collapsed[inert]'), 'scroll distance exceeds 24px');
  button(document, '展开导航栏').click();
  await until(() => !dock.matches('.collapsed') && !document.querySelector('.dock-handle'), 'handle restores tabs');
  scroll(30);
  await delay(10);
  assert.ok(!dock.matches('.collapsed'), 'a short scroll after expanding is ignored');
  const choices = await openNavigation(document, 'PVE');
  assert.equal(choices.querySelectorAll('.dot').length, 2);
  assert.ok(button(choices, '第一台').querySelector('svg'));
  assert.equal(button(choices, '第二台').querySelector('svg'), null);
  scroll(110);
  await delay(10);
  assert.ok(!dock.matches('.collapsed'));
  button(choices, '第二台').click();
  await until(() => window.location.hash === '#/pve/pve-2' && !dock.querySelector('.nav-popover'), 'switch instance');
  scroll(150);
  await until(() => dock.matches('.collapsed'), 'collapse on new route');
  scroll(149);
  await until(() => !dock.matches('.collapsed'), 'one pixel upward reopens dock');
  scroll(200);
  await until(() => dock.matches('.collapsed'), 'collapse again');
  window.location.hash = '#/';
  await until(() => document.querySelector('.home-shell') && !dock.matches('.collapsed'), 'route restores tabs');
  scroll(250);
  await until(() => dock.matches('.collapsed'), 'overview collapses');
  scroll(16);
  await until(() => !dock.matches('.collapsed'), 'back at top');
});

test('service types share one TLS switch and PVE renders only the active credentials', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialServices: [] });
  await until(() => document.querySelector('.nav-actions'), 'header ready');
  button(document, '添加服务').click();
  await until(() => document.querySelector('.service-type-grid'), 'type choices ready');
  const form = document.querySelector('.service-modal form');
  const grid = form.querySelector('.service-type-grid');
  assert.deepEqual([...grid.children].map(b => b.textContent), ['普通服务', 'Proxmox VE', '飞牛 NAS', 'RouterOS', 'Linux', 'LocalDNS']);
  assert.equal(grid.querySelector('[aria-pressed=true]').value, 'none');
  assert.equal(form.querySelector('select, #auth-heading, [role=tablist]'), null);
  const tls = form.querySelector('.service-switch-row input');
  const name = form.querySelector('input[required]');
  const url = form.querySelector('input[inputmode=url]');
  setField(window, name, '虚拟化');
  setField(window, url, 'http://pve.invalid:8006');
  button(grid, 'Proxmox VE').click();
  await until(() => form.querySelector('#pve-https-hint'), 'PVE upgrades port 8006');
  assert.equal(url.getAttribute('aria-describedby'), 'pve-https-hint');
  assert.equal(name.value, '虚拟化');
  assert.equal(name.maxLength, 80);
  assert.equal(tls, form.querySelector('.service-switch-row input'));
  const auth = form.querySelector('[aria-labelledby=auth-heading]');
  assert.equal(button(auth, 'API Token（推荐）').getAttribute('aria-pressed'), 'true');
  assert.equal(auth.querySelectorAll('input[required]').length, 2);
  assert.match(auth.textContent, /Token ID.*Token Secret/);
  assert.doesNotMatch(auth.textContent, /Realm/);
  setField(window, auth.querySelector('input'), 'user@pam!test');
  button(auth, '账号密码').click();
  await until(() => auth.querySelector('#pve-realm-hint'), 'password fields replace token fields');
  assert.equal(auth.querySelectorAll('input').length, 2);
  assert.doesNotMatch(auth.textContent, /Token ID|Token Secret/);
  assert.equal(auth.querySelector('input').value, '');
  setField(window, auth.querySelector('input'), 'user@pve');
  button(auth, 'API Token（推荐）').click();
  await until(() => auth.querySelector('input').value === 'user@pam!test', 'token draft retained');
  setField(window, auth.querySelector('input[type=password]'), 'test-secret');
  button(form, '保存服务').click();
  await until(() => calls.some(call => call.url === '/api/services' && call.method === 'POST'), 'service submitted');
  const payload = JSON.parse(calls.find(call => call.url === '/api/services' && call.method === 'POST').body);
  assert.equal(payload.auth_mode, 'token');
  assert.equal(payload.token_id, 'user@pam!test');
  assert.ok(!('username' in payload || 'password' in payload));
});

test('advanced settings follow the initial service and reflect probe and external URL edits', async t => {
  for (const fields of [{}, { external_url: 'https://example.invalid' }, { description: '备注' }, { group: '旧分组' }, { probe_type: 'tcp' }, { probe_type: 'none' }]) {
    const service = { ...testServices[0], group: '', ...fields };
    const { document, window } = fixture(t, '#/', { initialServices: [service], initialGroups: ['机房'] });
    button(await openSorting(document), '编辑 第一台').click();
    await until(() => document.querySelector('.service-advanced'), 'edit service');
    const advanced = document.querySelector('.service-advanced');
    assert.equal(advanced.open, Object.keys(fields).length > 0, JSON.stringify(fields));
    if (fields.group) {
      await until(() => advanced.querySelector('.group-chips').textContent.includes('机房'), 'group options loaded');
      assert.equal(button(advanced, '旧分组').getAttribute('aria-pressed'), 'true');
    }
    if (advanced.open) continue;
    const summary = advanced.querySelector('summary');
    summary.click();
    const probes = advanced.querySelector('[role=group][aria-label="探活方式"]');
    for (const [label, status] of [['TCP 端口', '探活 TCP'], ['关闭探活', '关闭探活'], ['HTTP / HTTPS', '探活 HTTP/S']]) {
      button(probes, label).click();
      await until(() => summary.textContent.includes(status), 'probe summary updated');
      assert.equal(button(probes, label).getAttribute('aria-pressed'), 'true');
    }
    const external = advanced.querySelector('input[type=url]');
    setField(window, external, 'invalid');
    await until(() => summary.textContent.includes('已设外网地址'), 'external URL summary updated');
    summary.click();
    assert.equal(advanced.open, false);
    button(document.querySelector('.service-modal'), '测试连接').click();
    assert.ok(advanced.open, 'native validation reveals a collapsed invalid field');
  }
});

test('saved groups can only be seen and reused in add and edit service forms', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialServices: [], initialGroups: ['既有分组'] });
  await until(() => document.querySelector('.nav-actions'), 'header ready');
  button(document, '添加服务').click();
  const advanced = () => document.querySelector('details.service-advanced');
  const chips = () => document.querySelector('.group-chips');
  const selected = () => chips()?.querySelector('[aria-pressed=true]')?.textContent;
  await until(() => chips()?.textContent.includes('既有分组'), 'existing group loaded');
  assert.equal(advanced().open, false);
  assert.match(advanced().querySelector('summary').textContent, /高级与分组 · 探活 HTTP\/S · 未分组/);
  advanced().querySelector('summary').click();
  assert.equal(selected(), '未分组');
  assert.deepEqual([...chips().children].map(node => node.textContent), ['未分组', '既有分组', '＋ 新建分组']);
  button(chips(), '＋ 新建分组').click();
  await until(() => document.querySelector('.group-create input'), 'inline group form opens');
  button(advanced(), '取消新建').click();
  await until(() => !document.querySelector('.group-create'), 'cancel closes inline editor');
  button(chips(), '＋ 新建分组').click();
  await until(() => document.querySelector('.group-create input'), 'inline group form reopens');
  const groupName = document.querySelector('.group-create input');
  setField(window, groupName, '机房 / 光纤');
  await until(() => !button(advanced(), '保存分组').disabled, 'group name entered');
  groupName.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await until(() => selected() === '机房 / 光纤', 'group saved and selected');
  assert.match(advanced().querySelector('summary').textContent, /机房 \/ 光纤/);
  assert.equal(document.querySelector('.group-create'), null);
  assert.ok(!calls.some(call => call.method === 'POST' && call.url === '/api/services'));
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('.service-modal'), 'first service form closed');
  button(document, '添加服务').click();
  await until(() => chips()?.children.length === 4, 'reopened form fetches saved groups');
  assert.equal(advanced().open, false);
  advanced().querySelector('summary').click();
  assert.equal(selected(), '未分组');
  button(chips(), '机房 / 光纤').click();
  await until(() => selected() === '机房 / 光纤', 'existing group selected');
  setField(window, document.querySelector('.service-modal input[required]'), '家庭 Wiki');
  setField(window, document.querySelector('.service-modal input[inputmode=url]'), 'http://wiki.invalid');
  button(document.querySelector('.service-modal'), '保存服务').click();
  await until(() => !document.querySelector('.service-modal') && document.querySelector('.toast.success')?.textContent.includes('服务已保存') && document.querySelector('.home-empty'), 'new service saved');
  assert.ok(!document.querySelector('.service-card'));
  assert.match(document.querySelector('.home-empty').textContent, /首页暂未添加模块/);
  assert.ok(!calls.some(call => call.method === 'PUT' && call.url === '/api/overview/pins'));
  assert.doesNotMatch(document.body.textContent, /已保存分组|服务分组|管理分组|机房 \/ 光纤|既有分组/);
  assert.ok(!document.querySelector('.group-filter, .sidebar-tag'));
  assert.equal(calls.filter(call => call.method === 'POST' && call.url === '/api/groups').length, 1);
  assert.equal(JSON.parse(calls.find(call => call.method === 'POST' && call.url === '/api/services').body).group, '机房 / 光纤');
  button(await openSorting(document), '编辑 家庭 Wiki').click();
  await until(() => chips()?.children.length === 4, 'edit form fetches all groups');
  assert.ok(advanced().open);
  assert.equal(selected(), '机房 / 光纤');
  assert.doesNotMatch(document.querySelector('.service-modal').textContent, /首页|固定/);
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('.service-modal'), 'configuration closed');
  button(document.querySelector('.topbar'), '调整布局').click();
  await until(() => document.querySelector('.layout-bar'), 'layout controls shown');
  button(document.querySelector('.layout-bar'), '＋ 添加模块').click();
  await until(() => document.querySelector('dialog[open] .service-options'), 'picker lists new service');
  const picker = document.querySelector('dialog[open]');
  assert.equal(picker.querySelector('h2').textContent, '添加首页模块');
  button(picker, '添加 家庭 Wiki').click();
  await until(() => picker.textContent.includes('✓ 已在首页') && document.querySelector('.service-card h3')?.textContent === '家庭 Wiki',
    'service added and marked in picker');
  assert.ok(!picker.querySelector('button[aria-label="添加 家庭 Wiki"]'));
  const [card] = JSON.parse(calls.find(call => call.method === 'PUT' && call.url === '/api/overview/widgets').body).widgets;
  assert.deepEqual({ ...card, id: undefined }, { id: undefined, kind: 'service_card', service_id: 'new-0', title: '家庭 Wiki', span: '1' });
  button(picker, '编辑：家庭 Wiki').click();
  await until(() => document.querySelector('dialog[open] .widget-editor'), 'picker opens module editor');
  button(document.querySelector('dialog[open]'), '编辑服务配置').click();
  await until(() => document.querySelector('.service-modal input[required]')?.value === '家庭 Wiki', 'module editor opens ServiceForm');
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('.service-modal'), 'returned to layout');
  button(document.querySelector('.layout-bar'), '＋ 添加模块').click();
  await until(() => document.querySelector('dialog[open] .service-option-added'), 'picker reopened');
  button(document.querySelector('dialog[open]'), '移出首页：家庭 Wiki').click();
  await until(() => !document.querySelector('.service-card') && button(document.querySelector('dialog[open]'), '添加 家庭 Wiki'),
    'picker removes module while keeping service');
  assert.ok(!calls.some(call => call.method === 'DELETE'));
});

test('settings remain usable while the version request is pending or fails', async t => {
  const { promise: health, reject } = Promise.withResolvers();
  const { document, calls } = fixture(t, '#/', { health });
  await until(() => document.querySelector('.nav-actions'), 'navigation loaded');
  const settings = await openSettings(document);
  await until(() => calls.some(c => c.url === '/api/health'), 'health requested');
  assert.equal(settings.querySelector('footer'), null);
  button(settings, '浅色').click();
  await until(() => !document.documentElement.classList.contains('dark'), 'theme changes before health responds');
  reject(new Error('版本读取失败'));
  button(settings, '深色').click();
  await until(() => document.documentElement.classList.contains('dark'), 'theme changes after health fails');
  assert.equal(settings.querySelector('footer, [role=alert]'), null);
  assert.doesNotMatch(document.body.textContent, /版本读取失败/);
});

const availableUpdate = {
  current_version: '1.2.3', image_version: '1.2.3', hot_updated: false, latest_version: '1.2.4', latest_tag: 'v1.2.4',
  has_update: true, release_url: 'https://github.com/herozmy/LanDeck/releases/tag/v1.2.4',
  notes: '修复与改进\n<script>window.updateInjected = true</script>', published_at: '2026-12-29T12:00:00Z',
  asset_name: 'landeck-v1.2.4-linux-amd64', asset_size: 1024, supported: true, unsupported_reason: '',
};

async function fireUpdateTimer(deadlines, ms) {
  await until(() => [...deadlines.values()].some(timer => timer.ms === ms), 'update timer ' + ms + ' scheduled');
  const [id, timer] = [...deadlines].find(([, timer]) => timer.ms === ms);
  deadlines.delete(id);
  timer.callback();
  await delay(10);
}

async function openUpdate(document) {
  const settings = await openSettings(document);
  const tab = button(settings, '版本与更新');
  tab.click();
  await until(() => settings.querySelector('[role=tabpanel]:not([hidden]) .settings-update'), 'update panel shown');
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  assert.equal(settings.querySelector('.theme-switch, .service-order'), null);
  return settings;
}

test('settings check updates on demand and show the up-to-date state', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { document, calls } = fixture(t, '#/', { extraUpdate: async () => {
    await promise;
    return { data: { ...availableUpdate, latest_version: '1.2.3', has_update: false } };
  } });
  t.after(resolve);
  const settings = await openUpdate(document);
  await until(() => settings.textContent.includes('当前版本 v1.2.3'), 'current version loaded');
  assert.equal(calls.filter(call => call.url.startsWith('/api/update/')).length, 0);
  button(settings, '检查更新').click();
  await until(() => settings.textContent.includes('正在检查…'), 'checking feedback');
  assert.equal(button(settings, '正在检查…').disabled, true);
  resolve();
  await until(() => settings.textContent.includes('当前已是最新版本'), 'up-to-date feedback');
  assert.equal(button(settings, '检查更新').disabled, false);
  assert.equal(settings.querySelector('.settings-update p').textContent, '当前版本 v1.2.3');
  assert.ok(![...settings.querySelectorAll('button')].some(btn => /立即更新|恢复镜像版本/.test(btn.textContent)));
  assert.deepEqual(calls.filter(call => call.url.startsWith('/api/update/')).map(call => call.method), ['GET']);
});

test('settings show release notes as text and require a safe HTTPS release link and supported asset', async t => {
  let result = availableUpdate;
  const { document, window, calls } = fixture(t, '#/', { extraUpdate: async () => ({ data: result }) });
  const settings = await openUpdate(document);
  button(settings, '检查更新').click();
  await until(() => settings.textContent.includes('发现新版本 v1.2.4'), 'available version');
  assert.equal(settings.querySelector('.settings-update-notes').textContent, availableUpdate.notes);
  assert.equal(settings.querySelector('.settings-update script'), null);
  assert.equal(window.updateInjected, undefined);
  const link = settings.querySelector('.settings-update a');
  assert.equal(link.href, availableUpdate.release_url);
  assert.equal(link.target, '_blank');
  assert.match(link.rel, /noopener/);
  assert.match(link.rel, /noreferrer/);
  button(settings, '立即更新').click();
  await until(() => settings.querySelector('[aria-label="确认热更新"]'), 'inline confirmation');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  button(settings.querySelector('[aria-label="确认热更新"]'), '取消').click();
  await until(() => !settings.querySelector('[aria-label="确认热更新"]'), 'confirmation cancelled');
  for (const unsafe of ['javascript:alert(1)', 'http://github.com/release', 'https://user:password@github.com/release', '//evil.invalid']) {
    result = { ...availableUpdate, release_url: unsafe, supported: false, unsupported_reason: '缺少当前平台二进制 · ' + unsafe };
    button(settings, '检查更新').click();
    await until(() => settings.textContent.includes('缺少当前平台二进制 · ' + unsafe), 'unsupported platform');
    assert.equal(settings.querySelector('.settings-update a'), null);
    assert.equal(button(settings, '立即更新').disabled, true);
    await until(() => !button(settings, '检查更新').disabled, 'check can be repeated');
  }
});

test('settings confirm updates, block dismissal and poll through old version and downtime before refreshing', async t => {
  const { promise: downloading, resolve: finishDownload } = Promise.withResolvers();
  let applied = false;
  let phase = 'old';
  const { document, window, calls, deadlines, jsdomErrors } = fixture(t, '#/', { captureNavigation: true,
    health: () => {
      if (applied && phase === 'offline') throw new Error('服务正在重启');
      return applied && phase === 'ready' ? { status: 'ok', version: '1.2.4', hot_updated: true, image_version: '1.2.3' }
        : { status: 'ok', version: '1.2.3' };
    },
    extraUpdate: async ({ url, payload }) => {
      if (url.endsWith('/check')) return { data: availableUpdate };
      assert.deepEqual(payload, { confirmed: true });
      await downloading;
      applied = true;
      return { data: { ok: true, version: '1.2.4', restarting: true } };
    },
  });
  t.after(finishDownload);
  const settings = await openUpdate(document);
  button(settings, '检查更新').click();
  await until(() => settings.textContent.includes('发现新版本'), 'update found');
  button(settings, '立即更新').click();
  await until(() => settings.querySelector('[aria-label="确认热更新"]'), 'update confirmation');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  button(settings, '确认更新').click();
  await until(() => settings.textContent.includes('正在下载并校验…'), 'download in progress');
  const protectedModal = () => {
    assert.ok(button(settings, '关闭').disabled);
    for (const tab of settings.querySelectorAll('[role=tab]')) { assert.ok(tab.disabled); tab.click(); }
    button(settings, '操作日志').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(button(settings, '版本与更新').getAttribute('aria-selected'), 'true');
    assert.equal(settings.querySelector('.service-order'), null);
    const event = new window.Event('cancel', { cancelable: true });
    settings.dispatchEvent(event);
    assert.ok(event.defaultPrevented);
    button(settings, '关闭').click();
    assert.equal(document.querySelector('dialog[open]'), settings);
    assert.equal(document.querySelectorAll('dialog').length, 1);
  };
  protectedModal();
  await assertMobileSettingsBusy(window, settings, '版本与更新');
  finishDownload();
  await until(() => settings.textContent.includes('正在重启服务…') && calls.filter(call => call.url === '/api/health').length >= 2, 'poll starts');
  protectedModal();
  assert.ok(!settings.textContent.includes('版本切换成功'));
  phase = 'offline';
  await fireUpdateTimer(deadlines, 1_000);
  assert.ok(!settings.textContent.includes('版本切换成功'));
  const healthCalls = calls.filter(call => call.url === '/api/health').length;
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  document.dispatchEvent(new window.Event('visibilitychange'));
  assert.equal([...deadlines.values()].filter(timer => timer.ms === 1_000).length, 0);
  assert.equal(calls.filter(call => call.url === '/api/health').length, healthCalls);
  phase = 'ready';
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await until(() => settings.textContent.includes('版本切换成功'), 'new version ready');
  assert.deepEqual(calls.filter(call => call.url === '/api/update/apply').map(call => JSON.parse(call.body)), [{ confirmed: true }]);
  assert.equal(calls.filter(call => call.url === '/api/audit').length, 0);
  await fireUpdateTimer(deadlines, 1_000);
  assert.ok(jsdomErrors.some(error => /navigation/.test(error.message)), 'page refresh attempted after success');
  assert.equal([...deadlines.values()].filter(timer => timer.ms === 30_000).length, 0, 'restart deadline cleaned');
});

test('settings show hot-update image identity and confirm rollback until the image is running', async t => {
  let rollingBack = false;
  let imageReady = false;
  const { document, calls, deadlines } = fixture(t, '#/', {
    viewportWidth: 390,
    health: () => ({ status: 'ok', version: rollingBack ? '1.2.3' : '1.2.4', hot_updated: !imageReady, image_version: '1.2.3' }),
    extraUpdate: async ({ url, payload }) => {
      assert.equal(url, '/api/update/rollback');
      assert.deepEqual(payload, { confirmed: true });
      rollingBack = true;
      return { data: { ok: true, version: '1.2.3', restarting: true } };
    },
  });
  const settings = await openSettings(document);
  const update = button(settings, '版本与更新');
  await until(() => update.querySelector('small').textContent === '当前 v1.2.4 · 热更新', 'mobile version loaded');
  update.click();
  await until(() => settings.textContent.includes('热更新（镜像 v1.2.3）'), 'image version displayed');
  button(settings, '恢复镜像版本').click();
  await until(() => settings.querySelector('[aria-label="确认恢复镜像版本"]'), 'rollback confirmation');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0);
  button(settings, '确认恢复').click();
  await until(() => calls.filter(call => call.url === '/api/health').length >= 2, 'rollback polls');
  assert.ok(button(settings, '返回设置列表').disabled);
  assert.ok(button(settings, '关闭').disabled);
  assert.ok(!settings.textContent.includes('版本切换成功'), 'matching version must also exit hot-update mode');
  imageReady = true;
  await fireUpdateTimer(deadlines, 1_000);
  await until(() => settings.textContent.includes('版本切换成功'), 'rollback ready');
  assert.equal(calls.filter(call => call.url === '/api/update/rollback').length, 1);
});

for (const failure of ['check', 'apply', 'timeout']) {
  test('settings release update guards and report ' + failure + ' failures', async t => {
    const { document, window, deadlines } = fixture(t, '#/', { extraUpdate: async ({ url }) => {
      if (url.endsWith('/' + failure)) return { data: { error: '更新暂不可用' }, status: 502 };
      return { data: url.endsWith('/check') ? availableUpdate : { ok: true, version: '1.2.4', restarting: true } };
    } });
    const settings = await openUpdate(document);
    button(settings, '检查更新').click();
    if (failure !== 'check') {
      await until(() => settings.textContent.includes('发现新版本'), 'update found');
      button(settings, '立即更新').click();
      await until(() => settings.querySelector('[aria-label="确认热更新"]'), 'confirmation');
      button(settings, '确认更新').click();
    }
    if (failure === 'timeout') {
      await until(() => settings.textContent.includes('正在重启服务…'), 'waiting for restart');
      await fireUpdateTimer(deadlines, 30_000);
    }
    await until(() => settings.querySelector('[role=alert]') && !button(settings, '关闭').disabled, 'error releases guard');
    assert.match(settings.querySelector('[role=alert]').textContent, failure === 'timeout' ? /手动刷新/ : /更新暂不可用/);
    assert.ok([...settings.querySelectorAll('[role=tab]')].every(tab => !tab.disabled));
    settings.dispatchEvent(new window.Event('cancel', { cancelable: true }));
    await until(() => !document.querySelector('dialog'), 'can close after error');
    assert.equal([...deadlines.values()].filter(timer => timer.ms === 1_000).length, 0, 'poll timer cleaned');
  });
}

test('closing settings aborts an outstanding update check', async t => {
  const { promise, resolve } = Promise.withResolvers();
  t.after(resolve);
  const { document, calls } = fixture(t, '#/', { extraUpdate: async () => { await promise; return { data: availableUpdate }; } });
  const settings = await openUpdate(document);
  button(settings, '检查更新').click();
  await until(() => calls.some(call => call.url === '/api/update/check'), 'check pending');
  const check = calls.find(call => call.url === '/api/update/check');
  button(settings, '关闭').click();
  await until(() => check.signal.aborted && !document.querySelector('dialog'), 'closing aborts check');
  resolve();
});

test('update apply and rollback audit entries use the LanDeck category and Chinese action labels', async t => {
  const auditEntries = ['update_apply', 'update_rollback'].map((action, i) => ({
    id: 'update-' + i, time: '2026-12-29T12:00:00Z', service_id: 'pve-1', service_name: 'LanDeck', action, result: '已请求重启',
  }));
  const { document } = fixture(t, '#/', { auditEntries });
  const settings = await openSettings(document);
  button(settings, '操作日志').click();
  await until(() => settings.querySelectorAll('.audit-row').length === 2, 'update audit loaded');
  button(settings, 'LanDeck (2)').click();
  await until(() => button(settings, 'LanDeck (2)').getAttribute('aria-pressed') === 'true', 'LanDeck category selected');
  assert.equal(settings.querySelectorAll('.audit-row').length, 2);
  assert.match(settings.textContent, /热更新 LanDeck/);
  assert.match(settings.textContent, /恢复镜像版本/);
});

test('settings support independent native and touch service sorting', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: '家庭 Wiki', group: '', adapter_type: 'none' };
  const { document, window, calls } = fixture(t, '#/', { initialServices: [...testServices, wiki], mirrorDesktopToMobile: true });
  await until(() => document.querySelectorAll('.service-card').length === 3, 'services loaded');
  const settings = await openSorting(document);
  const ids = scope => [...scope.querySelectorAll('[data-service-id]')].map(row => row.dataset.serviceId);
  const cards = () => [...document.querySelectorAll('.service-card')].map(card => card.id.replace('service-card-', ''));
  const puts = () => calls.filter(call => call.method === 'PUT' && call.url === '/api/services/order').map(call => JSON.parse(call.body).ids);
  assert.deepEqual(ids(settings), cards());
  assert.equal(settings.querySelectorAll('.drag-handle').length, 3);
  const first = settings.querySelector('[data-service-id="pve-1"]');
  const last = settings.querySelector('[data-service-id="wiki"]');
  const dataTransfer = { setData() {} };
  function drag(node, type) {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientY: 100 });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    node.dispatchEvent(event);
  }
  drag(first.querySelector('.drag-handle'), 'dragstart');
  drag(last, 'dragover');
  await until(() => last.dataset.drop === 'after', 'native drag shows drop indicator');
  drag(last, 'drop');
  await until(() => ids(settings).join() === 'pve-2,wiki,pve-1' && !settings.querySelector('.drag-handle').disabled, 'native drop updates order');
  assert.deepEqual(cards(), ['pve-1', 'pve-2', 'wiki']);
  button(settings, '备份与迁移').click();
  await until(() => !settings.querySelector('.drag-handle'), 'switching tabs hides handles');
  button(settings, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'closed settings');
  const choices = await openNavigation(document, 'PVE');
  assert.deepEqual([...choices.querySelectorAll('button')].map(btn => btn.getAttribute('aria-label')), ['第二台', '第一台']);
  window.innerWidth = 390;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => document.querySelector('.mobile-dock') && !document.querySelector('.nav-popover'), 'mobile menu starts closed');
  const mobile = await openSorting(document);
  assert.deepEqual(ids(mobile), ['pve-2', 'wiki', 'pve-1']);
  const handle = mobile.querySelector('[data-service-id="pve-1"] .drag-handle');
  const target = mobile.querySelector('[data-service-id="pve-2"]');
  target.getBoundingClientRect = () => ({ top: 100, height: 44 });
  document.elementFromPoint = () => target;
  function pointer(type, clientY) {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientY });
    for (const [key, value] of Object.entries({ pointerType: 'touch', isPrimary: true, pointerId: 1 })) Object.defineProperty(event, key, { value });
    handle.dispatchEvent(event);
  }
  pointer('pointerdown', 240);
  pointer('pointermove', 106);
  await until(() => target.dataset.drop === 'before', 'touch drag shows drop indicator');
  pointer('pointerup', 106);
  await until(() => ids(mobile).join() === 'pve-1,pve-2,wiki' && !mobile.querySelector('.drag-handle').disabled, 'touch drop updates order');
  assert.deepEqual(ids(mobile), cards());
  assert.deepEqual(puts(), [['pve-2', 'wiki', 'pve-1'], ['pve-1', 'pve-2', 'wiki']]);
  assert.ok(!calls.some(call => call.url === '/api/overview/widgets' && call.method === 'PUT'));
  button(mobile, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'closed mobile settings');
  button(await openNavigation(document, 'PVE'), '第二台').click();
  await until(() => window.location.hash === '#/pve/pve-2' && document.querySelector('tbody tr') &&
    !document.querySelector('.nav-popover'), 'mobile switches instances');
});

test('ordinary service search opens the same safe destination whether pinned or not', async t => {
  const wiki = { ...testServices[0], name: 'Wiki', adapter_type: 'none', url: 'https://wiki.invalid/home' };
  const remote = { ...wiki, id: 'remote', name: 'Remote', url: 'tcp://remote:22', external_url: 'https://remote.invalid' };
  const tcpOnly = { ...wiki, id: 'tcp-only', name: 'TCP only', url: 'tcp://tcp-only:22', external_url: '' };
  const unsafe = { ...wiki, id: 'unsafe', name: 'Unsafe', url: 'javascript:alert(1)', external_url: 'https://name:pass@wiki.invalid' };
  const { document, window } = fixture(t, '#/', { initialServices: [wiki, remote, tcpOnly, unsafe], initialPins: [wiki.id, unsafe.id] });
  const opened = [];
  window.open = (...args) => opened.push(args);
  await until(() => document.querySelectorAll('.shortcut').length === 2, 'shortcuts ready');
  assert.equal(document.querySelector('#service-card-unsafe a'), null);
  for (const [name, url] of [['Wiki', wiki.url], ['Remote', remote.external_url + '/']]) {
    button(document, '搜索').click();
    await until(() => document.querySelector('.palette-input'), 'search open');
    const results = [...document.querySelectorAll('.palette-item')];
    assert.ok(!results.some(item => item.textContent.includes('Unsafe')));
    results.find(item => item.querySelector('.palette-label').textContent === name).click();
    await until(() => !document.querySelector('.palette'), 'search closed');
    assert.deepEqual(opened.at(-1), [url, '_blank', 'noopener,noreferrer']);
    assert.equal(document.querySelector('dialog'), null);
    assert.equal(window.location.hash, '#/');
  }
  button(document, '搜索').click();
  await until(() => document.querySelector('.palette-input'), 'search opens for TCP-only service');
  document.querySelectorAll('.palette-item');
  [...document.querySelectorAll('.palette-item')].find(item =>
    item.querySelector('.palette-label')?.textContent === tcpOnly.name)?.click();
  await until(() => document.querySelector('.service-modal[open]'), 'TCP-only service opens editor');
  assert.equal(document.querySelector('.service-modal input[required]').value, tcpOnly.name);
});

test('preferences use legacy storage only when the LanDeck keys are absent', async t => {
  const legacy = { 'homelable-theme': 'dark', 'homelable-overview-columns': '3' };
  for (const { initialStorage, theme, columns, storedTheme = theme } of [
    { initialStorage: legacy, theme: 'dark', columns: '3' },
    { initialStorage: { ...legacy, 'landeck-theme': 'light' }, theme: 'light', columns: '3' },
    { initialStorage: { ...legacy, 'landeck-theme': '', 'landeck-overview-columns': '' }, theme: 'dark', columns: 'auto', storedTheme: '' },
  ]) {
    const { document, window } = fixture(t, '#/', { initialStorage });
    await until(() => window.localStorage.getItem('landeck-overview-columns') === columns, 'preferences stored under LanDeck keys');
    // No manual theme choice: use dark without overwriting the empty key.
    assert.equal(window.localStorage.getItem('landeck-theme'), storedTheme);
    assert.equal(document.documentElement.classList.contains('dark'), theme === 'dark');
    assert.equal(document.querySelector('.service-grid').dataset.columns, columns);
  }
});

test('homepage layout saves columns, native and touch drag order, and unpins without deleting', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialPins: ['pve-2', 'pve-1'] });
  const grid = () => document.querySelector('.service-grid');
  const cards = () => [...grid().children].map(card => card.id);
  const toolbar = () => document.querySelector('.topbar');
  await until(() => grid()?.children.length === 2, 'saved pins loaded');
  assert.deepEqual(cards(), ['service-card-pve-2', 'service-card-pve-1']);
  button(toolbar(), '调整布局').click();
  await until(() => document.querySelector('.home-shell .layout-columns'), 'layout controls revealed');
  assert.ok(document.querySelector('.system-panel ~ .layout-bar ~ .service-grid'));
  const columns = document.querySelector('.layout-columns');
  assert.deepEqual([...columns.querySelectorAll('button')].map(item => item.textContent), ['2 列', '3 列', '自动']);
  for (const value of ['2', '3', 'auto', '3']) {
    const option = button(columns, value === 'auto' ? '自动' : value + ' 列');
    option.click();
    await until(() => grid().dataset.columns === value && window.localStorage.getItem('landeck-overview-columns') === value,
      'column choice applied and stored');
    assert.equal(option.getAttribute('aria-pressed'), 'true');
  }
  const first = document.getElementById('service-card-pve-2');
  const second = document.getElementById('service-card-pve-1');
  Object.defineProperty(grid(), 'clientWidth', { value: 900 });
  first.getBoundingClientRect = () => ({ left: 0, width: 280, top: 200, height: 150 });
  second.getBoundingClientRect = () => ({ left: 300, width: 280, top: 200, height: 150 });
  const dataTransfer = { setData() {} };
  function drag(node, type) {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 550, clientY: 250 });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    node.dispatchEvent(event);
  }
  drag(first, 'dragstart');
  drag(second, 'dragover');
  await until(() => second.dataset.drop === 'after', 'native drag shows drop indicator');
  assert.equal(second.dataset.dropAxis, 'x');
  drag(second, 'drop');
  await until(() => cards().join() === 'service-card-pve-1,service-card-pve-2', 'native reorder saved');

  second.getBoundingClientRect = () => ({ left: 0, width: 280, top: 200, height: 150 });
  document.elementFromPoint = () => second;
  const handle = first.querySelector('.drag-handle');
  function pointer(type, clientX) {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 250 });
    for (const [key, value] of Object.entries({ pointerType: 'touch', isPrimary: true, pointerId: 1 })) Object.defineProperty(event, key, { value });
    handle.dispatchEvent(event);
  }
  pointer('pointerdown', 350);
  pointer('pointermove', 50);
  await until(() => second.dataset.drop === 'before', 'touch drag shows drop indicator');
  pointer('pointerup', 50);
  await until(() => cards().join() === 'service-card-pve-2,service-card-pve-1', 'touch reorder saved');

  const unpin = button(second, '移出首页：第一台');
  assert.equal(unpin.textContent, '×');
  unpin.click();
  await until(() => grid()?.children.length === 1, 'card removed from homepage');
  const list = await openSorting(document);
  assert.deepEqual([...list.querySelectorAll('[data-service-id]')].map(row => row.dataset.serviceId), ['pve-1', 'pve-2']);
  button(list, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'return to layout');
  assert.ok(!calls.some(call => call.url === '/api/services/order' || call.method === 'DELETE'));
  button(first, '移出首页：第二台').click();
  await until(() => document.querySelector('.home-empty'), 'empty slot shown after unpinning all services');
  button(toolbar(), '完成布局').click();
  await until(() => !document.querySelector('.layout-bar'), 'layout controls hidden');
  document.querySelector('.home-empty').click();
  await until(() => document.querySelectorAll('dialog[open] .service-options > button').length === 2, 'empty slot opens picker with both services');
  assert.equal(document.querySelectorAll('dialog .service-option-added').length, 0);
  assert.deepEqual(calls.filter(call => call.method === 'PUT' && call.url === '/api/overview/widgets')
    .map(call => JSON.parse(call.body).widgets).filter(Boolean).map(widgets => widgets.map(widget => widget.service_id)),
    [['pve-1', 'pve-2'], ['pve-2', 'pve-1'], ['pve-2'], []]);
});

test('start and shutdown synchronize per instance and return to normal polling', async t => {
  const pveWithExternalWeb = { ...testServices[0], url: 'tcp://pve.invalid:8006', external_url: 'https://pve-web.invalid' };
  const app = fixture(t, '#/pve/pve-1', { initialServices: [pveWithExternalWeb, testServices[1]] });
  const { document, guests, intervals } = app;
  await until(() => document.querySelector('tbody tr'), 'initial instance list');
  assert.deepEqual([...document.querySelector('.topbar .actions').children].map(item => item.textContent.trim()), ['刷新', '配置', 'Web UI ↗']);
  assert.equal(document.querySelector('.topbar .actions a')?.getAttribute('href'), 'https://pve-web.invalid/');
  button(row(document, 'Media'), '开机').click();
  await until(() => row(document, 'Media').querySelector('.badge.starting'), 'start badge');
  assert.equal(row(document, 'Media').querySelector('.badge').textContent, '开机中…');
  assert.ok(document.querySelector('.vm-card.card-transition .badge.starting'));
  assert.equal(document.querySelector('.sync-chip').textContent, '正在同步电源状态 (1.5s)');
  assert.ok(document.querySelector('.progress-track .progress-bar'));
  button(row(document, 'Router'), 'Router 更多操作').click();
  await until(() => document.querySelector('.overflow-item'), 'Router overflow menu opened');
  assert.equal(button(document, '关机').disabled, false);
  assert.equal(document.querySelector('.node-controls select').disabled, false);

  button(document, '关机').click();
  await until(() => document.querySelector('dialog[open]'), 'shutdown confirmation');
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => row(document, 'Router').querySelector('.badge.stopping'), 'shutdown badge');
  assert.equal(row(document, 'Router').querySelector('.badge').textContent, '关机中…');

  app.failNextDashboard();
  await fastTick(app);
  await until(() => document.querySelector('[role=alert]'), 'transient error reported');
  assert.equal(document.querySelectorAll('tbody tr').length, 2);
  assert.ok(row(document, 'Media').querySelector('.badge.starting'));

  guests[1].status = 'running';
  await fastTick(app);
  await until(() => !row(document, 'Media').querySelector('.badge.starting'), 'first transition finished');
  assert.equal(row(document, 'Media').querySelector('.badge').textContent, '运行中');
  assert.ok(row(document, 'Router').querySelector('.badge.stopping'));

  guests[0].status = 'stopped';
  await fastTick(app);
  await until(() => !document.querySelector('.sync-chip') && ![...intervals.values()].some(timer => timer.ms === 1_500), 'fast timer stopped');
  assert.equal(row(document, 'Router').querySelector('.badge').textContent, '已停止');
  assert.equal([...intervals.values()].filter(timer => timer.ms === 15_000).length, 2);
  assert.deepEqual(app.calls.filter(call => call.url.endsWith('/power')).map(call => JSON.parse(call.body)), [
    { action: 'start', confirmed: false }, { action: 'shutdown', confirmed: true },
  ]);
  assert.deepEqual(auditURLs(app.calls), []);
});

test('reboot checks uptime and an unconfirmed transition expires within 30 seconds', async t => {
  const app = fixture(t, '#/pve/pve-1');
  const { document, guests, deadlines, intervals } = app;
  await until(() => document.querySelector('tbody tr'), 'initial instance list');
  button(row(document, 'Router'), '重启').click();
  await until(() => document.querySelector('dialog[open]'), 'reboot confirmation');
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => row(document, 'Router').querySelector('.badge.stopping'), 'reboot badge');
  assert.equal(row(document, 'Router').querySelector('.badge').textContent, '重启中…');
  await fastTick(app);
  assert.ok(row(document, 'Router').querySelector('.badge.stopping'));

  guests[0].uptime = 1;
  await fastTick(app);
  await until(() => !document.querySelector('.sync-chip'), 'reboot observed via uptime reset');

  button(row(document, 'Media'), '开机').click();
  await until(() => [...deadlines.values()].some(item => item.ms > 29_000) && !!document.querySelector('.badge.starting'), 'transition deadline scheduled');
  const deadline = [...deadlines.values()].find(item => item.ms > 29_000);
  assert.ok(deadline.ms <= 30_000 && deadline.ms > 29_000);
  deadline.callback();
  await until(() => !document.querySelector('.sync-chip') && ![...intervals.values()].some(timer => timer.ms === 1_500), 'timeout returned to normal polling');
  assert.equal(row(document, 'Media').querySelector('.badge').textContent, '已停止');
  assert.match(document.querySelector('.toast.error').textContent, /尚未确认/);
});

test('mobile PVE cards open sheets from the compact button or card, but not selected text', async t => {
  const { document, window } = fixture(t, '#/pve/pve-1', { viewportWidth: 390 });
  await until(() => document.querySelector('.vm-card'), 'PVE cards render');
  const card = document.querySelector('.vm-card');
  assert.equal(card.querySelector('.sheet-open').getAttribute('aria-label'), '操作 Router');
  button(await openGuestSheet(card), '取消').click();
  await until(() => !document.querySelector('.action-sheet'), 'button sheet closed');
  const selection = window.getSelection();
  selection.selectAllChildren(card.querySelector('.vm-name'));
  card.querySelector('.vm-card-meta').click();
  await delay(0);
  assert.equal(document.querySelector('.action-sheet'), null, 'selecting guest text does not open a sheet');
  selection.removeAllRanges();
  card.querySelector('.vm-card-meta').click();
  await until(() => document.querySelector('.action-sheet'), 'card body opens sheet');
  assert.equal(document.querySelector('.sheet-title').textContent, 'Router');
});

test('mobile PVE sheet follows polling, hides invalid power actions and clears on node change', async t => {
  const { document, window, guests, intervals } = fixture(t, '#/pve/pve-1', { viewportWidth: 390,
    pveNodes: [{ node: 'pve', status: 'online' }, { node: 'other', status: 'offline' }] });
  guests[0].name = '';
  await until(() => document.querySelector('.vm-card'), 'PVE cards render');
  assert.equal(document.querySelector('.sheet-open').getAttribute('aria-label'), '操作 100');
  const sheet = await openGuestSheet(document.querySelector('.vm-card'));
  assert.equal(sheet.querySelector('.sheet-title').textContent, 'QEMU 100');
  for (const status of ['paused', 'unknown']) {
    guests[0].status = status;
    for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
    await until(() => sheet.querySelector('.sheet-sub')?.textContent === 'QEMU 100 · ' + status, 'sheet reflects ' + status);
    assert.doesNotMatch(row(document, '100').textContent, /开机|重启/);
    assert.ok(!sheet.querySelector('.primary'));
    assert.doesNotMatch(sheet.textContent, /开机|重启|关机|强停/);
  }
  Object.assign(guests[0], { status: 'stopped', locked: true });
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => sheet.querySelector('.sheet-sub')?.textContent === 'QEMU 100 · 已停止 · 核心锁定', 'lock updated');
  assert.ok(button(sheet, '开机（锁定）').disabled);

  const select = document.querySelector('.node-controls select');
  assert.equal(select.closest('.node-controls').classList.contains('single-node'), false);
  select.value = 'other';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => !select.disabled && !document.querySelector('.sheet-backdrop, .vm-card'), 'offline node clears sheet');
  select.value = 'pve';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.vm-card'), 'original guests restored');
  assert.ok(!document.querySelector('.sheet-backdrop'));
});

test('mobile PVE starts directly and keeps lock controls available while power is syncing', async t => {
  const { promise: holdLock, resolve: releaseLock } = Promise.withResolvers();
  const { document, calls, guests } = fixture(t, '#/pve/pve-1', { viewportWidth: 390, async extraPVE({ url, payload }) {
    assert.ok(url.endsWith('/lxc/101/lock'));
    if (payload.locked) await holdLock;
    guests[1].locked = payload.locked;
    return { data: { locked: payload.locked } };
  } });
  await until(() => document.querySelectorAll('.vm-card').length === 2, 'PVE cards render');
  assert.ok(document.querySelector('.node-controls.single-node select'), 'single-node picker stays in the DOM');
  const card = document.querySelectorAll('.vm-card')[1];
  button(await openGuestSheet(card), '开机').click();
  await until(() => card.querySelector('.badge.starting'), 'start submitted without confirmation');
  assert.ok(!document.querySelector('.sheet-backdrop, dialog'));
  assert.deepEqual(JSON.parse(calls.find(c => c.url.endsWith('/lxc/101/power')).body), { action: 'start', confirmed: false });
  const sheet = await openGuestSheet(card);
  assert.ok(button(sheet, '开机').disabled);
  button(sheet, '核心锁定').click();
  await until(() => !document.querySelector('.sheet-backdrop, dialog'), 'lock submitted without confirmation');
  const pendingSheet = await openGuestSheet(card);
  assert.ok(button(pendingSheet, '核心锁定').disabled);
  releaseLock();
  await until(() => card.querySelector('.lock-tag'), 'lock applied directly');
  button(pendingSheet, '解除核心锁定').click();
  await until(() => document.querySelector('dialog[open]'), 'unlock requires confirmation');
  assert.ok(!document.querySelector('.sheet-backdrop'));
  const locks = () => calls.filter(c => c.url.endsWith('/lock')).map(c => JSON.parse(c.body));
  assert.deepEqual(locks(), [{ locked: true, confirmed: false }]);
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => !card.querySelector('.lock-tag'), 'unlock applied');
  assert.deepEqual(locks()[1], { locked: false, confirmed: true });
});

for (const [label, action] of [['重启', 'reboot'], ['关机', 'shutdown'], ['强停', 'stop']]) {
  test('mobile PVE requires confirmation before ' + action, async t => {
    const { document, calls } = fixture(t, '#/pve/pve-1', { viewportWidth: 390 });
    await until(() => document.querySelector('.vm-card'), 'PVE cards render');
    const sheet = await openGuestSheet(document.querySelector('.vm-card'));
    button(sheet, label).click();
    await until(() => document.querySelector('dialog[open]'), 'confirmation replaces sheet');
    assert.ok(!document.querySelector('.sheet-backdrop'));
    const dialog = document.querySelector('dialog');
    assert.ok(dialog.textContent.includes('确认' + label));
    assert.match(dialog.textContent, /QEMU 100 · Router/);
    const power = () => calls.filter(c => c.url.endsWith('/power'));
    assert.equal(power().length, 0);
    button(dialog, '确认操作').click();
    await until(() => power().length === 1, 'confirmed power submitted');
    assert.equal(power()[0].url, '/api/services/pve-1/pve/nodes/pve/qemu/100/power');
    assert.deepEqual(JSON.parse(power()[0].body), { action, confirmed: true });
  });
}

async function openCreateMenu(document) {
  const toolbar = document.querySelector('.toolbar');
  const trigger = button(toolbar, '＋ 新建实例');
  assert.equal(trigger.type, 'button');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.click();
  await until(() => toolbar.querySelector('[role=menu]'), 'instance creation menu opened');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  return toolbar.querySelector('[role=menu]');
}

test('PVE creation menu closes on outside pointerdown, Escape and node change', async t => {
  const { document, window } = fixture(t, '#/pve/pve-1', {
    pveNodes: [{ node: 'pve', status: 'online' }, { node: 'other', status: 'online' }],
    extraPVE: () => ({ data: { guests: [] } }),
  });
  await until(() => document.querySelector('tbody tr'), 'PVE ready');
  const menu = await openCreateMenu(document);
  const [lxc, vm] = menu.querySelectorAll('[role=menuitem]');
  assert.match(lxc.textContent, /创建 LXC 容器.*从节点 CT 模板快速部署/);
  assert.match(vm.textContent, /创建虚拟机 VM.*ISO 镜像与精简硬件向导/);
  assert.doesNotMatch(vm.textContent, /阶段 3/);
  for (const item of [lxc, vm]) {
    assert.equal(item.type, 'button');
    assert.ok(!item.disabled);
    assert.notEqual(document.activeElement, item);
  }
  const search = document.querySelector('.search');
  search.focus();
  search.click();
  await delay(0);
  assert.ok(menu.isConnected);
  search.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  await until(() => !menu.isConnected, 'outside pointerdown closes menu');

  const reopened = await openCreateMenu(document);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await until(() => !reopened.isConnected, 'Escape closes menu');
  assert.equal(document.activeElement, button(document, '＋ 新建实例'));

  await openCreateMenu(document);
  const node = document.querySelector('.node-controls select');
  node.value = 'other';
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => !document.querySelector('.toolbar [role=menu]'), 'node change closes menu');
  assert.equal(button(document, '＋ 新建实例').getAttribute('aria-expanded'), 'false');
});

test('PVE LXC validation reveals, scrolls to and focuses the first invalid field with a footer error', async t => {
  const { document, window, calls } = fixture(t, '#/pve/pve-1', { extraPVE: () => ({ data: {
    next_id: 105, root_storages: [{ storage: 'disk' }], bridges: [{ iface: 'vmbr0' }],
    templates: [{ storage: 'local', name: 'ct.tar.zst', volid: 'local:vztmpl/ct.tar.zst' }],
  } }) });
  await until(() => document.querySelector('tbody tr'), 'PVE ready');
  const menu = await openCreateMenu(document);
  const lxc = menu.querySelector('[role=menuitem]');
  lxc.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  document.querySelector('.search').focus();
  await delay(0);
  assert.ok(lxc.isConnected);
  lxc.click();
  await until(() => document.querySelector('dialog[open] [name=hostname]'), 'LXC form opened');
  const dialog = document.querySelector('dialog');
  assert.equal(dialog.querySelector('h2').textContent, '创建 LXC 容器');
  assert.ok(dialog.querySelector('form').noValidate);
  const field = name => dialog.querySelector('[name="' + name + '"]');
  async function invalid(input, message) {
    let scroll;
    input.scrollIntoView = options => { scroll = options; };
    button(dialog, '创建 LXC').click();
    await until(() => message.test(dialog.querySelector('.modal-foot .error[role=alert]')?.textContent), 'validation: ' + message);
    assert.equal(document.activeElement, input);
    assert.equal(scroll.block, 'center');
    assert.equal(scroll.behavior, 'smooth');
  }
  await invalid(field('hostname'), /主机名.*不能为空/);
  setField(window, field('hostname'), 'new-ct');
  setField(window, field('cores'), '129');
  await invalid(field('cores'), /CPU 核数.*不能大于 128/);
  setField(window, field('cores'), '2');
  const details = dialog.querySelector('details');
  assert.ok(!details.open);
  field('ssh_public_keys').required = true;
  await invalid(field('ssh_public_keys'), /SSH 公钥.*不能为空/);
  assert.ok(details.open);
  assert.ok(!calls.some(call => call.url.endsWith('/nodes/pve/lxc')));
});

for (const viewportWidth of [1440, 390]) {
  const mobile = viewportWidth === 390;
  test('PVE lifecycle on ' + (mobile ? 'mobile' : 'desktop') + ' tracks create, clone and confirmed delete through completion', async t => {
    const options = { next_id: 105, root_storages: [{ storage: 'local-lvm' }], bridges: [{ iface: 'vmbr0', cidr: '192.0.2.1/24' }],
      templates: [{ storage: 'local', name: 'debian.tar.zst', size: 100 * 2 ** 20, volid: 'local:vztmpl/debian.tar.zst' }] };
    const tasks = [];
    const { document, window, guests, calls, intervals } = fixture(t, '#/pve/pve-1', { viewportWidth, extraPVE({ method, url, payload }) {
      if (url.includes('/provision-options?kind=')) return { data: options };
      if (url.includes('/tasks/')) {
        const task = tasks.at(-1);
        task.read = true;
        return { data: { upid: task.upid, status: task.done ? 'stopped' : 'running', exitstatus: task.done ? 'OK' : '', log: [] } };
      }
      const upid = 'UPID:pve:task-' + tasks.length;
      tasks.push({ method, url, payload, upid });
      return { status: 202, data: { upid } };
    } });
    guests.push({ ...guests[0], vmid: 103, name: 'Base', template: true, status: 'stopped', locked: true });
    const dialog = () => document.querySelector('dialog[open]');
    const field = name => dialog()?.querySelector('[name="' + name + '"]');
    const banner = () => document.querySelector('.task-banner')?.textContent;
    const reads = () => calls.filter(call => call.url.endsWith('/nodes/pve')).length;
    async function menu(name) {
      if (mobile) return openGuestSheet([...document.querySelectorAll('.vm-card')].find(card => card.textContent.includes(name)));
      const tr = row(document, name);
      button(tr, name + ' 更多操作').click();
      await until(() => tr.querySelector('[role=menu]'), 'desktop operations');
      return tr.querySelector('[role=menu]');
    }
    async function dismiss(name, actions) {
      if (mobile) button(actions, '取消').click();
      else button(row(document, name), name + ' 更多操作').click();
      await until(() => !actions.isConnected, 'actions dismissed');
    }
    async function submit(label, description, update) {
      const before = reads();
      const count = tasks.length;
      button(dialog(), label).click();
      await until(() => tasks.length === count + 1 && tasks.at(-1).read && !dialog() && reads() > before &&
        banner()?.includes(description + ' · 运行中'), 'accepted task ' + description);
      const running = reads();
      const task = tasks.at(-1);
      task.done = true;
      update();
      const timer = [...intervals.values()].find(item => item.ms === 1_500);
      timer.callback();
      await until(() => reads() > running && banner()?.includes(description + ' · 已完成') &&
        ![...intervals.values()].some(item => item.ms === 1_500), 'completed task refreshes the list');
      return task;
    }
    await until(() => document.querySelectorAll('tbody tr').length === 3, 'PVE instances');
    const running = await menu('Router');
    assert.ok(button(running, '删除（请先停止）').disabled);
    button(running, '克隆').click();
    await until(() => field('newid'), 'ordinary clone');
    assert.ok(!dialog().querySelector('.seg'));
    assert.match(dialog().textContent, /完整克隆/);
    button(dialog(), '取消').click();
    await until(() => !dialog(), 'ordinary clone closed');

    const createMenu = await openCreateMenu(document);
    createMenu.querySelector('[role=menuitem]:enabled').click();
    await until(() => field('vmid'), 'LXC options');
    assert.ok(!createMenu.isConnected);
    assert.ok(dialog().querySelector('details.service-advanced > summary svg'));
    assert.equal(field('vmid').value, '105');
    assert.equal(field('password').type, 'password');
    assert.match(field('ostemplate').textContent, /debian.tar.zst.*100.0 MiB/);
    setField(window, field('hostname'), 'debian-new');
    button(dialog(), '创建 LXC').click();
    await until(() => dialog().querySelector('[role=alert]')?.textContent.includes('SSH 公钥'), 'requires an access method');
    assert.equal(tasks.length, 0);
    if (mobile) {
      button(dialog(), '静态 IP').click();
      await until(() => field('ip_cidr'), 'static network fields');
      setField(window, field('ip_cidr'), '2001:db8::2/64');
      setField(window, field('gateway'), '2001:db8::1');
      dialog().querySelector('summary').click();
      setField(window, field('ssh_public_keys'), 'ssh-ed25519 dummy');
      field('start').click();
    } else setField(window, field('password'), 'dummy-pass');
    const create = await submit('创建 LXC', '创建 LXC 105 · debian-new', () => {
      guests.push({ ...guests[1], vmid: 105, name: 'debian-new' });
    });
    assert.equal(create.method, 'POST');
    assert.ok(create.url.endsWith('/nodes/pve/lxc'));
    assert.deepEqual(create.payload, { vmid: 105, hostname: 'debian-new', cores: 2, memory_mb: 1024, swap_mb: 512,
      storage: 'local-lvm', rootfs_gb: 8, ostemplate: options.templates[0].volid, bridge: 'vmbr0', unprivileged: true, start: !mobile,
      ...(mobile ? { ip_mode: 'static', ip_cidr: '2001:db8::2/64', gateway: '2001:db8::1', ssh_public_keys: 'ssh-ed25519 dummy' }
        : { ip_mode: 'dhcp', password: 'dummy-pass' }) });
    await until(() => document.querySelector('tbody').textContent.includes('debian-new'), 'created guest appears');

    options.next_id = 106;
    const locked = await menu('Base');
    assert.ok(button(locked, '删除（锁定）').disabled);
    assert.match(row(document, 'Base').textContent, /模板/);
    assert.doesNotMatch(locked.textContent, /开机|重启/);
    if (!mobile) await dismiss('Base', locked);
    const primary = mobile ? locked.querySelector('.primary') : row(document, 'Base').querySelector('.op-btn');
    assert.equal(primary.textContent, '克隆');
    primary.click();
    await until(() => field('newid'), 'template clone');
    assert.equal(field('newid').value, '106');
    assert.equal(field('name').value, 'Base-clone');
    field('storage').value = 'local-lvm';
    if (mobile) {
      button(dialog(), '链接克隆').click();
      await until(() => field('storage').disabled, 'linked storage disabled');
    }
    const clone = await submit('确认克隆', '克隆 QEMU 103 → 106', () => {
      guests.push({ ...guests[0], vmid: 106, name: 'Base-clone' });
    });
    assert.equal(clone.method, 'POST');
    assert.ok(clone.url.endsWith('/qemu/103/clone'));
    assert.deepEqual(clone.payload, { newid: 106, name: 'Base-clone', full: !mobile, ...(!mobile && { storage: 'local-lvm' }) });
    await until(() => document.querySelector('tbody').textContent.includes('Base-clone'), 'clone appears');

    button(await menu('Media'), '删除').click();
    await until(() => field('confirm_text'), 'delete dialog');
    const confirm = button(dialog(), '确认删除');
    assert.ok(confirm.disabled);
    setField(window, field('confirm_text'), 'media');
    await delay(0);
    assert.ok(confirm.disabled);
    assert.ok(field('destroy_unreferenced_disks').checked);
    assert.ok(!field('purge').checked);
    field('purge').click();
    const text = mobile ? 'Media' : '101';
    setField(window, field('confirm_text'), ' ' + text + ' ');
    await until(() => !confirm.disabled, 'exact name or VMID unlocks delete');
    const remove = await submit('确认删除', '删除 LXC 101 · Media', () => guests.splice(1, 1));
    assert.equal(remove.method, 'DELETE');
    assert.ok(remove.url.endsWith('/lxc/101'));
    assert.deepEqual(remove.payload, { confirmed: true, confirm_text: text, purge: true, destroy_unreferenced_disks: true });
    await until(() => !document.querySelector('tbody').textContent.includes('Media'), 'deleted guest disappears');

    options.next_id = 107;
    options.isos = mobile ? [] : [{ storage: 'local', name: 'ubuntu.iso', size: 2 ** 30, volid: 'local:iso/ubuntu.iso' }];
    const vmMenu = await openCreateMenu(document);
    const vmItem = [...vmMenu.querySelectorAll('[role=menuitem]')].find(item => item.textContent.includes('创建虚拟机 VM'));
    vmItem.click();
    await until(() => field('iso'), 'VM options');
    assert.ok(!vmMenu.isConnected);
    assert.equal(dialog().querySelector('h2').textContent, '创建虚拟机 VM');
    assert.ok(calls.at(-1).url.endsWith('/provision-options?kind=qemu'));
    assert.equal(field('iso').value, '');
    assert.equal(field('iso').options[0].textContent, '暂不挂载 ISO');
    assert.ok(!dialog().querySelector('details').open);
    setField(window, field('name'), 'ubuntu-24');
    if (!mobile) {
      assert.match(field('iso').textContent, /ubuntu.iso.*1.0 GiB.*local/);
      field('iso').value = options.isos[0].volid;
      dialog().querySelector('summary').click();
      field('bios').value = 'ovmf';
      field('machine').value = 'pc';
      field('cpu').value = 'x86-64-v2-AES';
      field('nic_model').value = 'e1000';
      field('ostype').value = 'other';
      field('agent').click();
      field('start').click();
    }
    const vm = await submit('创建 VM', '创建 VM 107 · ubuntu-24', () => {
      guests.push({ ...guests[0], vmid: 107, name: 'ubuntu-24' });
    });
    assert.equal(vm.method, 'POST');
    assert.equal(vm.url, '/api/services/pve-1/pve/nodes/pve/qemu');
    assert.deepEqual(vm.payload, { vmid: 107, name: 'ubuntu-24', storage: 'local-lvm', disk_gb: 32, cores: 2, memory_mb: 2048,
      bridge: 'vmbr0', agent: mobile, start: !mobile, ...(mobile
        ? { ostype: 'l26', bios: 'seabios', machine: 'q35', cpu: 'host', nic_model: 'virtio' }
        : { iso: 'local:iso/ubuntu.iso', ostype: 'other', bios: 'ovmf', machine: 'pc', cpu: 'x86-64-v2-AES', nic_model: 'e1000' }) });
    assert.ok(calls.some(call => call.url.endsWith('/tasks/' + encodeURIComponent(vm.upid))));
    await until(() => document.querySelector('tbody').textContent.includes('ubuntu-24'), 'created VM appears');
  });
}

test('PVE lifecycle explains unavailable CT templates and disables creation on offline nodes', async t => {
  const { document, window } = fixture(t, '#/pve/pve-1', {
    pveNodes: [{ node: 'pve', status: 'online' }, { node: 'off', status: 'offline' }],
    extraPVE: () => ({ data: { next_id: 105, templates: [], bridges: [], root_storages: [], warnings: ['无法读取 local'] } }),
  });
  await until(() => document.querySelector('tbody tr'), 'PVE ready');
  const menu = await openCreateMenu(document);
  menu.querySelector('[role=menuitem]:enabled').click();
  await until(() => document.querySelector('dialog')?.textContent.includes('下载 CT 模板'), 'empty state');
  assert.match(document.querySelector('dialog').textContent, /无法读取 local/);
  assert.ok(button(document.querySelector('dialog'), '创建 LXC').disabled);
  button(document.querySelector('dialog'), '取消').click();
  await until(() => !document.querySelector('dialog'), 'LXC closed');
  const vmMenu = await openCreateMenu(document);
  vmMenu.querySelectorAll('[role=menuitem]')[1].click();
  await until(() => document.querySelector('dialog')?.textContent.includes('暂无可用的磁盘存储'), 'missing VM storage');
  assert.ok(button(document.querySelector('dialog'), '创建 VM').disabled);
  button(document.querySelector('dialog'), '取消').click();
  const node = document.querySelector('.node-controls select');
  node.value = 'off';
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => button(document, '＋ 新建实例').disabled, 'offline node cannot create containers');
});

test('snapshot and vzdump controls enforce confirmations, refresh results and poll live task logs', async t => {
  const upid = 'UPID:pve:00000001:00000002:00000003:vzdump:100:root@pam!test:';
  const volid = 'local:backup/vm/100/2026-12-10T00:00:00Z';
  const snapshots = [
    { name: 'base', vmstate: 1, description: 'Before upgrade' },
    { name: 'disk', vmstate: 0 },
    { name: 'current', parent: 'base' },
  ];
  const storages = [{ storage: 'local', type: 'dir', used: 2 ** 30, total: 10 * 2 ** 30, avail: 9 * 2 ** 30, active: true, enabled: true, content: 'backup' }];
  const backup = { storage: 'local', volid, vmid: 100, ctime: 1786555555, size: 2 ** 30, format: 'pbs', notes: 'nightly', protected: true };
  const archives = [backup];
  let finished = false;
  const app = fixture(t, '#/pve/pve-1', { viewportWidth: 390, extraPVE({ url, method, payload }) {
    if (url.endsWith('/snapshots')) {
      if (method === 'GET') return { data: snapshots };
      snapshots.unshift({ name: payload.snapname, vmstate: payload.vmstate });
      return { data: { upid: null } };
    }
    if (url.endsWith('/base/rollback')) return { data: { upid: null } };
    if (url.endsWith('/snapshots/disk') && method === 'DELETE') {
      snapshots.splice(snapshots.findIndex(s => s.name === 'disk'), 1);
      return { data: { upid: null } };
    }
    if (url.endsWith('/storages')) return { data: storages };
    if (url.endsWith('/qemu/100/backups') && method === 'POST') return { data: { upid }, status: 202 };
    if (url.endsWith('/backups/protect')) {
      backup.protected = payload.protected;
      return { data: { upid: null } };
    }
    if (url.endsWith('/backups') && method === 'DELETE') {
      archives.length = 0;
      return { data: { upid: null } };
    }
    if (/\/backups(?:\?vmid=100)?$/.test(url)) return { data: archives };
    if (url.includes('/tasks/' + encodeURIComponent(upid))) {
      const offset = Number(new URL(url, 'http://localhost').searchParams.get('start'));
      const all = [{ n: 1, t: 'Starting backup' }];
      if (finished) {
        for (let n = 2; n <= 81; n++) all.push({ n, t: 'Progress ' + n });
        all.push({ n: 82, t: 'TASK OK' });
      }
      const log = all.slice(offset, offset + 80);
      return { data: {
        upid, status: finished ? 'stopped' : 'running', exitstatus: finished ? 'OK' : '', type: 'vzdump', id: '100',
        starttime: 1, endtime: finished ? 2 : null, log, more_log: log.length === 80,
      } };
    }
    throw Error('Unexpected enhanced PVE request: ' + method + ' ' + url);
  } });
  const { document, calls, intervals, guests } = app;
  guests[0].locked = true;
  const dialog = () => document.querySelector('dialog[open]');
  const callsFor = (method, ending) => calls.filter(call => call.method === method && call.url.endsWith(ending));
  await until(() => document.querySelector('.vm-card .vm-name')?.textContent.includes('核心锁定'), 'locked guest is rendered');
  const sheet = await openGuestSheet(document.querySelector('.vm-card'));
  assert.equal(sheet.querySelector('.sheet-title').textContent, 'Router');
  assert.equal(sheet.querySelector('.sheet-sub').textContent, 'QEMU 100 · 运行中 · 核心锁定');
  for (const label of ['重启（锁定）', '关机（锁定）', '强停（锁定）']) assert.ok(button(sheet, label).disabled);
  assert.ok(button(sheet, '重启（锁定）').matches('.sheet-btn.primary'));
  assert.ok(button(sheet, '强停（锁定）').matches('.sheet-btn.danger'));
  button(sheet, '快照 / 备份').click();
  await until(() => dialog()?.querySelectorAll('.pve-snapshot').length === 3, 'snapshots loaded in mobile entry modal');
  assert.ok(!document.querySelector('.sheet-backdrop'));
  assert.ok(dialog().classList.contains('service-modal'));
  assert.match(dialog().textContent, /当前状态/);
  assert.match(dialog().textContent, /含内存/);
  assert.match(dialog().textContent, /仅磁盘/);
  assert.match(dialog().textContent, /已开启核心锁定/);
  const baseSnapshot = () => [...dialog().querySelectorAll('.pve-snapshot')].find(item => item.querySelector('strong').textContent === 'base');
  assert.equal(button(baseSnapshot(), '回滚').disabled, true);
  assert.equal(button(baseSnapshot(), '删除').disabled, true);
  button(baseSnapshot(), '回滚').click();
  assert.equal(callsFor('POST', '/base/rollback').length, 0);

  button(dialog(), '填入时间戳名称').click();
  await until(() => /^hl_\d{8}_\d{6}$/.test(dialog().querySelector('input[required]').value), 'timestamp filled');
  const snapname = dialog().querySelector('input[required]').value;
  dialog().querySelector('input[name=vmstate]').click();
  button(dialog(), '创建快照').click();
  await until(() => dialog().querySelectorAll('.pve-snapshot').length === 4, 'snapshot created while locked and list refreshed');
  assert.match(dialog().querySelector('.toast.success').textContent, /创建快照已完成/);
  assert.deepEqual(auditURLs(calls), []);
  assert.deepEqual(JSON.parse(callsFor('POST', '/qemu/100/snapshots')[0].body), { snapname, description: '', vmstate: true });

  guests[0].locked = false;
  // Both the overview summary and PVE dashboard can have a routine polling timer.
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => !button(baseSnapshot(), '回滚').disabled, 'open modal picked up core lock change');
  button(baseSnapshot(), '回滚').click();
  await until(() => dialog().querySelector('.pve-confirm'), 'rollback confirmation is shown');
  assert.equal(callsFor('POST', '/base/rollback').length, 0);
  button(dialog(), '确认操作').click();
  await until(() => callsFor('POST', '/base/rollback').length === 1 && dialog().querySelector('.toasts')?.textContent.includes('回滚快照已完成'), 'rollback confirmed');
  assert.deepEqual(JSON.parse(callsFor('POST', '/base/rollback')[0].body), { confirmed: true });
  const disk = [...dialog().querySelectorAll('.pve-snapshot')].find(item => item.querySelector('strong').textContent === 'disk');
  button(disk, '删除').click();
  await until(() => dialog().querySelector('.pve-confirm'), 'snapshot deletion requires confirmation');
  assert.equal(callsFor('DELETE', '/snapshots/disk').length, 0);
  button(dialog(), '确认操作').click();
  await until(() => !disk.isConnected, 'snapshot deletion refreshes the list');

  button(dialog(), 'vzdump 备份').click();
  await until(() => dialog().querySelector('.backup-table tbody tr'), 'per-guest backup archive loaded');
  assert.equal(callsFor('GET', '/backups?vmid=100').length, 1);
  assert.match(dialog().querySelector('select').textContent, /local · 可用 9\.0 GiB/);
  const mode = () => dialog().querySelector('select[name=mode]');
  mode().value = 'stop';
  guests[0].locked = true;
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => mode().querySelector('option[value=stop]').disabled && mode().value === 'snapshot',
    'locking the guest removes a pending stop-mode selection');
  assert.equal(button(dialog().querySelector('.backup-cards'), '删除').disabled, true);
  assert.equal(button(dialog().querySelector('.backup-cards'), '取消保护').disabled, true);
  assert.equal(mode().querySelector('option[value=suspend]').disabled, true);
  dialog().querySelector('input[name=protected]').click();
  button(dialog(), '开始备份').click();
  await until(() => dialog().querySelector('.log-box')?.textContent === 'Starting backup', 'vzdump starts polling in modal');
  assert.match(dialog().querySelector('.toasts').textContent, /vzdump 备份已提交/);
  assert.deepEqual(JSON.parse(callsFor('POST', '/qemu/100/backups')[0].body),
    { storage: 'local', mode: 'snapshot', compress: 'zstd', notes: '', protected: true });
  button(dialog(), '关闭').click();
  await until(() => !dialog() && document.querySelector('.task-banner')?.textContent.includes('运行中'), 'active task stays visible after closing modal');
  await openCreateMenu(document);
  button(document, '备份仓库').click();
  await until(() => document.querySelector('.storage-strip') && document.querySelector('.backup-cards article'), 'repository switched to storage and archives');
  assert.ok(!document.querySelector('.toolbar, [role=menu]'));
  assert.doesNotMatch(document.body.textContent, /＋ 新建实例/);
  assert.match(document.querySelector('.storage-strip').textContent, /可用 9\.0 GiB/);
  assert.ok(!document.querySelector('.vm-cards'));
  button(document.querySelector('.task-banner'), '查看日志').click();
  await until(() => dialog()?.querySelector('.log-box')?.textContent === 'Starting backup', 'banner opens live logs');
  finished = true;
  const taskTimer = [...intervals.values()].find(timer => timer.ms === 1_500);
  assert.ok(taskTimer);
  taskTimer.callback();
  await until(() => dialog().querySelector('.log-box').textContent.endsWith('Progress 81'), 'full page appended');
  taskTimer.callback();
  await until(() => dialog().querySelector('.log-box').textContent.endsWith('TASK OK'), 'polling captured final log');
  assert.equal(dialog().querySelector('.log-box').textContent.split('\n').length, 82);
  await until(() => ![...intervals.values()].some(timer => timer.ms === 1_500), 'finished task stops fast polling');
  assert.match(document.querySelector('.task-banner').textContent, /已完成/);
  button(dialog(), '关闭').click();
  await until(() => !dialog(), 'task log closed');

  const cards = () => document.querySelector('.backup-cards');
  button(cards(), '取消保护').click();
  await until(() => cards() && !cards().textContent.includes('已保护') && !button(cards(), '删除').disabled, 'unprotect refreshes archive actions');
  assert.deepEqual(JSON.parse(callsFor('PUT', '/backups/protect')[0].body), { storage: 'local', volid, protected: false });
  button(cards(), '删除').click();
  await until(() => document.querySelector('.pve-confirm'), 'backup deletion requires confirmation');
  assert.equal(callsFor('DELETE', '/backups').length, 0);
  button(document.querySelector('.pve-confirm'), '确认操作').click();
  await until(() => !cards() && document.body.textContent.includes('暂无备份归档'), 'deletion refreshes repository');
  assert.deepEqual(JSON.parse(callsFor('DELETE', '/backups')[0].body), { storage: 'local', volid, confirmed: true });
  button(document, '实例与快照').click();
  await until(() => document.querySelector('.vm-cards'), 'instance view restored');
  assert.equal(button(document, '＋ 新建实例').getAttribute('aria-expanded'), 'false');
  button(row(document, 'Media'), 'Media 更多操作').click();
  await until(() => document.querySelector('.overflow-item'), 'Media overflow menu opened');
  button(document, '快照 / 备份').click();
  await until(() => dialog()?.textContent.includes('LXC 101'), 'LXC modal opens from table entry');
  assert.ok(!dialog().querySelector('input[name=vmstate]'));
});

test('migrated PVE defaults render and bind to the legacy pinned service', async t => {
  const audit = { id: 'widget-audit', service_id: 'pve-2', service_name: '第二台', time: '2026-12-10T01:00:00Z',
    target: 'pve/qemu/100', action: 'snapshot_create', result: 'PVE 已受理' };
  const app = fixture(t, '#/', { viewportWidth: 1024, initialPins: ['pve-2'],
    initialWidgets: { trigger: 'sparse', customized: false, widgets: [] }, auditEntries: [audit] });
  const { document, calls, window } = app;
  const kinds = () => [...document.querySelectorAll('.overview-widget')].map(card => card.dataset.kind);
  await until(() => document.querySelector('[data-kind=pve_node] [role=meter]') &&
    document.querySelector('[data-kind=pve_audit]')?.textContent.includes('创建快照'), 'first node data and filtered PVE audit loaded');
  assert.deepEqual(kinds(), ['pve_node', 'pve_guests', 'pve_audit']);
  const nodeCard = document.querySelector('[data-kind=pve_node]');
  assert.match(nodeCard.textContent, /PVE 节点资源（pve）/);
  assert.match(nodeCard.querySelector('.widget-subline').textContent, /^运行 /);
  const guestCard = document.querySelector('[data-kind=pve_guests]');
  assert.deepEqual([...guestCard.querySelectorAll('.widget-subline span')].map(n => n.textContent), ['VM 1 · LXC 1', '运行中']);
  assert.ok(calls.some(call => call.url === '/api/audit?service_id=pve-2'));
  assert.ok(calls.some(call => call.url === '/api/services/pve-2/pve/nodes/pve'));
  assert.ok(!calls.some(call => call.url === '/api/services/pve-1/pve/nodes'));
  button(document.querySelector('[data-kind=pve_audit]'), '查看全部 →').click();
  await until(() => document.querySelector('dialog[open] .audit-row')?.textContent.includes('创建快照'), 'audit drawer opened');
  assert.equal(button(document.querySelector('.settings-modal'), '操作日志').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelectorAll('dialog').length, 1);
  assert.equal(calls.filter(call => call.url === '/api/audit').length, 1);
  button(document.querySelector('dialog[open]'), '关闭').click();
  await until(() => !document.querySelector('dialog[open]'), 'audit drawer closed');
  button(nodeCard, '进入控制台 →').click();
  await until(() => window.location.hash === '#/pve/pve-2', 'node widget opens the bound console');
});

test('layout editor saves custom links and notes, span and mixed order across clients', async t => {
  const services = [
    { ...testServices[0], id: 'wiki', name: 'Wiki', adapter_type: 'none' },
    { ...testServices[1], id: 'nas', name: 'NAS', adapter_type: 'none' },
  ];
  const defaults = { trigger: 'sparse', customized: false, widgets: [] };
  const app = fixture(t, '#/', { initialServices: services, initialWidgets: defaults });
  const { document, window } = app;
  const dialog = () => document.querySelector('dialog[open]');
  const cards = () => [...document.querySelectorAll('.overview-widget')];
  const field = (scope, label) => {
    const input = [...scope.querySelectorAll('label')].find(node => node.firstChild.textContent === label)?.querySelector('input, textarea, select');
    assert.ok(input, 'missing field: ' + label);
    return input;
  };
  function type(input, value) {
    const prototype = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  function addPicker() {
    button(document.querySelector('.layout-bar'), '＋ 添加模块').click();
    return until(() => dialog()?.querySelector('.widget-options'), 'widget picker opened');
  }
  await until(() => document.querySelectorAll('.service-card').length === 2 && app.calls.some(call => call.url === '/api/overview/widgets'), 'homepage loaded');
  assert.equal(cards().length, 0, 'a default non-PVE homepage has no automatic modules');
  button(document, '调整布局').click();
  await until(() => document.querySelector('.layout-bar'), 'layout enabled');
  button(document, '2 列').click();
  await until(() => document.querySelector('.service-grid').dataset.columns === '2', 'two column setting active');
  await addPicker();
  assert.match(dialog().querySelector('.widget-group-card').textContent, /暂无 PVE 服务 · 添加 PVE 后可绑定实时节点与实例/);
  assert.ok(!dialog().querySelector('.widget-binding select'));
  assert.match(dialog().textContent, /自由定制卡片/);
  dialog().querySelectorAll('.custom-option')[0].click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'link editor open');
  type(field(dialog(), '模块标题'), '常用内网入口');
  button(dialog(), '＋ 添加链接').click();
  await until(() => dialog().querySelector('.widget-editor-row'), 'link row added');
  type(field(dialog(), '名称'), 'Wiki 内网');
  type(field(dialog(), '地址'), 'https://wiki.invalid/' + 'long'.repeat(30));
  button(dialog(), '保存模块').click();
  await until(() => cards()[0]?.querySelector('a') && !dialog(), 'custom link saved and shown in editing mode');
  assert.match(cards()[0].querySelector('a').href, /^https:\/\/wiki\.invalid\//);
  button(cards()[0], '切换宽度：常用内网入口，当前1列').click();
  await until(() => cards()[0]?.dataset.span === 'full', 'inline full row saved');
  button(cards()[0], '编辑：常用内网入口').click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'existing custom card editable');
  type(field(dialog(), '模块标题'), '新版入口');
  const span = field(dialog(), '桌面宽度');
  span.value = '1';
  span.dispatchEvent(new window.Event('change', { bubbles: true }));
  button(dialog(), '保存模块').click();
  await until(() => cards()[0]?.querySelector('h3').textContent === '新版入口' && cards()[0].dataset.span === '1' && !dialog(), 'editor saves title and width');

  await addPicker();
  dialog().querySelectorAll('.custom-option')[1].click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'notes editor open');
  type(field(dialog(), '模块标题'), '家庭网络备忘');
  button(dialog(), '＋ 添加备忘').click();
  await until(() => dialog().querySelector('textarea'), 'note row added');
  type(field(dialog(), '标签'), 'VLAN');
  type(field(dialog(), '内容'), '访客网络\n10.0.0.1');
  button(dialog(), '保存模块').click();
  await until(() => cards().length === 2 && !dialog(), 'notes saved');
  assert.equal(cards()[1].dataset.span, 'full');
  assert.match(cards()[1].textContent, /VLAN访客网络\n10.0.0.1/);

  const [linkCard, noteCard] = cards();
  const handle = noteCard.querySelector('.drag-handle');
  const serviceCard = document.querySelector('.service-card');
  document.elementFromPoint = () => serviceCard;
  for (const card of [serviceCard, linkCard]) {
    card.getBoundingClientRect = () => ({ left: 10, width: 250, top: 100, height: 90 });
  }
  function pointer(type, x, y) {
    const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
    for (const [key, value] of Object.entries({ pointerType: 'touch', isPrimary: true, pointerId: 7 })) {
      Object.defineProperty(event, key, { value });
    }
    handle.dispatchEvent(event);
  }
  pointer('pointerdown', 15, 320);
  pointer('pointermove', 15, 110);
  await until(() => serviceCard.dataset.drop === 'before', 'touch widget drag targets a service card');
  pointer('pointerup', 15, 110);
  await until(() => app.widgetLayout().widgets[0]?.kind === 'custom_notes' &&
    document.querySelector('.service-grid').firstElementChild === noteCard && !button(document, '完成布局').disabled, 'mixed touch drag saves order');
  assert.deepEqual([...document.querySelectorAll('.service-card')].map(card => card.id), ['service-card-wiki', 'service-card-nas']);
  button(document, '完成布局').click();
  await until(() => cards().length === 2 && !document.querySelector('.layout-bar'), 'saved sparse widgets remain visible in a full grid');
  assert.equal(app.widgetLayout().trigger, 'sparse');

  const mobile = fixture(t, '#/', { viewportWidth: 390, initialServices: services, initialWidgets: { ...app.widgetLayout(), mobile_widgets: app.widgetLayout().widgets } });
  await until(() => mobile.document.querySelectorAll('.overview-widget').length === 2, 'second client loads persisted widgets');
  assert.deepEqual([...mobile.document.querySelectorAll('.overview-widget')].map(card => card.dataset.span), ['full', '1']);
  assert.equal(mobile.document.querySelector('.widget-rows a').textContent.includes('Wiki 内网'), true);
  button(document, '调整布局').click();
  await until(() => document.querySelector('.layout-bar'), 'layout resumed');
  button(cards()[0], '移出首页：家庭网络备忘').click();
  await until(() => cards().length === 1, 'custom note removed');
  assert.deepEqual(app.widgetLayout().widgets.map(widget => widget.title), ['Wiki', 'NAS', '新版入口']);
});

test('saved widgets render real host, audit, and missing or offline service states', async t => {
  const app = fixture(t, '#/', {
    pveNodes: [{ node: 'pve', status: 'offline' }],
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'host', kind: 'host_summary', title: '主机网络概况', span: '1' },
      { id: 'audit', kind: 'recent_audit', title: '最近日志动态', span: '1' },
      { id: 'offline', kind: 'pve_node', title: '离线节点', span: '1', service_id: 'pve-1', node: 'pve' },
      { id: 'deleted', kind: 'pve_guests', title: '原 PVE', span: 'full', service_id: 'deleted' },
    ] },
    auditEntries: [{ id: 'r', time: '2026-12-10T03:00:00Z', service_name: '本机', action: 'test', result: '连接成功' }],
  });
  const { document } = app;
  const text = id => document.querySelector('[data-widget-id=' + id + ']')?.textContent;
  await until(() => text('host')?.includes('192.168.1.20') && text('audit')?.includes('连接成功') &&
    text('offline')?.includes('节点离线') && text('deleted')?.includes('关联服务已删除或不可用'), 'all states rendered');
  assert.ok(!document.querySelector('[data-widget-id=deleted] button'));
});

test('PVE widget editor can bind another service and node', async t => {
  const app = fixture(t, '#/', {
    pveNodes: [{ node: 'pve', status: 'online' }, { node: 'second-node', status: 'offline' }],
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'resource', kind: 'pve_node', title: 'PVE 节点资源', span: '1', service_id: 'pve-1' },
    ] },
  });
  const { document, window } = app;
  const card = () => document.querySelector('[data-widget-id=resource]');
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => card()?.querySelector('[role=meter]'), 'first node resolved');
  button(document, '调整布局').click();
  await until(() => card().querySelector('.widget-tools'), 'widget tools available');
  button(card(), '编辑：PVE 节点资源').click();
  await until(() => dialog()?.querySelector('option[value=second-node]'), 'nodes loaded for editor');
  const [width, service, node] = dialog().querySelectorAll('select');
  assert.equal(width.value, '1');
  service.value = 'pve-2';
  service.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => node.querySelector('option[value=second-node]') &&
    app.calls.some(call => call.url === '/api/services/pve-2/pve/nodes'), 'nodes loaded for the new target service');
  node.value = 'second-node';
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
  button(dialog(), '保存模块').click();
  await until(() => card().textContent.includes('second-node 节点离线'), 'saved node reports offline');
  assert.deepEqual(app.widgetLayout().widgets.find(widget => widget.kind === 'pve_node'),
    { id: 'resource', kind: 'pve_node', title: 'PVE 节点资源', span: '1', service_id: 'pve-2', node: 'second-node' });
});

test('widget picker isolates adapter groups and saves the selected PVE binding', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: 'Wiki', adapter_type: 'none' };
  const app = fixture(t, '#/', { viewportWidth: 390, mirrorDesktopToMobile: true, initialServices: [...testServices, wiki], initialPins: ['pve-2'] });
  const { document, window } = app;
  const dialog = () => document.querySelector('dialog[open]');
  const sections = () => [...dialog().querySelectorAll('.widget-picker section')];
  const headings = () => sections().map(section => section.querySelector('h3').textContent);
  const options = section => [...section.querySelectorAll('.widget-options button')].map(item => item.getAttribute('aria-label'));
  const nav = () => dialog().querySelector('.widget-category-filters');
  const binding = () => dialog().querySelector('.widget-binding select');
  await until(() => document.querySelector('.service-card'), 'homepage loaded');
  button(document, '调整布局').click();
  await until(() => document.querySelector('.widget-add:not(:disabled)'), 'picker enabled');
  button(document, '＋ 添加模块').click();
  await until(() => dialog()?.querySelector('.widget-group-card'), 'picker opened with adapter group');

  const pveOptions = ['PVE 节点资源', 'PVE 实例速览', 'PVE 操作动态'];
  const generalOptions = ['主机网络概况', '最近日志动态'];
  const customOptions = ['＋ 自定义快捷入口', '＋ 自定义备忘 / 拓扑'];
  const nasOptions = ['飞牛主机资源', '飞牛存储概况', '飞牛 Docker 速览', '飞牛操作动态'];
  const rosOptions = ['RouterOS 主机资源', 'RouterOS 接口流量', 'RouterOS DHCP 租约', 'RouterOS 操作动态'];
  const serviceOptions = ['添加 第一台', '编辑：第二台', '移出首页：第二台', '添加 Wiki'];
  const allHeadings = ['服务卡片', 'PVE 模块（独立服务分组）', '飞牛 NAS 模块', 'ROS 路由模块', 'Linux 模块', 'LocalDNS 模块', '通用与主机模块', '自由定制卡片'];
  assert.deepEqual(headings(), allHeadings);
  assert.deepEqual(sections().map(options), [serviceOptions, pveOptions, nasOptions, rosOptions, ['Linux 主机资源', 'Linux 操作动态'], ['LocalDNS 概览'], generalOptions, customOptions]);
  assert.equal(sections()[1], dialog().querySelector('.widget-group-card'));
  assert.equal(button(nav(), '全部').getAttribute('aria-pressed'), 'true');
  assert.deepEqual([...nav().querySelectorAll('button')].slice(1).map(item => item.textContent.trim()),
    ['服务卡片 · 3', 'PVE 模块 · 3', '飞牛 NAS 模块 · 4', 'ROS 路由模块 · 4', 'Linux 模块 · 2', 'LocalDNS 模块 · 1', '通用与主机 · 2', '自由定制 · 2']);
  assert.equal(binding().value, 'pve-2', 'defaults to the pinned PVE');
  assert.deepEqual([...binding().options].map(option => option.value), ['pve-1', 'pve-2']);
  binding().value = 'pve-1';
  binding().dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => binding().value === 'pve-1', 'selected target applies');

  async function filter(label, expected) {
    button(nav(), label).click();
    await until(() => button(nav(), label).getAttribute('aria-pressed') === 'true', label + ' filter selected');
    assert.deepEqual(sections().map(options), expected);
  }
  await filter('服务卡片', [serviceOptions]);
  await filter('PVE 模块', [pveOptions]);
  assert.equal(binding().value, 'pve-1');
  await filter('飞牛 NAS 模块', [nasOptions]);
  assert.ok([...sections()[0].querySelectorAll('.widget-options button')].every(item => item.disabled));
  await filter('LocalDNS 模块', [['LocalDNS 概览']]);
  assert.ok(button(sections()[0], 'LocalDNS 概览').disabled);
  await filter('通用与主机', [generalOptions]);
  assert.equal(binding(), null);
  await filter('自由定制', [customOptions]);
  await filter('全部', [serviceOptions, pveOptions, nasOptions, rosOptions, ['Linux 主机资源', 'Linux 操作动态'], ['LocalDNS 概览'], generalOptions, customOptions]);
  assert.deepEqual(headings(), allHeadings);
  await filter('PVE 模块', [pveOptions]);
  button(sections()[0], 'PVE 实例速览').click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'selected module enters editor');
  assert.equal(dialog().querySelector('select option[value=pve-1]').parentElement.value, 'pve-1');
  button(dialog(), '保存模块').click();
  await until(() => !dialog() && document.querySelector('[data-kind=pve_guests]'), 'PVE widget saved');
  assert.equal(app.widgetLayout().mobile_widgets.at(-1).service_id, 'pve-1');
  assert.equal(app.widgetLayout().mobile_widgets.at(-1).kind, 'pve_guests');
});

const nasService = { ...testServices[0], id: 'nas-1', name: '机柜飞牛', adapter_type: 'fnos', auth_mode: 'password',
  url: 'http://nas.invalid:5666', description: '飞牛私有云 NAS' };
const nasHost = { hostname: 'nas.local', version: '1.2.1000', cpu_usage: .125, cpu_cores: 4, cpu_temp: 55,
  loadavg: [1.166015625, 0.5751953125, 0.5107421875], memory: { used: 2 ** 30, total: 4 * 2 ** 30 }, uptime_seconds: 4200 };
const nasDockerID = 'a'.repeat(64);
const nasDashboard = { host: nasHost, collected_at: '2026-12-09T10:00:00Z',
  pools: [{ id: 'vol1', name: '/vol1', used: 2 ** 30, total: 4 * 2 ** 30, status: 'active', raid: 'raid1' }],
  disks: [{ name: 'sda', model: 'Example HDD', temp: 37, smart: 'passed', size: 4 * 2 ** 30, power_hours: 168 }],
  containers: [{ id: nasDockerID, name: 'WebNAS', image: 'nginx:stable', state: 'running', status: 'Up 2 hours', locked: true },
    { id: 'b'.repeat(64), name: 'BackupNAS', image: 'backup:1', state: 'exited', status: 'Exited', locked: false }] };
const nasAudit = { id: 'nas-audit', time: '2026-12-09T10:00:00Z', service_id: nasService.id, service_name: nasService.name,
  action: 'lock', target: 'docker/' + nasDockerID, result: '已开启核心锁定' };
const setField = (window, input, value) => {
  const prototype = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};

test('fnOS type selection preserves custom URL and sends credentials only to the connection test', async t => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { document, window, calls } = fixture(t, '#/', { initialServices: [], extraFNOS: async ({ url }) => {
    assert.equal(url, '/api/fnos/test');
    await pending;
    return { data: nasHost };
  } });
  await until(() => document.querySelector('.nav-actions'), 'header ready');
  button(document, '添加服务').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => dialog()?.querySelector('.service-type-grid'), 'service form open');
  assert.ok(!dialog().querySelector('.danger-zone'), 'new service form has no delete entry');
  const input = name => [...dialog().querySelectorAll('label')].find(label => label.textContent.startsWith(name)).querySelector('input');
  setField(window, input('服务名称'), '客厅 NAS');
  setField(window, input('内网访问地址'), 'http://10.0.0.22:7777');
  button(dialog(), '飞牛 NAS').click();
  await until(() => dialog().querySelector('#fnos-url-hint'), 'fnOS selected');
  assert.equal(input('服务名称').value, '客厅 NAS');
  assert.equal(input('内网访问地址').value, 'http://10.0.0.22:7777');
  assert.equal(dialog().querySelector('[role=tablist]'), null);
  assert.equal(input('二次验证码').pattern, '[0-9]{6}');
  assert.equal(input('二次验证码').maxLength, 6);
  assert.match(dialog().textContent, /推荐 https:\/\/IP:5667/);
  input('跳过自签 TLS 证书校验').click();
  assert.equal(input('内网访问地址').getAttribute('aria-describedby'), 'adapter-tls-warning fnos-url-hint');
  await until(() => dialog().querySelector('#adapter-tls-warning')?.textContent.includes('RSA 登录加密不能防中间人'), 'fnOS MITM warning');
  setField(window, input('管理员账号'), 'admin');
  setField(window, input('登录密码'), 'test-pass');
  setField(window, input('二次验证码'), '123');
  button(dialog(), '测试连接').click();
  assert.ok(!calls.some(call => call.url === '/api/fnos/test'));
  setField(window, input('二次验证码'), '012345');
  button(dialog(), '测试连接').click();
  await until(() => dialog().querySelector('fieldset').disabled, 'test locks the form');
  assert.ok(button(dialog(), '关闭').disabled && button(dialog(), '取消').disabled);
  dialog().dispatchEvent(new window.Event('cancel', { cancelable: true }));
  release();
  await until(() => dialog().textContent.includes('测试连接成功 · nas.local · 1.2.1000'), 'connection test rendered');
  assert.deepEqual(auditURLs(calls), []);
  const payload = JSON.parse(calls.find(call => call.url === '/api/fnos/test').body);
  assert.deepEqual([payload.url, payload.username, payload.password, payload.otp, payload.insecure_skip_verify, payload.adapter_type],
    ['http://10.0.0.22:7777', 'admin', 'test-pass', '012345', true, 'fnos']);
  assert.ok(!calls.some(call => call.url === '/api/pve/test'));
});

test('fnOS Compose edits, saves and confirms deployment while preserving tab drafts', async t => {
  let source = 'services:\n  web:\n    image: nginx:alpine\n';
  const project = { name: 'demo', config_files: 'vol1/1000/demo/docker-compose.yml', status: 'created', task: '', containers: { running: 0, total: 1 } };
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService],
    extraFNOS: ({ url, payload, method }) => {
      if (url.endsWith('/dashboard')) return { data: nasDashboard };
      if (url.endsWith('/compose-task')) return { data: null };
      if (url.endsWith('/compose')) return { data: [project] };
      if (url.endsWith('/deploy')) { assert.equal(payload.confirmed, true); assert.equal(payload.revision, 'saved'); return { data: { status: 'accepted' }, status: 202 }; }
      if (url.endsWith('/power')) { assert.equal(payload.action, 'start'); assert.equal(payload.confirmed, true); return { data: { status: 'accepted' }, status: 202 }; }
      if (url.endsWith('/compose/demo') && method === 'PUT') { source = payload.content; return { data: { revision: 'saved' } }; }
      if (url.endsWith('/compose/demo')) return { data: { content: source, revision: 'old' } };
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  const panel = document.querySelector('.fnos-panel');
  button(panel, 'Docker Compose').click();
  await until(() => document.querySelector('.fnos-compose select')?.options.length === 2, 'project list ready');
  const select = document.querySelector('.fnos-compose select');
  select.value = 'demo'; select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.compose-editor')?.value === source, 'source read');
  const edit = document.querySelector('.compose-editor');
  const updated = source + '# edited\n';
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(edit, updated);
  edit.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => button(panel, '部署项目').disabled, 'dirty deploy disabled');
  button(panel, '重新读取').click();
  await until(() => document.querySelector('dialog[open]'), 'discard confirmation');
  assert.equal(button(document.querySelector('dialog'), '确认').className, 'btn danger');
  button(document.querySelector('dialog'), '取消').click();
  await until(() => !document.querySelector('dialog'), 'keep draft');
  button(panel, 'Docker 容器').click(); button(panel, 'Docker Compose').click();
  assert.equal(document.querySelector('.compose-editor').value, updated);
  button(panel, '保存 Compose').click();
  await until(() => panel.querySelector('.toast.success')?.textContent.includes('Compose 已保存'), 'saved');
  button(panel, '部署项目').click();
  await until(() => document.querySelector('dialog'), 'deploy confirmation');
  assert.equal(button(document.querySelector('dialog'), '确认').className, 'btn primary');
  assert.equal(calls.filter(call => call.url.endsWith('/deploy')).length, 0);
  button(document.querySelector('dialog'), '确认').click();
  await until(() => calls.some(call => call.url.endsWith('/deploy')), 'deployment submitted');
  const saveCall = calls.find(call => call.url.endsWith('/compose/demo') && call.method === 'PUT');
  assert.equal(JSON.parse(saveCall.body).revision, 'old');
  assert.deepEqual(auditURLs(calls), []);
});

test('fnOS polls compose-task only for the visible active tab and resumes immediately', async t => {
  let hidden = false;
  const { document, window, intervals, calls } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService], extraFNOS: ({ url }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/compose') || url.endsWith('/images')) return { data: [] };
    assert.fail(url);
  } });
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  const reads = () => calls.filter(call => call.url.endsWith('/compose-task')).length;
  const timers = () => [...intervals.values()].filter(timer => timer.ms === 2_000);
  await until(() => document.querySelector('.fnos-panel'), 'NAS ready');
  const tabs = document.querySelector('[aria-label="NAS 视图"]');
  button(tabs, 'Docker Compose').click();
  await until(() => reads() === 1, 'initial compose task poll');
  button(tabs, 'Docker 容器').click();
  await until(() => timers().length === 0, 'inactive compose timer removed');
  button(tabs, 'Docker 镜像').click();
  await until(() => reads() === 2, 'images initial poll');
  assert.equal(timers().length, 1);
  await timers()[0].callback();
  assert.equal(reads(), 3);
  button(tabs, 'Docker Compose').click();
  await until(() => reads() === 4, 'compose resumes without waiting for timer');
  assert.equal(timers().length, 1);
  hidden = true;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await timers()[0].callback();
  assert.equal(reads(), 4);
  hidden = false;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await until(() => reads() === 5, 'document visible again');
  assert.equal(calls.filter(call => call.url.endsWith('/compose')).length, 1);
});

test('dirty Compose guards SPA navigation, including while its tab is hidden', async t => {
  const { document, window } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService], extraFNOS: ({ url }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/compose')) return { data: [] };
    assert.fail(url);
  } });
  const prompts = [];
  window.confirm = text => { prompts.push(text); return prompts.length === 2; };
  await until(() => document.querySelector('.fnos-panel'), 'NAS ready');
  const panel = document.querySelector('.fnos-panel');
  const nav = document.querySelector('.nav-tabs');
  button(panel, 'Docker Compose').click();
  await until(() => document.querySelector('.compose-editor:enabled'), 'editor ready');
  const editor = document.querySelector('.compose-editor');
  setField(window, editor, 'services: {}');
  await until(() => panel.textContent.includes('有未保存的修改'), 'dirty draft');
  button(nav, '飞牛 NAS').click();
  button(panel, 'Docker 容器').click();
  await until(() => editor.closest('[hidden]'), 'draft tab hidden');
  assert.equal(prompts.length, 0);
  button(nav, '总览').click();
  assert.deepEqual(prompts, ['Compose YAML 有未保存的修改，确定离开并丢弃修改？']);
  assert.equal(window.location.hash, '#/fnos/nas-1');
  button(panel, 'Docker Compose').click();
  await until(() => !editor.closest('[hidden]'), 'draft still available');
  assert.equal(editor.value, 'services: {}');
  button(nav, '总览').click();
  await until(() => window.location.hash === '#/' && !document.querySelector('.fnos-panel'), 'confirmed leave');
  button(nav, '飞牛 NAS').click();
  await until(() => document.querySelector('.fnos-panel'), 'dirty guard removed on unmount');
  assert.equal(prompts.length, 2);
});

test('fnOS Compose controls the entire project with confirmation and async task logs', async t => {
  const project = { name: 'demo', config_files: 'vol1/1000/demo/docker-compose.yml', status: 'running', task: '', containers: { running: 1, total: 2 } };
  const { document, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService],
    extraFNOS: ({ url, payload }) => {
      if (url.endsWith('/dashboard')) return { data: nasDashboard };
      if (url.endsWith('/compose-task')) return { data: null };
      if (url.endsWith('/compose')) return { data: [project] };
      if (url.endsWith('/power')) { assert.deepEqual(payload, { action: 'start', confirmed: true }); return { data: { status: 'accepted' }, status: 202 }; }
      if (url.endsWith('/compose/demo')) return { data: { content: 'services:\n  web:\n    image: nginx:alpine\n', revision: 'rev' } };
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('.fnos-panel'), 'Docker Compose').click();
  await until(() => document.querySelector('.fnos-compose select')?.options.length === 2, 'project list ready');
  const select = document.querySelector('.fnos-compose select');
  select.value = 'demo'; select.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
  await until(() => [...document.querySelectorAll('.fnos-compose button')].find(item => item.textContent.trim() === '启动项目' && !item.disabled), 'project controls ready');
  const panel = document.querySelector('.fnos-compose');
  for (const [action, tone] of [['停止项目', 'danger'], ['重启项目', 'primary']]) {
    button(panel, action).click();
    await until(() => document.querySelector('dialog[open]'), action);
    assert.equal(button(document.querySelector('dialog'), '确认').className, 'btn ' + tone);
    button(document.querySelector('dialog'), '取消').click();
    await until(() => !document.querySelector('dialog'), 'cancel ' + action);
  }
  button(panel, '启动项目').click();
  await until(() => document.querySelector('dialog')?.textContent.includes('启动项目 demo'), 'project start confirmation');
  assert.equal(button(document.querySelector('dialog'), '确认').className, 'btn primary');
  assert.equal(calls.filter(call => call.url.endsWith('/power')).length, 0);
  button(document.querySelector('dialog'), '确认').click();
  await until(() => calls.some(call => call.url.endsWith('/power')), 'project start submitted');
});

test('fnOS Compose pulls unique project images from the saved revision', async t => {
  const source = 'services:\n  web:\n    image: nginx:alpine\n  api:\n    image: localhost:5000/acme/api:v2\n';
  const project = { name: 'demo', config_files: 'vol1/1000/demo/docker-compose.yml', status: 'created', task: '', containers: { running: 0, total: 2 } };
  const { document, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService],
    extraFNOS: ({ url, payload }) => {
      if (url.endsWith('/dashboard')) return { data: nasDashboard };
      if (url.endsWith('/compose-task')) return { data: null };
      if (url.endsWith('/compose')) return { data: [project] };
      if (url.endsWith('/pull')) { assert.deepEqual(payload, { confirmed: true, revision: 'current-revision', token: 'plan', stop_confirmed: false }); return { data: { status: 'accepted' }, status: 202 }; }
      if (url.includes('/pull-preflight?')) return { data: { token: 'plan', blocked: false, requires_stop: false, images: [{ reference: 'nginx:alpine', action: 'imagePull', containers: [] }] } };
      if (url.endsWith('/compose/demo')) return { data: { content: source, revision: 'current-revision' } };
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('.fnos-panel'), 'Docker Compose').click();
  await until(() => document.querySelector('.fnos-compose select')?.options.length === 2, 'project list ready');
  const select = document.querySelector('.fnos-compose select');
  select.value = 'demo'; select.dispatchEvent(new document.defaultView.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.compose-editor')?.value === source, 'source read');
  button(document.querySelector('.fnos-compose'), '更新镜像').click();
  await until(() => document.querySelector('dialog')?.textContent.includes('更新镜像 · 影响预检'), 'pull confirmation');
  assert.equal(calls.filter(call => call.url.endsWith('/pull')).length, 0);
  await until(() => !button(document.querySelector('dialog'), '确认更新').disabled, 'preflight complete');
  button(document.querySelector('dialog'), '确认更新').click();
  await until(() => calls.some(call => call.url.endsWith('/pull')), 'pull request submitted');
  await until(() => document.querySelector('.compose-task')?.textContent.includes('正在更新镜像'), 'pull operation shown');
});

test('fnOS deep link renders NAS details and guards Docker actions in the mobile panel', async t => {
  const data = structuredClone(nasDashboard);
  data.containers[1].locked = true;
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService],
    extraFNOS: ({ url, payload }) => {
      if (url.endsWith('/dashboard')) return { data };
      if (url.endsWith('/lock')) { data.containers[0].locked = payload.locked; return { data: payload }; }
      if (url.endsWith('/power')) return { data: { status: 'accepted' }, status: 202 };
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'dashboard connected');
  const panel = document.querySelector('.fnos-panel');
  assert.ok(![...panel.querySelectorAll('.topbar button')].some(node => node.textContent === '删除'), 'no delete button in fnOS header');
  const subtitles = panel.querySelectorAll('.topbar .page-sub');
  assert.equal(subtitles.length, 1);
  assert.match(subtitles[0].textContent, /nas.invalid:5666 · 1.2.1000 · nas.local/);
  assert.match(subtitles[0].querySelector('.freshness').textContent, /更新于/);
  assert.deepEqual([...panel.querySelectorAll('.stats .stat-v')].map(n => n.textContent), ['12.5%', '25.0%', '1 个', '1 / 2']);
  assert.match(panel.querySelector('.stats').textContent, /4 核 · 55 °C/);
  assert.ok([...panel.querySelectorAll('.stats .stat-sub')].some(n => n.textContent === '负载 1.17 / 0.58 / 0.51'));
  assert.doesNotMatch(panel.textContent, /1\.166015625|0\.5751953125|0\.5107421875/);
  assert.match(panel.querySelector('table[aria-label="物理磁盘 SMART"]').textContent, /sda.*37 °C.*通过.*168 小时/);
  assert.match(panel.querySelector('.vm-cards').textContent, /Example HDD/);
  assert.equal(panel.querySelector('.audit-card, .audit-head'), null);
  button(panel, '刷新').click();
  await until(() => calls.filter(call => call.url.endsWith('/dashboard')).length === 2, 'NAS dashboard refreshed');
  button(panel, '配置').click();
  await until(() => document.querySelector('dialog input[type=password]'), 'configuration open');
  assert.equal(document.querySelector('dialog input[autocomplete="new-password"]').placeholder, '已保存，留空沿用');
  [...document.querySelectorAll('dialog label')].find(label => label.textContent.startsWith('跳过自签 TLS 证书校验'))
    .querySelector('input').click();
  await until(() => document.querySelector('dialog')?.textContent.includes('已保存凭证不会沿用'), 're-entry note');
  assert.notEqual(document.querySelector('dialog input[autocomplete="new-password"]').placeholder, '已保存，留空沿用');
  button(document.querySelector('dialog'), '关闭').click();
  button(panel, 'Docker 容器').click();
  await until(() => panel.querySelector('table[aria-label="Docker 容器"]'), 'Docker table renders');
  const row = () => panel.querySelector('.fnos-docker tbody tr');
  assert.ok(button(row(), '重启（锁定）').disabled);
  button(row(), 'WebNAS 更多操作').click();
  await until(() => [...row().querySelectorAll('button')].some(b => b.textContent === '停止（锁定）'), 'stop moved into overflow menu');
  assert.ok(button(row(), '停止（锁定）').disabled);
  await until(() => panel.querySelector('.vm-card')?.textContent.includes('WebNAS'), 'container cards rendered');
  button(row(), '解除核心锁定').click();
  await until(() => document.querySelector('dialog h2')?.textContent === '确认解锁', 'unlock confirmation');
  assert.match(document.querySelector('dialog').textContent, /解锁后可启动、停止或重启该容器/);
  assert.equal(calls.some(call => call.url.endsWith('/lock')), false);
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => [...row().querySelectorAll('button')].some(item => item.textContent === '重启' && !item.disabled), 'restart enabled after unlock');
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith('/lock')).body),
    { locked: false, confirmed: true });
  button(row(), '重启').click();
  await until(() => document.querySelector('dialog h2')?.textContent === '确认重启', 'restart confirmation');
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => panel.textContent.includes('飞牛已受理重启'), 'restart acknowledged');
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith('/power')).body), { action: 'restart', confirmed: true });
  button(panel, '已停止 (1)').click();
  await until(() => row().textContent.includes('BackupNAS'), 'filter shows stopped container');
  assert.equal(button(row(), '启动（锁定）').disabled, true);
  setField(window, panel.querySelector('input[type=search]'), 'missing');
  await until(() => panel.textContent.includes('没有匹配的容器'), 'search filters Docker');
  assert.equal(document.querySelector('.mobile-dock [aria-current=page]').textContent, '飞牛 NAS');
  assert.deepEqual(auditURLs(calls), []);
});

test('homepage runtime widgets list running items and refresh to empty states', async t => {
  const containers = [
    { id: 'z', name: 'Zulu', state: 'running', locked: false },
    { id: 'a', name: 'Alpha', state: 'running', locked: false },
    { ...nasDashboard.containers[0], project: 'homelab' },
    { ...nasDashboard.containers[1] },
  ];
  const app = fixture(t, '#/', {
    viewportWidth: 390, mirrorDesktopToMobile: true, initialServices: [testServices[0], nasService], initialPins: [],
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'guests', kind: 'pve_guests', title: 'PVE 实例速览', span: '1', service_id: testServices[0].id },
      { id: 'docker', kind: 'fnos_docker', title: '飞牛 Docker 速览', span: '1', service_id: nasService.id },
    ] },
    extraFNOS: () => ({ data: { ...nasDashboard, containers } }),
  });
  app.guests.unshift({ ...app.guests[1], vmid: 103, name: 'Running LXC', status: 'running', locked: true,
    cpu: .125, mem: 256 * 2 ** 20, maxmem: 0 });
  const card = kind => app.document.querySelector('[data-kind=' + kind + ']');
  const rows = kind => [...(card(kind)?.querySelectorAll('li') ?? [])];
  await until(() => rows('pve_guests').length === 2 && rows('fnos_docker').length === 3, 'running lists loaded');

  const [vm, lxc] = rows('pve_guests');
  assert.deepEqual([...vm.querySelector('.widget-running-detail').children].map(n => n.textContent), ['VM 100', 'Router']);
  assert.deepEqual([...lxc.querySelector('.widget-running-detail').children].map(n => n.textContent), ['LXC 103', 'Running LXC', '锁定']);
  assert.equal(vm.querySelector('.widget-running-metric').textContent, '0% · 0 B');
  assert.equal(lxc.querySelector('.widget-running-metric').textContent, '13% · 256 MiB');
  assert.doesNotMatch(card('pve_guests').textContent, /Media/);
  const dockerRows = rows('fnos_docker');
  assert.deepEqual(dockerRows.map(row => row.querySelector('strong').textContent), ['WebNAS', 'Alpha', 'Zulu']);
  assert.match(dockerRows[0].textContent, /核心锁定.*homelab.*Up 2 hours/);
  assert.match(dockerRows[1].textContent, /运行中/);
  assert.doesNotMatch(card('fnos_docker').textContent, /BackupNAS/);
  assert.ok([vm, lxc, ...dockerRows].every(row => row.querySelector('.dot')));
  for (const [kind, count, action] of [
    ['pve_guests', 2, '进入控制台 →'],
    ['fnos_docker', 3, 'NAS 控制 →'],
  ]) {
    const widget = card(kind);
    assert.equal(widget.querySelector('.service-kpi'), null);
    assert.doesNotMatch(widget.textContent, /\d+\s*\/\s*\d+\s*(实例|容器)运行/);
    assert.equal(widget.querySelector('.widget-footer .widget-status').textContent, '当前运行 ' + count + ' 项');
    assert.ok(button(widget.querySelector('.widget-footer'), action));
  }

  for (const guest of app.guests) guest.status = 'stopped';
  for (const container of containers) container.state = 'exited';
  for (const timer of app.intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => card('pve_guests').textContent.includes('当前暂无运行中实例') &&
    card('fnos_docker').textContent.includes('当前暂无运行中容器'), 'both lists refresh to empty states');
  assert.equal(rows('pve_guests').length + rows('fnos_docker').length, 0);
  assert.equal(app.document.querySelectorAll('.widget-footer .widget-status').length, 0);
});

test('Bento picker binds only fnOS services and renders all four NAS cards', async t => {
  const second = { ...nasService, id: 'nas-2', name: '备份飞牛' };
  const kinds = ['fnos_host', 'fnos_storage', 'fnos_docker', 'fnos_audit'];
  const names = ['飞牛主机资源', '飞牛存储概况', '飞牛 Docker 速览', '飞牛操作动态'];
  const { document, window, calls, widgetLayout } = fixture(t, '#/', { viewportWidth: 390, mirrorDesktopToMobile: true,
    initialStorage: { 'landeck-theme': 'dark' }, initialServices: [...testServices, nasService, second],
    initialPins: [nasService.id], auditEntries: [nasAudit],
    initialWidgets: { trigger: 'always', widgets: [], customized: true }, extraFNOS: () => ({ data: nasDashboard }) });
  await until(() => document.querySelector('.device-strip-metrics')?.textContent.includes('容器1 / 2'), 'NAS container count renders');
  button(document, '调整布局').click();
  await until(() => document.querySelector('.widget-add:not(:disabled)'), 'widgets can be edited');
  const dialog = () => document.querySelector('dialog[open]');
  for (const [i, name] of names.entries()) {
    button(document, '＋ 添加模块').click();
    await until(() => dialog()?.querySelector('.widget-category-filters'), 'module picker');
    button(dialog(), '飞牛 NAS 模块').click();
    await until(() => dialog().querySelectorAll('.widget-group-card').length === 1 &&
      dialog().querySelector('.widget-group-card h3').textContent === '飞牛 NAS 模块', 'fnOS category only');
    const selector = dialog().querySelector('.widget-binding select');
    assert.deepEqual([...selector.options].map(o => o.value), [nasService.id, second.id]);
    if (i === 1) {
      selector.value = second.id;
      selector.dispatchEvent(new window.Event('change', { bubbles: true }));
    }
    button(dialog(), name).click();
    await until(() => dialog()?.querySelector('.widget-editor'), 'fnOS widget editor');
    assert.deepEqual([...dialog().querySelectorAll('select')].map(s => s.value), [i === 1 ? second.id : nasService.id]);
    button(dialog(), '保存模块').click();
    await until(() => !dialog() && document.querySelector('[data-kind=' + kinds[i] + ']'), 'widget saved');
  }
  const card = kind => document.querySelector('[data-kind=' + kind + ']');
  await until(() => card('fnos_host').textContent.includes('55 °C') && card('fnos_audit').textContent.includes('已开启核心锁定'),
    'host and scoped audit populated');
  assert.ok([...card('fnos_host').querySelectorAll('.widget-metric strong')].some(n => n.textContent === '1.17 / 0.58 / 0.51'));
  assert.doesNotMatch(card('fnos_host').textContent, /1\.166015625|0\.5751953125|0\.5107421875/);
  assert.match(card('fnos_storage').textContent, /备份飞牛.*1 个存储池.*4 GiB/);
  assert.deepEqual([...card('fnos_docker').querySelectorAll('.widget-subline span')].map(n => n.textContent),
    [nasService.name, '1 个核心锁定']);
  assert.ok(calls.some(call => call.url === '/api/audit?service_id=nas-1'));
  assert.equal(widgetLayout().mobile_widgets.find(widget => widget.kind === 'fnos_storage').service_id, second.id);
  button(document, '完成布局').click();
  await until(() => document.querySelector('.device-open'), 'device card is actionable after layout');
  button(document.querySelector('.service-card'), 'NAS 控制').click();
  await until(() => window.location.hash === '#/fnos/nas-1' && document.querySelector('.fnos-panel'), 'overview opens NAS control');
});


test('service modules save title, span and rebinding and delete via the edit form danger zone', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: 'Wiki', adapter_type: 'none', url: 'http://wiki.invalid',
    external_url: 'https://wiki.example', probe_type: 'http', has_credential: false };
  const { document, window, calls, widgetLayout } = fixture(t, '#/', {
    initialServices: [...testServices, wiki], initialPins: ['pve-2', 'pve-1'],
  });
  const dialog = () => document.querySelector('dialog[open]');
  const card = () => document.getElementById('service-card-wiki');
  await until(() => document.querySelectorAll('.service-card').length === 2, 'initial homepage cards loaded');
  button(document, '调整布局').click();
  await until(() => document.querySelector('.widget-tools'), 'module controls available');
  button(document, '切换宽度：第一台，当前1列').click();
  await until(() => document.getElementById('service-card-pve-1').dataset.span === 'full', 'service width toggle saved');
  button(document, '编辑：第一台').click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'service module editor opened');
  const binding = dialog().querySelector('select:has(option[value=wiki])');
  assert.equal(binding.value, 'pve-1');
  assert.ok(binding.querySelector('option[value=pve-2]').disabled);
  setField(window, dialog().querySelector('input[required]'), '文档入口');
  binding.value = 'wiki';
  binding.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => binding.value === 'wiki', 'binding changed');
  button(dialog(), '保存模块').click();
  await until(() => card()?.querySelector('h3').textContent === '文档入口' && !dialog(), 'new binding and title saved');
  assert.deepEqual(widgetLayout().widgets.at(-1), {
    id: 'home-pve-1', kind: 'service_card', title: '文档入口', span: 'full', service_id: 'wiki',
  });
  button(document, '完成布局').click();
  await until(() => card()?.querySelector('.card-edit'), 'service config actions are visible');
  assert.equal(card().dataset.span, 'full');
  assert.deepEqual([...card().querySelectorAll('a')].map(anchor => anchor.href), ['http://wiki.invalid/', 'https://wiki.example/']);
  assert.ok(![...card().querySelectorAll('button')].some(node => node.textContent === '删除'), 'no delete button on service card');
  button(card(), '编辑').click();
  await until(() => dialog()?.querySelector('.danger-zone'), 'edit form shows unified delete entry');
  const nameField = [...dialog().querySelectorAll('label')].find(label => label.textContent.startsWith('服务名称')).querySelector('input');
  setField(window, nameField, 'Wiki 未保存改名');
  const confirmDialog = () => document.querySelector('dialog.small-modal[open]');
  button(dialog(), '删除服务').click();
  await until(() => confirmDialog()?.querySelector('h2')?.textContent === '删除服务' && confirmDialog().textContent.includes('不可撤销'), 'delete confirmation shown');
  button(confirmDialog(), '取消').click();
  await until(() => !confirmDialog() && dialog()?.querySelector('.danger-zone'), 'cancelling delete returns to the edit form');
  assert.equal([...dialog().querySelectorAll('label')].find(label => label.textContent.startsWith('服务名称')).querySelector('input').value,
    'Wiki 未保存改名', 'unsaved form edits survive cancelling delete');
  button(dialog(), '删除服务').click();
  await until(() => confirmDialog(), 'delete confirmation shown again');
  button(confirmDialog(), '确认删除').click();
  await until(() => !card() && !document.querySelector('[data-service-id="wiki"]') && !dialog(), 'service and its module removed together');
  assert.ok(calls.some(call => call.url === '/api/services/wiki' && call.method === 'DELETE'));
  assert.deepEqual(widgetLayout().widgets.map(widget => widget.service_id), ['pve-2']);
});

test('header selects adapter pages on desktop and mobile while device cards link to the same routes', async t => {
  const initialServices = [testServices[0], nasService, routerService];
  for (const viewportWidth of [1024, 390]) {
    const { document, window } = fixture(t, '#/', {
      viewportWidth, initialServices, mirrorDesktopToMobile: true, extraFNOS: () => ({ data: nasDashboard }), extraROS: () => ({ data: rosDashboard }),
    });
    const mobile = viewportWidth < 768;
    if (!mobile) {
      await until(() => document.querySelectorAll('.desktop-device-metrics [role=meter]').length === 9, 'desktop metrics loaded');
      assert.equal(document.querySelectorAll('.core-card .device-head + .desktop-device-metrics + .device-foot').length, 3);
      assert.equal(document.querySelector('.device-strip-head, .service-kpi'), null);
    }
    const names = { pve: 'PVE', fnos: '飞牛 NAS', ros: 'RouterOS' };
    const nav = () => document.querySelector(mobile ? '.mobile-dock' : '.app-header .nav-tabs');
    for (const service of initialServices) {
      const type = service.adapter_type;
      await until(() => document.getElementById('service-card-' + service.id), 'adapter card on overview');
      assert.ok(document.querySelector(`.core-card[data-adapter=${type}] .device-open`));
      const label = names[type];
      assert.deepEqual([...nav().querySelectorAll('button')].map(btn => btn.textContent), ['总览', ...Object.values(names)]);
      button(nav(), label).click();
      const page = type === 'pve' ? 'tbody tr' : '.' + type + '-panel';
      await until(() => window.location.hash === '#/' + type + '/' + service.id && document.querySelector(page) &&
        !document.querySelector('.nav-popover'), 'full adapter page opens');
      await until(() => document.querySelector('.page-h .badge')?.textContent === '已连接', 'connected to ' + label);
      const heading = document.querySelector('.page-h');
      assert.ok(heading.textContent.startsWith(service.name));
      assert.equal(heading.querySelector('.auth-chip').textContent, type === 'fnos' ? 'fnOS' : label);
      assert.ok(heading.querySelector('.badge[role=status] .dot'));
      const links = nav();
      assert.equal(button(links, label).getAttribute('aria-current'), 'page');
      button(links, '总览').click();
      await until(() => window.location.hash === '#/' && !document.querySelector('.nav-popover'), 'overview opens');
    }
    await until(() => document.querySelector('.core-card[data-adapter=ros]'), 'router card returned');
    button(document, 'RouterOS 控制').click();
    await until(() => document.querySelector('.ros-panel'), 'router card opens the console');
    button(document.querySelector('.nav-actions'), '添加服务').click();
    await until(() => document.querySelector('.service-modal[open] .service-fields'), 'header add works from control page');
  }
});

for (const viewportWidth of [1440, 1024, 768, 767]) test(`device strips at ${viewportWidth}px share each poll with widgets and aggregate online PVE nodes only`, async t => {
  const probe = { status: 'online', latency_ms: 12, checked_at: '2026-12-09T10:00:00Z' };
  const { document, calls, intervals } = fixture(t, '#/', {
    viewportWidth, mirrorDesktopToMobile: true,
    initialServices: [{ ...testServices[0], probe, probe_history: [probe] }, nasService, routerService],
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'node', kind: 'pve_node', title: '节点', span: '1', service_id: 'pve-1' },
      { id: 'nas', kind: 'fnos_storage', title: '存储池', span: '1', service_id: nasService.id },
      { id: 'ros', kind: 'ros_host', title: '路由资源', span: '1', service_id: routerService.id },
    ] },
    pveNodes: [{ node: 'pve', status: 'online' }, { node: 'second', status: 'online' }, { node: 'third', status: 'offline' }],
    extraPVE: () => ({ data: { host: { cpu: .6, memory: { used: 10, total: 30 } }, guests: [{ vmid: 102, status: 'running' }] } }),
    extraFNOS: () => ({ data: { ...nasDashboard, pools: [...nasDashboard.pools, { id: 'vol2', used: 2 ** 31, total: 2 ** 32 }] } }),
    extraROS: () => ({ data: rosDashboard }),
  });
  await until(() => document.querySelectorAll('.device-strip-metrics [role=meter]').length === 9, 'all three strips loaded');
  const cards = [...document.querySelectorAll('.core-card')];
  const mobile = viewportWidth < 768;
  assert.deepEqual(cards.map(card => card.querySelector(mobile ? '.device-strip-head h3' : '.device-head h3').textContent),
    [testServices[0].name, nasService.name, routerService.name]);
  assert.equal(cards[0].querySelector('.probe-state').textContent, '在线 · 12 ms');
  assert.equal(document.querySelector('.core-card .service-kpi'), null);
  assert.equal(document.querySelectorAll('.desktop-device-metrics').length, mobile ? 0 : 3);
  assert.equal(document.querySelectorAll('.core-card .device-foot').length, mobile ? 0 : 3);
  assert.equal(cards[0].querySelectorAll('.device-open .probe-history').length, mobile ? 0 : 1);
  for (const card of cards) {
    assert.ok(card.querySelector('.device-open'));
    assert.ok(card.querySelector('.card-edit'));
  }
  for (const [i, expected] of [
    [['CPU', '30%', '30'], ['内存', '25%', '25'], ['实例', '2 / 3', '67']],
    [['CPU', '13%', '13'], ['存储', '3 / 8 GiB', '38'], ['容器', '1 / 2', '50']],
    [['CPU', '14%', '14'], ['内存', '50%', '50'], ['接口', '1 / 1', '100']],
  ].entries()) {
    const metrics = cards[i].querySelectorAll('.device-strip-metrics > .host-metric');
    assert.deepEqual([...metrics].map(metric => [metric.querySelector('span').textContent, metric.querySelector('strong').textContent,
      metric.querySelector('[role=meter]').getAttribute('aria-valuenow')]), expected);
  }
  const poll = ['/api/services', '/api/system', '/api/services/pve-1/pve/nodes', '/api/services/pve-1/pve/nodes/pve',
    '/api/services/pve-1/pve/nodes/second', '/api/services/nas-1/fnos/dashboard', '/api/services/edge/ros/dashboard'];
  assert.deepEqual(calls.map(call => call.url).sort(), ['/api/overview/widgets', ...poll].sort());
  const before = calls.length;
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => document.querySelector('.host-strip').textContent.includes('20%'), 'next overview poll');
  assert.deepEqual(calls.slice(before).map(call => call.url).sort(), poll.sort());
  assert.ok(![...intervals.values()].some(timer => timer.ms === 2_000), 'no traffic polling for device strips');
});

for (const viewportWidth of [1440, 768, 390]) test(`device strips at ${viewportWidth}px omit meters while loading, without credentials or after a failed refresh`, async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { document, calls, intervals, failNextDashboard } = fixture(t, '#/', {
    viewportWidth, mirrorDesktopToMobile: true,
    initialServices: [testServices[0], nasService, { ...routerService, has_credential: false,
      probe: { status: 'offline', latency_ms: 0, checked_at: '2026-12-09T10:00:00Z' } }],
    extraFNOS: () => promise,
  });
  const metrics = type => document.querySelector(`[data-adapter=${type}] .device-strip-metrics`);
  await until(() => metrics('pve')?.querySelector('[role=meter]'), 'initial PVE snapshot');
  assert.equal(metrics('fnos').querySelector('p[role=status]')?.textContent, '正在读取设备…');
  assert.equal(metrics('ros').querySelector('p[role=status]')?.textContent, '尚未配置凭证');
  assert.equal(document.querySelector('[data-adapter=ros] .probe-state.offline').textContent, '离线');
  assert.equal(document.querySelectorAll('.core-card [role=meter]').length, 3);
  resolve({ data: { ...nasDashboard, warnings: { storage: '无法读取存储池' } } });
  await until(() => metrics('fnos').textContent.includes('存储—'), 'unavailable pool usage');
  assert.equal(metrics('fnos').querySelectorAll('[role=meter]').length, 2);
  failNextDashboard();
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => metrics('pve').textContent === '设备状态不可用', 'stale PVE metrics replaced');
  assert.equal(metrics('pve').querySelector('p[role=status]')?.textContent, '设备状态不可用');
  assert.equal(metrics('pve').querySelector('[role=meter]'), null);
  if (viewportWidth < 768) assert.equal(document.querySelector('[data-adapter=pve] .probe-state.warn').textContent, '异常');
  assert.ok(!calls.some(call => call.url.includes('/ros/')));
});

test('mobile device strips separate service editing, layout controls and opening the selected console', async t => {
  const { document, window, widgetLayout } = fixture(t, '#/', { viewportWidth: 390, mirrorDesktopToMobile: true });
  const grid = () => document.querySelector('.service-grid');
  await until(() => grid()?.querySelector('.device-strip-head'), 'device strip ready');
  button(grid().firstElementChild, '编辑').click();
  await until(() => document.querySelector('.service-modal input[required]')?.value === '第一台', 'first service editor');
  assert.equal(window.location.hash, '#/');
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('dialog[open]'), 'service editor closed');
  button(document, '调整布局').click();
  await until(() => grid().querySelector('.widget-tools'), 'layout tools replace navigation');
  assert.equal(grid().querySelector('.device-open, .card-edit'), null);
  assert.ok(button(grid(), '编辑：第一台'));
  button(grid(), '移动 第一台').click();
  await until(() => button(grid(), '移动 第一台').getAttribute('aria-pressed') === 'true', 'selected strip');
  button(grid(), '移动 第二台').click();
  await until(() => grid().firstElementChild.id === 'service-card-pve-2', 'reordered strips');
  button(grid(), '移出首页：第一台').click();
  await until(() => grid().children.length === 1, 'first service removed from mobile only');
  assert.deepEqual(widgetLayout().mobile_widgets.map(widget => widget.service_id), ['pve-2']);
  assert.equal(widgetLayout().widgets.length, 2);
  button(document, '完成布局').click();
  await until(() => grid().querySelector('.device-open'), 'navigation restored');
  button(grid(), 'PVE 控制').click();
  await until(() => window.location.hash === '#/pve/pve-2' && document.querySelector('.node-controls'), 'PVE console opens');
});

test('device Web UI uses safe primary links and only strips the RouterOS API suffix from local paths', async t => {
  for (const [service, href] of [
    [{ ...nasService, url: 'tcp://nas.invalid', external_url: 'https://nas-ui.invalid' }, 'https://nas-ui.invalid/'],
    [{ ...routerService, url: 'https://router.invalid/rest/' }, 'https://router.invalid/'],
    [{ ...routerService, url: 'https://router.invalid/proxy/rest?next=/rest' }, 'https://router.invalid/proxy?next=/rest'],
    [{ ...routerService, url: 'tcp://edge.invalid', external_url: 'https://remote.invalid/rest' }, 'https://remote.invalid/rest'],
    ...[testServices[0], nasService, routerService].map(item => [
      { ...item, url: 'javascript:void(0)', external_url: 'https://user@host.invalid' }, undefined,
    ]),
  ]) {
    const { document, window } = fixture(t, '#/' + service.adapter_type, {
      initialServices: [service], extraROS: () => ({ data: rosDashboard }), extraFNOS: () => ({ data: nasDashboard }),
    });
    await until(() => document.querySelector('h1 .badge')?.textContent === '已连接', 'device ready');
    const link = document.querySelector('.topbar .actions a');
    assert.equal(link?.getAttribute('href'), href);
    if (link) assert.ok(link.relList.contains('noreferrer'));
    if (service.adapter_type !== 'pve') assert.equal(window.location.hash, '#/' + service.adapter_type + '/' + service.id);
  }
});

test('PVE API connection completes with an empty node list and an unconfigured PVE retains its guide', async t => {
  const { document } = fixture(t, '#/pve', { pveNodes: [] });
  await until(() => document.querySelector('.page-h .badge')?.textContent === '已连接', 'node API responded');
  assert.match(document.querySelector('.node-controls').textContent, /暂无节点/);
  assert.equal(document.querySelector('.node-controls.single-node'), null);
  const empty = fixture(t, '#/pve', { initialServices: [] });
  await until(() => empty.document.querySelector('.empty h2'), 'PVE setup');
  assert.equal(empty.document.querySelector('.page-h').textContent, 'PVE 虚拟化控制');
  assert.ok(button(empty.document, '添加 PVE 服务'));
});

test('connection failures keep the error banner alongside the header badge', async t => {
  let finish;
  const result = new Promise(resolve => { finish = resolve; });
  const { document } = fixture(t, '#/ros/edge', { initialServices: [routerService], extraROS: () => result });
  await until(() => document.querySelector('.page-h .badge .spinner'), 'connecting');
  assert.equal(document.querySelector('.page-h .badge').textContent, '正在连接…');
  finish({ status: 502, data: { error: '设备离线' } });
  await until(() => document.querySelector('.page-h .badge.offline')?.textContent === '连接失败', 'connection error');
  assert.ok(document.querySelector('.ros-panel .status-note.error[role=alert]'));
});

for (const probe_type of ['http', 'none']) {
  test(`overview refresh updates host, device cards and audit immediately with probe type ${probe_type}`, async t => {
    const auditEntries = [];
    const nas = structuredClone(nasDashboard);
    const router = structuredClone(rosDashboard);
    const { document, calls, guests } = fixture(t, '#/', {
      initialServices: [testServices[0], nasService, routerService].map(service => ({ ...service, probe_type })),
      initialWidgets: { trigger: 'always', customized: true, widgets: [
        { id: 'audit', kind: 'recent_audit', title: '最近日志', span: '1' },
      ] },
      auditEntries, extraFNOS: () => ({ data: nas }), extraROS: () => ({ data: router }),
    });
    const metrics = type => document.querySelector(`[data-adapter=${type}] .device-strip-metrics`)?.textContent;
    await until(() => metrics('pve')?.includes('1 / 2') && metrics('fnos')?.includes('13%') &&
      metrics('ros')?.includes('14%') && document.querySelector('#host-metrics')?.textContent.includes('10%'), 'initial cards');
    guests[1].status = 'running';
    nas.host.cpu_usage = .37;
    router.system.resource['cpu-load'] = '42';
    auditEntries.push(nasAudit);
    const before = calls.length;
    const refresh = button(document, '刷新服务');
    assert.equal(refresh.disabled, false);
    refresh.click();
    await until(() => metrics('pve')?.includes('2 / 2') && metrics('fnos')?.includes('37%') &&
      metrics('ros')?.includes('42%') && document.querySelector('#host-metrics').textContent.includes('20%') &&
      document.querySelector('[data-widget-id=audit]').textContent.includes(nasAudit.result), 'updated cards before any timer tick');
    const requests = calls.slice(before).map(call => call.method + ' ' + call.url);
    if (probe_type !== 'none') assert.equal(requests.shift(), 'POST /api/probes');
    assert.deepEqual(requests.sort(), ['GET /api/services', 'GET /api/system', 'GET /api/audit',
      'GET /api/services/pve-1/pve/nodes', 'GET /api/services/pve-1/pve/nodes/pve',
      'GET /api/services/nas-1/fnos/dashboard', 'GET /api/services/edge/ros/dashboard'].sort());
    assert.match(document.querySelector('.toast.success').textContent, probe_type === 'none' ? /已刷新/ : /探活完成 · 3 项服务/);
  });
}

test('overview with only an audit widget can refresh without any services', async t => {
  const auditEntries = [];
  const { document, calls } = fixture(t, '#/', { initialServices: [], auditEntries,
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'audit', kind: 'recent_audit', title: '最近日志', span: '1' },
    ] },
  });
  await until(() => document.querySelector('.overview-widget')?.textContent.includes('暂无操作记录'), 'audit loaded');
  assert.equal(document.querySelectorAll('#host-metrics').length, 1);
  auditEntries.push(nasAudit);
  button(document, '刷新服务').click();
  await until(() => document.querySelector('.widget-audit')?.textContent.includes(nasAudit.result), 'audit refreshed');
  assert.ok(!calls.some(call => call.url === '/api/probes'));
});

test('overview refreshes the same device immediately after editing its address', async t => {
  const { document, window, calls, guests } = fixture(t, '#/', {
    initialServices: [{ ...testServices[0], probe: { status: 'offline', checked_at: '2026-12-30T00:00:00Z' } }],
  });
  const card = () => document.querySelector('#service-card-pve-1');
  await until(() => card()?.textContent.includes('1 / 2'), 'initial PVE card');
  button(card(), '编辑').click();
  await until(() => document.querySelector('.service-modal[open]'), 'edit PVE service');
  const form = document.querySelector('.service-modal');
  setField(window, form.querySelector('input[inputmode=url]'), 'https://new.invalid:8006');
  setField(window, form.querySelector('input[autocomplete=off]'), 'test@pam!demo');
  setField(window, form.querySelector('input[type=password]'), 'test-only');
  guests[1].status = 'running';
  button(form, '保存服务').click();
  await until(() => card().textContent.includes('new.invalid:8006'), 'saved address loaded');
  await until(() => card().textContent.includes('2 / 2'), 'PVE metrics refreshed without a timer tick');
  await until(() => card().querySelector('.probe-state')?.textContent === '在线 · 4 ms', 'edited connection probed again');
  assert.equal(calls.filter(call => call.url === '/api/services/pve-1/probe' && call.method === 'POST').length, 1);
  assert.equal(calls.filter(call => call.url === '/api/services/pve-1/pve/nodes').length, 2);
});

test('renaming a checked service and saving a disabled service do not trigger a probe', async t => {
  for (const fields of [{ probe: { status: 'online', latency_ms: 5, checked_at: '2026-12-30T00:00:00Z' } }, { probe_type: 'none' }]) {
    const { document, window, calls } = fixture(t, '#/', { initialServices: [{ ...testServices[0], ...fields }] });
    button(await openSorting(document), '编辑 第一台').click();
    await until(() => document.querySelector('.service-modal[open]'), 'service form open');
    const form = document.querySelector('.service-modal');
    setField(window, form.querySelector('input[required]'), '更名主机');
    button(form, '保存服务').click();
    await until(() => document.querySelector('.toast.success')?.textContent.includes('服务已保存'), 'saved');
    assert.ok(!calls.some(call => call.url.endsWith('/probe') || call.url === '/api/probes'));
  }
});

test('overview probe success disappears with its toast', async t => {
  const { document, window, deadlines } = fixture(t);
  await until(() => document.querySelector('.overview-summary'), 'overview ready');
  button(document, '刷新服务').click();
  await until(() => document.querySelector('.toasts .toast.success')?.textContent.includes('探活完成'), 'probe toast');
  assert.equal(document.querySelector('.status-note.success'), null);
  const timeout = () => [...deadlines.values()].find(timer => timer.ms === 5_000);
  await until(timeout, 'toast timer started');
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  document.dispatchEvent(new window.Event('visibilitychange'));
  assert.equal(timeout(), undefined, 'toast timer pauses while hidden');
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new window.Event('visibilitychange'));
  timeout().callback();
  await until(() => !document.querySelector('.toasts'), 'toast dismissed');
});

test('summary counts locked objects once per target, without duplicating card and widget requests', async t => {
  const { document, calls, guests, window } = fixture(t, '#/', {
    initialServices: [...testServices, nasService, routerService].map(service => ({ ...service,
      probe: { status: 'online', http_status: 200, latency_ms: 12, checked_at: '2026-12-09T10:00:00Z' },
    })),
    initialWidgets: { trigger: 'always', customized: true, widgets: [
      { id: 'guests', kind: 'pve_guests', title: '实例速览', span: '1', service_id: 'pve-1' },
      { id: 'docker', kind: 'fnos_docker', title: '容器速览', span: '1', service_id: nasService.id },
    ] },
    extraFNOS: () => ({ data: nasDashboard }), extraROS: () => ({ data: rosDashboard }),
  });
  guests.forEach(guest => { guest.locked = true; });
  await until(() => document.querySelector('.summary-metrics')?.textContent.includes('5 核心锁定'), 'two guests, one container, two RouterOS locks');
  for (const path of ['pve-1/pve/nodes', 'pve-1/pve/nodes/pve', 'nas-1/fnos/dashboard', 'edge/ros/dashboard']) {
    assert.equal(calls.filter(call => call.url === '/api/services/' + path).length, 1, path);
  }
  assert.equal(document.querySelector('.health-pill').textContent, '全部正常');
  button(document, '5 核心锁定').click();
  await until(() => document.querySelectorAll('.summary-details button').length === 5, 'locks listed');
  document.querySelector('.summary-details button').click();
  await until(() => window.location.hash.startsWith('#/pve/'), 'lock item leads to device');
});

test('empty home keeps the picker open on the first click before mount effects flush', async t => {
  for (const viewportWidth of [1024, 390]) {
    const { document, window } = fixture(t, '#/', { viewportWidth, initialPins: [] });
    const observer = new window.MutationObserver(() => {
      const add = document.querySelector('button.home-empty:enabled, .mobile-home-empty button:enabled');
      if (!add) return;
      observer.disconnect();
      add.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    await until(() => document.querySelector('dialog[open] .service-options'), `first click opens picker at ${viewportWidth}px`);
    button(document, '完成布局').click();
    await until(() => !document.querySelector('.layout-bar'), 'left layout mode');
    button(document, '调整布局').click();
    await until(() => document.querySelector('.layout-bar'), 'layout reopened');
    assert.equal(document.querySelector('dialog[open]'), null, 'leaving layout mode clears the picker');
  }
});

test('viewport changes switch independent layouts, editors, ordering and shortcut targets', async t => {
  const initialServices = testServices.map((service, index) => ({
    ...service, id: 'generic-' + (index + 1), adapter_type: 'none', has_credential: false,
  }));
  const { document, window, calls, widgetLayout } = fixture(t, '#/', { viewportWidth: 1024, initialPins: [], initialServices });
  const grid = () => document.querySelector('.service-grid');
  const bar = () => document.querySelector('.layout-bar');
  const dialog = () => document.querySelector('dialog[open]');
  const columns = () => [...bar().querySelectorAll('.layout-columns button')].map(item => item.textContent.trim());
  const resize = width => {
    window.innerWidth = width;
    window.dispatchEvent(new window.Event('resize'));
  };
  const addServices = async () => {
    await until(() => dialog()?.querySelector('.service-options'), 'module picker opens');
    for (const name of ['第一台', '第二台']) {
      button(dialog(), '添加 ' + name).click();
      await until(() => dialog().querySelector('button[aria-label="编辑：' + name + '"]')?.disabled === false, 'service added');
    }
    button(dialog(), '关闭').click();
    await until(() => !dialog(), 'picker closed');
  };
  const editTitle = async title => {
    button(grid(), '编辑：第一台').click();
    await until(() => dialog()?.querySelector('.widget-editor'), 'module editor opens');
    const width = [...dialog().querySelectorAll('label')].find(label => label.textContent.startsWith('桌面宽度'));
    if (window.innerWidth < 768) assert.doesNotMatch(dialog().textContent, /宽度|半宽|通栏/);
    else assert.deepEqual([...width.querySelector('select').options].map(option => option.textContent), ['1列', '通栏']);
    setField(window, dialog().querySelector('input[required]'), title);
    button(dialog(), '保存模块').click();
    await until(() => !dialog() && grid().querySelector('h3')?.textContent === title, 'title saved');
  };

  await until(() => document.querySelector('.home-empty:not(:disabled)'), 'desktop empty state');
  document.querySelector('.home-empty').click();
  await addServices();
  assert.equal(grid().dataset.device, 'desktop');
  assert.deepEqual(columns(), ['2 列', '3 列', '自动']);
  button(bar(), '3 列').click();
  await until(() => grid().dataset.columns === '3' && widgetLayout().desktop_columns === '3', 'desktop columns saved');
  const spanToggle = grid().firstElementChild.querySelector('.widget-span');
  assert.equal(spanToggle.textContent.trim(), '1列');
  spanToggle.click();
  await until(() => grid().firstElementChild.dataset.span === 'full', 'desktop full width saved');
  assert.equal(grid().firstElementChild.querySelector('.widget-span').textContent.trim(), '通栏');
  await editTitle('PC 第一台');
  button(grid(), '移动 PC 第一台').click();
  await until(() => button(grid(), '移动 PC 第一台').getAttribute('aria-pressed') === 'true', 'desktop card selected');
  button(grid(), '移动 第二台').click();
  await until(() => grid().firstElementChild.id === 'service-card-generic-2', 'desktop card moved');
  const pc = widgetLayout().widgets;

  button(grid(), '编辑：PC 第一台').click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'desktop editor is open before resize');
  resize(390);
  await until(() => !dialog() && document.querySelector('.mobile-home-empty'), 'resize closes the desktop editor and opens the mobile layout');
  assert.deepEqual(columns(), []);
  assert.match(document.querySelector('.mobile-home-empty').textContent, /当前为手机端独立布局，与 PC 端互不影响/);

  button(await openSorting(document), '编辑 第一台').click();
  await until(() => document.querySelector('.service-modal input[required]')?.value === '第一台',
    'desktop-only service can be edited in mobile settings');
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !dialog(), 'service form closes');

  button(bar(), '＋ 添加模块').click();
  await addServices();
  assert.equal(grid().dataset.device, 'mobile');
  assert.equal(grid().dataset.columns, '1');
  await editTitle('手机第一台');
  assert.equal(grid().firstElementChild.firstElementChild.className, 'widget-tools');
  button(grid(), '移动 手机第一台').click();
  await until(() => button(grid(), '移动 手机第一台').getAttribute('aria-pressed') === 'true', 'mobile card selected');
  button(grid(), '移动 第二台').click();
  await until(() => grid().lastElementChild.querySelector('h3').textContent === '手机第一台', 'mobile card moved');
  assert.deepEqual(widgetLayout().widgets, pc);
  button(document, '完成布局').click();
  await until(() => document.querySelector('#service-card-generic-1 .shortcut-main[href]'), 'mobile shortcut rendered');
  assert.equal(document.querySelector('#service-card-generic-1 .shortcut-main').href, new URL(initialServices[0].url).href);

  resize(1024);
  await until(() => grid()?.dataset.device === 'desktop', 'desktop layout restored');
  assert.deepEqual([...grid().querySelectorAll('h3')].map(item => item.textContent), ['第二台', 'PC 第一台']);
  const updates = calls.filter(call => call.method === 'PUT' && call.url === '/api/overview/widgets')
    .map(call => JSON.parse(call.body));
  assert.ok(updates.some(payload => payload.widgets));
  assert.ok(updates.some(payload => payload.mobile_widgets));
  for (const payload of updates) {
    if (payload.desktop_columns) assert.deepEqual(payload, { desktop_columns: '3' });
    else assert.ok(Boolean(payload.widgets) !== Boolean(payload.mobile_widgets));
    assert.ok(!('mobile_columns' in payload));
  }
});

test('mobile copies PC modules and ignores legacy two-column settings', async t => {
  const pc = [
    { id: 'note', kind: 'custom_notes', title: '网络笔记', span: 'full', notes: [{ label: '地址', text: '原始笔记' }] },
    { id: 'card', kind: 'service_card', service_id: 'pve-1', title: '管理入口', span: '1' },
  ];
  const app = fixture(t, '#/', { viewportWidth: 390,
    initialWidgets: { trigger: 'sparse', customized: true, widgets: pc, desktop_columns: '3', mobile_columns: '2' } });
  const { document, window, widgetLayout } = app;
  const grid = () => document.querySelector('.service-grid');
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => document.querySelector('.mobile-home-empty'), 'uncustomized mobile layout is empty');
  assert.ok(button(document.querySelector('.mobile-home-empty'), '＋ 添加模块'));
  button(document, '从 PC 端复制一份').click();
  await until(() => grid()?.children.length === 2, 'PC modules copied');
  assert.equal(grid().dataset.columns, '1');
  assert.deepEqual(widgetLayout().mobile_widgets, pc);
  assert.equal(widgetLayout().mobile_customized, true);

  button(document, '调整布局').click();
  await until(() => document.querySelector('.layout-bar'), 'mobile editor opens');
  assert.deepEqual([...document.querySelectorAll('.layout-bar button')].map(item => item.textContent.trim()),
    ['＋ 添加模块', '从 PC 复制']);
  assert.equal(grid().dataset.columns, '1');
  for (const tools of grid().querySelectorAll('.widget-tools')) {
    assert.deepEqual([...tools.querySelectorAll('button')].map(item => item.textContent.trim()), ['⋮⋮', '编辑', '×']);
  }
  button(grid(), '编辑：网络笔记').click();
  await until(() => dialog()?.querySelector('textarea'), 'copied note is editable');
  setField(window, dialog().querySelector('textarea'), '手机端笔记');
  button(dialog(), '保存模块').click();
  await until(() => !dialog() && grid().textContent.includes('手机端笔记'), 'mobile nested note saved');
  assert.deepEqual(widgetLayout().widgets, pc);
  assert.equal(widgetLayout().desktop_columns, '3');
  const reopened = fixture(t, '#/', { viewportWidth: 390, initialWidgets: widgetLayout() });
  await until(() => reopened.document.querySelector('.service-grid')?.dataset.columns === '1', 'legacy column count is ignored in another client');
  assert.match(reopened.document.querySelector('.service-grid').textContent, /手机端笔记/);

  button(document.querySelector('.layout-bar'), '从 PC 复制').click();
  await until(() => dialog()?.querySelector('h2').textContent === '从 PC 端复制布局', 'reset prompts before replacing mobile modules');
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'copy canceled');
  assert.match(grid().textContent, /手机端笔记/);
  assert.equal(widgetLayout().mobile_columns, '2');
});

const routerService = { ...testServices[0], id: 'edge', name: '主路由', adapter_type: 'ros', url: 'https://router.invalid', auth_mode: 'password' };
const rosSystem = {
  identity: 'Edge', model: 'RB5009', health: [{ name: 'cpu-temperature', value: '49', type: 'C' }],
  resource: { version: '7.15.3', 'cpu-load': '14', 'architecture-name': 'arm64', uptime: '5d',
    'total-memory': '1073741824', 'free-memory': '536870912' },
};
const rosDashboard = {
  system: rosSystem, warnings: [], peers: [],
  interfaces: [{ '.id': '*A', name: 'ether1', running: 'true', disabled: 'false', locked: 'true', 'rx-bits-per-second': '3000000', 'tx-bits-per-second': '4000000' }],
  addresses: [{ address: '192.0.2.2/24', interface: 'ether1' }],
  dhcp_clients: [{ interface: 'ether1', gateway: '192.0.2.1', status: 'bound' }],
  routes: [{ 'dst-address': '0.0.0.0/0', gateway: '192.0.2.1', active: 'true', 'routing-table': 'main' }],
  leases: [
    { '.id': '*B', address: '192.0.2.10', 'host-name': 'workstation', dynamic: 'true', status: 'bound' },
    { '.id': '*C', address: '192.0.2.11', 'host-name': 'printer', dynamic: 'false', status: 'waiting' },
  ],
  firewall: { filter: [{ '.id': '*F', chain: 'forward', action: 'accept', disabled: 'false', locked: 'true' }], nat: [], mangle: [] },
  logs: [{ time: '10:20:00', topics: 'system,info', message: 'router started' }],
};
const rosAudit = { id: 'ros-audit-1', time: '2026-12-09T10:00:00Z', service_id: 'edge', service_name: '主路由', action: 'lock', result: '已开启核心锁定' };

test('RouterOS tabs show TLS warning, security guide, generated credentials and test access', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialServices: [], extraROS: ({ url }) => {
    assert.equal(url, '/api/ros/test');
    return { data: { ...rosSystem, transport: 'http', access: { known: true, writable: true }, warnings: ['硬件传感器不可用'] } };
  } });
  const dialog = () => document.querySelector('dialog[open]');
  const input = name => [...dialog().querySelectorAll('label')].find(label => label.textContent.startsWith(name))?.querySelector('input');
  let clipboard = '';
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => { clipboard = text; } } });
  await until(() => document.querySelector('.nav-actions'), 'header ready');
  button(document, '添加服务').click();
  await until(() => dialog()?.querySelector('.service-type-grid'), 'add service form');
  button(dialog(), 'RouterOS').click();
  await until(() => dialog().querySelector('[role=tablist]'), 'RouterOS tabs visible');
  const basic = dialog().querySelector('#service-basic');
  const script = dialog().querySelector('#service-script');
  assert.ok(script.hidden && !basic.hidden);
  assert.equal(button(dialog(), '基本配置').getAttribute('aria-selected'), 'true');
  setField(window, input('服务名称'), '主路由');
  assert.equal(input('跳过自签 TLS 证书校验').checked, false);
  input('跳过自签 TLS 证书校验').click();
  button(dialog(), '需要初始化 RouterOS？前往配置脚本 →').click();
  await until(() => basic.hidden && !script.hidden, 'guide opened directly');
  assert.equal(dialog().querySelector('details.ros-guide'), null);
  assert.equal(button(dialog(), 'RouterOS 配置脚本').getAttribute('aria-selected'), 'true');
  assert.match(dialog().querySelector('.ros-guide > label textarea').value, /landeck-ro policy=read,api,rest-api,test/);
  button(dialog(), '可控运维 (含写权限)').click();
  await until(() => dialog().querySelector('.ros-guide > label textarea').value.includes('landeck-rw policy=read,write,api,rest-api,test'), 'write policy selected');
  button(dialog(), '生成随机强密码').click();
  await until(() => script.querySelector('.ros-guide > [role=status]').textContent.includes('已填入'), 'password fill confirmed');
  assert.match(script.querySelector('.ros-guide > label textarea').value, /密码已隐藏/);
  button(dialog(), '返回基本配置').click();
  await until(() => !basic.hidden && script.hidden, 'back to credentials');
  assert.equal(input('登录密码').value.length, 24);
  assert.equal(input('RouterOS 用户名').value, 'landeck-rw');
  const password = input('登录密码').value;
  button(dialog(), 'RouterOS 配置脚本').click();
  await until(() => !script.hidden, 'reopen guide with write policy preserved');
  button(dialog(), '复制 .rsc 脚本').click();
  await until(() => clipboard.includes('/ip service disable www'), 'script copied');
  assert.match(clipboard, /www-ssl.*address=REPLACE_WITH_LANDECK_IP/);
  assert.match(password, /^[A-Za-z0-9]{24}$/);
  const [serviceLine, groupLine, userLine] = clipboard.split('\n');
  assert.match(serviceLine, /www-ssl/);
  assert.match(groupLine, /:if \(\[:len \[\/user group find name=landeck-rw\]\] = 0\) do=\{ \/user group add/);
  assert.match(groupLine, /else=\{ \/user group set \[\/user group find name=landeck-rw\] policy=read,write,api,rest-api,test,!policy,!sensitive/);
  assert.match(userLine, /:if \(\[:len \[\/user find name=landeck-rw\]\] = 0\) do=\{ \/user add/);
  assert.match(userLine, /else=\{ \/user set \[\/user find name=landeck-rw\] group=landeck-rw/);
  assert.equal(userLine.split('password="' + password + '"').length, 3);
  button(dialog(), '基本配置').click();
  await until(() => !basic.hidden, 'return via tab');
  setField(window, input('内网访问地址'), 'https://router.invalid');
  await until(() => input('内网访问地址').value.startsWith('https:'), 'HTTPS entered');
  await until(() => dialog().querySelector('#adapter-tls-warning')?.textContent.includes('跳过 TLS 校验'), 'insecure warning');
  input('跳过自签 TLS 证书校验').click();
  await until(() => !dialog().querySelector('#adapter-tls-warning'), 'warning cleared with verified HTTPS');
  setField(window, input('内网访问地址'), 'http://router.invalid');
  await until(() => dialog().querySelector('#adapter-tls-warning')?.textContent.includes('明文传输 Basic Auth'), 'plaintext warning');
  input('跳过自签 TLS 证书校验').click();
  button(dialog(), '测试连接').click();
  await until(() => dialog().textContent.includes('RB5009 · 7.15.3 · HTTP · 读写可控'), 'connection output');
  assert.match(dialog().textContent, /硬件传感器不可用/);
  const payload = JSON.parse(calls.find(call => call.url === '/api/ros/test').body);
  assert.deepEqual([payload.adapter_type, payload.auth_mode, payload.username, payload.password, payload.insecure_skip_verify],
    ['ros', 'password', 'landeck-rw', password, true]);
  assert.ok(!('otp' in payload));
  button(dialog(), 'RouterOS 配置脚本').click();
  await until(() => !script.hidden, 'open script before switching type');
  button(dialog(), '普通服务').click();
  await until(() => !dialog().querySelector('[role=tablist]') && !basic.hidden, 'other types reset to basic');
  assert.equal(dialog().querySelector('.ros-guide'), null);
  assert.equal(input('跳过自签 TLS 证书校验').checked, true);
});

test('RouterOS script preview and clipboard use the validated source and optional certificate', async t => {
  const { document, window } = fixture(t, '#/ros/edge', { viewportWidth: 390, initialServices: [routerService],
    initialStorage: { 'landeck-theme': 'dark' }, extraROS: () => ({ data: rosDashboard }) });
  let clipboard = '';
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => { clipboard = text; } } });
  await until(() => document.querySelector('.ros-panel'), 'RouterOS panel loaded');
  assert.ok(![...document.querySelectorAll('.ros-panel .topbar button')].some(node => node.textContent === '删除'), 'no delete button in RouterOS header');
  button(document.querySelector('.ros-panel'), '配置').click();
  await until(() => document.querySelector('.ros-guide'), 'editable security guide loaded');
  const guide = document.querySelector('.ros-guide');
  button(document.querySelector('.service-modal'), 'RouterOS 配置脚本').click();
  await until(() => !guide.closest('[role=tabpanel]').hidden, 'script tab active');
  const [source, certificate] = guide.querySelectorAll('.ros-guide-fields input');
  const preview = () => guide.querySelector(':scope > label textarea').value;
  const copy = button(guide, '复制 .rsc 脚本');
  const addresses = text => [...text.matchAll(/ address=(\S+)/g)].map(match => match[1]);

  copy.click();
  await until(() => guide.textContent.includes('请先将占位地址替换'), 'missing source reminder');
  assert.deepEqual(addresses(clipboard), Array(2).fill('REPLACE_WITH_LANDECK_IP/32'));
  assert.doesNotMatch(clipboard, /certificate=|password=|\/user add/);
  assert.match(clipboard, /^\{\n:if .*:error/);

  for (const [value, expected] of [
    ['  10.10.10.23  ', '10.10.10.23/32'],
    ['10.10.10.0/24', '10.10.10.0/24'],
    ['2001:db8::23', '2001:db8::23/128'],
    ['2001:db8::/64', '2001:db8::/64'],
  ]) {
    setField(window, source, value);
    await until(() => addresses(preview())[0] === expected, 'preview updates for ' + value);
    assert.deepEqual(addresses(preview()), [expected, expected]);
  }
  setField(window, certificate, '  LanDeck CA  ');
  await until(() => preview().includes('www-ssl certificate="LanDeck CA" address=2001:db8::/64'), 'certificate preview updates');
  copy.click();
  await until(() => clipboard === preview() && guide.querySelector(':scope > [role=status]').textContent === '已复制 .rsc 脚本',
    'clipboard matches the preview and copy is confirmed');

  setField(window, certificate, 'quoted" $name\\cert\n');
  await until(() => preview().includes(String.raw`certificate="quoted\22 \24name\5Ccert"`), 'certificate metacharacters escaped');
  assert.equal(preview().split('\n').length, 7);
  setField(window, certificate, '');
  await until(() => !preview().includes('certificate='), 'clearing certificate omits it');

  for (const value of ['10.10.10.23/33', '2001:db8::/129', '10.10.10.23"; /ip service enable www']) {
    setField(window, source, value);
    await until(() => copy.disabled && source.getAttribute('aria-invalid') === 'true', 'invalid source cannot be copied');
    assert.equal(preview(), '');
  }
});

test('RouterOS certificate helper prefills the IP and copies each signing step separately', async t => {
  const ipRouter = { ...routerService, url: 'https://10.10.10.10:8443/rest' };
  const { document, window } = fixture(t, '#/ros/edge', { initialServices: [ipRouter],
    extraROS: () => ({ data: rosDashboard }) });
  const copied = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async text => { copied.push(text); } } });
  await until(() => document.querySelector('.ros-panel'), 'RouterOS panel loaded');
  button(document.querySelector('.ros-panel'), '配置').click();
  await until(() => document.querySelector('.ros-cert-guide'), 'certificate helper available');
  const guide = document.querySelector('.ros-guide');
  const helper = guide.querySelector('.ros-cert-guide');
  assert.equal(helper.open, false);
  button(document.querySelector('.service-modal'), 'RouterOS 配置脚本').click();
  await until(() => !guide.closest('[role=tabpanel]').hidden, 'script tab active');
  helper.open = true;
  assert.match(helper.textContent, /progress: done/);
  const ip = helper.querySelector('input');
  assert.equal(ip.value, '10.10.10.10');

  button(helper, '复制步骤 1 · CA 命令').click();
  await until(() => copied.length === 1, 'CA snippet copied');
  assert.equal(copied[0], '/certificate add name=landeck-ca common-name=10.10.10.10 key-usage=key-cert-sign,crl-sign days-valid=3650\n/certificate sign landeck-ca');
  button(helper, '复制步骤 2 · 服务端证书命令').click();
  await until(() => copied.length === 2, 'server certificate snippet copied');
  assert.equal(copied[1], '/certificate add name=landeck-https common-name=10.10.10.10 subject-alt-name=IP:10.10.10.10 days-valid=3650 key-usage=digital-signature,key-encipherment,tls-server\n/certificate sign landeck-https ca=landeck-ca');

  button(helper, '证书名填入 landeck-https').click();
  await until(() => guide.querySelector(':scope > label textarea').value.includes('certificate="landeck-https"'), 'certificate binding added to main script');
  setField(window, ip, '2001:db8::5');
  await until(() => helper.querySelectorAll('textarea')[1].value.includes('subject-alt-name=IP:2001:db8::5'), 'editable IPv6');
  setField(window, ip, '10.10.10.10"; /ip service enable www');
  await until(() => [...helper.querySelectorAll('.ros-cert-step button')].every(item => item.disabled), 'invalid certificate source cannot be copied');
});

test('RouterOS mobile deep link shows dashboard tabs, lock controls, DHCP, ping and device logs without LanDeck audit', async t => {
  const data = structuredClone(rosDashboard);
  data.logs.push({ time: '10:21:00', topics: 'interface,info', message: 'ether1 link up' });
  const { document, window, calls } = fixture(t, '#/ros/edge', { viewportWidth: 390, initialServices: [routerService],
    initialStorage: { 'landeck-theme': 'dark' }, extraROS: ({ url, payload, method }) => {
      if (url.endsWith('/dashboard')) return { data };
      if (url.endsWith('/interfaces/ether1/lock') && method === 'PUT') {
        assert.deepEqual(payload, { locked: false, confirmed: true });
        data.interfaces[0].locked = String(payload.locked);
        return { data: payload };
      }
      if (url.endsWith('/leases/*B/lock') && method === 'PUT') {
        data.leases[0].locked = String(payload.locked);
        return { data: payload };
      }
      if (url.endsWith('/interfaces/ether1/toggle')) {
        assert.deepEqual(payload, { disabled: true });
        data.interfaces[0].disabled = 'true';
        return { data: { status: 'ok' } };
      }
      if (url.endsWith('/ping')) {
        assert.deepEqual(payload, { target: 'router.invalid', count: 3 });
        return { data: [{ seq: '0', host: '192.0.2.1', time: '1ms', received: '1', sent: '1' }] };
      }
      assert.fail('unexpected ROS request ' + url);
    },
  });
  const panel = () => document.querySelector('.ros-panel');
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => panel()?.textContent.includes('ether1'), 'RouterOS panel loaded');
  assert.equal(panel().querySelectorAll('.stat').length, 4);
  assert.match(panel().textContent, /3\.0 Mbps.*4\.0 Mbps.*49 °C/);
  assert.equal(button(panel(), '禁用').disabled, true);
  button(panel(), '解锁').click();
  await until(() => dialog()?.textContent.includes('确认解锁'), 'interface unlock confirmation');
  button(dialog(), '确认操作').click();
  await until(() => !dialog() && !button(panel(), '禁用').disabled, 'interface unlocked');
  button(panel(), '禁用').click();
  await until(() => dialog()?.textContent.includes('确认禁用'), 'confirm target state');
  button(dialog(), '确认操作').click();
  await until(() => !dialog() && panel().textContent.includes('已禁用'), 'disabled state applied');
  button(panel(), 'DHCP 终端').click();
  await until(() => panel().textContent.includes('workstation'), 'DHCP leases shown');
  button(panel(), '锁定').click();
  await until(() => dialog()?.textContent.includes('确认锁定'), 'lease lock confirmation');
  button(dialog(), '确认操作').click();
  await until(() => !dialog() && button(panel(), '转为静态').disabled && button(panel(), '编辑备注').disabled,
    'locked lease mutations disabled');
  button(panel(), '解锁').click();
  await until(() => dialog()?.textContent.includes('确认解锁'), 'lease unlock confirmation');
  button(dialog(), '确认操作').click();
  await until(() => !dialog() && !button(panel(), '转为静态').disabled, 'lease unlocked');
  assert.deepEqual(JSON.parse(calls.filter(call => call.url.endsWith('/leases/*B/lock')).at(-1).body),
    { locked: false, confirmed: true });
  setField(window, panel().querySelector('input[type=search]'), 'printer');
  await until(() => !panel().textContent.includes('workstation'), 'lease search');
  assert.match(panel().textContent, /printer/);
  button(panel(), '路由与策略').click();
  await until(() => panel().textContent.includes('0.0.0.0/0'), 'routes shown');
  assert.match(panel().textContent, /192\.0\.2\.2\/24/);
  assert.equal(button(panel(), '禁用').disabled, true);
  button(panel(), '诊断与日志').click();
  await until(() => panel().textContent.includes('router started'), 'RouterOS logs shown');
  assert.match(panel().querySelector('table[aria-label="RouterOS 日志"]').textContent, /ether1 link up.*router started/);
  assert.doesNotMatch(panel().textContent, /LanDeck 操作审计/);
  assert.equal(panel().querySelector('.audit-card, .audit-head'), null);
  setField(window, panel().querySelector('input[maxlength="253"]'), 'router.invalid');
  button(panel(), '开始 Ping').click();
  await until(() => panel().textContent.includes('1ms'), 'ping reply shown');
  assert.deepEqual(auditURLs(calls), []);
  button(panel(), '配置').click();
  await until(() => dialog()?.querySelector('.ros-guide'), 'edit form opens');
  assert.ok(dialog().querySelector('#service-script').hidden);
});

test('RouterOS cards mirror searchable tables, preserve lock safety, and confirm card actions', async t => {
  const data = structuredClone(rosDashboard);
  data.interfaces[0].locked = 'true';
  data.leases[0].locked = 'true';
  const { document, window } = fixture(t, '#/ros/edge', { viewportWidth: 390, initialServices: [routerService], extraROS: ({ url }) => {
    if (url.endsWith('/dashboard')) return { data };
    if (url.endsWith('/interfaces/ether1/lock')) return { data: {} };
    assert.fail('unexpected ROS request ' + url);
  } });
  const panel = () => document.querySelector('.ros-panel');
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => panel()?.querySelector('.ros-table'), 'interface table loaded');
  const card = () => panel().querySelector('.ros-cards');
  const sheet = () => document.querySelector('.action-sheet');
  assert.equal(card().getAttribute('aria-label'), '网络接口 卡片');
  assert.equal(card().querySelectorAll('.ros-card').length, panel().querySelectorAll('.ros-table tbody tr').length);
  assert.equal(button(await openGuestSheet(card().querySelector('.ros-card')), '禁用').disabled, true);
  button(sheet(), '取消').click();
  await until(() => !sheet(), 'interface sheet closes');
  setField(window, panel().querySelector('input[type=search]'), 'ether1');
  await until(() => card().querySelectorAll('.ros-card').length === 1, 'filtered interface card');
  assert.equal(card().querySelectorAll('.ros-card').length, panel().querySelectorAll('.ros-table tbody tr').length);
  setField(window, panel().querySelector('input[type=search]'), 'not-present');
  await until(() => panel().querySelector('.note-right')?.textContent === '0 / 1 条', 'interface search count');
  assert.equal(panel().querySelector('.ros-cards')?.querySelectorAll('.ros-card').length ?? 0, panel().querySelectorAll('.ros-table tbody tr').length);
  setField(window, panel().querySelector('input[type=search]'), '');
  await until(() => card().querySelectorAll('.ros-card').length === 1, 'interface restored');
  button(await openGuestSheet(card().querySelector('.ros-card')), '解除核心锁定').click();
  await until(() => dialog()?.textContent.includes('确认解锁'), 'card action opens existing confirmation');
  assert.equal(sheet(), null, 'confirmation replaces the sheet');
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'interface confirmation canceled');

  button(panel(), 'DHCP 终端').click();
  await until(() => panel().querySelector('.ros-cards[aria-label="DHCP 租约 卡片"]'), 'lease cards shown');
  const leaseCard = panel().querySelector('.ros-cards');
  assert.equal(leaseCard.querySelectorAll('.ros-card').length, panel().querySelectorAll('.ros-table tbody tr').length);
  await openGuestSheet(leaseCard.querySelector('.ros-card'));
  assert.equal(button(sheet(), '转为静态').disabled, true);
  assert.equal(button(sheet(), '编辑备注').disabled, true);
  button(sheet(), '解锁').click();
  await until(() => dialog()?.textContent.includes('确认解锁'), 'lease unlock opens existing confirmation');
  assert.equal(sheet(), null);
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'lease confirmation canceled');
  const staticCard = leaseCard.querySelectorAll('.ros-card')[1];
  staticCard.click();
  await until(sheet, 'whole lease card opens sheet');
  assert.doesNotMatch(sheet().textContent, /转为静态/);
  button(sheet(), '编辑备注').click();
  await until(() => dialog()?.textContent.includes('确认编辑备注'), 'static lease keeps comment editing');
  assert.ok(dialog().querySelector('input[maxlength="256"]'));
  assert.equal(sheet(), null);
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'comment confirmation canceled');

  button(panel(), '路由与策略').click();
  await until(() => panel().querySelector('.ros-cards[aria-label="IP 地址 卡片"]'), 'route cards shown');
  button(panel(), '诊断与日志').click();
  await until(() => panel().querySelector('.ros-cards[aria-label="RouterOS 日志 卡片"]'), 'log cards shown');
  const logSection = [...panel().querySelectorAll('.ros-section')].find(section => section.querySelector('h2')?.textContent === 'RouterOS 日志');
  assert.equal(logSection.querySelector('.ros-cards').querySelectorAll('.ros-card').length, logSection.querySelectorAll('.ros-table tbody tr').length);
  assert.match(logSection.querySelector('.ros-card-log').textContent, /router started/);
  assert.equal(logSection.querySelector('.sheet-open, .clickable'), null, 'device logs remain read-only');
  button(panel(), '路由与策略').click();
  await until(() => panel().querySelector('.ros-cards[aria-label="防火墙规则 卡片"]'), 'firewall cards shown');
  const ruleSection = [...panel().querySelectorAll('.ros-section')].find(section => section.querySelector('h2')?.textContent === '防火墙规则');
  const ruleCard = ruleSection.querySelector('.ros-cards');
  assert.equal(ruleCard.querySelectorAll('.ros-card').length, ruleSection.querySelectorAll('.ros-table tbody tr').length);
  assert.equal(button(await openGuestSheet(ruleCard.querySelector('.ros-card')), '禁用').disabled, true);
  button(sheet(), '解除核心锁定').click();
  await until(() => dialog()?.textContent.includes('确认解锁'), 'firewall unlock opens existing confirmation');
  assert.equal(sheet(), null);
});

for (const entry of [
  { tab: '接口与流量', region: '网络接口', action: '禁用', path: '/interfaces/ether1/toggle', method: 'POST', payload: { disabled: true } },
  { tab: 'DHCP 终端', region: 'DHCP 租约', action: '转为静态', path: '/leases/*B/static', method: 'POST' },
  { tab: 'DHCP 终端', region: 'DHCP 租约', action: '编辑备注', path: '/leases/*B/comment', method: 'PUT', payload: { comment: '移动端备注' } },
  { tab: '路由与策略', region: '防火墙规则', action: '启用', path: '/firewall/filter/*F/toggle', method: 'POST', payload: { disabled: false } },
]) {
  test('RouterOS mobile sheet confirms and submits ' + entry.region + ' ' + entry.action, async t => {
    const data = structuredClone(rosDashboard);
    data.interfaces[0].locked = 'false';
    Object.assign(data.firewall.filter[0], { locked: 'false', disabled: 'true' });
    const { document, window, calls } = fixture(t, '#/ros/edge', { viewportWidth: 390, initialServices: [routerService], extraROS: ({ url }) => {
      if (url.endsWith('/dashboard')) return { data };
      assert.ok(url.endsWith(entry.path), 'only the selected target is mutated');
      return { data: {} };
    } });
    await until(() => document.querySelector('.ros-card'), 'RouterOS cards loaded');
    button(document.querySelector('.ros-panel'), entry.tab).click();
    const card = () => document.querySelector('.ros-cards[aria-label="' + entry.region + ' 卡片"] .ros-card');
    await until(card, 'target card shown');
    const sheet = await openGuestSheet(card());
    const mutations = () => calls.filter(call => call.url.endsWith(entry.path));
    button(sheet, entry.action).click();
    const dialog = () => document.querySelector('dialog[open]');
    await until(dialog, 'existing confirmation opened');
    assert.equal(document.querySelector('.action-sheet'), null);
    assert.match(dialog().querySelector('h2').textContent, new RegExp('确认' + entry.action));
    assert.equal(mutations().length, 0, 'no mutation before confirmation');
    if (entry.action === '编辑备注') setField(window, dialog().querySelector('input'), entry.payload.comment);
    button(dialog(), '确认操作').click();
    await until(() => mutations().length === 1 && !dialog(), 'confirmed operation submitted');
    assert.equal(mutations()[0].method, entry.method);
    assert.deepEqual(mutations()[0].body && JSON.parse(mutations()[0].body), entry.payload);
  });
}

test('RouterOS sheets use fresh targets and close on removal, view, search or filter changes', async t => {
  const data = structuredClone(rosDashboard);
  let failed = false;
  const { document, window } = fixture(t, '#/ros/edge', { viewportWidth: 390, initialServices: [routerService], extraROS: ({ url }) => {
    assert.ok(url.endsWith('/dashboard'));
    return failed ? { data: { error: '暂时不可用' }, status: 503 } : { data };
  } });
  const panel = () => document.querySelector('.ros-panel');
  const card = region => panel()?.querySelector('.ros-cards[aria-label="' + region + ' 卡片"] .ros-card');
  const sheet = () => document.querySelector('.action-sheet');
  const refresh = () => button(panel(), '刷新').click();
  await until(() => card('网络接口'), 'interface card loaded');
  const selection = window.getSelection();
  selection.selectAllChildren(card('网络接口').querySelector('strong'));
  card('网络接口').click();
  await delay(0);
  assert.equal(sheet(), null, 'selected RouterOS text does not open a sheet');
  selection.removeAllRanges();
  card('网络接口').click();
  await until(sheet, 'whole interface card opens sheet');
  assert.ok(button(sheet(), '禁用').disabled);
  data.interfaces[0].locked = 'false';
  refresh();
  await until(() => !button(sheet(), '禁用').disabled, 'sheet follows refreshed lock state');
  failed = true;
  refresh();
  await until(() => panel().querySelector('[role=alert]'), 'refresh error shown');
  assert.ok(button(sheet(), '禁用').disabled);
  assert.ok(button(sheet(), '核心锁定').disabled, 'stale dashboard cannot mutate a target');
  failed = false;
  const original = data.interfaces.splice(0);
  refresh();
  await until(() => !sheet() && !card('网络接口'), 'removed target closes sheet');
  data.interfaces.push(...original);
  refresh();
  await until(() => card('网络接口'), 'interface restored');
  assert.equal(sheet(), null, 'restored target does not revive an old sheet');
  await openGuestSheet(card('网络接口'));
  button(panel(), 'DHCP 终端').click();
  await until(() => card('DHCP 租约') && !sheet(), 'view change closes sheet');
  await openGuestSheet(card('DHCP 租约'));
  const filter = panel().querySelector('.ros-toolbar select');
  filter.value = 'static';
  filter.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => !sheet() && !card('DHCP 租约').textContent.includes('workstation'), 'lease filter closes invalid sheet');
  filter.value = 'all';
  filter.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => card('DHCP 租约').textContent.includes('workstation'), 'all leases restored');
  await openGuestSheet(card('DHCP 租约'));
  setField(window, panel().querySelector('input[type=search]'), 'printer');
  await until(() => !sheet() && !card('DHCP 租约').textContent.includes('workstation'), 'lease search closes sheet');
  button(panel(), '路由与策略').click();
  await until(() => card('防火墙规则'), 'firewall shown');
  await openGuestSheet(card('防火墙规则'));
  const kind = panel().querySelector('.ros-toolbar select');
  kind.value = 'nat';
  kind.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => !sheet() && !card('防火墙规则'), 'rule kind change closes sheet');
  kind.value = 'filter';
  kind.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => card('防火墙规则'), 'filter rules restored');
  assert.equal(sheet(), null, 'returning to a kind does not restore a sheet');
  card('防火墙规则').click();
  await until(sheet, 'whole firewall card opens sheet');
  setField(window, panel().querySelector('input[aria-label="搜索防火墙规则"]'), 'not-present');
  await until(() => !sheet() && !card('防火墙规则'), 'rule search closes sheet');
});

test('RouterOS console polls traffic without overlap or remounting interface and lease tables', async t => {
  let release;
  let hold = new Promise(resolve => { release = resolve; });
  let hidden = false;
  const data = structuredClone(rosDashboard);
  const { document, window, calls, intervals } = fixture(t, '#/ros/edge', { viewportWidth: 390,
    initialServices: [routerService], extraROS: async ({ url }) => {
      if (url.endsWith('/dashboard')) return { data };
      assert.ok(url.endsWith('/traffic'));
      await hold;
      return { data: { interfaces: data.interfaces.map(row => ({ ...row, 'rx-bits-per-second': '7000000' })), warnings: [] } };
    },
  });
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  const panel = () => document.querySelector('.ros-panel');
  const table = () => panel().querySelector('.ros-table');
  const initialReads = () => calls.filter(call => call.url.endsWith('/ros/dashboard')).length;
  const trafficReads = () => calls.filter(call => call.url.endsWith('/ros/traffic')).length;
  const tick = () => [...intervals.values()].find(timer => timer.ms === 2_000).callback();
  await until(() => panel()?.textContent.includes('3.0 Mbps'), 'dashboard initial rate');
  const interfaces = table();
  assert.equal(interfaces.tabIndex, 0);
  assert.equal(interfaces.getAttribute('aria-label'), '网络接口');
  assert.ok(interfaces.querySelector('thead th'));
  interfaces.scrollTop = 60;
  interfaces.scrollLeft = 25;

  button(panel(), '解锁').click();
  await until(() => document.querySelector('dialog[open]')?.textContent.includes('确认解锁'), 'active modal');
  const dialog = document.querySelector('dialog[open]');
  hidden = true;
  tick();
  assert.equal(trafficReads(), 0);
  hidden = false;
  tick();
  tick();
  assert.equal(trafficReads(), 1);
  release();
  await until(() => interfaces.textContent.includes('7.0 Mbps'), 'live table rates');
  assert.match(panel().querySelector('.stats').textContent, /7\.0 Mbps/);
  assert.equal(document.querySelector('dialog[open]'), dialog);
  assert.equal(table(), interfaces);
  assert.deepEqual([interfaces.scrollTop, interfaces.scrollLeft], [60, 25]);
  button(dialog, '取消').click();

  button(panel(), 'DHCP 终端').click();
  await until(() => table().getAttribute('aria-label') === 'DHCP 租约', 'lease scroll region');
  const leases = table();
  const search = panel().querySelector('input[type=search]');
  setField(window, search, 'printer');
  search.focus();
  hold = undefined;
  await tick();
  await until(() => trafficReads() === 2 && !table().textContent.includes('workstation'), 'filtered leases after traffic update');
  assert.equal(table(), leases);
  assert.equal(panel().querySelector('input[type=search]'), search);
  assert.equal(document.activeElement, search);
  assert.equal(search.value, 'printer');
  assert.equal(initialReads(), 1);
});

test('ROS overview widgets bind RouterOS only, poll once per router and link to its dashboard', async t => {
  const kinds = ['ros_host', 'ros_ifaces', 'ros_leases', 'ros_audit'];
  const labels = ['RouterOS 主机资源', 'RouterOS 接口流量', 'RouterOS DHCP 租约', 'RouterOS 操作动态'];
  const data = structuredClone(rosDashboard);
  for (let i = 2; i <= 6; i++) {
    data.interfaces.push({ '.id': '*edge' + i, name: 'ether' + i, type: 'ether', running: 'true' });
    data.leases.push({ '.id': '*lease' + i, address: '192.0.2.' + (20 + i), comment: '设备 ' + i,
      'mac-address': '00:11:22:33:44:0' + i, 'expires-after': '1h', status: 'bound', dynamic: 'true' });
  }
  const layout = { trigger: 'always', customized: true, widgets: kinds.map((kind, i) =>
    ({ id: kind, kind, title: labels[i], span: '1', service_id: 'edge' })) };
  const { document, window, calls, intervals } = fixture(t, '#/', {
    initialServices: [routerService, ...testServices], initialPins: ['edge'], initialWidgets: layout,
    auditEntries: [rosAudit], extraROS: ({ url }) => url.endsWith('/traffic')
      ? { data: { interfaces: data.interfaces.map(row => ({ ...row, 'rx-bits-per-second': '5000000' })), warnings: [] } }
      : { data },
  });
  let hidden = true;
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  const widget = kind => document.querySelector('[data-kind=' + kind + ']');
  const reads = () => calls.filter(call => call.url === '/api/services/edge/ros/dashboard').length;
  await until(() => widget('ros_host')?.textContent.includes('49 °C') && widget('ros_audit')?.textContent.includes('已开启核心锁定'), 'widgets render');
  assert.match(widget('ros_ifaces').textContent, /ether1.*3\.0 Mbps/);
  assert.match(widget('ros_leases').textContent, /workstation.*在线 6 \/ 共 7 台/);
  assert.match(widget('ros_leases').textContent, /静态 1 · 动态 6/);
  const interfaces = widget('ros_ifaces').querySelector('ul.widget-running[tabindex="0"]');
  const leases = widget('ros_leases').querySelector('ul.widget-running[tabindex="0"]');
  assert.equal(interfaces.children.length, 6);
  assert.equal(leases.children.length, 7);
  assert.match(leases.lastElementChild.textContent, /printer/);
  assert.ok(leases.lastElementChild.querySelector('.dot.stopped'));
  assert.match(leases.querySelector('[title*="到期 1h"]').title, /MAC 00:11:22:33:44:02/);
  assert.match(widget('ros_ifaces').textContent, /运行中 6 个接口/);
  interfaces.scrollTop = 40;
  const trafficReads = () => calls.filter(call => call.url.endsWith('/ros/traffic')).length;
  const fast = [...intervals.values()].find(item => item.ms === 2_000);
  fast.callback();
  assert.equal(trafficReads(), 0);
  hidden = false;
  fast.callback();
  await until(() => interfaces.textContent.includes('5.0 Mbps'), 'widget rates updated via lightweight polling');
  assert.equal(trafficReads(), 1);
  assert.equal(interfaces.scrollTop, 40);
  assert.equal(widget('ros_ifaces').querySelector('ul'), interfaces);
  assert.equal(reads(), 1);
  data.system.health[0].value = '50';
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => widget('ros_host').textContent.includes('50 °C'), 'ROS widget updates after polling');
  assert.equal(reads(), 2);
  button(document, '调整布局').click();
  await until(() => document.querySelector('.widget-add:not(:disabled)'), 'layout editing available');
  button(document, '＋ 添加模块').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => dialog()?.querySelector('.widget-category-filters'), 'picker available');
  button(dialog(), 'ROS 路由模块').click();
  await until(() => dialog().querySelectorAll('.widget-group-card').length === 1, 'ROS category filtered');
  assert.deepEqual([...dialog().querySelector('.widget-binding select').options].map(option => option.value), ['edge']);
  assert.deepEqual([...dialog().querySelectorAll('.widget-options button')].map(item => item.getAttribute('aria-label')), labels);
  button(dialog(), '关闭').click();
  await until(() => !dialog(), 'picker closed');
  button(widget('ros_host'), 'RouterOS 控制 →').click();
  await until(() => window.location.hash === '#/ros/edge' && document.querySelector('.ros-panel'), 'RouterOS widget opens dashboard');
});


test('command palette loads PVE guests from the PVE API routes', async t => {
  const pve = testServices[0];
  const { document, window, calls } = fixture(t, '#/', { initialServices: [pve] });
  await until(() => document.querySelector('.topbar'), 'overview loaded');
  await until(() => {
    if (!document.querySelector('.palette')) document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
    return document.querySelector('.palette');
  }, 'palette opens with Ctrl+K');
  await until(() => calls.some(call => call.url === `/api/services/${pve.id}/pve/nodes/pve`), 'PVE dashboard requested');
  await until(() => [...document.querySelectorAll('.palette-item')].some(item => item.textContent.includes('Router')), 'PVE guest appears');
  assert.ok(calls.some(call => call.url === `/api/services/${pve.id}/pve/nodes`));
  assert.ok(calls.some(call => call.url === `/api/services/${pve.id}/pve/nodes/pve`));
  assert.ok([...document.querySelectorAll('.palette-item')].some(item => item.textContent.includes('Media')));
});

test('command palette searches services and containers and navigates with keyboard', async t => {
  const { document, window } = fixture(t, '#/', { initialServices: [testServices[0], nasService],
    extraFNOS: () => ({ data: nasDashboard }) });
  await until(() => document.querySelector('.topbar'), 'overview loaded');
  assert.ok(!document.querySelector('.palette-btn'), 'no visible search button');
  await until(() => {
    if (!document.querySelector('.palette'))
      document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
    return document.querySelector('.palette');
  }, 'palette opens with Cmd+K');
  const input = document.querySelector('.palette-input');
  await until(() => document.querySelector('.palette').textContent.includes('WebNAS'), 'containers loaded into palette');
  assert.equal(document.activeElement, input);
  const options = document.querySelectorAll('.palette-item');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  assert.equal(document.activeElement, options[options.length - 1]);
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  assert.equal(document.activeElement, input);
  let scrollBlock;
  options[1].scrollIntoView = ({ block }) => { scrollBlock = block; };
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  await until(() => scrollBlock === 'nearest' && options[1].getAttribute('aria-selected') === 'true', 'active option scrolled into view');
  setField(window, input, 'WebNAS');
  await until(() => document.querySelector('.palette-item')?.textContent.includes('WebNAS'), 'filter narrows to container');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await until(() => window.location.hash === '#/fnos/nas-1', 'enter jumps to fnOS page');
  assert.ok(!document.querySelector('.palette'));
  await until(() => document.querySelector('.fnos-panel'), 'NAS toolbar');
  const trigger = button(document.querySelector('.nav-actions'), '搜索');
  trigger.focus();
  document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  await until(() => document.querySelector('.palette'), 'palette reopens with Ctrl+K');
  setField(window, document.querySelector('.palette-input'), '不存在的东西');
  await until(() => document.querySelector('.palette-empty')?.textContent.includes('没有匹配的结果'), 'empty state');
  document.querySelector('.palette').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await until(() => !document.querySelector('.palette'), 'escape closes palette');
  assert.equal(document.activeElement, trigger);
});

test('fnOS docker batch restart skips locked containers and reports via toast', async t => {
  const data = structuredClone(nasDashboard);
  data.containers.push({ id: 'c'.repeat(64), name: 'MediaNAS', image: 'media:1', state: 'running', status: 'Up', locked: false });
  const power = [];
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService],
    extraFNOS: ({ url, payload }) => {
      if (url.endsWith('/dashboard')) return { data };
      if (url.endsWith('/power')) { power.push(payload); return { data: { status: 'accepted' }, status: 202 }; }
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel'), 'panel renders');
  const panel = document.querySelector('.fnos-panel');
  button(panel, 'Docker 容器').click();
  await until(() => panel.querySelector('.fnos-docker tbody tr'), 'docker rows render');
  assert.ok(button(panel, '异常 (0)'));
  assert.ok(button(panel, '已锁定 (1)'));
  panel.querySelector('input[aria-label="选择 WebNAS"]').click();
  panel.querySelector('input[aria-label="选择 MediaNAS"]').click();
  await until(() => panel.querySelector('.batch-bar')?.textContent.includes('已选 2 个'), 'batch bar appears');
  button(panel, '批量重启').click();
  await until(() => document.querySelector('dialog h2')?.textContent === '确认重启', 'batch confirmation');
  assert.match(document.querySelector('dialog').textContent, /1 个已核心锁定，将自动跳过/);
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => panel.querySelector('.toast')?.textContent.includes('跳过核心锁定 1 个'), 'toast summarizes skip');
  assert.equal(power.length, 1);
  assert.deepEqual(power[0], { action: 'restart', confirmed: true });
  assert.ok(calls.some(call => call.url.includes('/containers/' + 'c'.repeat(64) + '/power')));
  await until(() => !panel.querySelector('.batch-bar'), 'selection clears after batch operation');
});

test('fnOS select-all preserves hidden rows and batch start targets only stopped containers', async t => {
  let finish;
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService],
    extraFNOS: ({ url }) => {
      if (url.endsWith('/dashboard')) return { data: nasDashboard };
      if (url.endsWith('/power')) return new Promise(resolve => { finish = resolve; });
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel'), 'panel renders');
  const panel = document.querySelector('.fnos-panel');
  button(panel, 'Docker 容器').click();
  const header = () => panel.querySelector('thead .row-check');
  await until(header, 'container selection ready');
  panel.querySelector('[aria-label="选择 WebNAS"]').click();
  await until(() => header().indeterminate, 'partial selection');
  assert.ok(button(panel, '批量重启').disabled && button(panel, '批量停止').disabled);
  const search = panel.querySelector('[aria-label="搜索容器"]');
  setField(window, search, 'BackupNAS');
  await until(() => !header().indeterminate && !header().checked, 'hidden selection excluded from header');
  header().click();
  await until(() => panel.querySelector('.batch-bar').textContent.includes('已选 2 个'), 'add visible only');
  header().click();
  await until(() => panel.querySelector('.batch-names').textContent === 'WebNAS', 'remove visible only');
  setField(window, search, '');
  await until(() => header().indeterminate, 'partial selection restored');
  header().click();
  await until(() => header().checked && !header().indeterminate, 'all visible selected');
  button(panel, '批量启动').click();
  await until(() => document.querySelector('dialog[open]'), 'start confirmation');
  assert.equal(document.querySelector('dialog .modal-body p').textContent, 'BackupNAS');
  button(document.querySelector('dialog'), '确认操作').click();
  await until(() => finish && button(panel, '批量启动').disabled, 'pending batch');
  assert.ok([...panel.querySelectorAll('.row-check')].every(box => box.disabled));
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith('/power')).body), { action: 'start', confirmed: true });
  finish({ data: { status: 'accepted' }, status: 202 });
  await until(() => !panel.querySelector('.batch-bar') && !header().checked, 'completion clears selection');
});

for (const viewportWidth of [1280, 390]) {
  test('fnOS locked container logs, filtering and retry at ' + viewportWidth, async t => {
    const tails = [];
    const { document, window } = fixture(t, '#/fnos/nas-1', { viewportWidth, initialServices: [nasService],
      extraFNOS: ({ url, method }) => {
        if (url.endsWith('/dashboard')) return { data: nasDashboard };
        assert.equal(method, 'GET');
        const tail = tails.length ? 500 : 200;
        assert.equal(url, '/api/services/nas-1/fnos/containers/' + nasDockerID + '/logs?tail=' + tail);
        tails.push(tail);
        if (tails.length === 2) return { status: 502, data: { error: '日志鉴权失败' } };
        const logs = tails.length === 4 ? '' : 'ready\nERROR [a]\nerror [b]';
        return { data: { container_id: nasDockerID, logs, tail, lines: logs ? 3 : 0, truncated: tail === 500,
          fetched_at: nasDashboard.collected_at } };
      } });
    await until(() => document.querySelector('.fnos-panel'), 'NAS ready');
    const panel = document.querySelector('.fnos-panel');
    button(panel, 'Docker 容器').click();
    await until(() => panel.querySelector('.fnos-docker tbody tr'), 'containers ready');
    if (viewportWidth === 390) {
      button(await openGuestSheet(panel.querySelector('.vm-card')), '查看日志').click();
    } else {
      button(panel, 'WebNAS 更多操作').click();
      await until(() => panel.querySelector('[role=menu]'), 'desktop menu');
      button(panel.querySelector('[role=menu]'), '查看日志').click();
    }
    await until(() => document.querySelector('dialog[open] pre'), 'container logs loaded');
    assert.equal(document.querySelector('.action-sheet'), null);
    const dialog = document.querySelector('dialog');
    assert.match(dialog.textContent, /容器日志.*WebNAS/);
    const search = dialog.querySelector('input[type=search]');
    setField(window, search, 'error');
    await until(() => dialog.textContent.includes('命中 2 行'), 'case-insensitive local filter');
    assert.equal(dialog.querySelector('pre').textContent, 'ERROR [a]\nerror [b]');
    assert.equal(dialog.querySelectorAll('mark').length, 2);
    let copied;
    document.execCommand = command => {
      assert.equal(command, 'copy');
      copied = window.getSelection().toString();
      return true;
    };
    button(dialog, '复制日志').click();
    await until(() => copied === 'ERROR [a]\nerror [b]', 'copy visible lines without clipboard API');
    setField(window, search, 'missing');
    await until(() => dialog.textContent.includes('没有匹配的日志'), 'no filter matches');
    assert.ok(button(dialog, '复制日志').disabled);
    setField(window, search, '');
    const select = dialog.querySelector('select');
    assert.deepEqual([...select.options].map(option => option.value), ['100', '200', '500', '1000']);
    select.value = '500';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    await until(() => dialog.querySelector('[role=alert]')?.textContent.includes('日志鉴权失败'), 'request failed');
    assert.equal(dialog.querySelector('pre'), null);
    button(dialog, '重试').click();
    await until(() => dialog.querySelector('pre') && dialog.textContent.includes('已截断'), 'retry loaded');
    button(dialog, '刷新').click();
    await until(() => dialog.textContent.includes('暂无日志'), 'empty snapshot');
    assert.deepEqual(tails, [200, 500, 500, 500]);
    button(dialog, '关闭').click();
    await until(() => !document.querySelector('dialog'), 'logs closed');
  });
}

test('mobile container cards open compact sheets without intercepting selection or selected text', async t => {
  const { document, window } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService],
    extraFNOS: ({ url }) => {
      if (url.endsWith('/dashboard')) return { data: nasDashboard };
      assert.fail(url);
    } });
  await until(() => document.querySelector('.fnos-panel'), 'panel renders');
  const panel = document.querySelector('.fnos-panel');
  button(panel, 'Docker 容器').click();
  await until(() => panel.querySelector('.vm-card .sheet-open'), 'mobile cards render');
  const card = panel.querySelector('.vm-card');
  const checkbox = card.querySelector('.card-select input');
  checkbox.click();
  await until(() => checkbox.checked, 'container selected');
  assert.equal(document.querySelector('.action-sheet'), null, 'checkbox does not open sheet');
  card.querySelector('.card-select').click();
  await until(() => !checkbox.checked, 'label toggles container selection');
  assert.equal(document.querySelector('.action-sheet'), null, 'label does not open sheet');
  const selection = window.getSelection();
  selection.selectAllChildren(card.querySelector('.vm-name'));
  card.click();
  await delay(0);
  assert.equal(document.querySelector('.action-sheet'), null, 'selecting container text does not open sheet');
  selection.removeAllRanges();
  card.querySelector('.fnos-image').click();
  await until(() => document.querySelector('.action-sheet'), 'card body opens sheet');
  button(document.querySelector('.action-sheet'), '取消').click();
  await until(() => !document.querySelector('.action-sheet'), 'card sheet closed');
  const opener = card.querySelector('.sheet-open');
  assert.equal(opener.getAttribute('aria-label'), '操作 WebNAS');
  opener.focus();
  const sheet = await openGuestSheet(card);
  assert.match(sheet.textContent, /WebNAS/);
  assert.ok(button(sheet, '重启（锁定）').disabled);
  assert.ok(button(sheet, '停止（锁定）').disabled);
  assert.ok(!button(sheet, '解除核心锁定').disabled);
  assert.equal(document.activeElement, button(sheet, '解除核心锁定'));
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
  assert.equal(document.activeElement, button(sheet, '取消'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  await until(() => !document.querySelector('.action-sheet'), 'Escape closes sheet');
  assert.equal(document.activeElement, opener);
  opener.click();
  await until(() => document.querySelector('.action-sheet'), 'sheet reopens');
  button(document.querySelector('.action-sheet'), '解除核心锁定').click();
  await until(() => document.querySelector('dialog[open]'), 'confirmation replaces sheet');
  assert.ok(!document.querySelector('.sheet-backdrop'));
  button(document.querySelector('dialog'), '取消').click();
  await until(() => !document.querySelector('dialog, .sheet-backdrop'), 'no sheet behind confirmation');
});

const dockerImageA = 'sha256:' + 'a'.repeat(64);
const dockerImageB = 'sha256:' + 'b'.repeat(64);
const sharedImageContainers = [
  { id: 'a'.repeat(64), name: 'web', image: 'nginx:alpine', state: 'running', project: 'demo', locked: false },
  { id: 'b'.repeat(64), name: 'shared-worker', image: 'alias:v1', state: 'running', project: 'other-project', locked: false },
];
const dockerImages = [
  { id: dockerImageA, repo_tags: ['registry.example.test/team/nginx:alpine', 'alias:v1'], size: 2048, upgradable: true, container_count: 2, containers: sharedImageContainers },
  { id: dockerImageB, repo_tags: ['unused:latest'], size: 1024, upgradable: false, container_count: 0, containers: [] },
];
const updatePlan = { token: 'plan', requires_stop: true, blocked: false, images: [
  { reference: 'nginx:alpine', action: 'imageUpgrade', image_id: dockerImageA, containers: sharedImageContainers },
  { reference: 'redis:7', action: 'imagePull', containers: [] },
] };

test('fnOS image management filters, searches, confirms stop and protects deletion', async t => {
  let plan = structuredClone(updatePlan);
  let reject = true;
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService], extraFNOS: ({ url, payload }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/images')) return { data: dockerImages };
    if (url.endsWith('/preflight')) return { data: plan };
    if (url.endsWith('/upgrade')) {
      assert.deepEqual(payload, { confirmed: true, token: 'plan', stop_confirmed: true });
      if (reject) return { data: { error: '关联容器已变化，请重新预检' }, status: 409 };
      return { data: { status: 'accepted' }, status: 202 };
    }
    assert.fail(url);
  } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker 镜像').click();
  const panel = () => document.querySelector('.fnos-images');
  const rows = () => panel()?.querySelectorAll('tbody tr') ?? [];
  await until(() => rows().length === 2, 'images loaded');
  assert.ok(panel().querySelector('.image-cards .vm-card'));
  assert.equal(button(rows()[0], '删除').disabled, true);
  button(panel().querySelector('[aria-label="镜像筛选"]'), '未使用').click();
  await until(() => rows().length === 1 && rows()[0].textContent.includes('unused'), 'unused filter');
  button(panel().querySelector('[aria-label="镜像筛选"]'), '可升级').click();
  await until(() => rows().length === 1 && rows()[0].textContent.includes('nginx'), 'upgradable filter');
  button(panel().querySelector('[aria-label="镜像筛选"]'), '全部').click();
  const search = panel().querySelector('[aria-label="搜索镜像"]');
  for (const query of ['unused', 'latest', 'b'.repeat(20)]) {
    setField(window, search, query); search.dispatchEvent(new window.Event('input', { bubbles: true }));
    await until(() => rows().length === 1 && rows()[0].textContent.includes('unused'), 'search ' + query);
  }
  setField(window, search, ''); search.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => rows().length === 2, 'search reset');
  button(rows()[0], '升级').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => dialog()?.textContent.includes('other-project'), 'all affected containers');
  assert.match(dialog().textContent, /已有镜像升级（imageUpgrade）/);
  assert.match(dialog().textContent, /首次拉取（imagePull）/);
  assert.equal(button(dialog(), '确认更新').disabled, true);
  dialog().querySelector('input[type=checkbox]').click();
  await until(() => !button(dialog(), '确认更新').disabled, 'stop consent enables submit');
  button(dialog(), '确认更新').click();
  await until(() => dialog().textContent.includes('关联容器已变化'), '409 is visible');
  assert.equal(button(dialog(), '确认更新').disabled, true);
  reject = false;
  button(dialog(), '重新预检').click();
  await until(() => dialog().querySelector('input[type=checkbox]'), 'new preflight');
  assert.equal(dialog().querySelector('input[type=checkbox]').checked, false);
  dialog().querySelector('input[type=checkbox]').click();
  await until(() => !button(dialog(), '确认更新').disabled, 'fresh consent');
  button(dialog(), '确认更新').click();
  await until(() => !dialog() && panel().textContent.includes('正在更新镜像'), 'task shown');
  assert.equal(calls.filter(call => call.url.endsWith('/upgrade')).length, 2);
});

test('fnOS lock set through one service blocks image and Compose upgrades through its peer', async t => {
  const peer = { ...nasService, id: 'nas-peer', name: '同一台飞牛', url: nasService.url + '/' };
  const containers = structuredClone(sharedImageContainers);
  const worker = containers[1];
  for (const container of containers) container.state = 'exited';
  const source = 'services:\n  web:\n    image: nginx:alpine\n';
  const project = { name: 'demo', config_files: 'vol1/1000/demo/docker-compose.yml', status: 'created', task: '', containers: { running: 0, total: 1 } };
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService, peer], extraFNOS: ({ url, method, payload }) => {
    if (url.endsWith('/dashboard')) return { data: { ...nasDashboard, containers } };
    if (method === 'PUT' && url === `/api/services/nas-1/fnos/containers/${worker.id}/lock`) {
      assert.deepEqual(payload, { locked: true, confirmed: false });
      worker.locked = payload.locked;
      return { data: { locked: worker.locked } };
    }
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/images')) return { data: [{ ...dockerImages[0], containers }] };
    if (url.endsWith('/preflight') || url.includes('/pull-preflight?')) {
      return { data: { ...updatePlan, requires_stop: containers.some(c => c.state === 'running'), blocked: worker.locked, images: [{ ...updatePlan.images[0], containers }] } };
    }
    if (url.endsWith('/compose')) return { data: [project] };
    if (url.endsWith('/compose/demo')) return { data: { content: source, revision: 'rev' } };
    assert.fail(url);
  } });
  const dialog = () => document.querySelector('dialog[open]');
  const openContainers = async () => {
    await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
    button(document.querySelector('.fnos-panel'), 'Docker 容器').click();
    await until(() => document.querySelector('.fnos-docker tbody tr'), 'containers loaded');
    return row(document, worker.name);
  };
  await openContainers();
  await openGuestSheet(document.querySelectorAll('.vm-cards .vm-card')[1]);
  button(document.querySelector('.action-sheet'), '核心锁定').click();
  await until(dialog, 'confirm lock');
  button(dialog(), '确认操作').click();
  await until(() => worker.locked && !dialog(), 'locked through first service');
  window.location.hash = '#/fnos/nas-peer';
  await until(() => document.querySelector('.fnos-panel h1')?.textContent.includes(peer.name), 'opened peer');
  await openContainers();
  await openGuestSheet(document.querySelectorAll('.vm-cards .vm-card')[1]);
  assert.equal(button(document.querySelector('.action-sheet'), '启动（锁定）').disabled, true);
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker 镜像').click();
  await until(() => document.querySelector('.image-table tbody tr'), 'images loaded');
  assert.match(document.querySelector('.image-table .image-associations').textContent, /shared-worker.*核心锁定/);
  assert.equal(button(document.querySelector('.image-table tbody tr'), '删除').disabled, true);
  assert.equal(button(document.querySelector('.image-cards .vm-card'), '删除').disabled, true);
  button(document.querySelector('.image-table tbody tr'), '升级').click();
  await until(() => dialog()?.querySelector('[role=alert]')?.textContent.includes('核心锁定'), 'lock alert');
  assert.equal(button(dialog(), '确认更新').disabled, true);
  assert.equal(dialog().querySelector('input[type=checkbox]'), null);
  button(dialog(), '取消').click();
  // A different container starts before Compose requests a fresh preflight.
  containers[0].state = 'running';
  project.containers.running = 1;
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker Compose').click();
  await until(() => document.querySelector('.fnos-compose select')?.options.length === 2, 'project list');
  const select = document.querySelector('.fnos-compose select'); select.value = 'demo'; select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.compose-editor')?.value === source, 'source');
  button(document.querySelector('.fnos-compose'), '更新镜像').click();
  await until(() => dialog()?.querySelector('[role=alert]')?.textContent.includes('核心锁定'), 'Compose lock alert');
  assert.equal(button(dialog(), '确认更新').disabled, true);
  assert.equal(dialog().querySelector('input[type=checkbox]').disabled, true);
  const preflights = calls.filter(call => call.url.includes('preflight'));
  assert.equal(preflights.length, 2);
  assert.ok(preflights.every(call => call.url.startsWith('/api/services/nas-peer/fnos/')));
  assert.equal(calls.some(call => call.method === 'POST'), false);
});

test('fnOS image removal and prune require confirmation and refresh after success', async t => {
  let images = structuredClone(dockerImages);
  images[0].containers.forEach(c => { c.state = 'exited'; c.locked = true; });
  const { document, calls } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService], extraFNOS: ({ url, payload }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/images')) return { data: images };
    if (url.endsWith('/remove')) { assert.deepEqual(payload, { confirmed: true }); images = images.slice(0, 1); return { data: { status: 'ok' } }; }
    if (url.endsWith('/prune')) { assert.deepEqual(payload, { confirmed: true }); return { data: { status: 'ok' } }; }
    assert.fail(url);
  } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker 镜像').click();
  const panel = () => document.querySelector('.fnos-images');
  await until(() => panel()?.querySelectorAll('tbody tr').length === 2, 'images');
  assert.equal(button(panel(), '清理未使用镜像').disabled, false);
  assert.equal(button(panel().querySelector('tbody tr'), '删除').disabled, true);
  button(panel().querySelectorAll('tbody tr')[1], '删除').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(dialog, 'remove dialog');
  assert.equal(calls.some(call => call.url.endsWith('/remove')), false);
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'cancel removal');
  button(panel().querySelectorAll('tbody tr')[1], '删除').click();
  await until(dialog, 'remove dialog again'); button(dialog(), '确认删除').click();
  await until(() => !dialog() && panel().querySelectorAll('tbody tr').length === 1, 'delete refresh');
  assert.match(document.querySelector('.toast.success').textContent, /镜像已删除/);
  button(panel(), '清理未使用镜像').click();
  await until(dialog, 'prune confirmation');
  assert.equal(calls.some(call => call.url.endsWith('/prune')), false);
  button(dialog(), '确认删除').click();
  await until(() => !dialog() && document.querySelector('.toasts')?.textContent.includes('未使用镜像清理完成'), 'pruned');
  assert.deepEqual(auditURLs(calls), []);
});

test('fnOS image task polling errors do not block operations or replace a list error', async t => {
  let listFails = false, taskFails = true;
  const { document, intervals } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService], extraFNOS: ({ url }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return taskFails ? { status: 502, data: { error: 'task failed' } } : { data: null };
    if (url.endsWith('/images')) return listFails ? { status: 502, data: { error: 'list failed' } } : { data: dockerImages };
    assert.fail(url);
  } });
  Object.defineProperty(document, 'hidden', { value: false });
  await until(() => document.querySelector('[aria-label="NAS 视图"]'), 'NAS ready');
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker 镜像').click();
  const panel = () => document.querySelector('.fnos-images');
  await until(() => panel()?.textContent.includes('task failed') && panel().querySelectorAll('tbody tr').length === 2, 'task failure');
  const unused = row(panel(), 'unused:latest');
  const actions = [button(unused, '升级'), button(unused, '删除'), button(panel(), '清理未使用镜像')];
  assert.ok(actions.every(action => !action.disabled));
  listFails = true;
  button(panel(), '刷新镜像').click();
  await until(() => panel().textContent.includes('list failed'), 'list error');
  const tick = [...intervals.values()].find(timer => timer.ms === 2_000).callback;
  taskFails = false; tick();
  await until(() => !panel().textContent.includes('task failed'), 'task recovered');
  taskFails = true; tick();
  await until(() => panel().textContent.includes('task failed'), 'task failed again');
  assert.match(panel().textContent, /list failed/);
  assert.ok(actions.every(action => action.disabled));
});

test('fnOS image prune failure refreshes the list and shows the mapped Docker error', async t => {
  let images = structuredClone(dockerImages);
  let pruneFailed = false;
  const { document, calls } = fixture(t, '#/fnos/nas-1', { initialServices: [nasService], extraFNOS: ({ url, method, payload }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/images')) return { data: images };
    if (url.endsWith('/prune')) {
      assert.deepEqual(payload, { confirmed: true });
      images = images.slice(0, 1);
      pruneFailed = true;
      return { data: { error: 'Docker处理异常，请确认服务是否正常' }, status: 502 };
    }
    assert.fail(url);
  } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker 镜像').click();
  const panel = () => document.querySelector('.fnos-images');
  await until(() => panel()?.querySelectorAll('tbody tr').length === 2, 'initial images');
  button(panel(), '清理未使用镜像').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(dialog, 'prune confirmation');
  button(dialog(), '确认删除').click();
  await until(() => pruneFailed && calls.filter(call => call.url.endsWith('/images')).length >= 2 && dialog()?.querySelector('[role="alert"]'), 'failed prune refresh');
  assert.match(dialog().textContent, /Docker处理异常，请确认服务是否正常/);
  assert.equal(panel().querySelectorAll('tbody tr').length, 1);
  assert.equal(panel().querySelectorAll('[role="alert"]').length, 1);
  button(dialog(), '取消').click();
  await until(() => !dialog(), 'close prune error');
  assert.doesNotMatch(panel().textContent, /Docker处理异常/);
  button(panel(), '清理未使用镜像').click();
  await until(dialog, 'reopen prune');
  assert.ok(!dialog().querySelector('[role="alert"]'));
});

test('fnOS Compose directory picker browses, rejects existing Compose and creates a child', async t => {
  const free = '/vol1/1000/new-app'; let created = false;
  const { document, window, calls } = fixture(t, '#/fnos/nas-1', { viewportWidth: 390, initialServices: [nasService], extraFNOS: ({ url, method, payload }) => {
    if (url.endsWith('/dashboard')) return { data: nasDashboard };
    if (url.endsWith('/compose-task')) return { data: null };
    if (url.endsWith('/compose')) return { data: [] };
    if (url.endsWith('/directories') && method === 'POST') {
      assert.deepEqual(payload, { path: '/vol1/1000', name: 'new-app' }); created = true; return { data: { path: free }, status: 201 };
    }
    if (url.includes('/directories?')) {
      const path = new URL(url, 'http://localhost').searchParams.get('path');
      const dirs = path === '' ? [{ name: 'vol1', path: '/vol1' }] : path === '/vol1' ? [{ name: '1000', path: '/vol1/1000' }] : path === '/vol1/1000' ? [{ name: 'existing', path: '/vol1/1000/existing', reason: '已有 Compose · demo', selectable: false }] : [];
      return { data: { path, current: path ? { path, selectable: path === free && created, reason: path.endsWith('existing') ? '已有 Compose · demo' : undefined } : undefined, directories: dirs } };
    }
    assert.fail(url);
  } });
  await until(() => document.querySelector('.fnos-panel')?.textContent.includes('已连接'), 'NAS ready');
  button(document.querySelector('[aria-label="NAS 视图"]'), 'Docker Compose').click();
  await until(() => document.querySelector('.compose-directory-field'), 'new Compose');
  button(document.querySelector('.fnos-compose'), '浏览目录…').click();
  const dialog = () => document.querySelector('dialog[open]');
  await until(() => dialog()?.querySelector('[aria-label="打开目录 vol1"]'), 'volumes');
  assert.equal(button(dialog(), '选择此目录').disabled, true);
  button(dialog(), '打开目录 vol1').click();
  await until(() => dialog().querySelector('[aria-label="打开目录 1000"]'), 'volume children');
  button(dialog(), '打开目录 1000').click();
  await until(() => dialog().textContent.includes('已有 Compose · demo'), 'existing Compose badge');
  button(dialog(), '打开目录 existing').click();
  await until(() => dialog().querySelector('.directory-selected').textContent.endsWith('/existing'), 'existing directory opened');
  assert.equal(button(dialog(), '选择此目录').disabled, true);
  button(dialog(), '返回上级').click();
  await until(() => dialog().querySelector('.directory-selected').textContent === '/vol1/1000', 'back parent');
  button(dialog(), '刷新目录').click();
  await delay(0);
  await until(() => !button(dialog(), '新建子目录').disabled, 'refreshed');
  button(dialog(), '新建子目录').click();
  await until(() => dialog().querySelector('.directory-create input'), 'create form');
  const input = dialog().querySelector('.directory-create input');
  setField(window, input, '../escape'); input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => button(dialog(), '创建目录').disabled, 'invalid child rejected');
  setField(window, input, 'new-app'); input.dispatchEvent(new window.Event('input', { bubbles: true }));
  await until(() => !button(dialog(), '创建目录').disabled, 'valid name');
  button(dialog(), '创建目录').click();
  await until(() => !button(dialog(), '选择此目录').disabled, 'new child selectable');
  assert.equal(dialog().querySelector('.directory-selected').textContent, free);
  button(dialog(), '选择此目录').click();
  await until(() => !dialog(), 'picker closed');
  assert.equal(document.querySelector('.compose-directory-field input').value, free);
  assert.equal(calls.filter(call => call.url.endsWith('/directories') && call.method === 'POST').length, 1);

});

test('overview skips overlapping system requests on timer and visibility return', async t => {
  const { promise: holdSystem, resolve: releaseSystem } = Promise.withResolvers();
  const { window, document, intervals, calls } = fixture(t, '#/', { holdSystem, initialServices: [] });
  const count = url => calls.filter(call => call.url === url).length;
  await until(() => count('/api/system') === 1, 'initial system request started');
  const poll = [...intervals.values()].find(item => item.ms === 15_000);
  poll.callback();
  for (const hidden of [true, false]) {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event('visibilitychange'));
  }
  assert.equal(count('/api/services'), 3);
  assert.equal(count('/api/overview/widgets'), 2);
  assert.equal(count('/api/system'), 1);

  releaseSystem();
  await until(() => document.querySelector('.system-panel')?.textContent.includes('10%'), 'first system response rendered');
  poll.callback();
  assert.equal(count('/api/system'), 2);
});

test('overview polling pauses while hidden and reloads widgets only on visibility return', async t => {
  const { document, intervals, calls } = fixture(t, '#/');
  await until(() => calls.some(call => call.url === '/api/system') && calls.some(call => call.url === '/api/overview/widgets'), 'initial overview loaded');
  const polls = [...intervals.values()].filter(item => item.ms === 15_000);
  const count = url => calls.filter(call => call.url === url).length;
  const initial = { services: count('/api/services'), widgets: count('/api/overview/widgets'), system: count('/api/system') };
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  polls.forEach(poll => poll.callback());
  await delay(20);
  assert.deepEqual({ services: count('/api/services'), widgets: count('/api/overview/widgets'), system: count('/api/system') }, initial);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new document.defaultView.Event('visibilitychange'));
  await until(() => count('/api/services') > initial.services && count('/api/overview/widgets') > initial.widgets && count('/api/system') > initial.system, 'visibility return refreshed overview');
  await until(() => document.querySelector('.system-panel')?.textContent.includes('20%'), 'visibility refresh completed before the next tick');
  const visible = { services: count('/api/services'), widgets: count('/api/overview/widgets'), system: count('/api/system') };
  polls.forEach(poll => poll.callback());
  await until(() => count('/api/services') > visible.services && count('/api/system') > visible.system, 'visible polling refreshed services and system');
  assert.equal(count('/api/overview/widgets'), visible.widgets);
});

const backup = {
  schema_version: 1, exported_at: '2026-12-28T00:05:00+08:00',
  services: ['迁入的第一台', '新增设备'].map((name, i) => ({
    id: i ? 'new' : 'pve-1', name, group: '机柜', url: i ? 'https://pve1.invalid:8006' : testServices[0].url, external_url: '',
    adapter_type: 'pve', auth_mode: 'token', probe_type: 'http', insecure_skip_verify: false, description: '', sort_order: i,
  })),
  groups: ['机柜', '机房', '空分组'], pinned_ids: ['new'], locks: ['v2/pve/https:%2F%2Fpve1.invalid:8006/qemu/100'],
  overview_widgets: { trigger: 'sparse', customized: true, widgets: [
    { id: 'new-card', kind: 'service_card', service_id: 'new', title: '新增设备', span: '1' },
    { id: 'note', kind: 'custom_notes', title: '迁入的备忘', span: 'full', notes: [{ label: '位置', text: '新机房' }] },
  ], mobile_customized: true, mobile_widgets: [
    { id: 'mobile', kind: 'service_card', service_id: 'new', title: '新增设备', span: '1' },
    { id: 'mobile-host', kind: 'host_summary', title: '主机', span: '1' },
  ] },
  telegram: { enabled: false, commands_enabled: false, allow_control: false, chat_id: '', api_base: '', failure_threshold: 2, notify_recovery: true },
};

async function openBackup(document) {
  const settings = await openSettings(document);
  button(settings, '备份与迁移').click();
  await until(() => settings.querySelector('.backup-body'), 'backup panel opens');
  assert.equal(button(settings, '备份与迁移').getAttribute('aria-selected'), 'true');
  assert.equal(document.querySelectorAll('dialog').length, 1);
  return settings;
}

test('backup opens from settings and Ctrl/Cmd+K and downloads a dated JSON export', async t => {
  const { window, document, calls } = fixture(t, '#/', { backup });
  await until(() => document.querySelector('.service-card'), 'services loaded');
  const dialog = await openBackup(document);
  let blob, download, revoked;
  window.URL.createObjectURL = value => { blob = value; return 'blob:backup'; };
  window.URL.revokeObjectURL = url => { revoked = url; };
  window.HTMLAnchorElement.prototype.click = function () { download = { href: this.href, name: this.download }; };
  button(dialog, '下载 JSON').click();
  await until(() => download, 'download triggered');
  assert.deepEqual(calls.filter(c => c.url === '/api/config/export').map(c => c.method), ['GET']);
  assert.deepEqual(download, { href: 'blob:backup', name: 'landeck-config-20261228.json' });
  assert.equal(blob.type, 'application/json');
  assert.equal(blob.size, Buffer.byteLength(JSON.stringify(backup)));
  assert.equal(revoked, download.href);
  for (const modifier of ['ctrlKey', 'metaKey']) {
    button(document.querySelector('.settings-modal[open]'), '取消').click();
    await until(() => !document.querySelector('dialog[open]'), 'backup closed');
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', [modifier]: true, bubbles: true }));
    await until(() => document.querySelector('.palette'), 'command palette opened');
    const command = [...document.querySelectorAll('.palette-item')].find(item => item.querySelector('.palette-label')?.textContent === '备份与迁移');
    assert.ok(command, 'missing backup command');
    command.click();
    await until(() => document.querySelector('.settings-modal[open] .backup-body'), 'command opens backup');
    assert.equal(button(document.querySelector('.settings-modal'), '备份与迁移').getAttribute('aria-selected'), 'true');
    assert.ok(!document.querySelector('.palette'));
  }
});

for (const importFailure of ['', '导入暂不可用']) {
  test(`backup import blocks closing and tab changes until ${importFailure ? 'failure' : 'refresh completes'}`, async t => {
    const { promise: holdImport, resolve: releaseImport } = Promise.withResolvers();
    const { promise: holdImportedConfig, resolve: releaseConfig } = Promise.withResolvers();
    t.after(() => { releaseImport(); releaseConfig(); });
    const { window, document, calls } = fixture(t, '#/', { backup, holdImport, holdImportedConfig, importFailure });
    await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
    const settings = await openBackup(document);
    window.innerWidth = 390;
    window.dispatchEvent(new window.Event('resize'));
    await until(() => settings.querySelector('.settings-back'), 'mobile backup page shown');
    await backToSettings(settings);
    window.innerWidth = 768;
    window.dispatchEvent(new window.Event('resize'));
    await until(() => settings.querySelector('.backup-body'), 'desktop backup restored from mobile list');
    const picker = settings.querySelector('input[type=file]');
    Object.defineProperty(picker, 'files', { value: [new File([JSON.stringify(backup)], 'migration.json')] });
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await until(() => settings.querySelector('.backup-preview'), 'backup preview loaded');
    const assertProtected = () => {
      assert.ok(button(settings, '关闭').disabled);
      assert.ok(button(settings, settings.querySelector('.success') ? '完成' : '取消').disabled);
      for (const tab of settings.querySelectorAll('[role=tab]')) {
        assert.ok(tab.disabled);
        tab.click();
      }
      const event = new window.Event('cancel', { cancelable: true });
      settings.dispatchEvent(event);
      assert.ok(event.defaultPrevented, 'native Escape dismissal is prevented');
      settings.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      button(settings, '关闭').click();
      button(settings, '常规与排序').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      assert.equal(button(settings, '备份与迁移').getAttribute('aria-selected'), 'true');
      assert.equal(document.querySelector('dialog[open]'), settings);
      assert.equal(document.querySelectorAll('dialog').length, 1);
      assert.deepEqual(auditURLs(calls), []);
    };
    button(settings, '合并导入').click();
    await until(() => calls.some(call => call.url === '/api/config/import'), 'import started');
    assertProtected();
    await assertMobileSettingsBusy(window, settings, '备份与迁移');
    assert.equal(button(settings, '正在导入…').disabled, true);
    releaseImport();
    if (importFailure) {
      await until(() => settings.querySelector('[role=alert]')?.textContent.includes(importFailure) && !button(settings, '关闭').disabled, 'failure releases the busy guard');
      assert.equal(button(settings, '合并导入').disabled, false, 'failed import can be retried');
    } else {
      await until(() => settings.querySelector('.success')?.textContent.includes('导入成功'), 'server accepted import');
      assertProtected();
      releaseConfig();
      await until(() => !button(settings, '关闭').disabled, 'guard lasts through configuration refresh');
    }
    assert.ok([...settings.querySelectorAll('[role=tab]')].every(tab => !tab.disabled));
    button(settings, '常规与排序').click();
    await until(() => settings.querySelector('.service-order'), 'tab switching restored');
    settings.dispatchEvent(new window.Event('cancel', { cancelable: true }));
    await until(() => !document.querySelector('dialog'), 'Escape closing restored');
  });
}

test('backup import refreshes an unchanged PVE card binding', async t => {
  const { window, document, guests, widgetLayout } = fixture(t, '#/', { backup, initialServices: [testServices[0]] });
  const card = () => document.querySelector('#service-card-pve-1');
  await until(() => card()?.textContent.includes('1 / 2'), 'initial PVE card');
  const dialog = await openBackup(document);
  const picker = dialog.querySelector('input[type=file]');
  const config = { ...backup, overview_widgets: widgetLayout() };
  Object.defineProperty(picker, 'files', { value: [new File([JSON.stringify(config)], 'migration.json')] });
  picker.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => dialog.querySelector('.backup-preview'), 'backup preview loaded');
  guests[1].status = 'running';
  button(dialog, '合并导入').click();
  await until(() => card()?.textContent.includes('2 / 2'), 'import refreshed the same PVE card');
});

for (const mode of ['merge', 'replace']) {
  test(`backup previews local JSON, confirms ${mode} and refreshes services and home layout`, async t => {
    const { window, document, calls } = fixture(t, '#/', { backup, initialServices: [testServices[0]],
      initialWidgets: { trigger: 'sparse', customized: false, widgets: [] } });
    await until(() => document.querySelector('.service-card h3')?.textContent === '第一台', 'initial layout loaded');
    const dialog = await openBackup(document);
    const imports = () => calls.filter(call => call.url === '/api/config/import');
    assert.ok(button(dialog, '合并导入').disabled);
    const picker = dialog.querySelector('input[type="file"]');
    const file = new File([JSON.stringify(backup)], 'migration.json', { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file] });
    picker.dispatchEvent(new window.Event('change', { bubbles: true }));
    await until(() => dialog.querySelector('.backup-preview'), 'backup preview loaded');
    assert.match(dialog.textContent, /migration\.json/);
    const preview = [...dialog.querySelectorAll('.backup-preview div')].map(row =>
      [row.querySelector('dt').textContent, row.querySelector('dd').textContent]);
    assert.deepEqual(preview, [['服务', '2'], ['分组', '3'], ['首页模块', '4'], ['核心锁', '1']]);
    assert.ok(dialog.querySelector('input[value="merge"]').checked);
    assert.equal(imports().length, 0, 'preview is local');
    const replace = mode === 'replace';
    if (replace) {
      dialog.querySelector('input[value="replace"]').click();
      await until(() => dialog.querySelector('input[type="checkbox"]'), 'replacement warning shown');
      const submit = button(dialog, '确认覆盖导入');
      assert.ok(submit.disabled);
      submit.click();
      assert.equal(imports().length, 0, 'cannot submit before confirmation');
      dialog.querySelector('input[type="checkbox"]').click();
      await until(() => !submit.disabled, 'confirmation enables replacement');
    }
    const submit = button(dialog, replace ? '确认覆盖导入' : '合并导入');
    assert.equal(submit.disabled, false);
    submit.click();
    await until(() => dialog.querySelector('[role="status"]')?.textContent.includes('导入成功'), 'import result displayed');
    assert.equal(imports().length, 1);
    const [post] = imports();
    assert.equal(post.method, 'POST');
    assert.deepEqual(JSON.parse(post.body), { mode, confirmed: replace, config: backup });
    const result = dialog.querySelector('[role="status"]').textContent;
    assert.ok(result.includes(replace ? '新增 1 项，跳过 0 项，更新 1 项' : '新增 1 项，跳过 1 项，更新 0 项'));
    assert.match(result, /3 个分组、1 个核心锁/);
    assert.match(result, /1 个适配器需补填凭证/);
    for (const url of ['/api/services', '/api/overview/widgets']) {
      assert.ok(calls.slice(calls.indexOf(post) + 1).some(call => call.method === 'GET' && call.url === url), `refetch ${url}`);
    }
    await until(() => document.querySelector('.home-shell')?.textContent.includes('迁入的备忘') &&
      document.querySelector('.service-card h3')?.textContent === '新增设备', 'new home layout rendered');
    assert.deepEqual(auditURLs(calls.slice(calls.indexOf(post) + 1)), []);
    button(dialog, '关闭').click();
    await until(() => !document.querySelector('dialog'), 'backup closed');
    const list = await openSorting(document);
    assert.deepEqual([...list.querySelectorAll('.order-name')].map(node => node.textContent),
      [replace ? '迁入的第一台' : '第一台', '新增设备']);
  });
}

test('Telegram notification panel opens from settings and the command palette, saves and tests', async t => {
  const app = fixture(t);
  const { document, window, calls } = app;
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  const header = document.querySelector('.app-header');
  assert.doesNotMatch(document.querySelector('.topbar').textContent, /通知/);
  assert.doesNotMatch(header.querySelector('nav').textContent, /通知/);
  const settings = await openSettings(document);
  const notify = button(settings, 'Telegram 通知');
  notify.focus();
  notify.click();
  await until(() => settings.querySelector('.notify-body input[type="password"]'), 'notification form loaded');
  const dialog = document.querySelector('dialog[open]');
  assert.equal(dialog, settings);
  assert.equal(document.querySelectorAll('dialog').length, 1);
  assert.equal(dialog.querySelector('h2').textContent, '设置');
  assert.equal(notify.getAttribute('aria-selected'), 'true');
  assert.match(dialog.textContent, /默认使用官方地址；如无法直连可填写自建反代地址。/);
  const field = label => [...dialog.querySelectorAll('label')].find(item => item.textContent.trim().startsWith(label))?.querySelector('input');
  const type = (input, value) => {
    const prototype = window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const token = field('Bot Token');
  assert.equal(token.getAttribute('placeholder'), '已保存，留空保持不变');
  type(token, '12345:test-token');
  type(field('Chat ID'), '-100123');
  type(field('连续失败次数阈值'), '3');
  const enabled = [...dialog.querySelectorAll('label')].find(item => item.textContent.includes('启用 Telegram 故障通知')).querySelector('input');
  enabled.click();
  button(dialog, '发送测试').click();
  await until(() => calls.some(call => call.url === '/api/notify/telegram/test' && call.method === 'POST'), 'notification test sent');
  const testCall = calls.find(call => call.url === '/api/notify/telegram/test' && call.method === 'POST');
  assert.equal(JSON.parse(testCall.body).bot_token, '12345:test-token');
  await until(() => [...dialog.querySelectorAll('button')].some(item => item.textContent.trim() === '发送测试' && !item.disabled), 'notification test finished');
  button(dialog, '保存').click();
  await until(() => calls.some(call => call.url === '/api/notify/telegram' && call.method === 'PUT'), 'notification config saved');
  const saveCall = calls.find(call => call.url === '/api/notify/telegram' && call.method === 'PUT');
  const saved = JSON.parse(saveCall.body);
  assert.equal(saved.bot_token, '12345:test-token');
  assert.equal(saved.chat_id, '-100123');
  assert.equal(saved.failure_threshold, 3);
  await until(() => [...dialog.querySelectorAll('button')].some(item => item.textContent.trim() === '保存' && !item.disabled), 'notification config save finished');
  dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('dialog[open]'), 'notification modal closed');
  assert.equal(document.activeElement, button(header, '设置'));

  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
  await until(() => document.querySelector('.palette'), 'command palette opened');
  const notifyCommand = [...document.querySelectorAll('.palette-item')].find(item => item.querySelector('.palette-label')?.textContent === '配置 Telegram 通知');
  assert.ok(notifyCommand, 'missing Telegram command');
  notifyCommand.click();
  await until(() => document.querySelector('.settings-modal[open] .notify-body'), 'command palette opens notification panel');
  assert.equal(button(document.querySelector('.settings-modal'), 'Telegram 通知').getAttribute('aria-selected'), 'true');
});

test('Telegram resource thresholds can be preset, validated and reopened with a disabled metric', async t => {
  const { document, window, calls } = fixture(t, '#/', { viewportWidth: 375 });
  const open = async () => {
    const settings = await openSettings(document);
    button(settings, 'Telegram 通知').click();
    await until(() => settings.querySelector('.notify-body input[type="password"]'), 'notification settings loaded');
    return settings;
  };
  const field = text => [...document.querySelectorAll('.notify-section label')]
    .find(label => label.textContent.trim().startsWith(text)).querySelector('input');
  const type = (label, value) => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const dialog = await open();
  const toggle = '启用宿主机资源阈值告警';
  const labels = ['CPU 告警阈值', '内存告警阈值', '存储告警阈值', '连续超标次数', '告警冷却时间'];
  assert.match(dialog.textContent, /开启 Telegram 故障通知后才会开始巡检/);
  assert.equal(field(toggle).checked, false);
  assert.deepEqual(labels.map(label => field(label).value), ['90', '90', '85', '2', '60']);
  assert.deepEqual(labels.map(label => [field(label).min, field(label).max]),
    [['0', '99'], ['0', '99'], ['0', '99'], ['1', '10'], ['5', '1440']]);
  field(toggle).click();
  type(labels[0], '49');
  assert.equal(button(dialog, '保存').disabled, true);
  assert.match(dialog.querySelector('[role=alert]').textContent, /50 到 99/);
  for (const label of labels.slice(0, 3)) type(label, '0');
  assert.match(dialog.querySelector('[role=alert]').textContent, /至少保留一项/);
  const values = ['0', '80', '99', '4', '120'];
  labels.forEach((label, index) => type(label, values[index]));
  button(dialog, '保存').click();
  await until(() => dialog.querySelector('[role=status]')?.textContent.includes('已保存'), 'resource settings saved');
  const saved = JSON.parse(calls.find(call => call.url === '/api/notify/telegram' && call.method === 'PUT').body);
  assert.equal(saved.enabled, false);
  assert.equal(saved.resource_alert_enabled, true);
  assert.deepEqual([saved.cpu_threshold, saved.memory_threshold, saved.storage_threshold,
    saved.resource_consecutive, saved.resource_cooldown_minutes], values.map(Number));
  dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('dialog[open]'), 'settings closed');
  await open();
  assert.equal(field(toggle).checked, true);
  assert.deepEqual(labels.map(label => field(label).value), values);
});

test('Telegram bot commands work independently of alerts, restore controls and clear them on disable', async t => {
  const { document, window, calls } = fixture(t);
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  const open = async () => {
    button(await openSettings(document), 'Telegram 通知').click();
    await until(() => document.querySelector('.settings-modal[open] .notify-body input[type="password"]'), 'bot config loaded');
    const dialog = document.querySelector('.settings-modal[open]');
    const field = text => [...dialog.querySelectorAll('label')].find(label => label.textContent.trim().startsWith(text)).querySelector('input');
    return { dialog, commands: field('启用 Telegram Bot 双向命令'), control: field('允许通过 Bot 执行设备控制'), chat: field('Chat ID') };
  };
  const save = async dialog => {
    button(dialog, '保存').click();
    await until(() => dialog.querySelector('[role=status]')?.textContent.includes('已保存'), 'saved bot settings');
    return JSON.parse(calls.filter(call => call.url === '/api/notify/telegram' && call.method === 'PUT').at(-1).body);
  };
  const first = await open();
  assert.match(first.dialog.textContent, /\/status、\/probe、\/pve、\/nas、\/ros、\/help/);
  assert.match(first.dialog.textContent, /核心锁.*二次确认/);
  assert.equal(first.commands.checked, false);
  assert.equal(first.control.disabled, true);
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(first.chat, '-100123');
  first.chat.dispatchEvent(new window.Event('input', { bubbles: true }));
  first.commands.click();
  assert.equal(first.control.disabled, false);
  assert.equal(first.control.checked, false);
  first.control.click();
  const enabled = await save(first.dialog);
  assert.equal(enabled.enabled, false);
  assert.equal(enabled.commands_enabled, true);
  assert.equal(enabled.allow_control, true);
  assert.equal(enabled.bot_token, '');
  first.dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('dialog[open]'), 'notification settings closed');
  const next = await open();
  assert.equal(next.commands.checked, true);
  assert.equal(next.control.checked, true);
  next.commands.click();
  assert.equal(next.control.disabled, true);
  assert.equal(next.control.checked, false);
  next.commands.click();
  assert.equal(next.control.checked, false, 're-enabling must not restore a previous control grant');
  next.commands.click();
  const disabled = await save(next.dialog);
  assert.equal(disabled.commands_enabled, false);
  assert.equal(disabled.allow_control, false);
});

const linuxService = { ...testServices[0], id: 'linux-1', name: '机房主机', adapter_type: 'linux', auth_mode: 'ssh_key',
  url: 'ssh://server.invalid', insecure_skip_verify: false, probe_type: 'tcp', ssh_host_fingerprint: 'SHA256:' + 'A'.repeat(43) };
function linuxDashboard() {
  return {
    host: { hostname: 'node-1', os: 'Debian 12', arch: 'x86_64', kernel: '6.1.0', uptime: 86460, loadavg: [1, 2, 3],
      cpu_percent: 23.5, cpu_cores: 8, memory: { used: 2 ** 30, total: 4 * 2 ** 30 }, swap: { used: 0, total: 1024 }, host_locked: false },
    disks: [{ device: '/dev/vda1', mount: '/', fstype: 'ext4', used: 2 ** 30, total: 8 * 2 ** 30 }],
    interfaces: [{ name: 'eth0', rx_rate: 2048, tx_rate: 1024, rx_bytes: 4096, tx_bytes: 2304 }],
    systemd: [
      { unit: 'sshd.service', description: 'SSH server', load: 'loaded', active: 'active', sub: 'running', locked: false },
      { unit: 'web.service', description: 'HTTP server', load: 'loaded', active: 'failed', sub: 'failed', locked: false },
    ],
    docker: { available: true, containers: [{ id: 'abc123', name: 'wiki', image: 'wiki:1', state: 'running', status: 'Up 2 hours', locked: false }] },
    processes: [{ pid: 1, user: 'root', command: 'init', cpu: 1, mem: 0, rss_bytes: 42 },
      { pid: 47, user: 'www', command: 'worker', cpu: 2, mem: 5, rss_bytes: 2048 }],
    ports: [{ proto: 'tcp', local: '0.0.0.0:22', process: 'sshd', pid: 42 }], warnings: [],
  };
}

test('navigation labels pending, disabled and offline probes on desktop and mobile', async t => {
  for (const viewportWidth of [1024, 375]) {
    const { document } = fixture(t, '#/linux/linux-1', { viewportWidth, extraLinux: () => ({ data: linuxDashboard() }),
      initialServices: [linuxService, { ...linuxService, id: 'disabled', name: '备机', probe_type: 'none' },
        { ...linuxService, id: 'down', name: '开发机', probe: { status: 'offline' } },
        { ...linuxService, id: 'up', name: '在线主机', probe: { status: 'online' } }],
    });
    await until(() => document.querySelector('.linux-panel'), 'Linux ready');
    const choices = await openNavigation(document, 'Linux');
    assert.deepEqual([...choices.querySelectorAll('button')].map(b => b.textContent),
      ['机房主机待探活', '备机未探活', '开发机离线', '在线主机']);
    assert.ok(button(choices, '机房主机').querySelector('.stopped .dot'));
    assert.ok(button(choices, '机房主机').querySelector('small + svg'));
    assert.ok(button(choices, '备机').querySelector('.stopped .dot'));
    assert.ok(button(choices, '开发机').querySelector('.offline .dot'));
    assert.ok(button(choices, '在线主机').querySelector('[title=在线] .dot'));
  }
});

test('saving another Linux host probes just that host and updates its open navigation menu immediately', async t => {
  const { promise: holdProbe, resolve } = Promise.withResolvers();
  const { document, window, calls, intervals } = fixture(t, '#/', { initialServices: [linuxService], holdProbe, viewportWidth: 390 });
  await until(() => document.querySelector('.mobile-dock'), 'first Linux host loaded');
  button(document, '添加服务').click();
  await until(() => document.querySelector('.service-type-grid'), 'new service form');
  const form = document.querySelector('dialog form');
  button(form, 'Linux').click();
  await until(() => form.querySelector('.ssh-private-key'), 'Linux fields');
  const auth = form.querySelector('[aria-labelledby=auth-heading]');
  setField(window, form.querySelector('input[required]'), '第二台主机');
  setField(window, form.querySelector('input[inputmode=url]'), 'second.invalid');
  setField(window, form.querySelector('input[placeholder^="SHA256"]'), linuxService.ssh_host_fingerprint);
  setField(window, auth.querySelector('input'), 'admin');
  setField(window, auth.querySelector('textarea'), 'test-PEM');
  button(form, '保存服务').click();
  await until(() => document.querySelector('.mobile-dock [aria-expanded=false]'), 'both hosts available before probe finishes');
  const choices = await openNavigation(document, 'Linux');
  const added = button(choices, '第二台主机');
  assert.ok(added.querySelector('.stopped .dot'));
  assert.deepEqual(calls.filter(c => c.url.endsWith('/probe') || c.url === '/api/probes').map(c => [c.method, c.url]),
    [['POST', '/api/services/new-1/probe']]);
  assert.deepEqual(JSON.parse(calls.find(c => c.url.endsWith('/probe')).body), { if_pending: true });
  const catalog = Promise.withResolvers();
  const fetch = window.fetch;
  window.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (url === '/api/services') await catalog.promise;
    return response;
  };
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  resolve();
  await until(() => added.querySelector('[title=在线] .dot'), 'single probe updates the dot without a poll');
  catalog.resolve();
  await delay(10);
  assert.equal(added.textContent, '第二台主机');
  assert.equal(added.querySelector('.stopped, .offline, small'), null);
  assert.ok(button(choices, '机房主机').querySelector('.stopped .dot'));
});

test('Linux form verifies a new host before pinning it, defaults to TCP and never mixes auth modes', async t => {
  const pin = linuxService.ssh_host_fingerprint;
  const app = fixture(t, '#/', { initialServices: [], extraLinux: ({ payload }) => payload.ssh_host_fingerprint
    ? { data: { ...linuxDashboard().host, docker: true, ssh_host_fingerprint: pin } }
    : { status: 502, data: { error: '尚未验证', ssh_host_fingerprint: pin } } });
  const { document, window, calls } = app;
  await until(() => document.querySelector('.welcome'), 'welcome');
  button(document, '添加服务').click();
  await until(() => document.querySelector('.service-type-grid'), 'service form');
  const form = document.querySelector('dialog form');
  button(form, 'Linux').click();
  await until(() => form.querySelector('.ssh-private-key'), 'SSH key selected');
  const auth = form.querySelector('[aria-labelledby=auth-heading]');
  assert.equal(button(auth, 'SSH 私钥').getAttribute('aria-pressed'), 'true');
  assert.equal(form.querySelector('.service-probes [aria-pressed=true]').textContent, 'TCP 端口');
  assert.doesNotMatch(form.textContent, /自签 TLS|HTTP \/ HTTPS/);
  setField(window, form.querySelector('input[required]'), '机房');
  setField(window, form.querySelector('input[inputmode=url]'), '192.168.1.20:2222');
  setField(window, auth.querySelector('input'), 'admin');
  setField(window, auth.querySelector('textarea'), 'test-PEM');
  setField(window, auth.querySelector('input[type=password]'), 'test-passphrase');
  button(form, '测试连接').click();
  await until(() => form.querySelector('.feedback code'), 'server fingerprint presented');
  assert.equal(form.querySelector('.feedback code').textContent, pin);
  const keyRequest = JSON.parse(calls.find(c => c.url === '/api/linux/test').body);
  assert.equal(keyRequest.url, 'ssh://192.168.1.20:2222');
  assert.equal(keyRequest.password, 'test-PEM');
  assert.equal(keyRequest.passphrase, 'test-passphrase');
  assert.equal(keyRequest.auth_mode, 'ssh_key');
  assert.equal(keyRequest.insecure_skip_verify, false);
  const fingerprint = form.querySelector('input[placeholder^="SHA256"]');
  assert.equal(fingerprint.value, '');
  button(form, '确认并填入指纹').click();
  await until(() => fingerprint.value === pin, 'pinned');
  button(form, '测试连接').click();
  await until(() => form.textContent.includes('Debian 12'), 'test succeeded');
  assert.match(form.textContent, /内核 6.1.0/);
  button(auth, '密码').click();
  await until(() => !auth.querySelector('textarea'), 'password mode');
  assert.equal(auth.querySelector('input[type=password]').value, '');
  setField(window, auth.querySelector('input[type=password]'), 'test-password');
  button(form, '保存服务').click();
  const save = () => calls.find(c => c.url === '/api/services' && c.method === 'POST');
  await until(save, 'save');
  const payload = JSON.parse(save().body);
  assert.equal(payload.auth_mode, 'password');
  assert.equal(payload.ssh_host_fingerprint, pin);
  assert.equal(payload.probe_type, 'tcp');
  assert.ok(!('passphrase' in payload || 'token_secret' in payload));
});

test('Linux console renders metrics, filters services, confirms control, enforces locks and opens both logs', async t => {
  const data = linuxDashboard();
  const { window, document, calls, intervals } = fixture(t, '#/linux/linux-1', { initialServices: [linuxService], extraLinux: ({ url, payload }) => {
    if (url.endsWith('/dashboard')) return { data };
    if (url.includes('/logs?')) return { data: { logs: '启动成功 ' + url } };
    if (url.endsWith('/lock')) {
      if (payload.scope === 'host') data.host.host_locked = payload.locked;
      else if (payload.scope === 'systemd') data.systemd[0].locked = payload.locked;
      else data.docker.containers[0].locked = payload.locked;
    }
    return { data: { ok: true } };
  } });
  const panel = () => document.querySelector('.linux-panel');
  const dialog = () => document.querySelector('dialog[open]');
  const writes = () => calls.filter(c => c.method !== 'GET' && c.url.includes('/linux/'));
  const tab = async name => {
    button(panel().querySelector('.tabs'), name).click();
    await until(() => panel().querySelector('.tab.active').textContent === name, name);
  };
  async function confirm(label) {
    await until(dialog, 'confirm ' + label);
    button(dialog(), '确认' + label).click();
    await until(() => !dialog() && !button(panel(), '刷新').disabled, 'action done');
    assert.equal(JSON.parse(writes().at(-1).body).confirmed, true);
  }
  async function more(name) {
    const tr = row(document, name);
    tr.querySelector('.overflow-menu > button').click();
    await until(() => tr.querySelector('[role=menu]'), 'row actions');
    return tr.querySelector('[role=menu]');
  }
  async function logs(name, path) {
    button(await more(name), '查看日志').click();
    await until(() => dialog()?.querySelector('pre')?.textContent.includes('启动成功'), 'logs');
    assert.ok(dialog().textContent.includes(path));
    button(dialog(), '关闭').click();
    await until(() => !dialog(), 'logs closed');
  }
  await until(() => panel()?.querySelector('.stats'), 'stats');
  assert.ok(button(panel().querySelector('.topbar .actions'), '电源').matches('.btn:not(.op-btn)'));
  assert.deepEqual([...panel().querySelectorAll('.pve-view-tabs .tab')].map(b => b.textContent),
    ['存储与网络', 'Systemd', 'Docker', '进程与端口', 'Web 终端']);
  assert.deepEqual([...panel().querySelectorAll('.stat')].map(card => card.querySelectorAll('.stat-sub').length), [1, 1, 1, 1]);
  assert.deepEqual([...panel().querySelectorAll('.stat-sub')].map(p => p.textContent), [
    '内核 6.1.0 · 运行 1 天 0 小时', '负载 1.00 / 2.00 / 3.00', '1 GiB / 4 GiB · Swap 0%', '1 GiB / 8 GiB · 1 个挂载点',
  ]);
  assert.ok(panel().querySelector('.stat:nth-child(2) .bar-fill.green'));
  assert.ok(panel().querySelector('.stat:nth-child(3) .bar-fill.amber'));
  assert.match(panel().textContent, /Debian 12.*23.5%.*Swap.*根分区/);
  assert.match(panel().textContent, /vda1.*eth0.*2 KiB\/s/);
  await tab('Systemd');
  const filters = () => [...panel().querySelectorAll('.toolbar > .tabs .tab')].map(b => b.textContent);
  assert.deepEqual(filters(), ['全部 (2)', '运行中 (1)', '失败 (1)']);
  assert.ok(panel().querySelector('.toolbar > input.search'));
  assert.equal(panel().querySelector('.toolbar select'), null);
  button(panel(), '失败 (1)').click();
  await until(() => panel().querySelectorAll('tbody tr').length === 1, 'failed filter');
  assert.ok(row(document, 'web.service'));
  button(row(document, 'web.service'), '启动').click();
  await until(() => writes().length && !button(panel(), '刷新').disabled, 'start without confirmation');
  assert.equal(JSON.parse(writes()[0].body).action, 'start');
  button(panel(), '全部 (2)').click();
  await until(() => panel().querySelectorAll('tbody tr').length === 2, 'clear filter');
  setField(window, panel().querySelector('input[type=search]'), 'sshd');
  await until(() => panel().querySelectorAll('tbody tr').length === 1, 'search');
  await logs('sshd', '/systemd/sshd.service/logs?lines=100');
  button(row(document, 'sshd'), '重启').click();
  assert.equal(writes().length, 1);
  await confirm('重启');
  assert.ok(writes().at(-1).url.endsWith('/systemd/sshd.service/action'));
  button(await more('sshd'), '核心锁定').click();
  await until(() => button(row(document, 'sshd'), '重启').disabled && !button(panel(), '刷新').disabled, 'locked');
  const locked = await more('sshd');
  assert.ok(button(locked, '停止').disabled);
  button(locked, '解除核心锁定').click(); await confirm('解除核心锁定');
  await tab('Docker');
  assert.deepEqual(filters(), ['全部 (1)', '运行中 (1)', '已停止 (0)']);
  assert.equal(panel().querySelector('.toolbar .search').value, '');
  button(panel(), '已停止 (0)').click();
  await until(() => panel().querySelector('.empty')?.textContent === '没有匹配的记录', 'stopped filter');
  button(panel(), '运行中 (1)').click();
  await until(() => panel().querySelector('tbody tr'), 'running filter');
  await logs('wiki', '/docker/abc123/logs?lines=200');
  button(await more('wiki'), '停止').click(); await confirm('停止');
  assert.ok(writes().at(-1).url.endsWith('/docker/abc123/action'));
  button(await more('wiki'), '核心锁定').click();
  await until(() => row(document, 'wiki').querySelector('.lock-tag') && !button(panel(), '刷新').disabled, 'container locked');
  assert.equal(button(await more('wiki'), '停止').disabled, true);
  await tab('进程与端口');
  assert.match(panel().textContent, /0.0.0.0:22/);
  assert.ok(button(row(document, 'init'), 'TERM').disabled);
  assert.ok(button(await more('init'), 'KILL').disabled);
  button(row(document, 'worker'), 'TERM').click(); await confirm('发送 TERM');
  assert.ok(writes().at(-1).url.endsWith('/processes/47/signal'));
  await tab('Web 终端');
  assert.ok(button(panel(), '连接终端'));
  assert.ok(button(panel(), '清屏').disabled);
  async function power() {
    button(panel(), '电源').click();
    await until(() => panel().querySelector('[role=menu]'), 'power menu');
  }
  await power(); button(panel(), '锁定主机电源').click();
  await until(() => data.host.host_locked && !button(panel(), '刷新').disabled, 'host locked');
  await power(); assert.ok(button(panel(), '关机').disabled);
  button(panel(), '解除主机核心锁定').click(); await confirm('解除核心锁定');
  await power(); button(panel(), '关机').click(); await confirm('关机');
  assert.deepEqual(JSON.parse(writes().at(-1).body), { action: 'poweroff', confirmed: true });
  const before = calls.length;
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  for (const timer of intervals.values()) if (timer.ms === 5000) timer.callback();
  assert.equal(calls.length, before);
  window.location.hash = '#/';
  await until(() => !panel(), 'left Linux console');
});

test('Linux at 390px uses card sheets for services, containers and processes and switches to tables at 768px', async t => {
  const data = linuxDashboard();
  const writes = [];
  const { window, document } = fixture(t, '#/linux/linux-1', { viewportWidth: 390, initialServices: [linuxService],
    extraLinux({ url, method, payload }) {
      if (url.endsWith('/dashboard')) return { data };
      if (url.includes('/logs?')) return { data: { logs: '容器日志 ' + url } };
      writes.push({ url, method, payload });
      if (url.endsWith('/lock')) data.docker.containers[0].locked = payload.locked;
      return { data: { ok: true } };
    } });
  await until(() => document.querySelector('.linux-panel .vm-card'), 'storage cards');
  const panel = document.querySelector('.linux-panel');
  const sheet = () => panel.querySelector('.action-sheet[role=dialog]');
  const dialog = () => panel.querySelector('dialog[open]');
  const card = name => button(panel, '操作 ' + name).closest('.vm-card.clickable');
  async function open(name) {
    card(name).querySelector('.vm-card-meta').click();
    await until(sheet, 'card opens ' + name);
    assert.equal(sheet().querySelector('.sheet-title').textContent, name);
    return sheet();
  }
  async function tab(name) {
    button(panel.querySelector('.pve-view-tabs'), name).click();
    await until(() => panel.querySelector('.pve-view-tabs .active').textContent === name, name);
    assert.equal(panel.querySelector('.table-wrap'), null);
  }
  async function confirm(label, count) {
    await until(dialog, 'confirmation for ' + label);
    assert.equal(sheet(), null);
    assert.equal(writes.length, count - 1);
    button(dialog(), '确认' + label).click();
    await until(() => writes.length === count && !dialog() && !button(panel, '刷新').disabled, 'confirmed ' + label);
  }
  assert.equal(panel.querySelector('.table-wrap'), null);
  assert.ok(button(panel.querySelector('.topbar .actions'), '电源').classList.contains('btn'));
  const [disk, network] = panel.querySelectorAll('.vm-cards .vm-card');
  assert.ok(disk.querySelector('[role=meter]'));
  assert.match(disk.textContent, /12.5%.*vda1.*ext4/);
  assert.match(network.textContent, /eth0.*2 KiB\/s.*1 KiB\/s.*累计接收/);
  await tab('Systemd');
  const selection = window.getSelection();
  selection.selectAllChildren(card('web.service').querySelector('.vm-name'));
  card('web.service').click();
  await delay(0);
  assert.equal(sheet(), null);
  selection.removeAllRanges();
  button(await open('web.service'), '启动').click();
  await until(() => !sheet() && writes.length === 1 && !button(panel, '刷新').disabled, 'start service');
  assert.deepEqual(writes[0], { url: '/api/services/linux-1/linux/systemd/web.service/action', method: 'POST',
    payload: { action: 'start', confirmed: false } });
  button(await openGuestSheet(card('sshd.service')), '重启').click();
  await confirm('重启', 2);
  assert.deepEqual(writes[1].payload, { action: 'restart', confirmed: true });
  await tab('Docker');
  button(await open('wiki'), '核心锁定').click();
  await until(() => card('wiki').querySelector('.lock-tag') && !button(panel, '刷新').disabled, 'locked card');
  assert.deepEqual(writes[2], { url: '/api/services/linux-1/linux/lock', method: 'PUT',
    payload: { scope: 'docker', target: 'abc123', locked: true, confirmed: false } });
  const locked = await openGuestSheet(card('wiki'));
  assert.ok(button(locked, '重启').disabled && button(locked, '停止').disabled);
  button(locked, '查看日志').click();
  await until(() => !sheet() && dialog()?.querySelector('pre')?.textContent.includes('/docker/abc123/logs?lines=200'), 'logs from sheet');
  button(dialog(), '关闭').click();
  await until(() => !dialog(), 'logs closed');
  button(await open('wiki'), '解除核心锁定').click();
  await confirm('解除核心锁定', 4);
  assert.equal(card('wiki').querySelector('.lock-tag'), null);
  button(await open('wiki'), '停止').click();
  await confirm('停止', 5);
  assert.ok(writes[4].url.endsWith('/docker/abc123/action'));
  assert.deepEqual(writes[4].payload, { action: 'stop', confirmed: true });
  await tab('进程与端口');
  const port = panel.querySelector('[aria-label="监听端口 卡片"] .vm-card');
  assert.match(port.textContent, /0.0.0.0:22.*TCP.*sshd.*42/);
  assert.equal(port.querySelector('button'), null);
  const init = await openGuestSheet(card('init'));
  assert.ok(button(init, 'TERM').disabled && button(init, 'KILL').disabled);
  button(init, '取消').click();
  await until(() => !sheet(), 'init closed');
  button(await open('worker'), 'KILL').click();
  await confirm('发送 KILL', 6);
  assert.ok(writes[5].url.endsWith('/processes/47/signal'));
  assert.deepEqual(writes[5].payload, { signal: 'KILL', confirmed: true });
  await open('worker');
  window.innerWidth = 768;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !sheet() && panel.querySelectorAll('.table-wrap').length === 2, 'tablet tables');
  assert.equal(panel.querySelector('.vm-cards'), null);
  assert.ok(button(row(document, 'worker'), 'TERM'));
  window.innerWidth = 767;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !panel.querySelector('.table-wrap') && panel.querySelector('.vm-cards'), 'phone breakpoint');
  assert.equal(sheet(), null);
});

test('Linux Web SSH at 390px focuses xterm, resizes the PTY, sends binary shortcuts and IME commands and cleans up', async t => {
  const { window, document } = fixture(t, '#/linux/linux-1', {
    viewportWidth: 390, initialServices: [linuxService], extraLinux: () => ({ data: linuxDashboard() }),
  });
  // Supply jsdom's missing layout and transport, leaving both built xterm modules intact.
  const viewport = Object.assign(new window.EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { value: viewport });
  const clipboard = { readText: async () => '粘贴内容' };
  Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.requestAnimationFrame = callback => window.setTimeout(() => callback(window.performance.now()), 0);
  window.cancelAnimationFrame = window.clearTimeout;
  Object.defineProperties(window.HTMLSpanElement.prototype, {
    offsetWidth: { get() { return this.textContent.length * 8; } }, offsetHeight: { value: 16 },
  });
  let observer;
  window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(element) { this.element = element; observer = this; }
    disconnect() { observer = undefined; }
  };
  const sockets = [];
  window.WebSocket = class {
    static OPEN = 1;
    sent = [];
    constructor(url) { this.url = String(url); sockets.push(this); }
    send(data) { this.sent.push(data); }
    close(code) { this.closeCode = code; this.readyState = 3; }
  };
  await until(() => document.querySelector('.linux-panel .stats'), 'Linux loaded');
  button(document, 'Web 终端').click();
  await until(() => document.querySelector('.linux-terminal'), 'terminal tab');
  assert.equal(sockets.length, 0);
  async function connect() {
    const index = sockets.length;
    button(document, '连接终端').click();
    await until(() => sockets[index], 'xterm opened');
    assert.equal(document.querySelector('.linux-keys, .linux-command'), null);
    const ws = sockets[index];
    ws.readyState = window.WebSocket.OPEN;
    ws.onopen();
    await until(() => document.querySelector('.linux-terminal [role=status]').textContent === '已连接', 'connected');
    return ws;
  }
  const ws = await connect();
  assert.equal(ws.url, 'ws://localhost:8080/api/services/linux-1/linux/terminal');
  assert.equal(ws.binaryType, 'arraybuffer');
  assert.equal(JSON.parse(ws.sent[0]).type, 'resize');
  const host = observer.element;
  assert.equal(host.getAttribute('aria-label'), 'SSH 终端');
  // 120 × 36 cells of 8 × 16 pixels, plus xterm's 15px fallback scrollbar.
  host.style.cssText = 'width: 975px; height: 576px';
  observer.callback();
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'resize', cols: 120, rows: 36 });
  host.style.height = '320px';
  viewport.height = 530;
  viewport.dispatchEvent(new window.Event('resize'));
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'resize', cols: 120, rows: 20 });
  assert.equal(host.style.getPropertyValue('--terminal-viewport'), '530px');
  host.style.height = '576px';
  viewport.height = 844;
  viewport.dispatchEvent(new window.Event('resize'));
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'resize', cols: 120, rows: 36 });
  assert.equal(host.style.getPropertyValue('--terminal-viewport'), '844px');
  const term = document.querySelector('.linux-terminal');
  const textarea = host.querySelector('.xterm-helper-textarea');
  const input = term.querySelector('.linux-command input[type=text]');
  assert.equal(input.getAttribute('enterkeyhint'), 'send');
  for (const name of ['autocomplete', 'autocapitalize', 'autocorrect']) assert.equal(input.getAttribute(name), 'off');
  assert.equal(input.getAttribute('spellcheck'), 'false');
  input.focus();
  term.querySelector('.linux-console').click();
  assert.equal(document.activeElement, textarea);
  function typed(data) {
    textarea.dispatchEvent(new window.InputEvent('input', { inputType: 'insertText', data }));
  }
  function sent(text) {
    assert.ok(ArrayBuffer.isView(ws.sent.at(-1)), 'binary WebSocket frame');
    assert.deepEqual([...ws.sent.at(-1)], [...new TextEncoder().encode(text)]);
  }
  typed('测试'); sent('测试');
  for (const [key, bytes] of [['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl+C', '\x03'], ['↑', '\x1b[A'],
    ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['回车', '\r']]) {
    const count = ws.sent.length;
    button(term, key).click();
    assert.equal(ws.sent.length, count + 1);
    sent(bytes);
  }
  const ctrl = button(term, 'Ctrl');
  ctrl.click();
  await until(() => ctrl.getAttribute('aria-pressed') === 'true', 'Ctrl enabled');
  typed('c'); sent('\x03');
  await until(() => ctrl.getAttribute('aria-pressed') === 'false', 'Ctrl consumed');
  typed('c'); sent('c');
  input.focus(); ctrl.click();
  await until(() => ctrl.getAttribute('aria-pressed') === 'true', 'Ctrl for fallback');
  setField(window, input, 'D'); sent('\x04');
  await until(() => input.value === '' && ctrl.getAttribute('aria-pressed') === 'false', 'fallback Ctrl consumed');
  ctrl.click();
  await until(() => ctrl.getAttribute('aria-pressed') === 'true', 'Ctrl before IME text');
  const before = ws.sent.length;
  setField(window, input, 'echo 你好  ');
  await until(() => ctrl.getAttribute('aria-pressed') === 'false', 'no stale Ctrl after text input');
  const enter = isComposing => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing }));
  enter(true);
  assert.equal(ws.sent.length, before, 'IME confirmation leaves the command untouched');
  button(term, '发送').click();
  assert.equal(ws.sent.length, before + 1);
  sent('echo 你好  \r');
  await until(() => input.value === '', 'command cleared');
  setField(window, input, 'pwd');
  enter(false); sent('pwd\r');
  await until(() => input.value === '', 'Enter sends and clears');
  const count = ws.sent.length;
  button(term, '粘贴').click();
  await until(() => ws.sent.length === count + 1, 'clipboard data');
  sent('粘贴内容');
  clipboard.readText = async () => { throw new Error('denied'); };
  button(term, '粘贴').click();
  await until(() => term.textContent.includes('无法读取剪贴板'), 'non-blocking clipboard hint');
  assert.equal(ws.sent.length, count + 1);
  const rows = () => host.querySelector('.xterm-rows').textContent;
  ws.onmessage({ data: new TextEncoder().encode('welcome\r\n$').buffer });
  await until(() => rows().includes('welcome'), 'PTY output rendered');
  button(document, '清屏').click();
  await until(() => !rows().includes('welcome') && rows().includes('$'), 'only prompt remains');
  let finishPaste;
  clipboard.readText = () => new Promise(resolve => { finishPaste = resolve; });
  button(term, '粘贴').click();
  setField(window, input, '未发送');
  button(document, '断开连接').click();
  await until(() => ws.closeCode === 1000 && !observer && !document.querySelector('.xterm'), 'disconnected');
  assert.ok(button(document, '清屏').disabled);
  assert.equal(term.querySelector('.linux-keys, .linux-command'), null);
  const next = await connect();
  assert.equal(term.querySelector('.linux-command input').value, '');
  finishPaste('过期剪贴板');
  await delay(0);
  assert.equal(next.sent.length, 1, 'old paste never reaches the new session');
  window.location.hash = '#/';
  await until(() => next.closeCode === 1000 && !observer && !document.querySelector('.linux-terminal'), 'unmounted');
});

test('Linux overview shares the dashboard, renders audit and routes to hosts without Docker', async t => {
  const data = linuxDashboard(); data.docker.available = false;
  const { document, window, calls } = fixture(t, '#/', { initialServices: [linuxService], extraLinux: () => ({ data }),
    auditEntries: [auditEntry('已重启', 'linux-1', 'systemd_restart', 'linux/systemd/web.service'),
      auditEntry('已关闭', 'old', 'terminal_open', 'linux/host'), auditEntry('发送成功', 'old', 'process_signal', 'linux/process/42 TERM')],
    initialWidgets: { widgets: ['linux_host', 'linux_audit'].map(kind => ({ kind, id: kind, span: '1', title: kind, service_id: 'linux-1' })) } });
  await until(() => document.querySelector('[data-kind=linux_host]')?.textContent.includes('23.5%'), 'host widget');
  assert.match(document.querySelector('[data-kind=linux_audit]').textContent, /重启服务.*已重启/);
  assert.equal(calls.filter(c => c.url.endsWith('/linux/dashboard')).length, 1);
  const audit = await openAudit(document);
  button(audit, 'Linux (3)').click();
  await until(() => audit.textContent.includes('SSH 终端会话'), 'Linux audit');
  assert.match(audit.textContent, /发送进程信号/);
  button(audit, '关闭').click();
  await until(() => !document.querySelector('dialog'), 'settings closed');
  button(document.querySelector('.service-card'), 'Linux 控制').click();
  await until(() => document.querySelector('.linux-panel .stats'), 'routed');
  assert.equal(window.location.hash, '#/linux/linux-1');
  assert.doesNotMatch(document.querySelector('.linux-panel .tabs').textContent, /Docker/);
  assert.ok(!calls.some(c => c.url.includes('/pve/nodes')));
});

const dnsService = { ...testServices[0], id: 'dns-1', name: '家庭解析', adapter_type: 'localdns', auth_mode: undefined,
  url: 'http://dns.invalid:9099', has_credential: false };
const dnsBackup = { ...dnsService, id: 'dns-2', name: '备用解析', url: 'https://second.invalid' };
function dnsMock() {
  const aliases = { '10.10.10.10': 'ROS' };
  const log = { query_time: 1798712840593, client_ip: '10.10.10.10', query_name: 'av1.xdrig.com', query_type: 'A', query_class: 'IN',
    domain_set: 'cache_main', response_code: 'NOERROR', duration_ms: 0.4876, cache: true, answers: [{ data: '28.0.3.119' }] };
  const data = {
    status: { version: 'FJMOS', dns_listen: '[::]:53', api_listen: '0.0.0.0:9099', stats: { total: 2872533, cache_hits: 2855285, domestic: 1651674 },
      upstream_stats: [{ group: 'domestic', tag: '阿里UDP', protocol: 'udp', addr: '223.5.5.5', state: 'suspended', unhealthy: true,
        recent_errors: [{ time: 1798234810, error: '等待回应超时' }], latency_p50_ms: 50.004, latency_p90_ms: 75.103, latency_p99_ms: 300.456 }] },
    overview: { total_queries: 2872533, average_duration_ms: 0.49, client_count: 1, cache_entries: 24991, cache_bytes: 7938772,
      budget_bytes: 80530636, healthy_upstreams: 0, unhealthy_upstreams: 1, capturing: true },
    querylog_stats: { live_domain_count: 3399, capacity: 100000 }, querylog_status: { dropped_blocks: 0, capturing: true },
    client_aliases: aliases, features: { adguard: false, block_aaaa: false, block_special_qtypes: true, client_policy: 'normal',
      full_cache: true, request_blocking: true, route_cache: true, prefer_family: 'none' },
    cache_settings: { cache_memory_mb: 128, caches: [{ key: 'main', tag: 'cache_main', entries: 24991, bytes: 7938772, budget_bytes: 80530636, max_entries: 300000 }] },
    warnings: [],
  };
  return ({ url, method, payload }) => {
    const { pathname, searchParams } = new URL(url, 'http://localhost');
    const [, , adapter, id, ...parts] = pathname.split('/');
    const path = parts.join('/');
    assert.equal(adapter, 'localdns');
    if (id === 'test' && method === 'POST') return { data: { ...data.status, latency_ms: 4, online: true } };
    if (method === 'GET' && path === 'dashboard') return { data };
    if (method === 'GET' && path === 'querylog/entries') {
      const page = Number(searchParams.get('page'));
      return { data: { logs: [{ ...log, query_name: page === 2 ? 'second.example' : id === 'dns-2' ? 'backup.example' : log.query_name }],
        client_aliases: aliases, pagination: { current_page: page, total_pages: 2, total_items: 70, limit: 50 },
        filters: { query_types: ['A', 'AAAA', '64'], domain_sets: ['cache_main', 'blocked'], response_codes: ['NOERROR', 'NXDOMAIN'] } } };
    }
    if (method === 'GET' && path.startsWith('querylog/rank/')) {
      return { data: parts[2] === 'slowest' ? [log] : [{ key: { client: log.client_ip, domain: log.query_name, domain_set: log.domain_set }[parts[2]], count: 100000 }] };
    }
    if (method === 'PUT' && path === 'features') Object.assign(data.features, payload);
    else if (method === 'POST' && ['querylog/start', 'querylog/stop'].includes(path)) data.overview.capturing = path === 'querylog/start';
    else if (method !== 'POST' || !['querylog/clear', 'caches/main/flush'].includes(path)) assert.fail(method + ' ' + url);
    return { status: 204 };
  };
}

function dnsSelect(window, field, value) {
  field.value = value;
  field.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function loadDNSStyles(document) {
  const href = document.querySelector('link[rel=stylesheet]').getAttribute('href');
  const style = document.createElement('style');
  style.textContent = readFileSync(new URL('.' + href, dist), 'utf8');
  document.head.append(style);
}

test('LocalDNS setup submits only the base URL and TLS setting for a test and saves without credentials', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialServices: [], extraLocalDNS: dnsMock() });
  await until(() => document.querySelector('.welcome'), 'welcome appears');
  button(document, '接入 LocalDNS').click();
  await until(() => document.querySelector('.service-modal form'), 'LocalDNS form');
  const form = document.querySelector('.service-modal form');
  assert.equal(form.querySelector('[aria-pressed=true]').value, 'localdns');
  assert.equal(form.querySelector('#auth-heading, input[type=password]'), null);
  assert.equal(form.querySelector('input[inputmode=url]').placeholder, 'http://10.10.10.53:9099');
  setField(window, form.querySelector('input[required]'), '主解析');
  setField(window, form.querySelector('input[inputmode=url]'), 'https://dns.invalid/proxy/');
  form.querySelector('.service-switch-row input').click();
  button(form, '测试连接').click();
  await until(() => form.textContent.includes('FJMOS'), 'health check and version displayed');
  const check = calls.find(call => call.url === '/api/localdns/test');
  assert.equal(check.method, 'POST');
  assert.deepEqual(JSON.parse(check.body), { url: 'https://dns.invalid/proxy', insecure_skip_verify: true });
  button(form, '保存服务').click();
  await until(() => !document.querySelector('.service-modal') && calls.some(c => c.url === '/api/services/new-0/probe'), 'probe after save');
  const saved = JSON.parse(calls.find(c => c.method === 'POST' && c.url === '/api/services').body);
  assert.equal(saved.probe_type, 'http');
  assert.equal(saved.adapter_type, 'localdns');
  assert.equal(saved.url, 'https://dns.invalid/proxy');
  assert.equal(saved.insecure_skip_verify, true);
  for (const key of ['username', 'password', 'auth_mode', 'token_id', 'token_secret', 'otp']) assert.ok(!(key in saved));
});

test('LocalDNS navigation, filters, pages, refresh and ranks use the selected server', async t => {
  const root = '/api/localdns/dns-1/';
  const mock = dnsMock();
  let hold, release;
  const { document, window, calls, intervals } = fixture(t, '#/localdns', { initialServices: [dnsService, dnsBackup], extraLocalDNS: async req => {
    if (hold && req.url === root + 'dashboard') await hold;
    return mock(req);
  } });
  const reads = path => calls.filter(call => call.url.startsWith(root + path));
  await until(() => document.querySelector('.dns-table tbody tr') && document.querySelector('.dns-health'), 'LocalDNS ready');
  assert.equal(window.location.hash, '#/localdns/dns-1');
  assert.match(document.querySelector('.page-sub').textContent, /FJMOS.*53.*9099/);
  assert.match(document.querySelector('.dns-health').textContent, /1,651,674.*阿里UDP.*等待回应超时/);
  assert.match(document.querySelector('.dns-table').textContent, /ROS.*10.10.10.10.*av1.xdrig.com.*28.0.3.119.*cache_main.*NOERROR.*0.49 ms/);
  loadDNSStyles(document);
  const style = selector => window.getComputedStyle(document.querySelector(selector));
  assert.equal(style('.dns-table').overflow, 'auto');
  assert.equal(style('.dns-table').overscrollBehavior, 'contain');
  assert.equal(style('.dns-table thead th').position, 'sticky');
  assert.equal(style('.dns-table thead th').top, '0px');
  assert.equal(style('.dns-table td.mono').whiteSpace, 'normal');
  assert.equal(style('.dns-table td.mono').overflowWrap, 'anywhere');
  assert.equal(style('.dns-table td.dns-nowrap').whiteSpace, 'nowrap');
  assert.equal(document.querySelector('.dns-table td:nth-child(4).mono').textContent, '28.0.3.119');
  assert.deepEqual([...document.querySelectorAll('.dns-table td.dns-nowrap')].map(td => td.cellIndex), [0, 5, 6]);
  assert.match(document.querySelector('.dns-upstream').textContent, /50 \/ 75\.1 \/ 300\.46 ms/);
  const form = document.querySelector('.dns-filters');
  assert.equal(form.querySelector('.dns-filter-toggle'), null);
  const entries = () => reads('querylog/entries');
  const query = () => Object.fromEntries(new URL(entries().at(-1).url, window.location.href).searchParams);
  const filters = { page: '1', limit: '50', q: 'av1.xdrig.com' };
  setField(window, form.querySelector('[aria-label=关键词]'), filters.q);
  assert.equal(entries().length, 1);
  for (const [key, label, value] of [['exact', '精确匹配', 'true'], ['query_type', '记录类型', 'A'],
    ['domain_set', '分流集', 'cache_main'], ['response_code', '响应码', 'NOERROR']]) {
    const before = entries().length;
    const table = document.querySelector('.dns-table');
    table.scrollTop = 100;
    if (key === 'exact') form.querySelector('[type=checkbox]').click();
    else dnsSelect(window, form.querySelector('[aria-label=' + label + ']'), value);
    await until(() => entries().length === before + 1 && document.querySelector('.dns-table tbody tr'), 'immediate ' + key);
    assert.equal(table.scrollTop, 0);
    filters[key] = value;
    assert.deepEqual(query(), filters);
  }
  filters.client_contains = '10.10.10.';
  setField(window, form.querySelector('[aria-label=客户端过滤]'), filters.client_contains);
  assert.equal(entries().length, 5);
  button(form, '筛选').click();
  await until(() => entries().length === 6 && document.querySelector('.dns-table tbody tr'), 'filtered records');
  assert.deepEqual(query(), filters);
  const table = document.querySelector('.dns-table');
  table.scrollTop = 180;
  button(document, '下一页').click();
  await until(() => document.querySelector('.dns-table')?.textContent.includes('second.example'), 'second page');
  assert.equal(table.scrollTop, 0);
  assert.deepEqual(query(), { ...filters, page: '2' });
  button(document.querySelector('.topbar'), '刷新').click();
  await until(() => entries().length === 8, 'manual refresh');
  button(document, '重置').click();
  await until(() => entries().length === 9, 'reset filters');
  assert.deepEqual(query(), { page: '1', limit: '50' });
  button(document, '排行统计').click();
  await until(() => document.querySelector('.dns-rank'), 'client rank');
  assert.equal(style('.dns-rank-scroll').overflow, 'auto');
  assert.match(document.querySelector('.dns-rank').textContent, /ROS.*10.10.10.10.*100,000/);
  for (const [key, label, expected] of [['domain', '高频域名', 'av1.xdrig.com'], ['domain_set', '分流集', 'cache_main'], ['slowest', '最慢查询', '28.0.3.119']]) {
    const rank = document.querySelector('.dns-rank-scroll');
    rank.scrollTop = 80;
    button(document, label).click();
    assert.equal(rank.scrollTop, 0);
    await until(() => document.querySelector('section[aria-label=排行统计]')?.textContent.includes(expected), 'rank ' + key);
    assert.equal(reads('querylog/rank/' + key + '?limit=50').length, 1);
  }
  const rankReads = reads('querylog/rank/').length;
  const dashboardReads = reads('dashboard').length;
  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  for (const { ms, callback } of intervals.values()) if (ms === 15000) await callback();
  assert.equal(reads('dashboard').length, dashboardReads);
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  hold = new Promise(resolve => { release = resolve; });
  document.dispatchEvent(new window.Event('visibilitychange'));
  await until(() => reads('dashboard').length > dashboardReads, 'resume dashboard');
  assert.equal(reads('querylog/rank/').length, rankReads);
  button(await openNavigation(document, 'LocalDNS'), '备用解析').click();
  await until(() => window.location.hash === '#/localdns/dns-2' && document.querySelector('.dns-table')?.textContent.includes('backup.example'), 'switch server');
  assert.ok(reads('dashboard').at(-1).signal.aborted);
  release();
  assert.ok(!calls.some(c => c.url.startsWith('/api/services/dns-1/pve/')));
});

test('LocalDNS mobile filters count applied options and reset scrolling on submit, paging and rank changes', async t => {
  const { document, window, calls } = fixture(t, '#/localdns/dns-1', { viewportWidth: 390, initialServices: [dnsService], extraLocalDNS: dnsMock() });
  const scroll = () => document.querySelector('.dns-mobile-scroll');
  const entries = () => calls.filter(c => c.url.includes('/querylog/entries?'));
  const query = () => new URL(entries().at(-1).url, window.location.href).searchParams;
  await until(() => scroll()?.querySelector('.vm-card'), 'mobile records');
  loadDNSStyles(document);
  const box = window.getComputedStyle(scroll());
  assert.equal(box.borderTopWidth, '1px');
  assert.equal(box.padding, '10px');
  assert.equal(box.overflowY, 'auto');
  assert.equal(box.overscrollBehavior, 'contain');
  assert.notEqual(box.maxHeight, 'none');
  const form = document.querySelector('.dns-filters');
  const toggle = button(form, '高级筛选');
  const badge = () => toggle.querySelector('.dns-filter-count')?.textContent;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(form.querySelector('select, [type=checkbox], [aria-label=客户端过滤], [type=submit]'), null);
  assert.equal(badge(), undefined);
  assert.equal(scroll().nextElementSibling, document.querySelector('.dns-pager'));
  assert.equal(scroll().querySelector('.vm-card-right').textContent, '0.49 ms');
  setField(window, form.querySelector('[aria-label=关键词]'), 'av1');
  form.requestSubmit();
  await until(() => entries().length === 2 && scroll(), 'collapsed keyword submission');
  assert.equal(query().get('q'), 'av1');
  assert.equal(badge(), undefined);
  toggle.click();
  await until(() => toggle.getAttribute('aria-expanded') === 'true', 'expand advanced filters');
  assert.equal(form.querySelectorAll('select').length, 3);
  form.querySelector('[type=checkbox]').click();
  await until(() => badge() === '1' && entries().length === 3 && scroll(), 'exact match applied');
  dnsSelect(window, form.querySelector('[aria-label=记录类型]'), 'AAAA');
  await until(() => badge() === '2' && entries().length === 4 && scroll(), 'type applied');
  setField(window, form.querySelector('[aria-label=客户端过滤]'), '10.10.10.');
  assert.equal(badge(), '2');
  button(form, '筛选').click();
  await until(() => badge() === '3' && entries().length === 5 && scroll(), 'client applied');
  assert.equal(query().get('client_contains'), '10.10.10.');
  const records = scroll();
  records.scrollTop = 100;
  button(form, '筛选').click();
  await until(() => entries().length === 6 && !button(document, '下一页').disabled, 'repeat same filters');
  assert.equal(records.scrollTop, 0);
  toggle.click();
  await until(() => !form.querySelector('select'), 'collapse advanced filters');
  assert.equal(badge(), '3');
  records.scrollTop = 130;
  button(document, '下一页').click();
  await until(() => scroll()?.textContent.includes('second.example'), 'mobile page two');
  assert.equal(records.scrollTop, 0);
  assert.equal(scroll().scrollTop, 0);
  assert.equal(query().get('page'), '2');
  const pageTwo = scroll();
  pageTwo.scrollTop = 60;
  button(form, '重置').click();
  await until(() => entries().length === 8 && scroll(), 'mobile reset');
  assert.equal(pageTwo.scrollTop, 0);
  assert.equal(badge(), undefined);
  assert.deepEqual(Object.fromEntries(query()), { page: '1', limit: '50' });
  button(document, '排行统计').click();
  await until(() => scroll()?.querySelector('.dns-rank'), 'mobile ranking');
  for (const [label, expected] of [['高频域名', '.dns-rank[aria-label=高频域名排行]'], ['最慢查询', '.vm-card-right'], ['分流集', '.dns-rank[aria-label=分流集排行]']]) {
    const previous = scroll();
    previous.scrollTop = 90;
    button(document, label).click();
    await until(() => scroll()?.querySelector(expected), 'mobile rank ' + label);
    assert.equal(previous.scrollTop, 0);
    assert.equal(scroll().scrollTop, 0);
  }
});

test('LocalDNS resumes only dashboard polling and shows active routes or the four core counters', async t => {
  const mock = dnsMock();
  let counters = { domestic: 0, foreign: 0, foreign_ecs: 0, fakeip: 0, blocked: 0, overload_rejected: 0, errors: 0 };
  const { document, window, calls } = fixture(t, '#/localdns/dns-1', { initialServices: [dnsService], extraLocalDNS: req => {
    const result = mock(req);
    if (req.url.endsWith('/dashboard')) Object.assign(result.data.status.stats, counters);
    return result;
  } });
  const labels = selector => [...document.querySelectorAll('.dns-routes ' + selector)].map(el => el.textContent);
  await until(() => document.querySelector('.dns-table') && document.querySelector('.dns-routes'), 'zero counters');
  assert.deepEqual(labels('span'), ['国内 0', '国外 0', '国外 ECS 0', 'FakeIP 0']);
  assert.deepEqual(labels('.dns-warn'), []);
  const table = document.querySelector('.dns-table');
  table.scrollTop = 120;
  counters = { blocked: 8, overload_rejected: 2, errors: 1 };
  for (const hidden of [true, false]) {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new window.Event('visibilitychange'));
  }
  await until(() => labels('.dns-warn').length === 2, 'route warnings after resume');
  assert.deepEqual(labels('span'), ['拦截 8', '过载拒绝 2', '错误 1']);
  assert.deepEqual(labels('.dns-warn'), ['过载拒绝 2', '错误 1']);
  assert.equal(calls.filter(c => c.url.endsWith('/dns-1/dashboard')).length, 2);
  assert.equal(calls.filter(c => c.url.includes('/querylog/entries?')).length, 1);
  assert.equal(document.querySelector('.dns-table').scrollTop, 120);
});

test('LocalDNS switches, policy, capture and destructive actions submit only the selected change', async t => {
  const mock = dnsMock();
  let reject = false;
  const { document, window, calls } = fixture(t, '#/localdns/dns-1', { initialServices: [dnsService], viewportWidth: 390,
    extraLocalDNS: req => reject && req.method === 'PUT' ? { status: 502, data: { error: '上游操作失败' } } : mock(req) });
  const scope = () => document.querySelector('.localdns-panel');
  const writes = () => calls.filter(c => c.url.startsWith('/api/localdns/') && c.method !== 'GET');
  await until(() => scope()?.querySelector('.vm-cards .vm-card'), 'mobile query records');
  button(scope(), '开关与缓存').click();
  const toggle = () => scope().querySelector('input[aria-label="AdGuard 过滤"]');
  await until(() => toggle() && !toggle().disabled, 'feature controls ready');
  assert.equal(scope().querySelectorAll('[role=switch]').length, 6);
  assert.equal(toggle().checked, false);
  toggle().click();
  await until(() => toggle().checked && !toggle().disabled, 'updated switch after refresh');
  assert.deepEqual(JSON.parse(writes()[0].body), { adguard: true });
  const policy = scope().querySelector('.dns-policy select');
  assert.deepEqual([...policy.options].map(o => o.value), ['normal', 'listed_proxy_only', 'listed_direct']);
  dnsSelect(window, policy, 'listed_direct');
  await until(() => policy.value === 'listed_direct' && !policy.disabled, 'updated policy');
  assert.deepEqual(JSON.parse(writes()[1].body), { client_policy: 'listed_direct' });
  reject = true;
  toggle().click();
  await until(() => scope().querySelector('[role=alert]')?.textContent.includes('上游操作失败') && !toggle().disabled, 'failed write is reported');
  assert.equal(toggle().checked, true, 'failed change is not shown as applied');
  reject = false;
  for (const [label, expected] of [['停止捕获', '开始捕获'], ['开始捕获', '停止捕获']]) {
    const capture = button(scope(), label);
    capture.click();
    await until(() => capture.textContent === expected && !capture.disabled, 'capture ' + label);
  }
  for (const name of ['清空日志', '清空缓存池 main']) {
    const before = writes().length;
    button(scope(), name).click();
    await until(() => document.querySelector('dialog[open]'), 'confirmation required');
    button(document.querySelector('dialog'), '取消').click();
    await until(() => !document.querySelector('dialog'), 'cancelled');
    assert.equal(writes().length, before);
    button(scope(), name).click();
    await until(() => document.querySelector('dialog[open]'), 'second confirmation');
    button(document.querySelector('dialog'), '确认清空').click();
    await until(() => writes().length === before + 1 && !toggle().disabled && !document.querySelector('dialog'), 'confirmed once');
  }
  assert.deepEqual(writes().map(c => [c.method, c.url]), [
    ...Array(3).fill(['PUT', '/api/localdns/dns-1/features']),
    ['POST', '/api/localdns/dns-1/querylog/stop'], ['POST', '/api/localdns/dns-1/querylog/start'],
    ['POST', '/api/localdns/dns-1/querylog/clear'], ['POST', '/api/localdns/dns-1/caches/main/flush'],
  ]);
});

for (const viewportWidth of [390, 1280]) test('LocalDNS overview shares a dashboard with the core device card at ' + viewportWidth, async t => {
  const { document, calls, window } = fixture(t, '#/', { viewportWidth, initialServices: [dnsService], extraLocalDNS: dnsMock(), mirrorDesktopToMobile: true,
    initialWidgets: { customized: true, trigger: 'always', widgets: [{ id: 'dns-summary', title: 'LocalDNS 概览', kind: 'localdns_overview', span: '1', service_id: 'dns-1' }] } });
  const widget = () => document.querySelector('[data-kind=localdns_overview]');
  await until(() => widget()?.textContent.includes('0.49 ms'), 'DNS widget metrics');
  const card = document.querySelector('.core-card[data-adapter=localdns]');
  assert.match(card.textContent, /总查询2,872,533.*平均延迟0.49 ms.*健康上游0 . 1/);
  assert.doesNotMatch(document.body.textContent, /尚未配置凭证/);
  assert.match(widget().textContent, /2,872,533.*0.49 ms.*24,991.*7.6 MiB.*上游健康.*日志捕获中/);
  assert.deepEqual(calls.filter(c => c.url.startsWith('/api/localdns/')).map(c => c.url), ['/api/localdns/dns-1/dashboard']);
  if (viewportWidth < 768) button(card, 'LocalDNS 控制').click();
  else button(widget(), 'LocalDNS 控制 →').click();
  await until(() => window.location.hash === '#/localdns/dns-1' && document.querySelector('.localdns-panel'), 'open from home');
});

test('LocalDNS joins the four-slot mobile dock and more sheet with all five native types', async t => {
  const { document, window } = fixture(t, '#/', { viewportWidth: 390, initialServices: [testServices[0], nasService, routerService, linuxService, dnsService, dnsBackup],
    extraLocalDNS: dnsMock(), extraROS: () => ({ data: rosDashboard }), extraFNOS: () => ({ data: nasDashboard }), extraLinux: () => ({ data: linuxDashboard() }) });
  await until(() => document.querySelector('.mobile-dock .dock-more'), 'five adapters available');
  const dock = document.querySelector('.mobile-dock');
  const more = button(dock, '更多');
  assert.equal(dock.children.length, 4);
  assert.deepEqual([...dock.children].slice(0, 3).map(slot => slot.textContent), ['总览', 'PVE', '飞牛 NAS']);
  assert.equal(more.querySelector('.dock-badge').textContent, '3');
  const sheet = () => document.querySelector('.action-sheet[aria-label=更多设备]');
  more.click();
  await until(sheet, 'overflow sheet');
  assert.deepEqual([...sheet().querySelectorAll('.dock-sheet-group h2')].map(el => el.textContent), ['RouterOS 1 台', 'Linux 1 台', 'LocalDNS 2 台']);
  button(sheet(), dnsBackup.name).click();
  await until(() => window.location.hash === '#/localdns/dns-2' && document.querySelector('.localdns-panel .vm-card') && !sheet(), 'active mobile DNS instance');
  assert.ok(more.matches('[aria-current=page][aria-label=LocalDNS]'));
  assert.match(document.querySelector('.localdns-panel .vm-card').textContent, /backup.example.*28.0.3.119.*ROS.*10.10.10.10/);
  more.click();
  await until(sheet, 'sheet reopened');
  assert.ok(button(sheet(), dnsBackup.name).matches('[aria-current=page]'));
  button(sheet(), dnsService.name).click();
  await until(() => window.location.hash === '#/localdns/dns-1' && document.querySelector('.localdns-panel .vm-card')?.textContent.includes('av1.xdrig.com'), 'mobile DNS switch');
  window.innerWidth = 1024;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !document.querySelector('.mobile-dock') && document.querySelector('.localdns-panel .dns-table'), 'desktop records after resize');
  assert.ok(button(document.querySelector('.nav-tabs'), 'LocalDNS').matches('[aria-current=page]'));
});
