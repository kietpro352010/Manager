'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');

const { createMockSupabaseServer } = require('./e2e/harness/mock-supabase');
const { createApp } = require('../src/http/app');
const { createSupabaseClient } = require('../src/storage/supabase-client');
const SupabaseWorkerStore = require('../src/storage/supabase-worker-store');
const SupabaseDashboardStore = require('../src/storage/supabase-dashboard-store');
const SupabaseCommandStore = require('../src/storage/supabase-command-store');
const { WorkerRegistry } = require('../src/services/worker-registry');
const CommandBroker = require('../src/services/command-broker');
const { EntitlementService } = require('../src/services/entitlement-service');
const { AccessControl } = require('../src/services/access-control');
const { Link4mService } = require('../src/services/link4m-service');
const { ManagerRuntimeSettings } = require('../src/services/manager-runtime-settings');
const AsyncKeyLock = require('../src/services/async-key-lock');
const { parseProxyBatchInput } = require('../src/services/proxy-vault');
const { encryptSecret, encryptUserPassword } = require('../src/utils/secrets');
const dashboardParts = require('../src/http/views/dashboard');
const schemaSql = require('../src/storage/schema-sql');

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const quietLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

async function createFullTestEnv({ discordClient = null, seedBots = null, shortlinkFetch = null } = {}) {
  const encryptionKey = Buffer.from(TEST_ENC_KEY, 'hex');
  const supabaseServer = await createMockSupabaseServer();
  const supabaseClient = createSupabaseClient({ url: supabaseServer.url, secretKey: supabaseServer.secretKey });

  const workerStore = new SupabaseWorkerStore(supabaseClient, { cacheTtlMs: 0 });
  const accessStore = new SupabaseDashboardStore(supabaseClient);
  const commandStore = new SupabaseCommandStore(supabaseClient);
  await workerStore.initialize();
  await accessStore.initialize();
  await commandStore.initialize();

  const botsToSeed = seedBots || [
    { worker_id: 'bot-01', bot_number: 1, name: 'Farm Custom Name 01', secret: 'a'.repeat(32) },
    { worker_id: 'bot-02', bot_number: 2, name: 'Farm Custom Name 02', secret: 'b'.repeat(32) }
  ];
  if (botsToSeed.length) {
    supabaseServer.seed('manager_workers', botsToSeed.map((b) => ({
      worker_id: b.worker_id,
      bot_number: b.bot_number,
      name: b.name,
      enabled: true,
      provider: 'wispbyte',
      service_url: '',
      secret_ciphertext: encryptSecret(b.secret, encryptionKey),
      settings: { ecoMode: true, rentable: true, alias: b.name, proxyCiphertext: null, mcCredentialsCiphertext: null },
      status: { state: b.online ? 'online' : 'offline', online: Boolean(b.online) },
      events: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })));
  }

  const registry = new WorkerRegistry({ store: workerStore, accessStore, encryptionKey, adminNotifier: null });
  await registry.load();

  const config = {
    adminUsername: 'admin',
    adminPassword: 'AdminStrongPassword!99',
    discordToken: '',
    discordGuildId: '999000111222333444',
    encryptionKey,
    sessionSecret: 'test-session-secret-0123456789abcdef',
    trialGiftEnabled: true,
    trialDays: 3,
    workerPollWaitMs: 500,
    webSessionTtlHours: 720,
    nodeEnv: 'test'
  };

  const broker = new CommandBroker({ registry, commandStore, config, logger: quietLogger });
  const accessControl = new AccessControl({ store: accessStore });
  const userLock = new AsyncKeyLock();
  const entitlementService = new EntitlementService({ store: accessStore, registry, accessControl, userLock });

  let managerRuntimeSettings = null;
  let link4mService = null;
  if (shortlinkFetch) {
    managerRuntimeSettings = new ManagerRuntimeSettings({
      store: accessStore,
      encryptionKey,
      initial: { publicBaseUrl: '', renderApiKey: '', link4mApiToken: '', link4mSecretKey: '', vuotnhanhApiToken: '' }
    });
    await managerRuntimeSettings.initialize();
    link4mService = new Link4mService({
      store: accessStore,
      accessControl,
      userLock,
      config,
      logger: quietLogger,
      fetchImpl: shortlinkFetch
    });
    await link4mService.initialize();
  }

  const app = createApp({
    store: accessStore,
    entitlementService,
    link4mService,
    managerRuntimeSettings,
    registry,
    broker,
    commandStore,
    workerStore,
    discordClient,
    config,
    logger: quietLogger
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    supabaseServer,
    supabaseClient,
    accessStore,
    workerStore,
    registry,
    broker,
    link4mService,
    managerRuntimeSettings,
    close: async () => {
      app.locals?.closeAllSseClients?.();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await supabaseServer.close();
    }
  };
}

test('SESS-PERSIST-01: 30d rememberMe vs session cookie, 3 concurrent devices, safe Admin edit & transient DB 503 grace', async () => {
  const env = await createFullTestEnv();
  try {
    await env.accessStore.setAccess('usr_multi1', {
      id: 'usr_multi1',
      username: 'multidevice',
      password: encryptUserPassword('MultiPass!123'),
      role: 'user',
      status: 'active',
      workerIds: ['bot-01'],
      allowAccountChange: true,
      expiresAt: new Date(Date.now() + 5 * 86400000).toISOString()
    }, 'seed');

    const adminLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminStrongPassword!99', rememberMe: true })
    });
    assert.equal(adminLogin.status, 200);
    const adminJson = await adminLogin.json();
    const adminCookie = adminLogin.headers.get('set-cookie') || '';
    assert.match(adminCookie, /Max-Age=2592000/i);
    assert.match(adminCookie, /Expires=/i);
    const adminHeaders = { authorization: `Bearer ${adminJson.token}` };

    // Device 1: rememberMe: true -> 30-day Max-Age + Expires
    const dev1Res = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'multidevice', password: 'MultiPass!123', rememberMe: true })
    });
    assert.equal(dev1Res.status, 200);
    const dev1Json = await dev1Res.json();
    const dev1Cookie = dev1Res.headers.get('set-cookie') || '';
    assert.match(dev1Cookie, /Max-Age=2592000/i);
    assert.match(dev1Cookie, /Expires=/i);
    assert.equal(dev1Json.rememberMe, true);

    // Device 2: rememberMe: true
    const dev2Res = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'multidevice', password: 'MultiPass!123', rememberMe: true })
    });
    assert.equal(dev2Res.status, 200);
    const dev2Json = await dev2Res.json();

    // Device 3: rememberMe: false -> session cookie (NO Max-Age, NO Expires)
    const dev3Res = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'multidevice', password: 'MultiPass!123', rememberMe: false })
    });
    assert.equal(dev3Res.status, 200);
    const dev3Json = await dev3Res.json();
    const dev3Cookie = dev3Res.headers.get('set-cookie') || '';
    assert.doesNotMatch(dev3Cookie, /Max-Age=/i);
    assert.doesNotMatch(dev3Cookie, /Expires=/i);
    assert.equal(dev3Json.rememberMe, false);

    // All 3 devices are concurrently valid
    for (const tok of [dev1Json.token, dev2Json.token, dev3Json.token]) {
      const me = await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${tok}` } });
      assert.equal(me.status, 200);
    }

    // Logging out Device 1 revokes ONLY Device 1; Device 2 and 3 keep working
    await fetch(`${env.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dev1Json.token}` }
    });
    assert.equal((await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev1Json.token}` } })).status, 401);
    assert.equal((await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev2Json.token}` } })).status, 200);
    assert.equal((await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev3Json.token}` } })).status, 200);

    // Admin updating allowAccountChange=false or revoking a bot updates live session permissions WITHOUT logging out Devices 2/3
    const editRes = await fetch(`${env.baseUrl}/api/manager/users/usr_multi1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ allowAccountChange: false, workerIds: ['bot-02'] })
    });
    assert.equal(editRes.status, 200);
    const dev2AfterEdit = await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev2Json.token}` } });
    assert.equal(dev2AfterEdit.status, 200);
    const dev2MeJson = await dev2AfterEdit.json();
    assert.equal(dev2MeJson.user.allowAccountChange, false);
    assert.deepEqual(dev2MeJson.user.assignedBotIds, ['bot-02']);

    // Simulated transient DB outage keeps warm cached session alive on app routes (200)
    // while /api/auth/me stays fail-closed (401 transient=true) WITHOUT wiping session from RAM/DB!
    const origFetchAuth = env.accessStore.adapter.fetchManagerAuthorization.bind(env.accessStore.adapter);
    env.accessStore.adapter.fetchManagerAuthorization = async () => ({ ok: false, transient: true, error: 'Simulated 502' });
    const dev2SettingsTransient = await fetch(`${env.baseUrl}/api/manager/bot/bot-02/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${dev2Json.token}` },
      body: JSON.stringify({ userNotifyEnabled: true })
    });
    assert.equal(dev2SettingsTransient.status, 200, 'Warm session within grace window must survive transient DB error');

    const dev2MeTransient = await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev2Json.token}` } });
    assert.equal(dev2MeTransient.status, 401);
    assert.equal(dev2MeTransient.headers.get('x-auth-transient'), '1');
    const dev2TransientBody = await dev2MeTransient.json();
    assert.equal(dev2TransientBody.transient, true);

    // Cold/unknown token during transient DB outage also flags transient=true
    const coldSessions = env.supabaseServer.db.tables.get('manager_sessions');
    const dev3Hash = crypto.createHash('sha256').update(dev3Json.token).digest('hex');
    assert.ok(coldSessions.has(dev3Hash));
    env.accessStore.adapter.fetchManagerAuthorization = async () => ({ ok: false, transient: true, error: 'Simulated 503' });
    const coldTransient = await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: 'Bearer uncached_token_during_outage' } });
    assert.equal(coldTransient.status, 401);
    const coldBody = await coldTransient.json();
    assert.equal(coldBody.transient, true);
    env.accessStore.adapter.fetchManagerAuthorization = origFetchAuth;

    // Immediately after transient outage heals, warm session still works (was never evicted!)
    const dev2Healed = await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev2Json.token}` } });
    assert.equal(dev2Healed.status, 200);

    // Disabling user account DOES revoke all remaining devices
    const disableRes = await fetch(`${env.baseUrl}/api/manager/users/usr_multi1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ status: 'disabled' })
    });
    assert.equal(disableRes.status, 200);
    assert.equal((await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev2Json.token}` } })).status, 401);
    assert.equal((await fetch(`${env.baseUrl}/api/auth/me`, { headers: { authorization: `Bearer ${dev3Json.token}` } })).status, 401);
  } finally {
    await env.close();
  }
});

