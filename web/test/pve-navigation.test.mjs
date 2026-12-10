import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const dist = new URL('../dist/', import.meta.url);
const html = readFileSync(new URL('index.html', dist), 'utf8');
const script = html.match(/src="\/([^"]+\.js)"/)[1];
const bundle = readFileSync(new URL(script, dist), 'utf8');
const testServices = [
  { id: 'pve-1', name: '第一台', group: '机柜' },
  { id: 'pve-2', name: '第二台', group: '实验室' },
].map((service, sort_order) => ({ ...service, sort_order, adapter_type: 'pve', url: 'https://pve.invalid:8006',
  probe_type: 'http', auth_mode: 'token', has_credential: true, external_url: '', description: '' }));

function fixture(t, hash = '#/', { holdCatalog, auditEntries = [], viewportWidth = 1024, initialStorage = {},
  extraPVE, initialWidgets = { trigger: 'sparse', customized: true, widgets: [] },
  pveNodes = [{ node: 'pve', status: 'online' }], initialServices = testServices, initialPins = initialServices.map(s => s.id), initialGroups = [...new Set(initialServices.map(s => s.group).filter(Boolean))] } = {}) {
  const { window } = new JSDOM(html, { url: 'http://localhost:8080/' + hash, runScripts: 'outside-only' });
  t.after(() => window.close());
  const { document } = window;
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
  window.matchMedia = () => ({ matches: false });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLElement.prototype.setPointerCapture = function () {};

  let services = structuredClone(initialServices);
  const groups = [...initialGroups];
  let pinnedIDs = [...initialPins];
  let widgetLayout = structuredClone(initialWidgets);
  const guests = [
    { vmid: 100, name: 'Router', kind: 'qemu', status: 'running', uptime: 500, locked: false },
    { vmid: 101, name: 'Media', kind: 'lxc', status: 'stopped', uptime: 0, locked: false },
  ].map(g => ({ ...g, cpu: 0, cpus: 2, mem: 0, maxmem: 512 }));
  const host = { cpu: 0, uptime: 2000, memory: { used: 0, total: 10 }, rootfs: { used: 0, total: 10 } };
  const calls = [];
  let failDashboard = false;
  let systemReads = 0;
  window.fetch = async (url, options) => {
    const { method, body } = options;
    calls.push({ url, method, signal: options.signal, body });
    const payload = body && JSON.parse(body);
    let data;
    let status = 200;
    if (url === '/api/services') {
      if (method === 'POST') {
        const service = { ...payload, id: 'new-' + services.length, sort_order: services.length, has_credential: false };
        services.push(service);
        if (service.group && !groups.includes(service.group)) groups.push(service.group);
        data = service;
        status = 201;
      } else {
        if (holdCatalog) await holdCatalog;
        data = services;
      }
    } else if (url === '/api/services/order') {
      services = payload.ids.map((id, sort_order) => ({ ...services.find(s => s.id === id), sort_order }));
      data = services;
    } else if (url === '/api/overview/pins') {
      if (method === 'PUT') pinnedIDs = payload.pinned_ids;
      data = { pinned_ids: pinnedIDs };
    } else if (url === '/api/overview/widgets') {
      if (method === 'PUT') widgetLayout = { ...payload, customized: true };
      data = widgetLayout;
    } else if (url === '/api/probes') {
      data = services;
    } else if (url === '/api/groups') {
      if (method === 'POST' && !groups.includes(payload.name)) groups.push(payload.name);
      data = groups;
    } else if (url === '/api/audit' || url.startsWith('/api/audit?')) {
      const serviceID = new URL(url, window.location.href).searchParams.get('service_id');
      data = serviceID ? auditEntries.filter(entry => entry.service_id === serviceID) : auditEntries;
    } else if (url === '/api/system') {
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
    } else if (url.endsWith('/power')) {
      status = 202;
      data = { status: 'accepted' };
    } else if (extraPVE && url.startsWith('/api/services/') && url.includes('/nodes/pve/')) {
      ({ data, status = 200 } = extraPVE({ url, method, payload }));
    } else {
      throw new window.Error('Unexpected fetch: ' + url);
    }
    return { ok: status < 400, status, json: async () => structuredClone(data) };
  };
  for (const [key, value] of Object.entries(initialStorage)) window.localStorage.setItem(key, value);
  window.eval(bundle);
  return { window, document, intervals, deadlines, guests, calls, widgetLayout: () => structuredClone(widgetLayout), failNextDashboard: () => { failDashboard = true; } };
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

function row(document, name) {
  const result = [...document.querySelectorAll('tbody tr')].find(item => item.textContent.includes(name));
  assert.ok(result, 'missing guest: ' + name);
  return result;
}

async function fastTick(app) {
  const findTimer = () => [...app.intervals.values()].find(item => item.ms === 1_500);
  await until(findTimer, 'missing 1.5 second polling interval');
  await delay(0);
  const before = app.calls.filter(call => call.url.endsWith('/nodes/pve')).length;
  findTimer().callback();
  await until(() => app.calls.filter(call => call.url.endsWith('/nodes/pve')).length > before, 'fast tick fetched node details');
}

test('overview lists services in order, keeps system polling and opens audit from the toolbar', async t => {
  const app = fixture(t, '#/', {
    viewportWidth: 390,
    auditEntries: [{ id: 'audit-1', time: '2026-12-09T10:00:00Z', service_name: '第一台', action: 'lock', result: '已开启核心锁定' }],
  });
  const { window, document, intervals, calls } = app;
  const system = () => document.querySelector('.system-panel');
  await until(() => system()?.textContent.includes('10%') && document.querySelectorAll('.service-card').length === 2,
    'system information and all services loaded');
  const shell = document.querySelector('.home-shell');
  assert.equal(system().nextElementSibling, shell);
  assert.deepEqual([...system().querySelectorAll('.stat-k')].map(node => node.textContent), ['CPU 使用率', '内存使用', '数据存储', '服务巡检']);
  assert.deepEqual([...system().querySelectorAll('[role="meter"]')].map(node => node.getAttribute('aria-valuenow')), ['10', '25', '6', '0']);
  assert.match(document.querySelector('.page-heading .page-sub').textContent, /landeck-test · 192\.168\.1\.20 · 1 小时/);
  await until(() => shell.querySelector('.service-kpi').textContent === '1 / 2 实例运行', 'PVE instance KPI loaded');
  const card = shell.querySelector('.service-card');
  assert.equal(card.querySelector('.service-card-status .badge').textContent, '待探活');
  assert.match(card.querySelector('.mono').textContent, /pve\.invalid/);
  assert.deepEqual([...card.querySelectorAll('footer button')].map(node => node.textContent), ['编辑', '删除', 'PVE 控制']);
  assert.doesNotMatch(document.body.textContent, /已接入服务显示|固定到首页|已固定/);
  assert.ok(!document.querySelector('.audit-card'));
  assert.ok(!calls.some(call => call.url === '/api/audit'));
  assert.ok(calls.some(call => call.method === 'GET' && call.url === '/api/overview/pins'));
  assert.ok(!calls.some(call => call.url === '/api/groups'));
  assert.doesNotMatch(document.querySelector('main').textContent, /已保存分组|服务分组|管理分组|机柜|实验室/);
  assert.ok(!document.querySelector('.sidebar, .mobile-nav'));

  const toolbar = document.querySelector('.topbar .service-actions');
  assert.deepEqual([...toolbar.querySelectorAll('button')].map(item => item.textContent.trim()), ['', '日志', '刷新服务', '＋ 显示服务', '调控布局']);
  assert.doesNotMatch(document.body.textContent, /首页展示区|已选 \d+ 项/);
  const theme = button(toolbar, '切换为深色主题');
  assert.equal(theme.title, theme.getAttribute('aria-label'));
  assert.ok(theme.querySelector('svg path'));
  assert.ok(!theme.querySelector('circle'));
  theme.click();
  await until(() => document.documentElement.classList.contains('dark'), 'dark theme enabled');
  assert.equal(button(toolbar, '切换为浅色主题'), theme);
  assert.equal(theme.title, theme.getAttribute('aria-label'));
  assert.ok(theme.querySelector('svg circle'));
  theme.click();
  await until(() => !document.documentElement.classList.contains('dark'), 'light theme restored');

  const polls = [...intervals.values()].filter(item => item.ms === 15_000);
  assert.equal(polls.length, 3);
  polls.forEach(poll => poll.callback());
  await until(() => system().textContent.includes('20%'), 'system poll refreshed the CPU KPI');
  const audit = button(toolbar, '日志');
  assert.equal(audit.getAttribute('aria-haspopup'), 'dialog');
  audit.click();
  await until(() => document.querySelector('dialog[open] .audit-row'), 'audit fetched and displayed in a modal');
  const dialog = document.querySelector('dialog[open]');
  assert.equal(dialog.querySelector('h2').textContent, '日志');
  assert.match(dialog.textContent, /第一台.*已开启核心锁定/);
  assert.equal(calls.filter(call => call.url === '/api/audit').length, 1);
  dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('dialog'), 'Escape closes audit modal');
  assert.ok(!document.querySelector('.audit-row'));
  button(toolbar, '刷新服务').click();
  await until(() => calls.some(call => call.url === '/api/probes' && call.method === 'POST'), 'refresh runs probes');
  button(document.querySelector('.topbar'), '切换侧边栏').click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'header opens drawer');
  const drawer = document.querySelector('.sidebar-drawer');
  button(drawer, '服务操作 ▴').click();
  await until(() => drawer.querySelector('.sidebar-menu'), 'footer opens secondary menu');
  button(drawer, '＋ 增加服务').click();
  await until(() => document.querySelector('.service-modal[open] form'), 'secondary menu opens service form');
  assert.ok(!document.querySelector('.sidebar-drawer'));
});

