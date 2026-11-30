'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const { createMockSupabaseClient } = require('./e2e/harness/mock-supabase');
const SupabaseWorkerStore = require('../src/storage/supabase-worker-store');
const SupabaseDashboardStore = require('../src/storage/supabase-dashboard-store');
const { WorkerRegistry } = require('../src/services/worker-registry');
const FleetOperations = require('../src/services/fleet-operations');
const { WispbyteWorkerMonitor } = require('../src/services/wispbyte-worker-monitor');
const WispbyteKeepAliveManager = require('../src/services/wispbyte-keepalive');
const { AdminNotifier } = require('../src/services/admin-notifier');
const { createAdminApi } = require('../src/http/routes/admin-api');
const { createUserApi } = require('../src/http/routes/user-api');
const { createWorkerApi } = require('../src/http/routes/worker-api');

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_BOT_SECRET = 'super-secret-worker-key-for-tests-12345';

function createMockLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {}
  };
}

async function startTestServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

test('UNBLOCK-01: bootstrap never locks banned/ip_limited workers and /events forwards notifications', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const sentAlerts = [];
  const adminNotifier = new AdminNotifier({ store: accessStore, logger: createMockLogger() });
  adminNotifier.sendAlert = async (payload) => {
    sentAlerts.push(payload);
    return true;
  };
  adminNotifier.dispatchUserDm = async () => true;

  const registry = new WorkerRegistry({
    store: workerStore,
    accessStore,
    encryptionKey: TEST_ENC_KEY,
    adminNotifier
  });
  await registry.load();
  const { worker } = await registry.add({ workerId: 'w-unblock-1', name: 'Bot 01', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  assert.ok(worker);

  // Even if legacy status had banned + restriction, updateStatus clears restriction and bootstrap never locks worker
  await registry.updateStatus('w-unblock-1', { state: 'banned', restriction: 'banned', lastKickReason: 'You are banned' }, 'wispbyte-poll');
  const bootBanned = await registry.bootstrap('w-unblock-1');
  assert.strictEqual(bootBanned.restriction, null, 'bootstrap must keep restriction === null on banned state');
  assert.strictEqual(bootBanned.restricted, false, 'bootstrap must keep restricted === false');

  await registry.updateStatus('w-unblock-1', { state: 'ip_limited', restriction: 'ip_limited', lastKickReason: 'Trùng IP' }, 'wispbyte-poll');
  const bootIp = await registry.bootstrap('w-unblock-1');
  assert.strictEqual(bootIp.restriction, null, 'bootstrap must keep restriction === null on ip_limited state');
  assert.strictEqual(bootIp.restricted, false, 'bootstrap must keep restricted === false');

  // Mount worker API to verify /events forwards banned and ip_limited as notifications
  const app = express();
  app.use(express.json());
  const workerRouter = createWorkerApi({
    registry,
    broker: { poll: async () => null, acceptResult: async () => ({ ok: true }) },
    workerStore,
    adminNotifier,
    config: { botSecretKey: TEST_BOT_SECRET },
    logger: createMockLogger()
  });
  app.use('/api/v1/workers/:workerId', workerRouter);
  const srv = await startTestServer(app);
  try {
    const resBan = await fetch(`${srv.baseUrl}/api/v1/workers/w-unblock-1/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-manager-bot-id': 'w-unblock-1',
        'x-worker-secret': TEST_BOT_SECRET
      },
      body: JSON.stringify({ type: 'banned', reason: 'Tài khoản bị khóa trên KingMC' })
    });
    assert.strictEqual(resBan.status, 200);

    const resIp = await fetch(`${srv.baseUrl}/api/v1/workers/w-unblock-1/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-manager-bot-id': 'w-unblock-1',
        'x-worker-secret': TEST_BOT_SECRET
      },
      body: JSON.stringify({ type: 'ip_limited', reason: 'Trùng IP với kết nối khác' })
    });
    assert.strictEqual(resIp.status, 200);

    assert.ok(sentAlerts.some((a) => a.event === 'banned' && a.bypassInGameFilter === true), 'AdminNotifier must receive banned event');
    assert.ok(sentAlerts.some((a) => a.event === 'ip_limited' && a.bypassInGameFilter === true), 'AdminNotifier must receive ip_limited event');
  } finally {
    await srv.close();
  }
});