test('LINK4M-5S-01: Link4M enforces 5-second cooldown after attempt #1 and unlocks after 5s across service & SQL', async () => {
  const attemptsMap = new Map();
  let fakeUser = {
    id: 'usr_l4m_1',
    userId: 'usr_l4m_1',
    username: 'l4m_user',
    role: 'user',
    status: 'active',
    isPermanent: false,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    workerIds: ['bot-01']
  };
  const fakeStore = {
    getAccess: async () => fakeUser,
    invalidateUserCache: () => {},
    getSetting: async () => ({ mode: 'api', apiToken: 'test-token-123', enabled: true, rewardHours: 12, dailyLimit: 3 }),
    setSetting: async () => {},
    countLinkRewards: async () => [...attemptsMap.values()].filter((a) => a.status === 'rewarded').length,
    countLinkAttempts: async () => attemptsMap.size,
    lastLinkReward: async () => {
      const rewarded = [...attemptsMap.values()].filter((a) => a.status === 'rewarded').sort((a, b) => Date.parse(b.rewardedAt) - Date.parse(a.rewardedAt));
      return rewarded[0] || null;
    },
    getLatestLinkAttempt: async () => {
      const all = [...attemptsMap.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      return all[0] || null;
    },
    findActiveLinkAttempt: async () => [...attemptsMap.values()].find((a) => a.status === 'pending') || null,
    expireLinkAttempt: async (id) => { const a = attemptsMap.get(id); if (a) a.status = 'expired'; },
    expireLinkAttempts: async () => {},
    createLinkAttempt: async (rec) => { attemptsMap.set(rec.attemptId, { ...rec }); return rec; },
    setLinkAttemptProviderUrl: async (id, url) => { const a = attemptsMap.get(id); if (a) a.providerUrl = url; return true; },
    getLinkAttempt: async (id) => attemptsMap.get(id) || null,
    claimLinkAttempt: async (id) => {
      const a = attemptsMap.get(id);
      if (!a || a.status !== 'pending') return null;
      a.status = 'processing';
      return { ...a };
    },
    completeLink4mReward: async (id, _uid, vals) => {
      const a = attemptsMap.get(id);
      a.status = 'rewarded';
      a.rewardedAt = new Date().toISOString();
      fakeUser = { ...fakeUser, expiresAt: vals.expiresAt, status: 'active' };
      return { ...a };
    },
    resetLinkAttempt: async (id) => { const a = attemptsMap.get(id); if (a) a.status = 'pending'; }
  };

  let seq = 0;
  const capturedUrls = [];
  const svc = new Link4mService({
    store: fakeStore,
    accessControl: new AccessControl({ store: fakeStore }),
    userLock: new AsyncKeyLock(),
    config: {
      enabled: true,
      link4mApiToken: 'test-token-123',
      link4mMode: 'api',
      publicBaseUrl: 'https://mgr.example.com',
      rewardHours: 12,
      dailyLimit: 3
    },
    logger: quietLogger,
    fetchImpl: async (url) => {
      capturedUrls.push(String(url));
      seq += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'success', shortenedUrl: `https://link4m.co/s${seq}` })
      };
    }
  });

  const s1 = await svc.startAttempt('usr_l4m_1', '127.0.0.1');
  const cb1 = new URL(decodeURIComponent(new URL(capturedUrls[0]).searchParams.get('url')));
  attemptsMap.get(s1.attemptId).createdAt = new Date(Date.now() - 20000);
  const c1 = await svc.verifyAndClaimReward(cb1.searchParams.get('token'), s1.attemptId);
  assert.equal(c1.ok, true);

  // Immediately after attempt #1 -> cooldownRemainingMs must be <= 5000ms and attempt #2 blocked with 5 giây
  const statusNow = await svc.getDailyQuotaStatus('usr_l4m_1');
  assert.equal(statusNow.eligible, false);
  assert.ok(statusNow.cooldownRemainingMs > 0 && statusNow.cooldownRemainingMs <= 5000);
  await assert.rejects(() => svc.startAttempt('usr_l4m_1', '127.0.0.1'), /5 giây/);

  // Advance rewardedAt by 5.5s -> attempt #2 immediately succeeds!
  attemptsMap.get(s1.attemptId).rewardedAt = new Date(Date.now() - 5500).toISOString();
  const statusReady = await svc.getDailyQuotaStatus('usr_l4m_1');
  assert.equal(statusReady.eligible, true);
  assert.equal(statusReady.cooldownRemainingMs, 0);
  const s2 = await svc.startAttempt('usr_l4m_1', '127.0.0.1');
  assert.ok(s2.attemptId && s2.attemptId !== s1.attemptId);

  // Check SQL lockstep across migration, setup.sql, reset_and_setup.sql, and schema-sql.js
  const migSql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261130000000_session_multi_device_and_link4m_5s_cooldown.sql'), 'utf8');
  const setupSql = fs.readFileSync(path.join(__dirname, '../supabase/setup.sql'), 'utf8');
  const resetSql = fs.readFileSync(path.join(__dirname, '../supabase/reset_and_setup.sql'), 'utf8');
  const canonicalStr = typeof schemaSql === 'string' ? schemaSql : schemaSql.SCHEMA_SQL;
  for (const sqlText of [migSql, setupSql, resetSql, canonicalStr]) {
    const executableSql = sqlText.replace(/--[^\n]*/g, '');
    assert.ok(executableSql.includes("interval '5 seconds'"), 'SQL must enforce 5-second Link4M cooldown');
    assert.equal(executableSql.includes("interval '2 hours'"), false, 'SQL must no longer contain 2-hour Link4M cooldown');
  }
});