test('generic Bento cards show probe metrics and the applicable links', async t => {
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
  assert.deepEqual(cards.map(card => card.querySelector('.service-kpi').textContent), ['HTTP 200', 'TCP', '无探活']);
  assert.deepEqual(cards.map(card => card.querySelector('.badge').textContent), ['在线', '离线', '待探活']);
  assert.match(cards[0].querySelector('.probe-meta').textContent, /18 ms/);
  assert.deepEqual([...cards[0].querySelectorAll('footer a')].map(link => link.textContent), ['打开内网', '打开外网']);
  assert.equal(cards[1].querySelectorAll('footer a').length, 0);
  assert.ok(!calls.some(call => call.url.includes('/pve/')));
});

test('hash navigation survives reload and browser history', async t => {
  const home = fixture(t);
  const { window, document } = home;
  await until(() => document.querySelectorAll('.service-card').length === 2, 'services loaded');
  assert.equal(window.location.hash, '#/');

  button(document.getElementById('service-card-pve-2'), 'PVE 控制').click();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'selected service loaded');
  assert.equal(window.location.hash, '#/pve/pve-2');
  const pveTheme = button(document.querySelector('.topbar'), '切换为深色主题');
  assert.equal(pveTheme.textContent.trim(), '');
  assert.ok(pveTheme.querySelector('svg'));

  const serviceSelect = document.querySelector('.node-controls select');
  serviceSelect.value = 'pve-1';
  serviceSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('h1')?.textContent.includes('第一台'), 'selected service changed');
  assert.equal(window.location.hash, '#/pve/pve-1');

  window.history.back();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'back restored selected service');
  window.history.back();
  await until(() => window.location.hash === '#/' && document.querySelectorAll('.service-card').length === 2, 'back restored full overview');
  window.history.forward();
  await until(() => document.querySelector('h1')?.textContent.includes('第二台'), 'forward restored selected service');

  const restored = fixture(t, '#/pve/pve-2');
  await until(() => restored.calls.some(call => call.url === '/api/services/pve-2/pve/nodes'), 'PVE service restored from URL');
  assert.ok(!restored.calls.some(call => call.url.startsWith('/api/services/pve-1/pve/')));
  document.querySelector('.skip-link').click();
  assert.equal(window.location.hash, '#/pve/pve-2');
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