test('RESET-DUAL-01: per-worker reset supports mode=data (keep customer) vs mode=all (unassign customer)', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey: TEST_ENC_KEY });
  await registry.load();
  await registry.add({ workerId: 'bot-dual-1', name: 'Bot Dual 1', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  await registry.add({ workerId: 'bot-dual-2', name: 'Bot Dual 2', provider: 'wispbyte', secret: TEST_BOT_SECRET });

  await accessStore.setAccess('usr_cust_a', {
    username: 'customera',
    password: 'Password123!',
    role: 'user',
    workerIds: ['bot-dual-1', 'bot-dual-2'],
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  }, 'admin');

  await registry.updateCredentials('bot-dual-1', { username: 'SteveA', password: 'pw1' });
  await registry.updateCredentials('bot-dual-2', { username: 'AlexB', password: 'pw2' });

  const stopCalls = [];
  const clearedWorkers = [];
  let sessionCacheResets = 0;

  const mockBroker = {
    dispatch: async (workerId, action, payload) => {
      stopCalls.push({ workerId, action, payload });
      return { ok: true, delivered: true, result: { ok: true } };
    }
  };
  const mockCommandStore = {
    clearWorker: async (workerId) => { clearedWorkers.push(workerId); }
  };

  const adminRouter = createAdminApi({
    store: accessStore,
    entitlementService: {},
    registry,
    broker: mockBroker,
    commandStore: mockCommandStore,
    fleetOperations: new FleetOperations({ registry, broker: mockBroker, store: accessStore, commandStore: mockCommandStore, logger: createMockLogger() }),
    adminNotifier: null,
    config: {},
    logger: createMockLogger(),
    resetSessionAuthCache: () => { sessionCacheResets += 1; }
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.managerAuthSession = { username: 'admin', role: 'admin' };
    next();
  });
  app.use('/api/admin', adminRouter);
  const srv = await startTestServer(app);

  try {
    // 1. Mode 'data': wipe bot data, keep customer assignment!
    const resData = await fetch(`${srv.baseUrl}/api/admin/bot/bot-dual-1/reset-customer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'data', removeAssignment: false })
    });
    assert.strictEqual(resData.status, 200);
    const jsonData = await resData.json();
    assert.strictEqual(jsonData.ok, true);
    assert.strictEqual(jsonData.mode, 'data');
    assert.strictEqual(jsonData.removeAssignment, false);

    assert.ok(clearedWorkers.includes('bot-dual-1'), 'commandStore.clearWorker must run');
    const credsAfterData = await registry.privateSettings('bot-dual-1');
    assert.strictEqual(credsAfterData.credentialsConfigured, false, 'mode=data must wipe MC credentials');
    const assignedAfterData = await accessStore.assignedUser('bot-dual-1');
    assert.strictEqual(assignedAfterData?.userId, 'usr_cust_a', 'mode=data MUST keep customer assignment');

    // 2. Mode 'all': wipe bot data AND unassign customer!
    const resAll = await fetch(`${srv.baseUrl}/api/admin/bot/bot-dual-1/reset-customer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all', removeAssignment: true })
    });
    assert.strictEqual(resAll.status, 200);
    const jsonAll = await resAll.json();
    assert.strictEqual(jsonAll.ok, true);
    assert.strictEqual(jsonAll.mode, 'all');
    assert.strictEqual(jsonAll.removeAssignment, true);
    assert.ok(sessionCacheResets >= 1, 'session auth cache must reset after unassigning');

    const assignedAfterAll = await accessStore.assignedUser('bot-dual-1');
    assert.strictEqual(assignedAfterAll, null, 'mode=all MUST remove customer assignment from manager_assignments');
    const custAfterAll = await accessStore.getAccess('usr_cust_a', { bypassCache: true });
    assert.deepStrictEqual(custAfterAll.workerIds, ['bot-dual-2'], 'user workerIds/assigned_bot_ids must only retain bot-dual-2');
    assert.ok(stopCalls.some((c) => c.workerId === 'bot-dual-1' && c.action === 'stop'));
  } finally {
    await srv.close();
  }
});