test('DISCORD-NICK-01: resolves guild server nickname (@username) and persists fallback cache', async () => {
  const guildMembersMap = new Map([
    ['111222333444555666', {
      nickname: 'Trùm Farm Server',
      displayName: 'Trùm Farm Server',
      user: { id: '111222333444555666', username: 'trumfarm', globalName: 'Global Name Ignored' }
    }]
  ]);
  const usersCacheMap = new Map();
  let guildOnline = true;
  const fakeClient = {
    guilds: {
      cache: {
        get: (gid) => (guildOnline && gid === '999000111222333444'
          ? { members: { cache: guildMembersMap, fetch: async () => guildMembersMap } }
          : null),
        values: () => (guildOnline ? [{ members: { cache: guildMembersMap, fetch: async () => guildMembersMap } }] : [])
      }
    },
    users: {
      cache: usersCacheMap,
      fetch: async (id) => (guildOnline && id === '222333444555666777'
        ? { id, username: 'onlyhandle', globalName: null }
        : null)
    }
  };

  const env = await createFullTestEnv({ discordClient: fakeClient });
  try {
    await env.accessStore.setAccess('usr_d1', {
      id: 'usr_d1', username: 'nick_acc', password: encryptUserPassword('Pass!123'),
      role: 'user', status: 'active', isPermanent: true
    }, 'seed');
    await env.accessStore.linkDiscord('111222333444555666', 'nick_acc', 'usr_d1');

    await env.accessStore.setAccess('usr_d2', {
      id: 'usr_d2', username: 'same_acc', password: encryptUserPassword('Pass!123'),
      role: 'user', status: 'active', isPermanent: true
    }, 'seed');
    await env.accessStore.linkDiscord('222333444555666777', 'same_acc', 'usr_d2');

    await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminStrongPassword!99' })
    }).then((r) => r.json());
    const adminLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminStrongPassword!99' })
    }).then((r) => r.json());
    const adminHeaders = { authorization: `Bearer ${adminLogin.token}` };

    const usersRes = await fetch(`${env.baseUrl}/api/manager/users`, { headers: adminHeaders });
    assert.equal(usersRes.status, 200);
    const usersJson = await usersRes.json();
    const u1 = usersJson.users.find((u) => u.username === 'nick_acc');
    const u2 = usersJson.users.find((u) => u.username === 'same_acc');
    assert.equal(u1.discordDisplayName, 'Trùm Farm Server');
    assert.equal(u1.discordUsername, 'trumfarm');
    assert.equal(u2.discordDisplayName, 'onlyhandle');
    assert.equal(u2.discordUsername, 'onlyhandle');

    // Wait briefly for fire-and-forget cache write, simulate Discord offline -> persisted cache still resolves!
    await new Promise((r) => setTimeout(r, 80));
    guildOnline = false;
    const savedCache = await env.accessStore.getSetting('discord_profiles_cache');
    assert.equal(savedCache['111222333444555666'].discordDisplayName, 'Trùm Farm Server');
    assert.equal(savedCache['111222333444555666'].discordUsername, 'trumfarm');
  } finally {
    await env.close();
  }
});