test('empty sidebar and drawer show only overview and add-service navigation', async t => {
  const { document, window } = fixture(t, '#/', { initialServices: [], viewportWidth: 768 });
  await until(() => document.querySelector('.home-empty strong')?.textContent === '首页暂未选择显示服务', 'empty catalog loaded');
  const sidebar = document.querySelector('.sidebar');
  assert.equal(sidebar.querySelector('.brand-icon').textContent, 'LD');
  assert.equal(sidebar.querySelector('.brand-title').textContent, 'LanDeck');
  assert.deepEqual([...sidebar.querySelectorAll('button')].map(btn => btn.textContent.trim()), ['总览', '＋ 增加服务']);
  assert.ok(!sidebar.querySelector('.pill, .empty, .sidebar-row'));
  assert.doesNotMatch(sidebar.textContent, /暂无已添加服务|PVE 虚拟化|基础设施|影音下载|AP 与网络|其他/);
  assert.equal(sidebar.lastElementChild.className, 'sidebar-footer');
  assert.equal(button(sidebar.lastElementChild, '＋ 增加服务').classList.contains('primary'), true);
  assert.ok(!document.querySelector('.group-filter'));

  assert.ok(!document.querySelector('.mobile-nav'));
  const toggle = button(document.querySelector('.topbar'), '切换侧边栏');
  assert.equal(toggle.textContent, '◧');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  toggle.click();
  await until(() => !document.querySelector('.sidebar'), 'desktop sidebar collapses');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  await until(() => document.querySelector('.sidebar'), 'desktop sidebar reopens');
  window.innerWidth = 767;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !document.querySelector('.sidebar'), 'mobile starts with the sidebar hidden');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  toggle.click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'drawer opens');
  const drawer = document.querySelector('.sidebar-drawer');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(button(drawer, '总览').childElementCount, 0);
  assert.ok(!drawer.querySelector('.sidebar-row'));
  drawer.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !document.querySelector('.sidebar-drawer'), 'Escape closes drawer');
  assert.equal(document.activeElement, toggle);
  toggle.click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'drawer reopens');
  button(document.querySelector('.sidebar-drawer'), '关闭侧边栏').click();
  await until(() => !document.querySelector('.sidebar-drawer'), 'close button dismisses drawer');
  toggle.click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'drawer opens again');
  button(document.querySelector('.sidebar-drawer .sidebar-footer'), '＋ 增加服务').click();
  await until(() => document.querySelector('.service-modal[open] form'), 'drawer footer opens add-service form');
  assert.ok(!document.querySelector('.sidebar-drawer'));
  assert.deepEqual([...document.querySelector('.group-field select').options].map(option => option.value), ['']);
});