test('RESET-ALL-01: global /all/reset resets all workers with optional global unassignment', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey: TEST_ENC_KEY });
  await registry.load();
  await registry.add({ workerId: 'bot-all-1', name: 'Bot All 1', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  await registry.add({ workerId: 'bot-all-2', name: 'Bot All 2', provider: 'wispbyte', secret: TEST_BOT_SECRET });

  await accessStore.setAccess('usr_g1', {
    username: 'globaluser1',
    password: 'Password123!',
    role: 'user',
    workerIds: ['bot-all-1'],
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  }, 'admin');
  await accessStore.setAccess('usr_g2', {
    username: 'globaluser2',
    password: 'Password123!',
    role: 'user',
    workerIds: ['bot-all-2'],
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  }, 'admin');

  await registry.updateCredentials('bot-all-1', { username: 'User1MC', password: 'pw1' });
  await registry.updateCredentials('bot-all-2', { username: 'User2MC', password: 'pw2' });

  const sseBroadcasts = [];
  const clearedWorkers = [];
  const mockBroker = {
    dispatch: async () => ({ ok: true, delivered: true, result: { ok: true } })
  };
  const mockCommandStore = {
    clearWorker: async (id) => { clearedWorkers.push(id); }
  };
  const fleetOperations = new FleetOperations({
    registry,
    broker: mockBroker,
    store: accessStore,
    commandStore: mockCommandStore,
    logger: createMockLogger()
  });

  const adminRouter = createAdminApi({
    store: accessStore,
    entitlementService: {},
    registry,
    broker: mockBroker,
    commandStore: mockCommandStore,
    fleetOperations,
    adminNotifier: null,
    config: {},
    logger: createMockLogger(),
    broadcastSystemSseEvent: (eventName, payload) => { sseBroadcasts.push({ eventName, payload }); }
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.managerAuthSession = { username: 'admin', role: 'admin' };
    next();
  });
  app.use('/api/admin', adminRouter);
  const srv = await startTestServer(app);

  try {
    // 1. /all/reset mode='data' (keep assignments)
    const resDataOnly = await fetch(`${srv.baseUrl}/api/admin/all/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'data', removeAssignments: false })
    });
    assert.strictEqual(resDataOnly.status, 200);
    const jsonDataOnly = await resDataOnly.json();
    assert.strictEqual(jsonDataOnly.ok, true);
    assert.strictEqual(jsonDataOnly.removeAssignments, false);
    assert.strictEqual(jsonDataOnly.result.okCount, 2);

    assert.strictEqual((await registry.privateSettings('bot-all-1')).credentialsConfigured, false);
    assert.strictEqual((await registry.privateSettings('bot-all-2')).credentialsConfigured, false);
    assert.strictEqual((await accessStore.assignedUser('bot-all-1'))?.userId, 'usr_g1', 'mode=data must preserve g1 assignment');
    assert.strictEqual((await accessStore.assignedUser('bot-all-2'))?.userId, 'usr_g2', 'mode=data must preserve g2 assignment');

    // Re-add credentials then trigger /all/reset mode='all' (remove all customer assignments)
    await registry.updateCredentials('bot-all-1', { username: 'User1MC_2', password: 'pw1' });
    const resResetAll = await fetch(`${srv.baseUrl}/api/admin/all/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all', removeAssignments: true })
    });
    assert.strictEqual(resResetAll.status, 200);
    const jsonResetAll = await resResetAll.json();
    assert.strictEqual(jsonResetAll.ok, true);
    assert.strictEqual(jsonResetAll.removeAssignments, true);
    assert.strictEqual(jsonResetAll.result.assignmentsCleared, true);

    assert.strictEqual(await accessStore.assignedUser('bot-all-1'), null, 'bot-all-1 assignment must be cleared');
    assert.strictEqual(await accessStore.assignedUser('bot-all-2'), null, 'bot-all-2 assignment must be cleared');
    assert.deepStrictEqual((await accessStore.getAccess('usr_g1', { bypassCache: true })).workerIds, []);
    assert.deepStrictEqual((await accessStore.getAccess('usr_g2', { bypassCache: true })).workerIds, []);
    assert.ok(clearedWorkers.includes('bot-all-1') && clearedWorkers.includes('bot-all-2'));
    assert.ok(sseBroadcasts.some((b) => b.eventName === 'bots_reset_all' && b.payload.removeAssignments === true));
  } finally {
    await srv.close();
  }
});

