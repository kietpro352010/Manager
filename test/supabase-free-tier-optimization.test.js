'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');

const SupabaseDashboardStore = require('../src/storage/supabase-dashboard-store');
const SupabaseWorkerStore = require('../src/storage/supabase-worker-store');
const { SupabaseAdapter } = require('../src/storage/supabase-client');
const { WorkerRegistry } = require('../src/services/worker-registry');
const { Link4mService } = require('../src/services/link4m-service');
const { createWorkerApi } = require('../src/http/routes/worker-api');
const { createAdminApi } = require('../src/http/routes/admin-api');
const { MockDatabase, createMockSupabaseClient } = require('./e2e/harness/mock-supabase');

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {}
};

function startTestServer(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('SUPABASE-OPT-01: runMaintenanceCleanup fixes manager_locks.lease_until, prunes stale operational rows, and invokes pruneHistoricalData', async () => {
  const db = new MockDatabase();
  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  db.tables.get('manager_locks').set('lock_expired', {
    lock_key: 'lock_expired',
    owner_id: 'old-inst',
    lease_until: new Date(nowMs - 60000).toISOString(),
    fencing_token: 1
  });
  db.tables.get('manager_locks').set('lock_active', {
    lock_key: 'lock_active',
    owner_id: 'live-inst',
    lease_until: new Date(nowMs + 300000).toISOString(),
    fencing_token: 2
  });
  db.tables.get('manager_pending_allocations').set('alloc_expired', {
    id: 'alloc_expired',
    allocation_id: 'alloc_expired',
    expires_at: new Date(nowMs - 60000).toISOString()
  });
  db.tables.get('manager_pending_allocations').set('alloc_active', {
    id: 'alloc_active',
    allocation_id: 'alloc_active',
    expires_at: new Date(nowMs + 300000).toISOString()
  });
  db.tables.get('manager_key_usage_transactions').set('ktx_old', {
    transaction_id: 'ktx_old',
    created_at: new Date(nowMs - 35 * dayMs).toISOString()
  });
  db.tables.get('manager_key_usage_transactions').set('ktx_fresh', {
    transaction_id: 'ktx_fresh',
    created_at: new Date(nowMs - 2 * dayMs).toISOString()
  });
  db.tables.get('bot_chat_logs').set('chat_old', {
    id: 'chat_old',
    bot_id: '1',
    created_at: new Date(nowMs - 5 * dayMs).toISOString(),
    message: 'old chat'
  });
  db.tables.get('bot_chat_logs').set('chat_fresh', {
    id: 'chat_fresh',
    bot_id: '1',
    created_at: new Date(nowMs - 3600 * 1000).toISOString(),
    message: 'fresh chat'
  });
  db.tables.get('bot_event_logs').set('evt_old', {
    id: 'evt_old',
    bot_id: '1',
    created_at: new Date(nowMs - 9 * dayMs).toISOString(),
    message: 'old evt'
  });
  db.tables.get('bot_event_logs').set('evt_fresh', {
    id: 'evt_fresh',
    bot_id: '1',
    created_at: new Date(nowMs - 3600 * 1000).toISOString(),
    message: 'fresh evt'
  });
  db.tables.get('audit_logs').set('aud_old', {
    id: 'aud_old',
    timestamp: new Date(nowMs - 20 * dayMs).toISOString()
  });
  db.tables.get('audit_logs').set('aud_fresh', {
    id: 'aud_fresh',
    timestamp: new Date(nowMs - 2 * dayMs).toISOString()
  });
  db.tables.get('bot_position_logs').set('pos_old', {
    id: 'pos_old',
    bot_id: '1',
    changed_at: new Date(nowMs - 10 * dayMs).toISOString()
  });
  db.tables.get('bot_position_logs').set('pos_fresh', {
    id: 'pos_fresh',
    bot_id: '1',
    changed_at: new Date(nowMs - 2 * dayMs).toISOString()
  });
  db.tables.get('manager_link4m_attempts').set('l4m_purged', {
    attempt_id: 'l4m_purged',
    purge_at: new Date(nowMs - 60000).toISOString()
  });
  db.tables.get('manager_link4m_attempts').set('l4m_kept', {
    attempt_id: 'l4m_kept',
    purge_at: new Date(nowMs + 86400000).toISOString()
  });
  db.tables.get('manager_sessions').set('sess_exp', {
    token_hash: 'sess_exp',
    expires_at: nowMs - 60000
  });
  db.tables.get('manager_sessions').set('sess_live', {
    token_hash: 'sess_live',
    expires_at: nowMs + 600000
  });
  db.tables.get('manager_outbox_queue').set('1', {
    id: 1,
    status: 'completed',
    updated_at: new Date(nowMs - 4 * dayMs).toISOString()
  });
  db.tables.get('manager_commands').set('cmd_old', {
    command_id: 'cmd_old',
    status: 'completed',
    created_at: new Date(nowMs - 2 * dayMs).toISOString()
  });

  const client = createMockSupabaseClient({ db });
  let pruneCalled = 0;
  client.adapter.pruneHistoricalData = async () => {
    pruneCalled += 1;
    return true;
  };
  const store = new SupabaseDashboardStore(client);

  await store.runMaintenanceCleanup();

  assert.equal(pruneCalled, 1);
  assert.equal(db.tables.get('manager_locks').has('lock_expired'), false);
  assert.equal(db.tables.get('manager_locks').has('lock_active'), true);
  assert.equal(db.tables.get('manager_pending_allocations').has('alloc_expired'), false);
  assert.equal(db.tables.get('manager_pending_allocations').has('alloc_active'), true);
  assert.equal(db.tables.get('manager_key_usage_transactions').has('ktx_old'), false);
  assert.equal(db.tables.get('manager_key_usage_transactions').has('ktx_fresh'), true);
  assert.equal(db.tables.get('bot_chat_logs').has('chat_old'), false);
  assert.equal(db.tables.get('bot_chat_logs').has('chat_fresh'), true);
  assert.equal(db.tables.get('bot_event_logs').has('evt_old'), false);
  assert.equal(db.tables.get('bot_event_logs').has('evt_fresh'), true);
  assert.equal(db.tables.get('audit_logs').has('aud_old'), false);
  assert.equal(db.tables.get('audit_logs').has('aud_fresh'), true);
  assert.equal(db.tables.get('bot_position_logs').has('pos_old'), false);
  assert.equal(db.tables.get('bot_position_logs').has('pos_fresh'), true);
  assert.equal(db.tables.get('manager_link4m_attempts').has('l4m_purged'), false);
  assert.equal(db.tables.get('manager_link4m_attempts').has('l4m_kept'), true);
  assert.equal(db.tables.get('manager_sessions').has('sess_exp'), false);
  assert.equal(db.tables.get('manager_sessions').has('sess_live'), true);
  assert.equal(db.tables.get('manager_outbox_queue').has('1'), false);
  assert.equal(db.tables.get('manager_commands').has('cmd_old'), false);
});

test('SUPABASE-OPT-02: audit details truncation, explicit projections, Prefer return=minimal, deleteBackup 204 content-range, and pruneBackups default 5', async () => {
  const longDetails = 'X'.repeat(2500);
  const adapterCaptured = [];
  const adapterStore = new SupabaseDashboardStore({
    from: () => ({}),
    adapter: {
      insertAuditLog: async (entry) => {
        adapterCaptured.push(entry);
        return true;
      }
    }
  });
  await adapterStore.addAudit({ action: 'BIG_EVENT', details: { msg: longDetails } });
  assert.equal(adapterCaptured.length, 1);
  assert.ok(adapterCaptured[0].details.length <= 1000);

  const clientCaptured = [];
  const fallbackStore = new SupabaseDashboardStore({
    from: (tbl) => ({
      insert: async (row) => {
        clientCaptured.push({ tbl, row });
        return { error: null };
      }
    })
  });
  await fallbackStore.addAudit({ action: 'BIG_FALLBACK', details: longDetails });
  assert.equal(clientCaptured.length, 1);
  assert.equal(clientCaptured[0].row.details.length, 1000);

  const origFetch = global.fetch;
  const requests = [];
  global.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const sUrl = String(url);
    if (sUrl.includes('/rest/v1/manager_backups?name=eq.present.json')) {
      return {
        ok: true,
        status: 204,
        headers: new Headers({ 'content-range': '*/1' }),
        json: async () => { throw new Error('Should not parse JSON body on 204'); }
      };
    }
    if (sUrl.includes('/rest/v1/manager_backups?name=eq.missing.json')) {
      return {
        ok: true,
        status: 204,
        headers: new Headers({ 'content-range': '*/0' }),
        json: async () => { throw new Error('Should not parse JSON body on 204'); }
      };
    }
    if (sUrl.includes('/rest/v1/audit_logs?select=')) {
      return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    }
    return { ok: true, status: 204, headers: new Headers(), json: async () => ({}) };
  };

  try {
    const adapter = new SupabaseAdapter({ url: 'https://proj.supabase.co', key: 'sb_secret_test' });

    const delOk = await adapter.deleteBackup('present.json');
    const delMiss = await adapter.deleteBackup('missing.json');
    assert.equal(delOk, true);
    assert.equal(delMiss, false);
    const delReq = requests.find((r) => r.url.includes('present.json'));
    assert.equal(delReq.headers.Prefer, 'count=exact,return=minimal');

    await adapter.fetchAuditLogs({ limit: 10, offset: 0 });
    const fetchAuditReq = requests.find((r) => r.method === 'GET' && r.url.includes('/rest/v1/audit_logs?'));
    assert.ok(fetchAuditReq);
    assert.equal(fetchAuditReq.url.includes('select=*'), false);
    assert.ok(fetchAuditReq.url.includes('select=id,bot_id,log_type,category'));

    await adapter.insertAuditLog({ id: 'a1', details: longDetails });
    const insReq = requests.find((r) => r.method === 'POST' && r.url.endsWith('/rest/v1/audit_logs'));
    const insBody = JSON.parse(insReq.body);
    assert.equal(insBody[0].details.length, 1000);

    await adapter.syncAuditLogs([{ id: 'a2', details: longDetails }]);
    const syncReq = requests.filter((r) => r.method === 'POST' && r.url.endsWith('/rest/v1/audit_logs')).pop();
    const syncBody = JSON.parse(syncReq.body);
    assert.equal(syncBody[0].details.length, 1000);

    await adapter.deleteBotSettings('1');
    const delSettingsReq = requests.find((r) => r.url.includes('/rest/v1/bot_settings?'));
    assert.equal(delSettingsReq.headers.Prefer, 'return=minimal');

    await adapter.clearAuditLogs();
    const clearAuditReq = requests.find((r) => r.method === 'DELETE' && r.url.includes('/rest/v1/audit_logs'));
    assert.equal(clearAuditReq.headers.Prefer, 'return=minimal');

    await adapter.saveOutboxItem({ action: 'sync', targetId: '1' });
    const outboxReq = requests.find((r) => r.url.includes('/rest/v1/manager_outbox_queue'));
    assert.equal(outboxReq.headers.Prefer, 'resolution=merge-duplicates,return=minimal');

    // Verify pruneBackups default keeps 5 newest backups
    const deletedBackups = [];
    adapter.fetchBackups = async () => Array.from({ length: 8 }, (_, idx) => ({ filename: `bk_${idx}.json` }));
    adapter.deleteBackup = async (name) => {
      deletedBackups.push(name);
      return true;
    };
    const pruned = await adapter.pruneBackups();
    assert.equal(pruned, true);
    assert.deepEqual(deletedBackups, ['bk_5.json', 'bk_6.json', 'bk_7.json']);
  } finally {
    global.fetch = origFetch;
  }
});