test('saved groups can only be seen and reused in add and edit service forms', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialServices: [], initialGroups: ['既有分组'] });
  await until(() => document.querySelector('.sidebar'), 'sidebar rendered');
  const sidebar = document.querySelector('.sidebar');
  button(sidebar, '＋ 增加服务').click();
  const select = () => document.querySelector('.group-field select');
  await until(() => select()?.options.length === 2, 'existing group loaded');
  assert.equal(select().value, '');
  assert.deepEqual([...select().options].map(option => option.value), ['', '既有分组']);
  button(document.querySelector('form'), '＋ 新建分组').click();
  await until(() => document.querySelector('.group-create input'), 'inline group form opens');
  function type(input, value) {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  type(document.querySelector('.group-create input'), '机房 / 光纤');
  await until(() => !button(document.querySelector('.group-create'), '保存分组').disabled, 'group name entered');
  button(document.querySelector('.group-create'), '保存分组').click();
  await until(() => select().value === '机房 / 光纤', 'group saved and selected');
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('.service-modal'), 'first service form closed');
  button(sidebar, '＋ 增加服务').click();
  await until(() => select()?.options.length === 3, 'reopened form fetches saved groups');
  assert.equal(select().value, '');
  assert.deepEqual([...select().options].map(option => option.value), ['', '既有分组', '机房 / 光纤']);
  const template = document.querySelector('.service-modal label.col-span-full select');
  template.value = '无线接入点';
  template.dispatchEvent(new window.Event('change', { bubbles: true }));
  await until(() => document.querySelector('.service-modal input[required]').value === '无线接入点', 'template populates service form');
  assert.equal(select().value, '');
  select().value = '机房 / 光纤';
  select().dispatchEvent(new window.Event('change', { bubbles: true }));
  type(document.querySelector('.service-modal input[required]'), '家庭 Wiki');
  type(document.querySelector('.service-modal input[inputmode=url]'), 'http://wiki.invalid');
  button(document.querySelector('.service-modal'), '保存服务').click();
  await until(() => sidebar.querySelector('.sidebar-service-name')?.textContent === '家庭 Wiki', 'new service is available in the sidebar');
  assert.ok(!document.querySelector('.service-card'));
  assert.match(document.querySelector('.home-empty').textContent, /首页暂未选择显示服务/);
  assert.ok(!calls.some(call => call.method === 'PUT' && call.url === '/api/overview/pins'));
  assert.doesNotMatch(document.body.textContent, /已保存分组|服务分组|管理分组|机房 \/ 光纤|既有分组/);
  assert.ok(!document.querySelector('.group-filter, .sidebar-tag'));
  assert.equal(calls.filter(call => call.method === 'POST' && call.url === '/api/groups').length, 1);
  assert.equal(JSON.parse(calls.find(call => call.method === 'POST' && call.url === '/api/services').body).group, '机房 / 光纤');
  sidebar.querySelector('.sidebar-service').click();
  await until(() => select()?.options.length === 3, 'edit form fetches all groups');
  assert.equal(select().value, '机房 / 光纤');
  assert.doesNotMatch(document.querySelector('.service-modal').textContent, /首页|固定/);
  button(document.querySelector('.service-modal'), '关闭').click();
  await until(() => !document.querySelector('.service-modal'), 'configuration closed');
  button(document.querySelector('.topbar'), '＋ 显示服务').click();
  await until(() => document.querySelector('dialog[open] .pin-option'), 'picker lists new service');
  const picker = document.querySelector('dialog[open]');
  assert.equal(picker.querySelector('h2').textContent, '选择首页显示服务');
  const option = picker.querySelector('input[type=checkbox]');
  assert.equal(option.checked, false);
  option.click();
  button(picker, '保存').click();
  await until(() => document.querySelector('.service-card h3')?.textContent === '家庭 Wiki', 'explicit selection pins the service');
  assert.deepEqual(JSON.parse(calls.find(call => call.method === 'PUT' && call.url === '/api/overview/pins').body), { pinned_ids: ['new-0'] });
});