test('WISPBYTE-MON-01: WispbyteWorkerMonitor marks stale worker unavailable, alerts admin once, and notifies recovery', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const sentAlerts = [];
  const adminNotifier = {
    sendAlert: async (payload) => {
      sentAlerts.push(payload);
      return true;
    }
  };

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey: TEST_ENC_KEY, adminNotifier });
  await registry.load();
  await registry.add({ workerId: 'w-wisp-mon-1', name: 'WispBot 01', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  await accessStore.setAccess('usr_wisp_owner', {
    username: 'wispowner',
    password: 'Password123!',
    role: 'user',
    workerIds: ['w-wisp-mon-1'],
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  }, 'admin');

  // Simulate worker checked in earlier, now heartbeat/poller went stale (> 3 min ago)
  let pollerActive = false;
  registry.setPollerCheck(() => pollerActive);
  await workerStore.update('w-wisp-mon-1', {
    status: { state: 'online', online: true, transport: 'wispbyte-poll', username: 'AfkHero' },
    lastHeartbeat: new Date(Date.now() - 10 * 60 * 1000)
  });
  registry.liveHeartbeats.delete('w-wisp-mon-1');

  let fakeNow = Date.now();
  const monitor = new WispbyteWorkerMonitor({
    registry,
    store: accessStore,
    adminNotifier,
    logger: createMockLogger(),
    startupGraceMs: 0,
    reAlertCooldownMs: 3600000,
    nowFn: () => fakeNow
  });

  const pulses = [];
  registry.onPulse((p) => pulses.push(p));

  // Sweep 1: detects unavailable -> updates status, emits pulse, alerts Admin once
  const r1 = await monitor.checkAll();
  assert.strictEqual(r1.unavailableCount, 1);
  assert.strictEqual(r1.alertedCount, 1);
  assert.strictEqual(r1.recoveredCount, 0);

  const afterDown = await registry.find('w-wisp-mon-1', { bypassCache: true });
  assert.strictEqual(afterDown.status.state, 'offline');
  assert.strictEqual(afterDown.status.online, false);
  assert.ok(afterDown.status.lastError.includes('Unavailable'));
  assert.ok(pulses.some((p) => p.workerId === 'w-wisp-mon-1' && p.reason === 'worker_unavailable'));

  assert.strictEqual(sentAlerts.length, 1);
  assert.strictEqual(sentAlerts[0].event, 'wispbyte_worker_unavailable');
  assert.strictEqual(sentAlerts[0].bypassInGameFilter, true);
  assert.ok(sentAlerts[0].message.includes('wispowner'));

  // Sweep 2 (1 minute later, still down): must NOT spam Admin alert before cooldown
  fakeNow += 60000;
  const r2 = await monitor.checkAll();
  assert.strictEqual(r2.unavailableCount, 1);
  assert.strictEqual(r2.alertedCount, 0, 'Consecutive down sweep within cooldown must not duplicate Admin alerts');
  assert.strictEqual(sentAlerts.length, 1);

  // Worker reconnects -> sweep 3 emits recovery notice
  pollerActive = true;
  fakeNow += 60000;
  const r3 = await monitor.checkAll();
  assert.strictEqual(r3.unavailableCount, 0);
  assert.strictEqual(r3.recoveredCount, 1);
  assert.strictEqual(sentAlerts.length, 2);
  assert.strictEqual(sentAlerts[1].event, 'wispbyte_worker_recovered');
});