test('PROXY-VAULT-STATS-ADMINID-01: multi-format proxy import/assign/RBAC, Admin Bot-ID-only display & GET /api/admin/stats analytics', async () => {
  const txtSample = [
    '# Danh sách proxy từ file .txt',
    '103.152.112.5:1080:user1:pass:1 # SG Node 1',
    'user2:pass2@45.77.10.22:1080',
    'socks5://8.8.4.4:1080',
    'socks5://8.8.8.8:1081:u3:p3',
    '198.51.100.12|1080|u4|p4',
    'host,port,username,password',
    'http://1.1.1.1:8080',
    '127.0.0.1:1080'
  ].join('\n');

  const parsedBatch = parseProxyBatchInput(txtSample);
  assert.equal(parsedBatch.valid.length, 6, '5 public + 1 loopback syntactically parsed, comment & CSV header skipped');
  assert.equal(parsedBatch.valid[0].note, 'SG Node 1');
  assert.equal(parsedBatch.valid[0].proxyUrl, 'socks5://user1:pass%3A1@103.152.112.5:1080');
  assert.equal(parsedBatch.valid[1].host, '45.77.10.22');
  assert.equal(parsedBatch.valid[3].username, 'u3');
  assert.equal(parsedBatch.invalid.length, 1, 'http:// rejected by batch parser');

  const env = await createFullTestEnv({
    seedBots: [
      { worker_id: 'bot-01', bot_number: 1, name: 'Khach Custom Name 1', secret: 'a'.repeat(32), online: true },
      { worker_id: 'bot-02', bot_number: 2, name: 'Khach Custom Name 2', secret: 'b'.repeat(32), online: false }
    ]
  });

  try {
    await env.accessStore.setAccess('usr_cust1', {
      id: 'usr_cust1',
      username: 'customer1',
      password: encryptUserPassword('CustPass!123'),
      role: 'user',
      status: 'active',
      workerIds: ['bot-01'],
      allowAccountChange: true,
      expiresAt: new Date(Date.now() + 7 * 86400000).toISOString()
    }, 'seed');

    // Seed Link4M attempts, Key redemptions, and Login
    const nowIso = new Date().toISOString();
    env.supabaseServer.seed('manager_link4m_attempts', [
      {
        attempt_id: 'att_stat_1',
        user_id: 'usr_cust1',
        username: 'customer1',
        token_hash: 'h1',
        status: 'rewarded',
        reward_hours: 12,
        vietnam_date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
        daily_date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
        created_at: nowIso,
        rewarded_at: nowIso,
        updated_at: nowIso
      },
      {
        attempt_id: 'att_stat_2',
        user_id: 'usr_cust1',
        username: 'customer1',
        token_hash: 'h2',
        status: 'expired',
        reward_hours: 12,
        vietnam_date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
        daily_date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
        created_at: nowIso,
        updated_at: nowIso
      }
    ]);
    await env.accessStore.addAudit({
      action: 'KEY_REDEEMED',
      targetId: 'usr_cust1',
      actorId: 'customer1',
      actorRole: 'user',
      status: 'SUCCESS',
      details: { keySuffix: 'ABCD' }
    });

    const adminLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminStrongPassword!99' })
    }).then((r) => r.json());
    const userLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'customer1', password: 'CustPass!123' })
    }).then((r) => r.json());

    const adminHeaders = { authorization: `Bearer ${adminLogin.token}` };
    const userHeaders = { authorization: `Bearer ${userLogin.token}` };

    // Non-admin user blocked from Admin Proxy Vault AND Admin Stats + sees zero IP/proxy leak
    assert.equal((await fetch(`${env.baseUrl}/api/admin/proxies`, { headers: userHeaders })).status, 403);
    assert.equal((await fetch(`${env.baseUrl}/api/admin/stats`, { headers: userHeaders })).status, 403);
    assert.equal((await fetch(`${env.baseUrl}/api/manager/bot/bot-01/proxy`, { headers: userHeaders })).status, 403);

    // Worker sends direct status heartbeat from HTTP container peer IP 203.0.113.9 while MC IP is 198.51.100.7
    const workerHbDirect = await fetch(`${env.baseUrl}/api/v1/workers/bot-01/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-worker-secret': 'a'.repeat(32),
        'x-forwarded-for': '203.0.113.9'
      },
      body: JSON.stringify({
        status: {
          state: 'afk',
          online: true,
          connected: true,
          proxyEnabled: false,
          ip: '198.51.100.7',
          hostIp: '198.51.100.7'
        }
      })
    });
    assert.equal(workerHbDirect.status, 200);

    const adminBotsBeforeProxy = await fetch(`${env.baseUrl}/api/manager/bots`, { headers: adminHeaders }).then((r) => r.json());
    const adminBot1Before = adminBotsBeforeProxy.bots.find((b) => b.workerId === 'bot-01');
    assert.equal(adminBot1Before.ipAddress, '198.51.100.7', 'Direct bot IP must prefer MC outbound ip over HTTP peer IP');
    assert.equal(Boolean(adminBot1Before.proxyEnabled), false);

    const custBots = await fetch(`${env.baseUrl}/api/manager/bots`, { headers: userHeaders }).then((r) => r.json());
    assert.equal(custBots.bots[0].ipAddress, '', 'Non-admin bots response must strip ipAddress');
    const custSnap = await fetch(`${env.baseUrl}/api/manager/bot/bot-01/snapshot`, { headers: userHeaders }).then((r) => r.json());
    assert.equal(custSnap.bot.ipAddress, '', 'Non-admin snapshot must strip bot ipAddress');
    assert.equal(custSnap.settings.proxy, null, 'Non-admin snapshot must hide proxy metadata completely');

    // Admin imports proxies from .txt text (SSRF 127.0.0.1 is cleanly skipped into invalidLines, valid ones persisted encrypted)
    const impRes = await fetch(`${env.baseUrl}/api/admin/proxies/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        rawText: '8.8.4.4:1080:u1:secret1 # Primary Proxy\n127.0.0.1:1080'
      })
    });
    assert.equal(impRes.status, 200);
    const impJson = await impRes.json();
    assert.equal(impJson.addedCount, 1);
    assert.equal(impJson.invalidLines.length, 1);
    assert.equal(impJson.proxies.length, 1);
    assert.equal(impJson.proxies[0].password, undefined, 'Proxy password must never leak in API JSON');
    assert.equal(impJson.proxies[0].hasPassword, true);

    const vaultSetting = await env.accessStore.getSetting('admin_proxy_vault', { bypassCache: true });
    assert.equal(String(vaultSetting.items[0].proxyCiphertext || '').split('.').length, 3, 'Proxy ciphertext must be AES-GCM dot-delimited');
    assert.equal(JSON.stringify(vaultSetting).includes('secret1'), false, 'Vault storage must never contain plaintext proxy password');

    const proxyId = impJson.proxies[0].id;

    // Assign 1 proxy to 2 bots simultaneously!
    const assignBoth = await fetch(`${env.baseUrl}/api/admin/proxies/${proxyId}/assign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ botIds: ['bot-01', 'bot-02'], mode: 'set' })
    });
    assert.equal(assignBoth.status, 200);
    const assignJson = await assignBoth.json();
    assert.deepEqual(assignJson.assignedBotIds.sort(), ['bot-01', 'bot-02']);
    assert.equal((await env.registry.bootstrap('bot-01')).settings.proxyUrl, 'socks5://u1:secret1@8.8.4.4:1080');
    assert.equal((await env.registry.bootstrap('bot-02')).settings.proxyUrl, 'socks5://u1:secret1@8.8.4.4:1080');

    // Lightweight heartbeat from container peer 203.0.113.9 must NEVER overwrite proxied MC connection IP!
    const workerHbLight = await fetch(`${env.baseUrl}/api/v1/workers/bot-01/heartbeat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-worker-secret': 'a'.repeat(32),
        'x-forwarded-for': '203.0.113.9'
      },
      body: JSON.stringify({
        status: { state: 'afk', online: true, connected: true, isLightweight: true }
      })
    });
    assert.equal(workerHbLight.status, 200);

    const adminBotsAssigned = await fetch(`${env.baseUrl}/api/manager/bots`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(adminBotsAssigned.bots.find((b) => b.workerId === 'bot-01').ipAddress, '8.8.4.4');
    assert.equal(adminBotsAssigned.bots.find((b) => b.workerId === 'bot-01').proxyEnabled, true);
    assert.equal(adminBotsAssigned.bots.find((b) => b.workerId === 'bot-02').ipAddress, '8.8.4.4');
    const adminSnapAssigned = await fetch(`${env.baseUrl}/api/manager/bot/bot-01/snapshot`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(adminSnapAssigned.bot.ipAddress, '8.8.4.4');
    assert.equal(adminSnapAssigned.settings.proxy.enabled, true);

    // Admin edits proxy (host/port/note) leaving password blank -> preserves saved password, wakes poller, syncs assigned bots & updates card IP!
    const pollWakePromise = env.broker.poll('bot-01', { waitMs: 5000 });
    await new Promise((r) => setTimeout(r, 25));
    const editProxyRes = await fetch(`${env.baseUrl}/api/admin/proxies/${proxyId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        proxy: { protocol: 'socks5', host: '1.1.1.1', port: 1085, username: 'u1', password: '' },
        note: 'Edited Proxy VN'
      })
    });
    assert.equal(editProxyRes.status, 200);
    const editProxyJson = await editProxyRes.json();
    assert.equal(editProxyJson.proxy.host, '1.1.1.1');
    assert.equal(editProxyJson.proxy.port, 1085);
    assert.equal(editProxyJson.proxy.hasPassword, true);
    assert.equal(editProxyJson.proxy.note, 'Edited Proxy VN');
    assert.deepEqual([...editProxyJson.syncedBotIds].sort(), ['bot-01', 'bot-02']);

    const wokenCmd = await pollWakePromise;
    assert.equal(wokenCmd, null, 'Parked poller must wake up immediately when assigned proxy changes');
    assert.equal((await env.registry.bootstrap('bot-01')).settings.proxyUrl, 'socks5://u1:secret1@1.1.1.1:1085');
    assert.equal((await env.registry.bootstrap('bot-02')).settings.proxyUrl, 'socks5://u1:secret1@1.1.1.1:1085');

    const adminBotsEdited = await fetch(`${env.baseUrl}/api/manager/bots`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(adminBotsEdited.bots.find((b) => b.workerId === 'bot-01').ipAddress, '1.1.1.1');
    assert.equal(adminBotsEdited.bots.find((b) => b.workerId === 'bot-02').ipAddress, '1.1.1.1');

    // Re-assign ticking ONLY bot-01 -> bot-02 proxy is automatically cleared!
    const assignOne = await fetch(`${env.baseUrl}/api/admin/proxies/${proxyId}/assign`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ botIds: ['bot-01'], mode: 'set' })
    });
    assert.equal(assignOne.status, 200);
    assert.equal((await env.registry.bootstrap('bot-01')).settings.proxyUrl, 'socks5://u1:secret1@1.1.1.1:1085');
    assert.equal((await env.registry.bootstrap('bot-02')).settings.proxyUrl, '');

    // Admin Statistics endpoint
    const statsRes = await fetch(`${env.baseUrl}/api/admin/stats?days=7`, { headers: adminHeaders });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.days, 7);
    assert.equal(statsJson.timeline.length, 7);
    assert.equal(statsJson.summary.link4m.totalCompleted, 1);
    assert.equal(statsJson.summary.link4m.totalAttempts, 2);
    assert.equal(statsJson.summary.link4m.completionRate, 50);
    assert.equal(statsJson.summary.link4m.totalHoursGranted, 12);
    assert.equal(statsJson.summary.keys.totalRedemptions, 1);
    assert.equal(statsJson.summary.bots.totalBots, 2);
    assert.equal(statsJson.summary.bots.onlineBots, 1);
    assert.equal(statsJson.summary.bots.proxiedBots, 1);
    const custAcc = statsJson.accounts.find((a) => a.username === 'customer1');
    assert.ok(custAcc);
    assert.equal(custAcc.link4mCompleted, 1);
    assert.equal(custAcc.link4mAttempts, 2);
    assert.equal(custAcc.link4mHoursEarned, 12);
    assert.equal(custAcc.keysRedeemed, 1);
    assert.ok(custAcc.activeSessions >= 1);

    // Delete proxy -> clears remaining assigned bot-01 too and reverts bot-01 IP back to direct IP
    const delRes = await fetch(`${env.baseUrl}/api/admin/proxies/${proxyId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(delRes.status, 200);
    assert.equal((await env.registry.bootstrap('bot-01')).settings.proxyUrl, '');
    const adminBotsAfterDel = await fetch(`${env.baseUrl}/api/manager/bots`, { headers: adminHeaders }).then((r) => r.json());
    const bot1Reverted = adminBotsAfterDel.bots.find((b) => b.workerId === 'bot-01');
    assert.equal(bot1Reverted.ipAddress, '198.51.100.7', 'Deleting proxy must revert bot connection IP to direct worker IP');
    assert.equal(Boolean(bot1Reverted.proxyEnabled), false);

    // VM check: Admin UI displays Bot IDs (never customer aliases), Proxy IP on bot cards & Edit Proxy Modal works
    const els = new Map();
    const getEl = (id) => {
      if (!els.has(id)) {
        const s = new Set(id.endsWith('Modal') || id.endsWith('Page') && id !== 'homePage' ? ['hidden'] : []);
        els.set(id, {
          id, value: '', textContent: '', innerHTML: '', title: '', placeholder: '', disabled: false,
          children: [],
          style: { setProperty: () => {} }, dataset: {}, attributes: new Map(),
          setAttribute(k, v) { this.attributes.set(k, String(v)); },
          getAttribute(k) { return this.attributes.get(k) || null; },
          hasAttribute(k) { return this.attributes.has(k); },
          removeAttribute(k) { this.attributes.delete(k); },
          get firstElementChild() {
            if (!this.innerHTML) return null;
            const child = getEl('child_' + id + '_' + Math.random());
            child.innerHTML = this.innerHTML;
            child.classList.add('bot-card');
            return child;
          },
          insertBefore(node) { this.children.push(node); return node; },
          remove() {},
          contains: () => false,
          classList: {
            add: (...c) => c.forEach((x) => s.add(x)),
            remove: (...c) => c.forEach((x) => s.delete(x)),
            contains: (x) => s.has(x),
            toggle: (x, f) => { const n = f === undefined ? !s.has(x) : Boolean(f); if (n) s.add(x); else s.delete(x); return n; }
          },
          querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {},
          appendChild(node) { this.children.push(node); return node; },
          focus: () => {}, getContext: () => null,
          getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 })
        });
      }
      return els.get(id);
    };
    const fetchCalls = [];
    const sandbox = {
      console, Math, Date, Number, String, Boolean, Array, Object, Set, Map, RegExp, JSON, Promise, Error, Intl, URL, URLSearchParams, AbortController, AbortSignal, FormData,
      parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
      setTimeout, clearTimeout, setInterval: () => ({}), clearInterval: () => {},
      requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
      fetch: async (url, opts = {}) => {
        fetchCalls.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({
            ok: true,
            proxies: [{ id: 'prx_1', host: '1.1.1.1', port: 1085, username: 'u1', hasPassword: true, note: 'VN1', assignedBotIds: ['bot-01'] }],
            bots: [{ workerId: 'bot-01', online: true, currentProxyId: 'prx_1', currentProxyLabel: '1.1.1.1:1085' }]
          })
        };
      },
      navigator: { onLine: true, clipboard: { writeText: async () => {} } },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' },
      history: { replaceState() {}, pushState() {} },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      document: {
        hidden: false, activeElement: null,
        documentElement: { setAttribute() {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false } },
        body: getEl('__body'),
        getElementById: getEl,
        querySelector: () => null, querySelectorAll: () => [],
        createElement: (tag) => getEl('dyn_' + tag + '_' + Math.random()),
        addEventListener: () => {}
      },
      addEventListener: () => {}
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(dashboardParts.SCRIPTS, sandbox);

    vm.runInContext(`
      currentUser = { id: 'admin', username: 'admin', role: 'admin', status: 'active' };
      bots = [{ id: 'bot-01', workerId: 'bot-01', botNumber: 1, label: 'Khach Custom Name 1', status: 'afk', online: true, available: true, ipAddress: '1.1.1.1', proxyEnabled: true }];
      userManagementAvailableBots = [{ id: 'bot-01', workerId: 'bot-01', botNumber: 1, label: 'Khach Custom Name 1', rentable: true }];
      userManagementList = [{ id: 'usr_cust1', username: 'customer1', role: 'user', status: 'active', discordUserId: '111222333444555666', discordUsername: 'trumfarm', discordDisplayName: 'Trùm Farm Server', assignedBotIds: ['bot-01'] }];
      userManagementBotOwnership = {};
      _proxyVaultList = [{ id: 'prx_1', host: '1.1.1.1', port: 1085, username: 'u1', hasPassword: true, note: 'VN1', assignedBotIds: ['bot-01'] }];
      _proxyVaultBots = [{ workerId: 'bot-01', online: true, currentProxyId: 'prx_1', currentProxyLabel: '1.1.1.1:1085' }];
    `, sandbox);
    vm.runInContext('renderHome(); renderUserTable(); renderUserFormBotsCheckboxes(["bot-01"], "usr_cust1"); renderProxyVaultTable();', sandbox);

    const cardHtml = vm.runInContext('botCardHtml(bots[0])', sandbox);
    assert.ok(cardHtml.includes('ID: bot-01'), 'Admin fleet card must display bot ID');
    assert.ok(cardHtml.includes('IP: 1.1.1.1 (Proxy)'), 'Admin fleet card must display server connection Proxy IP');
    assert.ok(cardHtml.includes('data-ip="1.1.1.1"'), 'Copy IP attribute must store raw proxy IP');
    assert.equal(cardHtml.includes('Khach Custom Name 1'), false, 'Admin fleet card must not show customer custom alias');
    assert.ok(getEl('botGrid').children.length === 1 && getEl('botGrid').children[0].innerHTML.includes('ID: bot-01'));

    const userTableHtml = getEl('userFullTableBody').innerHTML;
    assert.ok(userTableHtml.includes('ID: bot-01'));
    assert.ok(userTableHtml.includes('Trùm Farm Server (@trumfarm)'));
    assert.equal(userTableHtml.includes('Khach Custom Name 1'), false);

    const userFormHtml = getEl('userFormBotsGrid').innerHTML;
    assert.ok(userFormHtml.includes('ID: bot-01'));
    assert.equal(userFormHtml.includes('Khach Custom Name 1'), false);

    const vaultBodyHtml = getEl('proxyVaultTableBody').innerHTML;
    assert.ok(vaultBodyHtml.includes('openEditVaultProxyModal'), 'Proxy Vault table must render Edit Proxy button');

    vm.runInContext(`openEditVaultProxyModal('prx_1');`, sandbox);
    assert.equal(getEl('proxyEditModal').classList.contains('hidden'), false);
    assert.equal(getEl('proxyEditHostInput').value, '1.1.1.1');
    assert.equal(getEl('proxyEditPortInput').value, '1085');
    assert.equal(getEl('proxyEditUserInput').value, 'u1');
    assert.equal(getEl('proxyEditNoteInput').value, 'VN1');
    await vm.runInContext(`saveEditVaultProxy()`, sandbox);
    const patchCall = fetchCalls.find((c) => c.method === 'PATCH' && c.url.includes('/api/admin/proxies/prx_1'));
    assert.ok(patchCall, 'saveEditVaultProxy must call PATCH /api/admin/proxies/:id');
    assert.equal(patchCall.body.proxy.host, '1.1.1.1');
    assert.equal(patchCall.body.proxy.port, 1085);

    vm.runInContext(`navigateTo('stats');`, sandbox);
    assert.equal(getEl('statsPage').classList.contains('hidden'), false);
    assert.equal(getEl('proxyManagementPage').classList.contains('hidden'), true);

    vm.runInContext(`navigateTo('proxies');`, sandbox);
    assert.equal(getEl('proxyManagementPage').classList.contains('hidden'), false);
    assert.equal(getEl('statsPage').classList.contains('hidden'), true);
  } finally {
    await env.close();
  }
});