test('sidebar and drawer mini cards reorder independently from the homepage', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: '家庭 Wiki', group: '', adapter_type: 'none' };
  const { document, window, calls } = fixture(t, '#/', { initialServices: [...testServices, wiki] });
  await until(() => document.querySelectorAll('.sidebar .sidebar-row').length === 3, 'sidebar services loaded');
  const sidebar = document.querySelector('.sidebar');
  const ids = scope => [...scope.querySelectorAll('[data-service-id]')].map(row => row.dataset.serviceId);
  const cards = () => [...document.querySelectorAll('.service-card')].map(card => card.id.replace('service-card-', ''));
  const puts = () => calls.filter(call => call.method === 'PUT' && call.url === '/api/services/order').map(call => JSON.parse(call.body).ids);
  assert.deepEqual(ids(sidebar), cards());
  assert.ok(!sidebar.querySelector('.drag-handle'));
  assert.ok(sidebar.querySelector('.sidebar-status .dot'));
  assert.doesNotMatch(sidebar.textContent, /已添加服务|编辑/);
  assert.equal(button(sidebar, '总览').childElementCount, 0);
  assert.ok(sidebar.querySelector('.sidebar-services'));
  assert.ok(!sidebar.querySelector('.sidebar-service-meta, .sidebar-sort'));
  const action = button(sidebar, '服务操作 ▴');
  assert.equal(sidebar.querySelectorAll('.sidebar-footer button').length, 1);
  assert.equal(action.getAttribute('aria-expanded'), 'false');
  async function showMenu(scope) {
    button(scope, '服务操作 ▴').click();
    await until(() => scope.querySelector('.sidebar-menu'), 'secondary menu opens');
    assert.deepEqual([...scope.querySelectorAll('.sidebar-menu button')].map(node => node.textContent),
      ['＋ 增加服务', '⇅ 调整排序']);
  }
  await showMenu(sidebar);
  assert.equal(action.getAttribute('aria-expanded'), 'true');
  document.querySelector('main').dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
  await until(() => !sidebar.querySelector('.sidebar-menu'), 'outside pointer closes menu');
  await showMenu(sidebar);
  button(sidebar, '＋ 增加服务').focus();
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await until(() => !sidebar.querySelector('.sidebar-menu'), 'Escape closes menu');
  assert.equal(document.activeElement, action);
  await showMenu(sidebar);
  button(sidebar, '⇅ 调整排序').click();
  await until(() => sidebar.querySelectorAll('.drag-handle').length === 3, 'handles only in edit mode');
  assert.doesNotMatch(sidebar.textContent, /↑|↓/);
  assert.equal(button(sidebar, '✓ 完成排序').textContent, '✓ 完成排序');
  const first = sidebar.querySelector('[data-service-id="pve-1"]');
  const last = sidebar.querySelector('[data-service-id="wiki"]');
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
  await until(() => ids(sidebar).join() === 'pve-2,wiki,pve-1' && !button(sidebar, '✓ 完成排序').disabled, 'native drop updates sidebar');
  assert.deepEqual(cards(), ['pve-1', 'pve-2', 'wiki']);
  button(sidebar, '✓ 完成排序').click();
  await until(() => !sidebar.querySelector('.drag-handle'), 'done hides handles');

  window.innerWidth = 390;
  window.dispatchEvent(new window.Event('resize'));
  await until(() => !document.querySelector('.sidebar'), 'desktop sidebar hides at mobile breakpoint');
  button(document.querySelector('.topbar'), '切换侧边栏').click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'drawer opens');
  const drawer = document.querySelector('.sidebar-drawer');
  assert.doesNotMatch(drawer.textContent, /已保存分组|机柜|实验室/);
  assert.deepEqual(ids(drawer), ['pve-2', 'wiki', 'pve-1']);
  await showMenu(drawer);
  drawer.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await until(() => !drawer.querySelector('.sidebar-menu'), 'Escape dismisses menu before drawer');
  assert.equal(drawer.open, true);
  await showMenu(drawer);
  button(drawer, '⇅ 调整排序').click();
  await until(() => drawer.querySelectorAll('.drag-handle').length === 3, 'drawer edit mode opens');
  const handle = drawer.querySelector('[data-service-id="pve-1"] .drag-handle');
  const target = drawer.querySelector('[data-service-id="pve-2"]');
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
  await until(() => ids(drawer).join() === 'pve-1,pve-2,wiki' && !button(drawer, '✓ 完成排序').disabled, 'touch drop updates drawer');
  assert.deepEqual(ids(drawer), cards());
  assert.deepEqual(puts(), [['pve-2', 'wiki', 'pve-1'], ['pve-1', 'pve-2', 'wiki']]);
  button(drawer, '✓ 完成排序').click();
  await until(() => !drawer.querySelector('.drag-handle'), 'drawer done hides handles');
  drawer.querySelector('[data-service-id="pve-2"] button').click();
  await until(() => window.location.hash === '#/pve/pve-2' && !document.querySelector('.sidebar-drawer'), 'PVE sidebar row opens PVE route and closes drawer');
  button(document.querySelector('.topbar'), '切换侧边栏').click();
  await until(() => document.querySelector('.sidebar-drawer[open]'), 'drawer opens on PVE route');
  document.querySelector('.sidebar-drawer [data-service-id="wiki"] button').click();
  await until(() => document.activeElement.id === 'service-card-wiki' && window.location.hash === '#/', 'generic service focuses overview card');
  assert.ok(document.activeElement.querySelector('a[href]'));
});

test('preferences use legacy storage only when the LanDeck keys are absent', async t => {
  const legacy = { 'homelable-theme': 'dark', 'homelable-overview-columns': '3' };
  for (const { initialStorage, theme, columns } of [
    { initialStorage: legacy, theme: 'dark', columns: '3' },
    { initialStorage: { ...legacy, 'landeck-theme': '', 'landeck-overview-columns': '' }, theme: 'light', columns: 'auto' },
  ]) {
    const { document, window } = fixture(t, '#/', { initialStorage });
    await until(() => window.localStorage.getItem('landeck-theme') === theme &&
      window.localStorage.getItem('landeck-overview-columns') === columns, 'preferences stored under LanDeck keys');
    assert.equal(document.documentElement.classList.contains('dark'), theme === 'dark');
    assert.equal(document.querySelector('.service-grid').dataset.columns, columns);
  }
});