test('SUPABASE-OPT-03: SupabaseWorkerStore enqueueChatLog leading-edge + 4s batching + 50-row trim + clearLogs cancellation', async () => {
  const db = new MockDatabase();
  const baseClient = createMockSupabaseClient({ db });
  let chatInsertCalls = 0;
  let lastInsertedBatchSize = 0;
  const wrappedClient = {
    ...baseClient,
    from(tableName) {
      const builder = baseClient.from(tableName);
      if (tableName !== 'bot_chat_logs') return builder;
      const origInsert = builder.insert.bind(builder);
      builder.insert = (payload) => {
        chatInsertCalls += 1;
        lastInsertedBatchSize = Array.isArray(payload) ? payload.length : 1;
        return origInsert(payload);
      };
      return builder;
    }
  };

  const workerStore = new SupabaseWorkerStore(wrappedClient);

  // 1) Leading-edge immediate write after >= 4s idle
  await workerStore.enqueueChatLog('1', { type: 'chat', message: 'hello world' });
  assert.equal(chatInsertCalls, 1);
  assert.equal(lastInsertedBatchSize, 1);
  assert.equal(db.tables.get('bot_chat_logs').size, 1);

  // 2) Burst within 4s queues up and flushes as ONE multi-row INSERT
  await workerStore.enqueueChatLog('1', { type: 'chat', message: 'burst 1' });
  await workerStore.enqueueChatLog('1', { type: 'chat', message: 'burst 2' });
  await workerStore.enqueueChatLog('1', { type: 'chat', message: 'burst 3' });
  assert.equal(chatInsertCalls, 1);

  const flushedCount = await workerStore.flushChatLogs('1');
  assert.equal(flushedCount, 3);
  assert.equal(chatInsertCalls, 2);
  assert.equal(lastInsertedBatchSize, 3);
  assert.equal(db.tables.get('bot_chat_logs').size, 4);

  // 3) Clear cancels queued unsent lines so flush does not resurrect deleted chat
  await workerStore.enqueueChatLog('1', { type: 'chat', message: 'to be cleared' });
  assert.equal(workerStore._chatQueues.get('1')?.length, 1);
  await workerStore.clearLogs('1', { botNumber: '1', kind: 'chat' });
  assert.equal(workerStore._chatQueues.has('1'), false);
  assert.equal(workerStore._chatTimers.has('1'), false);
  const flushedAfterClear = await workerStore.flushChatLogs('1');
  assert.equal(flushedAfterClear, 0);
  assert.equal(db.tables.get('bot_chat_logs').size, 0);

  // 4) Per-bot 50-row trim triggers after 40 writes
  const baseTs = Date.now() - 100000;
  for (let i = 0; i < 65; i += 1) {
    db.tables.get('bot_chat_logs').set(`seed_chat_${i}`, {
      id: `seed_chat_${i}`,
      bot_id: '2',
      created_at: new Date(baseTs + i * 1000).toISOString(),
      sender: 'MINECRAFT',
      event_type: 'chat',
      message: `line ${i}`,
      metadata: {}
    });
  }
  await workerStore._maybeTrimChatLogs('2', 40);
  const bot2Rows = [...db.tables.get('bot_chat_logs').values()].filter((r) => r.bot_id === '2');
  assert.equal(bot2Rows.length, 50);
  assert.equal(db.tables.get('bot_chat_logs').has('seed_chat_0'), false);
  assert.equal(db.tables.get('bot_chat_logs').has('seed_chat_64'), true);
});