test('VUOTNHANH-DUAL-01: VuotNhanh + Link4M side-by-side rewards, shared/per-provider daily limits, encrypted system settings, stats breakdown & dashboard UI', async () => {
  const shortlinkCalls = [];
  let seq = 0;
  const env = await createFullTestEnv({
    shortlinkFetch: async (url) => {
      const urlStr = String(url);
      shortlinkCalls.push(urlStr);
      seq += 1;
      const u = new URL(urlStr);
      const isVn = u.hostname === 'vuotnhanh.com';
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          status: 'success',
          message: '',
          shortenedUrl: isVn ? `https://vuotnhanh.com/vnShort${seq}` : `https://link4m.co/l4mShort${seq}`
        })
      };
    }
  });

  try {
    await env.accessStore.setAccess('usr_dual1', {
      id: 'usr_dual1',
      username: 'dualuser',
      password: encryptUserPassword('DualPass!123'),
      role: 'user',
      status: 'active',
      workerIds: ['bot-01'],
      allowAccountChange: true,
      expiresAt: new Date(Date.now() + 3600 * 1000).toISOString()
    }, 'seed');

    const adminLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminStrongPassword!99' })
    }).then((r) => r.json());
    const userLogin = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'dualuser', password: 'DualPass!123' })
    }).then((r) => r.json());

    const adminHeaders = { authorization: `Bearer ${adminLogin.token}` };
    const userHeaders = { authorization: `Bearer ${userLogin.token}` };

    // 1. Admin configures shared settings + enables both Link4M and Vượt Nhanh (per_provider quota)
    const saveCfgRes = await fetch(`${env.baseUrl}/api/manager/settings/system`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({
        publicBaseUrl: 'https://mgr.example.com',
        link4mRewardHours: 12,
        link4mDailyLimit: 1,
        link4mQuotaScope: 'per_provider',
        link4mRewardEnabled: true,
        link4mMode: 'api',
        link4mApiToken: 'l4m-tok-1',
        vuotnhanhRewardEnabled: true,
        vuotnhanhMode: 'api',
        vuotnhanhApiToken: 'vn-tok-1'
      })
    });
    assert.equal(saveCfgRes.status, 200);
    const saveCfgJson = await saveCfgRes.json();
    assert.equal(saveCfgJson.ok, true);
    assert.equal(saveCfgJson.settings.link4mApiToken, '********');
    assert.equal(saveCfgJson.settings.vuotnhanhApiToken, '********');
    assert.equal(saveCfgJson.settings.link4mQuotaScope, 'per_provider');
    assert.equal(saveCfgJson.settings.vuotnhanhApiTokenCiphertext, undefined);

    const getCfgJson = await fetch(`${env.baseUrl}/api/manager/settings/system`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(getCfgJson.ok, true);
    assert.equal(getCfgJson.settings.link4mRewardEnabled, true);
    assert.equal(getCfgJson.settings.vuotnhanhRewardEnabled, true);
    assert.equal(getCfgJson.settings.link4mApiToken, '********');
    assert.equal(getCfgJson.settings.vuotnhanhApiToken, '********');
    assert.equal(JSON.stringify(getCfgJson).includes('vn-tok-1'), false);
    assert.equal(JSON.stringify(getCfgJson).includes('l4m-tok-1'), false);

    // 2. User starts Vượt Nhanh attempt
    const startVnRes = await fetch(`${env.baseUrl}/api/rewards/vuotnhanh/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...userHeaders },
      body: JSON.stringify({ provider: 'vuotnhanh' })
    });
    assert.equal(startVnRes.status, 200);
    const startVnJson = await startVnRes.json();
    assert.equal(startVnJson.ok, true);
    assert.ok(String(startVnJson.attemptId || '').startsWith('vn_'), 'Vượt Nhanh attemptId must start with vn_');
    assert.equal(startVnJson.redirectUrl, 'https://vuotnhanh.com/vnShort1');

    assert.equal(shortlinkCalls.length, 1);
    const apiReqUrl = new URL(shortlinkCalls[0]);
    assert.equal(apiReqUrl.origin + apiReqUrl.pathname, 'https://vuotnhanh.com/api');
    assert.equal(apiReqUrl.searchParams.get('api'), 'vn-tok-1');
    const vnReturnTarget = new URL(apiReqUrl.searchParams.get('url'));
    assert.equal(vnReturnTarget.pathname, '/api/rewards/vuotnhanh/return');
    assert.equal(vnReturnTarget.searchParams.get('attempt'), startVnJson.attemptId);
    const vnNonce = vnReturnTarget.searchParams.get('token');
    assert.ok(vnNonce && vnNonce.length > 5);

    // 3. Backdate created_at past MIN_SOLVE_MS (12s), verify return HTML + claim via /api/rewards/vuotnhanh/verify
    const attemptsTable = env.supabaseServer.db.tables.get('manager_link4m_attempts');
    const vnRow = attemptsTable.get(startVnJson.attemptId);
    assert.ok(vnRow);
    vnRow.created_at = new Date(Date.now() - 20_000).toISOString();

    const returnHtml = await fetch(
      `${env.baseUrl}/api/rewards/vuotnhanh/return?attempt=${encodeURIComponent(startVnJson.attemptId)}&token=${encodeURIComponent(vnNonce)}`
    ).then((r) => r.text());
    assert.ok(returnHtml.includes('/api/rewards/vuotnhanh/verify'), 'Return page must post verification to /api/rewards/vuotnhanh/verify');

    const verifyVnJson = await fetch(`${env.baseUrl}/api/rewards/vuotnhanh/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId: startVnJson.attemptId, token: vnNonce })
    }).then((r) => r.json());
    assert.equal(verifyVnJson.ok, true);
    assert.equal(verifyVnJson.isRewarded, true);
    assert.equal(verifyVnJson.rewardHours, 12);

    // 4. Per-provider dailyLimit=1: vuotnhanh has 1/1 (ineligible), link4m has 0/1 (eligible after 5s cooldown clears)
    vnRow.rewarded_at = new Date(Date.now() - 7000).toISOString();
    const statusPerProv = await fetch(`${env.baseUrl}/api/rewards/link4m/status`, { headers: userHeaders }).then((r) => r.json());
    assert.equal(statusPerProv.ok, true);
    assert.equal(statusPerProv.quotaScope, 'per_provider');
    assert.equal(statusPerProv.providers.vuotnhanh.todayCount, 1);
    assert.equal(statusPerProv.providers.vuotnhanh.eligible, false);
    assert.equal(statusPerProv.providers.link4m.todayCount, 0);
    assert.equal(statusPerProv.providers.link4m.eligible, true);

    // 5. Switch to shared dailyLimit=1 -> Link4M is blocked because 1/1 was used via Vượt Nhanh
    const switchSharedRes = await fetch(`${env.baseUrl}/api/manager/settings/system`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ link4mQuotaScope: 'shared', link4mDailyLimit: 1 })
    });
    assert.equal(switchSharedRes.status, 200);

    const blockedStart = await fetch(`${env.baseUrl}/api/rewards/link4m/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...userHeaders },
      body: JSON.stringify({ provider: 'link4m' })
    });
    assert.equal(blockedStart.status, 400);

    // Increase shared dailyLimit=2 -> Link4M succeeds and /api/admin/stats separates link4m vs vuotnhanh completions
    const bumpLimitRes = await fetch(`${env.baseUrl}/api/manager/settings/system`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adminHeaders },
      body: JSON.stringify({ link4mDailyLimit: 2 })
    });
    assert.equal(bumpLimitRes.status, 200);

    const startL4mRes = await fetch(`${env.baseUrl}/api/rewards/link4m/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...userHeaders },
      body: JSON.stringify({ provider: 'link4m' })
    });
    assert.equal(startL4mRes.status, 200);
    const startL4mJson = await startL4mRes.json();
    assert.ok(String(startL4mJson.attemptId || '').startsWith('l4m_'));
    const l4mReqUrl = new URL(shortlinkCalls[1]);
    const l4mNonce = new URL(l4mReqUrl.searchParams.get('url')).searchParams.get('token');
    const l4mRow = attemptsTable.get(startL4mJson.attemptId);
    l4mRow.created_at = new Date(Date.now() - 20_000).toISOString();

    const verifyL4mJson = await fetch(`${env.baseUrl}/api/rewards/link4m/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId: startL4mJson.attemptId, token: l4mNonce })
    }).then((r) => r.json());
    assert.equal(verifyL4mJson.ok, true);
    assert.equal(verifyL4mJson.isRewarded, true);

    const statsJson = await fetch(`${env.baseUrl}/api/admin/stats`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(statsJson.ok, true);
    assert.equal(statsJson.summary.link4m.totalCompleted, 2);
    assert.equal(statsJson.summary.link4m.link4mOnlyCompleted, 1);
    assert.equal(statsJson.summary.link4m.vuotnhanhCompleted, 1);

    // 6. Dashboard HTML & VM check for side-by-side buttons + unified modal + toggleVuotnhanhSetting
    const html = dashboardParts.HTML;
    for (const marker of [
      'id="btnUserLink4mReward"',
      'id="btnUserVuotnhanhReward"',
      'id="btnExpiredLink4mReward"',
      'id="btnExpiredVuotnhanhReward"',
      'id="link4mToggleBtn"',
      'id="vuotnhanhToggleBtn"',
      'id="link4mModalQuotaScope"',
      'id="vuotnhanhModalEnabled"',
      'id="vuotnhanhModalMode"',
      'id="vuotnhanhModalApiToken"'
    ]) {
      assert.ok(html.includes(marker), `Dashboard HTML must contain ${marker}`);
    }

    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) {
        const classes = new Set();
        elements.set(id, {
          id, value: '', textContent: '', innerHTML: '', disabled: false, title: '', checked: false,
          children: [], style: { setProperty: () => {} }, dataset: {},
          classList: { add: (...a) => a.forEach((c) => classes.add(c)), remove: (...a) => a.forEach((c) => classes.delete(c)), contains: (c) => classes.has(c), toggle: () => {} },
          appendChild: () => {}, addEventListener: () => {}, remove: () => {}, setAttribute(k, v) { this[k] = v; }, getAttribute(k) { return this[k] || null; },
          getContext: () => null, focus() {}, blur() {}, scrollTo() {}, closest: () => null
        });
      }
      return elements.get(id);
    };
    const postedBodies = [];
    const sandbox = {
      console, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
      URL, URLSearchParams, AbortController, AbortSignal, FormData, RegExp, Error, Intl, Date, Math, JSON, Array, Object, Number, String, Boolean, Promise, Map, Set,
      parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
      fetch: async (u, opts = {}) => {
        if (opts?.method === 'POST') postedBodies.push({ url: u, body: JSON.parse(opts.body) });
        if (String(u).includes('/api/rewards/link4m/status')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({
              ok: true,
              enabled: true,
              vuotnhanhEnabled: true,
              dailyLimit: 2,
              rewardHours: 12,
              quotaScope: 'per_provider',
              cooldownRemainingMs: 0,
              providers: {
                link4m: { enabled: true, todayCount: 0, remainingAttempts: 2 },
                vuotnhanh: { enabled: true, todayCount: 1, remainingAttempts: 1 }
              }
            })
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ ok: true, settings: {} })
        };
      },
      navigator: { onLine: true, clipboard: { writeText: async () => {} } },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' },
      history: { replaceState() {}, pushState() {} },
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      document: {
        hidden: false, activeElement: null,
        documentElement: { setAttribute() {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, contains: () => false } },
        body: getEl('__body'),
        getElementById: getEl,
        querySelector: () => null, querySelectorAll: () => [],
        createElement: (tag) => getEl('dyn_' + tag),
        addEventListener: () => {}
      },
      addEventListener: () => {}
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(dashboardParts.SCRIPTS, sandbox);

    await vm.runInContext('loadLink4mStatus()', sandbox);
    assert.equal(getEl('btnUserLink4mReward').style.display, 'inline-flex');
    assert.equal(getEl('btnUserVuotnhanhReward').style.display, 'inline-flex');
    assert.ok(getEl('btnUserLink4mReward').innerHTML.includes('0/2 lượt'));
    assert.ok(getEl('btnUserVuotnhanhReward').innerHTML.includes('1/2 lượt'));
    assert.equal(getEl('btnExpiredLink4mReward').style.display, 'inline-flex');
    assert.equal(getEl('btnExpiredVuotnhanhReward').style.display, 'inline-flex');

    await vm.runInContext('toggleVuotnhanhSetting()', sandbox);
    const toggleCall = postedBodies.find((p) => p.url.includes('/api/manager/settings/system'));
    assert.deepEqual(toggleCall.body, { vuotnhanhRewardEnabled: true });
  } finally {
    await env.close();
  }
});