test('homepage layout saves columns, native and touch drag order, and unpins without deleting', async t => {
  const { document, window, calls } = fixture(t, '#/', { initialPins: ['pve-2', 'pve-1'] });
  const grid = () => document.querySelector('.service-grid');
  const cards = () => [...grid().children].map(card => card.id);
  const sidebarIDs = () => [...document.querySelectorAll('.sidebar [data-service-id]')].map(row => row.dataset.serviceId);
  const toolbar = () => document.querySelector('.topbar');
  await until(() => grid()?.children.length === 2, 'saved pins loaded');
  assert.deepEqual(cards(), ['service-card-pve-2', 'service-card-pve-1']);
  button(toolbar(), '调控布局').click();
  await until(() => document.querySelector('.home-shell .layout-columns'), 'layout controls revealed');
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
  assert.deepEqual(sidebarIDs(), ['pve-1', 'pve-2']);
  assert.ok(!calls.some(call => call.url === '/api/services/order' || call.method === 'DELETE'));
  button(first, '移出首页：第二台').click();
  await until(() => document.querySelector('.home-empty'), 'empty slot shown after unpinning all services');
  button(toolbar(), '完成布局').click();
  await until(() => !document.querySelector('.layout-bar'), 'layout controls hidden');
  document.querySelector('.home-empty').click();
  await until(() => document.querySelectorAll('dialog[open] .pin-option').length === 2, 'empty slot opens picker with both services');
  assert.equal(document.querySelectorAll('dialog input:checked').length, 0);
  assert.deepEqual(calls.filter(call => call.method === 'PUT' && call.url === '/api/overview/pins').map(call => JSON.parse(call.body).pinned_ids),
    [['pve-1', 'pve-2'], ['pve-2', 'pve-1'], ['pve-2'], []]);
});

test('start and shutdown synchronize per instance and return to normal polling', async t => {
  const app = fixture(t, '#/pve/pve-1');
  const { document, guests, intervals } = app;
  await until(() => document.querySelector('tbody tr'), 'initial instance list');
  button(row(document, 'Media'), '开机').click();
  await until(() => row(document, 'Media').querySelector('.badge.starting'), 'start badge');
  assert.equal(row(document, 'Media').querySelector('.badge').textContent, '开机中…');
  assert.ok(document.querySelector('.vm-card.card-transition .badge.starting'));
  assert.equal(document.querySelector('.sync-chip').textContent, '正在同步电源状态 (1.5s)');
  assert.ok(document.querySelector('.progress-track .progress-bar'));
  assert.equal(button(row(document, 'Router'), '关机').disabled, false);
  assert.equal(document.querySelector('.node-controls select').disabled, false);

  button(row(document, 'Router'), '关机').click();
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
  await until(() => deadlines.size === 1 && !!document.querySelector('.badge.starting'), 'transition deadline scheduled');
  const deadline = [...deadlines.values()][0];
  assert.ok(deadline.ms <= 30_000 && deadline.ms > 29_000);
  deadline.callback();
  await until(() => !document.querySelector('.sync-chip') && ![...intervals.values()].some(timer => timer.ms === 1_500), 'timeout returned to normal polling');
  assert.equal(row(document, 'Media').querySelector('.badge').textContent, '已停止');
  assert.match(document.querySelector('.status-note.warning').textContent, /尚未确认/);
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
    if (url.endsWith('/tasks/' + encodeURIComponent(upid))) return { data: {
      upid, status: finished ? 'stopped' : 'running', exitstatus: finished ? 'OK' : '', type: 'vzdump', id: '100',
      starttime: 1, endtime: finished ? 2 : null, log: [{ n: 1, t: finished ? 'TASK OK' : 'Starting backup' }],
    } };
    throw Error('Unexpected enhanced PVE request: ' + method + ' ' + url);
  } });
  const { document, calls, intervals, guests } = app;
  guests[0].locked = true;
  const dialog = () => document.querySelector('dialog[open]');
  const callsFor = (method, ending) => calls.filter(call => call.method === method && call.url.endsWith(ending));
  await until(() => document.querySelector('.vm-card .vm-name')?.textContent.includes('核心锁定'), 'locked guest is rendered');
  assert.ok(button(row(document, 'Router'), '快照 / 备份'));
  button(document.querySelector('.vm-card'), '快照 / 备份').click();
  await until(() => dialog()?.querySelectorAll('.pve-snapshot').length === 3, 'snapshots loaded in mobile entry modal');
  assert.ok(dialog().classList.contains('service-modal'));
  assert.match(dialog().textContent, /当前状态/);
  assert.match(dialog().textContent, /含内存/);
  assert.match(dialog().textContent, /仅磁盘/);
  assert.match(dialog().textContent, /已开启核心锁定/);
  const baseSnapshot = () => [...dialog().querySelectorAll('.pve-snapshot')].find(item => item.querySelector('strong').textContent === 'base');
  assert.equal(button(baseSnapshot(), '回滚').disabled, true);
  button(baseSnapshot(), '回滚').click();
  assert.equal(callsFor('POST', '/base/rollback').length, 0);

  button(dialog(), '填入时间戳名称').click();
  await until(() => /^hl_\d{8}_\d{6}$/.test(dialog().querySelector('input[required]').value), 'timestamp filled');
  const snapname = dialog().querySelector('input[required]').value;
  dialog().querySelector('input[name=vmstate]').click();
  button(dialog(), '创建快照').click();
  await until(() => dialog().querySelectorAll('.pve-snapshot').length === 4, 'snapshot created while locked and list refreshed');
  assert.deepEqual(JSON.parse(callsFor('POST', '/qemu/100/snapshots')[0].body), { snapname, description: '', vmstate: true });

  guests[0].locked = false;
  // Both the overview summary and PVE dashboard can have a routine polling timer.
  for (const timer of intervals.values()) if (timer.ms === 15_000) timer.callback();
  await until(() => !button(baseSnapshot(), '回滚').disabled, 'open modal picked up core lock change');
  button(baseSnapshot(), '回滚').click();
  await until(() => dialog().querySelector('.pve-confirm'), 'rollback confirmation is shown');
  assert.equal(callsFor('POST', '/base/rollback').length, 0);
  button(dialog(), '确认操作').click();
  await until(() => callsFor('POST', '/base/rollback').length === 1 && dialog().textContent.includes('回滚快照已完成'), 'rollback confirmed');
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
  assert.equal(button(dialog().querySelector('.backup-cards'), '删除').disabled, true);
  dialog().querySelector('input[name=protected]').click();
  button(dialog(), '开始备份').click();
  await until(() => dialog().querySelector('.log-box')?.textContent === 'Starting backup', 'vzdump starts polling in modal');
  assert.deepEqual(JSON.parse(callsFor('POST', '/qemu/100/backups')[0].body),
    { storage: 'local', mode: 'snapshot', compress: 'zstd', notes: '', protected: true });
  button(dialog(), '关闭').click();
  await until(() => !dialog() && document.querySelector('.task-banner')?.textContent.includes('运行中'), 'active task stays visible after closing modal');
  button(document, '备份仓库').click();
  await until(() => document.querySelector('.storage-strip') && document.querySelector('.backup-cards article'), 'repository switched to storage and archives');
  assert.match(document.querySelector('.storage-strip').textContent, /可用 9\.0 GiB/);
  assert.ok(!document.querySelector('.vm-cards'));
  button(document.querySelector('.task-banner'), '查看日志').click();
  await until(() => dialog()?.querySelector('.log-box')?.textContent === 'Starting backup', 'banner opens live logs');
  finished = true;
  const taskTimer = [...intervals.values()].find(timer => timer.ms === 1_500);
  assert.ok(taskTimer);
  taskTimer.callback();
  await until(() => dialog().querySelector('.log-box').textContent === 'TASK OK', 'polling captured final log');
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
  button(row(document, 'Media'), '快照 / 备份').click();
  await until(() => dialog()?.textContent.includes('LXC 101'), 'LXC modal opens from table entry');
  assert.ok(!dialog().querySelector('input[name=vmstate]'));
});