test('SUPABASE-OPT-04: WorkerRegistry coalesces unchanged full heartbeats and skips chat separators & 30s duplicates from DB', async () => {
  const db = new MockDatabase();
  const baseClient = createMockSupabaseClient({ db });
  let workerUpdateWrites = 0;
  const wrappedClient = {
    ...baseClient,
    from(tableName) {
      const builder = baseClient.from(tableName);
      if (tableName !== 'manager_workers') return builder;
      const origUpdate = builder.update.bind(builder);
      builder.update = (payload) => {
        workerUpdateWrites += 1;
        return origUpdate(payload);
      };
      return builder;
    }
  };
  const workerStore = new SupabaseWorkerStore(wrappedClient);
  await workerStore.initialize();

  const chatWrites = [];
  const origEnqueueChatLog = workerStore.enqueueChatLog.bind(workerStore);
  workerStore.enqueueChatLog = async (botKey, ev) => {
    chatWrites.push({ botKey, message: ev.message });
    return origEnqueueChatLog(botKey, ev);
  };

  const registry = new WorkerRegistry({
    store: workerStore,
    encryptionKey: crypto.randomBytes(32),
    logger: silentLogger
  });
  await registry.load();
  await registry.add({ workerId: 'bot-coalesce', secret: 'secret-value-123456', provider: 'wispbyte', name: 'Bot Coalesce' });
  const writesBeforeHeartbeats = workerUpdateWrites;

  const baseStatus = {
    state: 'online',
    online: true,
    username: 'AfkPlayer',
    health: 20,
    totemCount: 2,
    dimension: 'overworld',
    position: { x: 10, y: 64, z: -20 },
    isLightweight: false
  };

  // First full heartbeat writes to store
  await registry.updateStatus('bot-coalesce', baseStatus, 'worker-heartbeat');
  assert.equal(workerUpdateWrites, writesBeforeHeartbeats + 1);

  // Second unchanged full heartbeat within 150s is coalesced (skipped DB write)
  await registry.updateStatus('bot-coalesce', { ...baseStatus }, 'worker-heartbeat');
  assert.equal(workerUpdateWrites, writesBeforeHeartbeats + 1);

  // Changing position flushes immediately
  await registry.updateStatus('bot-coalesce', { ...baseStatus, position: { x: 25, y: 64, z: -20 } }, 'worker-heartbeat');
  assert.equal(workerUpdateWrites, writesBeforeHeartbeats + 2);

  // Changing dimension flushes immediately
  await registry.updateStatus('bot-coalesce', { ...baseStatus, position: { x: 25, y: 64, z: -20 }, dimension: 'nether' }, 'worker-heartbeat');
  assert.equal(workerUpdateWrites, writesBeforeHeartbeats + 3);

  // Chat spam & separator filter (RAM cache preserves all 4, DB only receives unique real message)
  await registry.addEvent('bot-coalesce', { type: 'chat', message: '====================' });
  await registry.addEvent('bot-coalesce', { type: 'chat', message: '--------------------' });
  await registry.addEvent('bot-coalesce', { type: 'chat', message: '[Server] Welcome!' });
  await registry.addEvent('bot-coalesce', { type: 'chat', message: '[Server] Welcome!' });

  const cachedChat = registry.getChatLogs('bot-coalesce');
  assert.equal(cachedChat.length, 4);
  assert.deepEqual(chatWrites, [{ botKey: '1', message: '[Server] Welcome!' }]);
  await workerStore.clearLogs('1', { botNumber: '1', kind: 'chat' });
});