test('WISPBYTE-MON-02: WispbyteKeepAliveManager alerts Admin when panel ping returns error', async () => {
  const sentAlerts = [];
  const fakeStore = {
    getSetting: async () => [
      { id: 'acc1', name: 'MainWisp', cookie: 'session=abc', panelUrl: 'https://wispbyte.com/client' }
    ],
    setSetting: async () => {}
  };
  const mgr = new WispbyteKeepAliveManager({
    store: fakeStore,
    adminNotifier: { sendAlert: async (a) => sentAlerts.push(a) },
    logger: createMockLogger()
  });
  mgr.pingAccount = async () => ({ id: 'acc1', name: 'MainWisp', success: false, status: 'error', message: 'HTTP 521 Web server is down' });

  const res = await mgr.checkAll({ notifyDiscord: true, skipFreshWithinMs: 0 });
  assert.strictEqual(res.errorCount, 1);
  assert.strictEqual(sentAlerts.length, 1);
  assert.strictEqual(sentAlerts[0].event, 'wispbyte_panel_unavailable');
});

test('RESET-UI-CSS-01: reset mode radios exclude 100% text-input stretch and #detailProxyPanel is admin-only', () => {
  const dashDir = path.join(__dirname, '../src/http/views/dashboard');
  const baseCss = fs.readFileSync(path.join(dashDir, 'styles/01-tokens-and-base.css'), 'utf8');
  const modalCss = fs.readFileSync(path.join(dashDir, 'styles/03-modals-and-profile.css'), 'utf8');
  const respCss = fs.readFileSync(path.join(dashDir, 'styles/06-responsive-and-themes.css'), 'utf8');
  const modalsHtml = fs.readFileSync(path.join(dashDir, 'partials/06-modals-extra.html'), 'utf8');
  const detailHtml = fs.readFileSync(path.join(dashDir, 'partials/03-fleet-and-detail.html'), 'utf8');

  assert.match(baseCss, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), select, textarea/);
  assert.match(baseCss, /input\[type="radio"\],\s*input\[type="checkbox"\]\s*\{[\s\S]*width:\s*auto;/);
  assert.match(respCss, /input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), select, textarea/);
  assert.match(modalCss, /\.reset-mode-option\s+input\[type="radio"\]\s*\{[\s\S]*width:\s*16px;[\s\S]*height:\s*16px;/);
  assert.match(modalsHtml, /class="modal-card reset-modal-card"/);
  assert.match(modalsHtml, /class="reset-mode-list"/);
  assert.match(detailHtml, /class="panel admin-only" id="detailProxyPanel"/);
});