test('sparse defaults fill with PVE-only data and bind to the pinned service', async t => {
  const audit = { id: 'widget-audit', service_id: 'pve-2', service_name: '第二台', time: '2026-12-10T01:00:00Z',
    target: 'pve/qemu/100', action: 'snapshot_create', result: 'PVE 已受理' };
  const app = fixture(t, '#/', { viewportWidth: 390, initialPins: ['pve-2'],
    initialWidgets: { trigger: 'sparse', customized: false, widgets: [] }, auditEntries: [audit] });
  const { document, calls, window } = app;
  const kinds = () => [...document.querySelectorAll('.overview-widget')].map(card => card.dataset.kind);
  await until(() => document.querySelector('[data-kind=pve_node] [role=meter]') &&
    document.querySelector('[data-kind=pve_audit]')?.textContent.includes('创建快照'), 'first node data and filtered PVE audit loaded');
  assert.deepEqual(kinds(), ['pve_node', 'pve_guests', 'pve_audit']);
  assert.match(document.querySelector('[data-kind=pve_node]').textContent, /PVE 节点资源（pve）/);
  assert.match(document.querySelector('[data-kind=pve_guests]').textContent, /1 \/ 2 实例运行/);
  assert.ok(calls.some(call => call.url === '/api/audit?service_id=pve-2'));
  assert.ok(calls.some(call => call.url === '/api/services/pve-2/pve/nodes/pve'));
  assert.ok(!calls.some(call => call.url === '/api/services/pve-1/pve/nodes'));
  button(document.querySelector('[data-kind=pve_audit]'), '查看全部 →').click();
  await until(() => document.querySelector('dialog[open] .audit-row')?.textContent.includes('创建快照'), 'audit drawer opened');
  button(document.querySelector('dialog[open]'), '关闭').click();
  await until(() => !document.querySelector('dialog[open]'), 'audit drawer closed');
  button(document.querySelector('[data-kind=pve_guests]'), '进入控制台 →').click();
  await until(() => window.location.hash === '#/pve/pve-2', 'widget opens the correct console');
});