test('SUPABASE-OPT-05: POST /report throttles repeated position writes within 30s unless dimension/reason changes', async () => {
  const posCalls = [];
  const registry = {
    async authenticate(workerId, secret) {
      return workerId === 'bot-pos' && secret === 'sec-123';
    },
    async find() {
      return { workerId: 'bot-pos', botNumber: 9, enabled: true };
    },
    async updateStatus() {
      return { workerId: 'bot-pos', status: {} };
    }
  };
  const workerStore = {
    async recordPositionChange(payload) {
      posCalls.push(payload);
      return true;
    }
  };

  const app = express();
  app.use(express.json());
  app.use('/api/v1/workers', createWorkerApi({
    registry,
    broker: {},
    workerStore,
    adminNotifier: null,
    config: {},
    logger: silentLogger
  }));

  const { server, baseUrl } = await startTestServer(app);
  try {
    const postReport = async (body) => {
      const res = await fetch(`${baseUrl}/api/v1/workers/report`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-worker-secret': 'sec-123',
          'x-manager-bot-id': 'bot-pos'
        },
        body: JSON.stringify({ workerId: 'bot-pos', ...body })
      });
      assert.equal(res.status, 200);
    };

    // 1) Initial position records immediately
    await postReport({ status: { state: 'online', position: { x: 0, y: 64, z: 0 }, dimension: 'overworld' } });
    assert.equal(posCalls.length, 1);

    // 2) Move within 30s in same dimension+reason is throttled
    await postReport({ status: { state: 'online', position: { x: 100, y: 64, z: 100 }, dimension: 'overworld' } });
    assert.equal(posCalls.length, 1);

    // 3) Dimension change bypasses 30s throttle immediately
    await postReport({ status: { state: 'online', position: { x: 100, y: 64, z: 100 }, dimension: 'nether' } });
    assert.equal(posCalls.length, 2);

    // 4) Reason change bypasses 30s throttle immediately
    await postReport({ status: { state: 'online', position: { x: 105, y: 64, z: 100 }, dimension: 'nether', positionReason: 'DEATH' } });
    assert.equal(posCalls.length, 3);

    // 5) Explicit eventKey bypasses throttle
    await postReport({ status: { state: 'online', position: { x: 105, y: 64, z: 100 }, dimension: 'nether', eventKey: 'explicit-1' } });
    assert.equal(posCalls.length, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('SUPABASE-OPT-06: Link4mService uses 2-day purgeAt, prune_manager_historical_data preserves core data, and /stats projects 10 columns', async () => {
  // 1) Link4mService initial purgeAt (~2 days)
  let savedAttempt = null;
  const link4m = new Link4mService({
    store: {
      async getSetting() { return null; },
      async setSetting() { return true; },
      async countLinkRewards() { return 0; },
      async lastLinkReward() { return null; },
      async findActiveLinkAttempt() { return null; },
      async expireLinkAttempt() { return true; },
      async expireLinkAttempts() { return true; },
      async createLinkAttempt(attempt) { savedAttempt = attempt; return attempt; },
      async setLinkAttemptProviderUrl() { return true; }
    },
    accessControl: {
      async memberFor(userId) {
        return { userId, username: 'alice', status: 'active', isPermanent: false };
      }
    },
    config: {
      enabled: true,
      link4mMode: 'custom_url',
      link4mUrl: 'https://example.com/go?r={return_url}',
      publicBaseUrl: 'https://mgr.example.com'
    },
    logger: silentLogger
  });

  await link4m.startAttempt('usr_alice', '1.2.3.4', { provider: 'link4m', requestOrigin: 'https://mgr.example.com' });
  assert.ok(savedAttempt);
  const purgeDeltaMs = savedAttempt.purgeAt.getTime() - savedAttempt.createdAt.getTime();
  assert.equal(purgeDeltaMs, 2 * 24 * 60 * 60 * 1000);

  // 2) prune_manager_historical_data preserves active users, keys, Discord links, bot_settings, and 30d Link4M stats while capping logs
  const db = new MockDatabase();
  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  db.tables.get('manager_users').set('alice', { id: 'usr_alice', username: 'alice', status: 'active' });
  db.tables.get('manager_keys').set('k1', { id: 'k1', code: 'KM-KEEP' });
  db.tables.get('manager_discord_links').set('123456', { discord_user_id: '123456', manager_user_id: 'usr_alice', status: 'active' });
  db.tables.get('bot_settings').set('1', { bot_id: '1', username: 'BotOne' });
  db.tables.get('manager_link4m_attempts').set('vn_recent', {
    attempt_id: 'vn_recent',
    user_id: 'usr_alice',
    username: 'alice',
    status: 'rewarded',
    reward_hours: 12,
    daily_date: '2026-12-01',
    vietnam_date: '2026-12-01',
    created_at: new Date(nowMs - 10 * dayMs).toISOString(),
    rewarded_at: new Date(nowMs - 10 * dayMs).toISOString(),
    completed_at: new Date(nowMs - 10 * dayMs).toISOString(),
    purge_at: new Date(nowMs + 25 * dayMs).toISOString()
  });
  for (let i = 0; i < 65; i += 1) {
    db.tables.get('bot_chat_logs').set(`c_${i}`, {
      id: `c_${i}`,
      bot_id: '1',
      created_at: new Date(nowMs - (65 - i) * 1000).toISOString(),
      message: `msg ${i}`
    });
  }
  for (let i = 0; i < 40; i += 1) {
    db.tables.get('bot_position_logs').set(`p_${i}`, {
      id: `p_${i}`,
      bot_id: '1',
      changed_at: new Date(nowMs - (40 - i) * 1000).toISOString()
    });
  }

  const client = createMockSupabaseClient({ db });
  await client.rpc('prune_manager_historical_data', {});
  assert.equal(db.tables.get('manager_users').has('alice'), true);
  assert.equal(db.tables.get('manager_keys').has('k1'), true);
  assert.equal(db.tables.get('manager_discord_links').has('123456'), true);
  assert.equal(db.tables.get('bot_settings').has('1'), true);
  assert.equal(db.tables.get('manager_link4m_attempts').has('vn_recent'), true);
  assert.equal(db.tables.get('bot_chat_logs').size, 50);
  assert.equal(db.tables.get('bot_position_logs').size, 30);

  // 3) Admin /stats projects explicit columns on manager_link4m_attempts (never select('*'))
  const selectQueries = [];
  const wrappedStatsClient = {
    ...client,
    from(tbl) {
      const b = client.from(tbl);
      if (tbl !== 'manager_link4m_attempts') return b;
      const origSelect = b.select.bind(b);
      b.select = (cols) => {
        selectQueries.push(cols);
        return origSelect(cols);
      };
      return b;
    }
  };
  const dashStore = {
    client: wrappedStatsClient,
    async listAccess() { return [{ id: 'usr_alice', userId: 'usr_alice', username: 'alice', status: 'active' }]; },
    async listKeys() { return []; },
    async listAudit() { return []; }
  };

  const app = express();
  app.use((req, _res, next) => {
    req.managerAuthSession = { username: 'admin', role: 'admin', userId: 'admin' };
    next();
  });
  app.use('/api/admin', createAdminApi({
    store: dashStore,
    entitlementService: {},
    link4mService: {},
    registry: { async list() { return []; } },
    broker: {},
    fleetOperations: {},
    adminNotifier: {},
    config: { adminUsername: 'admin' },
    logger: silentLogger
  }));

  const { server, baseUrl } = await startTestServer(app);
  try {
    const res = await fetch(`${baseUrl}/api/admin/stats?days=30`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.summary.link4m.totalCompleted, 1);
    assert.equal(body.summary.link4m.vuotnhanhCompleted, 1);
    assert.equal(selectQueries.length, 1);
    assert.equal(selectQueries[0].includes('*'), false);
    assert.equal(
      selectQueries[0],
      'attempt_id,user_id,username,status,reward_hours,daily_date,vietnam_date,created_at,rewarded_at,completed_at'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