test('USER-PROXY-01: proxy routes & settings stay hidden from non-admin users while Admin can configure/test/clear SOCKS5 proxy', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey: TEST_ENC_KEY });
  await registry.load();
  await registry.add({ workerId: 'bot-uproxy-1', name: 'Bot UProxy 1', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  await registry.add({ workerId: 'bot-uproxy-other', name: 'Bot UProxy Other', provider: 'wispbyte', secret: TEST_BOT_SECRET });

  await accessStore.setAccess('usr_proxy_owner', {
    username: 'proxyowner',
    password: 'Password123!',
    role: 'user',
    workerIds: ['bot-uproxy-1'],
    allowAccountChange: true,
    expiresAt: new Date(Date.now() + 86400000).toISOString()
  }, 'admin');

  let sessionState = {
    userId: 'usr_proxy_owner',
    username: 'proxyowner',
    role: 'user',
    status: 'active',
    assignedBotIds: ['bot-uproxy-1'],
    allowAccountChange: true,
    expiresAt: Date.now() + 86400000
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.managerAuthSession = sessionState;
    next();
  });
  app.use('/api/manager', createUserApi({
    store: accessStore,
    registry,
    broker: { dispatch: async () => ({ ok: true }) },
    config: { encryptionKey: TEST_ENC_KEY },
    logger: createMockLogger()
  }));

  const srv = await startTestServer(app);
  try {
    // 1. Regular user (even owning bot + allowAccountChange=true) is blocked from proxy routes & proxy settings
    const userSaveRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { enabled: true, protocol: 'socks5', host: '8.8.4.4', port: 1080, username: 'u1', password: 'pw1' } })
    });
    assert.strictEqual(userSaveRes.status, 403);

    const userGetRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`);
    assert.strictEqual(userGetRes.status, 403);

    const userTestRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { host: '8.8.4.4', port: 1080 }, skipTcpProbe: true })
    });
    assert.strictEqual(userTestRes.status, 403);

    const userPatchSettingsRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { enabled: true, protocol: 'socks5', host: '8.8.4.4', port: 1080 } })
    });
    assert.strictEqual(userPatchSettingsRes.status, 403);

    const userSettingsRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/settings`);
    assert.strictEqual(userSettingsRes.status, 200);
    const userSettingsJson = await userSettingsRes.json();
    assert.strictEqual(userSettingsJson.settings.proxy, null);

    // 2. Admin can configure, inspect (without leaking password), test, and clear SOCKS5 proxy while SSRF is blocked
    sessionState = { userId: 'admin', username: 'admin', role: 'admin', status: 'active', expiresAt: Date.now() + 86400000 };
    const saveRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { enabled: true, protocol: 'socks5', host: '8.8.4.4', port: 1080, username: 'u1', password: 'pw1' } })
    });
    assert.strictEqual(saveRes.status, 200);

    const getProxyRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`);
    assert.strictEqual(getProxyRes.status, 200);
    const getProxyJson = await getProxyRes.json();
    assert.strictEqual(getProxyJson.proxy.enabled, true);
    assert.strictEqual(getProxyJson.proxy.host, '8.8.4.4');
    assert.strictEqual(getProxyJson.proxy.hasPassword, true);
    assert.strictEqual(getProxyJson.proxy.password, undefined);

    const getSettingsRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/settings`);
    assert.strictEqual(getSettingsRes.status, 200);
    const getSettingsJson = await getSettingsRes.json();
    assert.strictEqual(getSettingsJson.settings.proxy.host, '8.8.4.4');
    assert.strictEqual(getSettingsJson.settings.proxy.hasPassword, true);
    assert.strictEqual(getSettingsJson.settings.proxy.password, undefined);

    const testRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { host: '8.8.4.4', port: 1080 }, skipTcpProbe: true })
    });
    assert.strictEqual(testRes.status, 200);

    const ssrfRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { enabled: true, protocol: 'socks5', host: '127.0.0.1', port: 1080 } })
    });
    assert.strictEqual(ssrfRes.status, 400);

    const clearRes = await fetch(`${srv.baseUrl}/api/manager/bot/bot-uproxy-1/proxy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proxy: { enabled: false } })
    });
    assert.strictEqual(clearRes.status, 200);
    assert.strictEqual((await registry.bootstrap('bot-uproxy-1')).settings.proxyUrl, '');
  } finally {
    await srv.close();
  }
});

test('RESET-WIPE-PROXY-CHAT-01: per-worker and /all/reset wipe proxy AND persisted bot_chat_logs completely', async () => {
  const supabase = createMockSupabaseClient();
  const workerStore = new SupabaseWorkerStore(supabase, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabase);
  await workerStore.initialize();
  await accessStore.initialize();

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey: TEST_ENC_KEY });
  await registry.load();
  const added = await registry.add({ workerId: 'bot-wipe-1', name: 'Bot Wipe 1', provider: 'wispbyte', secret: TEST_BOT_SECRET });
  const botNumKey = String(added.worker.botNumber || 'bot-wipe-1');

  const mockBroker = {
    dispatch: async () => ({ ok: true, delivered: true, result: { ok: true } })
  };
  const mockCommandStore = { clearWorker: async () => {} };
  const fleetOperations = new FleetOperations({
    registry,
    broker: mockBroker,
    store: accessStore,
    commandStore: mockCommandStore,
    logger: createMockLogger()
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.managerAuthSession = { username: 'admin', role: 'admin', userId: 'admin', assignedBotIds: ['bot-wipe-1'] };
    next();
  });
  app.use('/api/admin', createAdminApi({
    store: accessStore,
    entitlementService: {},
    registry,
    broker: mockBroker,
    commandStore: mockCommandStore,
    fleetOperations,
    adminNotifier: null,
    config: {},
    logger: createMockLogger(),
    resetSessionAuthCache: () => {}
  }));
  app.use('/api/manager', createUserApi({
    store: accessStore,
    registry,
    broker: mockBroker,
    config: { encryptionKey: TEST_ENC_KEY },
    logger: createMockLogger()
  }));

  async function seedProxyAndChat() {
    await registry.updateProxy('bot-wipe-1', 'socks5://u:pw@8.8.4.4:1080');
    await registry.addEvent('bot-wipe-1', { type: 'chat', message: '<Steve> old chat msg 1', occurredAt: new Date().toISOString() });
    await workerStore.addChatLog(botNumKey, { type: 'chat', message: '<Steve> persisted chat by botNumber', occurredAt: new Date().toISOString() });
    await workerStore.addChatLog('bot-wipe-1', { type: 'chat', message: '<Steve> persisted chat by workerId', occurredAt: new Date().toISOString() });
    await supabase.from('bot_settings').upsert({ bot_id: botNumKey, proxy: { enabled: true, host: '8.8.4.4' } });
  }

  const srv = await startTestServer(app);
  try {
    // A. Per-worker Reset (mode='data') wipes proxy + bot_chat_logs + chatLogsCache
    await seedProxyAndChat();
    assert.ok(supabase.db.tables.get('bot_chat_logs').size >= 2);
    const resetOne = await fetch(`${srv.baseUrl}/api/admin/bot/bot-wipe-1/reset-customer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'data', removeAssignment: false })
    });
    assert.strictEqual(resetOne.status, 200);

    const chatsAfterOne = await (await fetch(`${srv.baseUrl}/api/manager/bot/bot-wipe-1/chat-logs`)).json();
    assert.deepStrictEqual(chatsAfterOne.logs, [], 'GET /chat-logs must return empty array after per-worker reset');
    assert.strictEqual(supabase.db.tables.get('bot_chat_logs').size, 0, 'bot_chat_logs table must be cleared');
    assert.strictEqual(supabase.db.tables.get('bot_settings').has(botNumKey), false, 'bot_settings row must be deleted');

    const proxyAfterOne = await (await fetch(`${srv.baseUrl}/api/manager/bot/bot-wipe-1/proxy`)).json();
    assert.strictEqual(proxyAfterOne.proxy.enabled, false);
    assert.strictEqual(proxyAfterOne.proxy.host, '');
    await registry.updateSettings('bot-wipe-1', { ecoMode: false });
    assert.strictEqual((await registry.bootstrap('bot-wipe-1')).settings.proxyUrl, '', 'bootstrap must keep sending empty proxyUrl even after updating non-proxy setting');

    // B. Global /all/reset wipes proxy + bot_chat_logs + chatLogsCache
    await seedProxyAndChat();
    assert.ok(supabase.db.tables.get('bot_chat_logs').size >= 2);
    const resetAll = await fetch(`${srv.baseUrl}/api/admin/all/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'data', removeAssignments: false })
    });
    assert.strictEqual(resetAll.status, 200);

    const chatsAfterAll = await (await fetch(`${srv.baseUrl}/api/manager/bot/bot-wipe-1/chat-logs`)).json();
    assert.deepStrictEqual(chatsAfterAll.logs, [], 'GET /chat-logs must return empty array after global /all/reset');
    assert.strictEqual(supabase.db.tables.get('bot_chat_logs').size, 0, 'bot_chat_logs table must be cleared on /all/reset');
    const proxyAfterAll = await (await fetch(`${srv.baseUrl}/api/manager/bot/bot-wipe-1/proxy`)).json();
    assert.strictEqual(proxyAfterAll.proxy.enabled, false);
    assert.strictEqual(proxyAfterAll.proxy.host, '');
  } finally {
    await srv.close();
  }
});