test('layout editor saves custom links and notes, span, order and trigger across clients', async t => {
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
    button(document.querySelector('.layout-bar'), '＋ 添加补位模块').click();
    return until(() => dialog()?.querySelector('.widget-options'), 'widget picker opened');
  }
  await until(() => document.querySelectorAll('.service-card').length === 2 && app.calls.some(call => call.url === '/api/overview/widgets'), 'homepage loaded');
  assert.equal(cards().length, 0, 'a default non-PVE homepage has no automatic modules');
  button(document, '调控布局').click();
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
  let pointerTarget = serviceCard;
  document.elementFromPoint = () => pointerTarget;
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
  assert.equal(serviceCard.dataset.drop, undefined, 'widget cannot be dropped on a service card');
  pointerTarget = linkCard;
  pointer('pointermove', 15, 100);
  await until(() => linkCard.dataset.drop === 'before', 'touch widget drag shows the drop target');
  pointer('pointerup', 15, 100);
  await until(() => app.widgetLayout().widgets[0]?.kind === 'custom_notes' &&
    cards()[0]?.dataset.kind === 'custom_notes' && !button(document, '完成布局').disabled, 'widget touch drag saves order');
  assert.deepEqual([...document.querySelectorAll('.service-card')].map(card => card.id), ['service-card-wiki', 'service-card-nas']);
  button(document, '完成布局').click();
  await until(() => cards().length === 0, 'sparse hides widgets when two columns are filled');
  button(document, '调控布局').click();
  await until(() => cards().length === 2, 'hidden widgets remain configurable');
  button(document, '始终显示').click();
  await until(() => button(document, '始终显示').getAttribute('aria-pressed') === 'true', 'always saved');
  button(document, '完成布局').click();
  await until(() => cards().length === 2 && !document.querySelector('.layout-bar'), 'always shows widgets even in a full grid');

  const mobile = fixture(t, '#/', { viewportWidth: 390, initialServices: services, initialWidgets: app.widgetLayout() });
  await until(() => mobile.document.querySelectorAll('.overview-widget').length === 2, 'second client loads persisted widgets');
  assert.deepEqual([...mobile.document.querySelectorAll('.overview-widget')].map(card => card.dataset.span), ['full', '1']);
  assert.equal(mobile.document.querySelector('.widget-rows a').textContent.includes('Wiki 内网'), true);
  button(document, '调控布局').click();
  await until(() => document.querySelector('.layout-bar'), 'layout resumed');
  button(cards()[0], '移除模块：家庭网络备忘').click();
  await until(() => cards().length === 1, 'custom note removed');
  button(document, '有空位时自动补').click();
  await until(() => app.widgetLayout().trigger === 'sparse', 'sparse persisted again');
  assert.deepEqual(app.widgetLayout().widgets.map(widget => widget.title), ['新版入口']);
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
  button(document, '调控布局').click();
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
  assert.deepEqual(app.widgetLayout().widgets[0],
    { id: 'resource', kind: 'pve_node', title: 'PVE 节点资源', span: '1', service_id: 'pve-2', node: 'second-node' });
});

test('widget picker isolates adapter groups and saves the selected PVE binding', async t => {
  const wiki = { ...testServices[0], id: 'wiki', name: 'Wiki', adapter_type: 'none' };
  const app = fixture(t, '#/', { viewportWidth: 390, initialServices: [...testServices, wiki], initialPins: ['pve-2'] });
  const { document, window } = app;
  const dialog = () => document.querySelector('dialog[open]');
  const sections = () => [...dialog().querySelectorAll('.widget-picker section')];
  const headings = () => sections().map(section => section.querySelector('h3').textContent);
  const options = section => [...section.querySelectorAll('.widget-options button')].map(item => item.getAttribute('aria-label'));
  const nav = () => dialog().querySelector('.widget-category-filters');
  const binding = () => dialog().querySelector('.widget-binding select');
  await until(() => document.querySelector('.service-card'), 'homepage loaded');
  button(document, '调控布局').click();
  await until(() => document.querySelector('.widget-add:not(:disabled)'), 'picker enabled');
  button(document, '＋ 添加补位模块').click();
  await until(() => dialog()?.querySelector('.widget-group-card'), 'picker opened with adapter group');

  const pveOptions = ['PVE 节点资源', 'PVE 实例速览', 'PVE 操作动态'];
  const generalOptions = ['主机网络概况', '最近日志动态'];
  const customOptions = ['＋ 自定义快捷入口', '＋ 自定义备忘 / 拓扑'];
  const allHeadings = ['PVE 模块（独立服务分组）', '通用与主机模块', '自由定制卡片'];
  assert.deepEqual(headings(), allHeadings);
  assert.deepEqual(sections().map(options), [pveOptions, generalOptions, customOptions]);
  assert.equal(sections()[0], dialog().querySelector('.widget-group-card'));
  assert.equal(button(nav(), '全部').getAttribute('aria-pressed'), 'true');
  assert.deepEqual([...nav().querySelectorAll('button')].slice(1).map(item => item.textContent.trim()),
    ['PVE 模块 · 3', '通用与主机 · 2', '自由定制 · 2']);
  assert.equal(nav().querySelector('.widget-extension-note').textContent, '其他服务 · 后续扩展');
  assert.ok(!nav().querySelector('button .widget-extension-note'));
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
  await filter('PVE 模块', [pveOptions]);
  assert.equal(binding().value, 'pve-1');
  await filter('通用与主机', [generalOptions]);
  assert.equal(binding(), null);
  await filter('自由定制', [customOptions]);
  await filter('全部', [pveOptions, generalOptions, customOptions]);
  assert.deepEqual(headings(), allHeadings);
  await filter('PVE 模块', [pveOptions]);
  button(sections()[0], 'PVE 实例速览').click();
  await until(() => dialog()?.querySelector('.widget-editor'), 'selected module enters editor');
  assert.equal(dialog().querySelector('select option[value=pve-1]').parentElement.value, 'pve-1');
  button(dialog(), '保存模块').click();
  await until(() => !dialog() && document.querySelector('[data-kind=pve_guests]'), 'PVE widget saved');
  assert.equal(app.widgetLayout().widgets[0].service_id, 'pve-1');
  assert.equal(app.widgetLayout().widgets[0].kind, 'pve_guests');
});
