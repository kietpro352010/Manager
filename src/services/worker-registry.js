'use strict';

const crypto = require('node:crypto');
const AsyncKeyLock = require('./async-key-lock');
const { isLocalOrPrivateHost, resolveAndValidateHost, validateProxyUrl } = require('./proxy-validation');
const { encryptSecret, decryptSecret, generateWorkerSecret } = require('../utils/secrets');
const { extractChatMessage } = require('../utils/text-format');
const { isWispbyteControlPanelUrl } = require('../utils/http');

const REACHABLE_WINDOW_MS = 180000;

async function validateWorkerServiceUrl(rawUrl) {
  const urlStr = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!urlStr) return '';
  if (isWispbyteControlPanelUrl(urlStr)) {
    throw new Error('Không dùng link trang quản trị Wispbyte làm Worker URL. Với Wispbyte, hãy để trống URL để dùng chế độ Pull.');
  }
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error('Worker URL must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Worker URL must not contain credentials.');
  }
  if (parsed.hostname.includes('%')) {
    throw new Error('Worker URL contains an invalid zone identifier.');
  }
  const allowLocalBotUrls = process.env.ALLOW_LOCAL_BOT_URLS === 'true' || process.env.NODE_ENV !== 'production';
  const hostLower = parsed.hostname.toLowerCase();
  const isLoopback = hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '::1' || hostLower === '[::1]';
  if (parsed.protocol === 'https:') {
    if (!allowLocalBotUrls || !isLoopback) {
      await resolveAndValidateHost(parsed.hostname, { allowLocal: false });
    }
    return urlStr;
  }
  if (parsed.protocol === 'http:' && isLoopback && allowLocalBotUrls) {
    return urlStr;
  }
  throw new Error('Worker URL must use HTTPS.');
}

function safeDecryptJson(ciphertext, key) {
  if (!ciphertext) return null;
  try {
    const raw = decryptSecret(ciphertext, key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeDecryptText(ciphertext, key) {
  if (!ciphertext) return '';
  try {
    return decryptSecret(ciphertext, key) || '';
  } catch (_) {
    return '';
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const ACTIONS = new Set([
  'start', 'stop', 'restart', 'status', 'chat', 'reset', 'set-afk-mode', 'set-proxy',
  'reconnect', 'respawn', 'inventory', 'look', 'toss', 'window_click', 'window_close'
]);

const BOT_SUMMARY_CACHE_MS = 2000;
const MAX_LOGS_PER_BOT = 100;
const SECRET_CACHE_TTL_MS = 60000; // 60s TTL for worker secretCache (WORKER-02)
const ROTATION_GRACE_PERIOD_MS = 5 * 60 * 1000; // 5m grace period for rotated secrets (WKR-02)

function logsListSignature(list) {
  if (!Array.isArray(list)) return 'none';
  if (list.length === 0) return '0';
  const first = list[0];
  const last = list[list.length - 1];
  const toTs = (item) => {
    if (!item?.occurredAt) return '';
    const ms = new Date(item.occurredAt).getTime();
    return Number.isFinite(ms) ? String(ms) : String(item.occurredAt);
  };
  return `${list.length}|${first?.type || ''}|${toTs(first)}|${first?.message || ''}|${last?.type || ''}|${toTs(last)}|${last?.message || ''}`;
}

const VALID_WORKER_STATES = new Set([
  'online', 'offline', 'error', 'maintenance', 'stopped', 'starting', 'stopping',
  'connecting', 'reconnecting', 'authenticating', 'entering', 'kicked', 'afk', 'afk_locked',
  'waking', 'registered', 'idle', 'running', 'banned',
  'ip_limited', 'disconnected', 'unknown'
]);

function createEmptyInventorySnapshot(revision = 0) {
  return {
    slots: {},
    armor: { head: null, torso: null, legs: null, feet: null },
    offhand: null,
    health: null,
    food: null,
    totemCount: 0,
    goldenAppleCount: 0,
    foodCount: 0,
    selectedHotbar: 0,
    revision: Number.isInteger(revision) && revision >= 0 ? revision : 0,
    items: []
  };
}

const DISCONNECTED_INVENTORY_STATES = new Set([
  'stopped', 'offline', 'registered', 'disconnected', 'error', 'kicked', 'maintenance', 'ip_limited', 'banned'
]);

function isDisconnectedBotStatus(statusObj) {
  if (!statusObj || typeof statusObj !== 'object') return true;
  const st = String(statusObj.state || '').trim().toLowerCase();
  return Boolean(statusObj.manuallyStopped && !statusObj.online) || DISCONNECTED_INVENTORY_STATES.has(st);
}

// Canonical Worker Status Validator (WORKER-08)
function validateWorkerStatus(rawStatus, source = 'worker') {
  const status = rawStatus && typeof rawStatus === 'object' && !Array.isArray(rawStatus) ? rawStatus : {};

  const asBoolean = (value, defaultVal = false) => {
    if (value === null || value === undefined) return defaultVal;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes') return true;
      if (s === 'false' || s === '0' || s === 'no') return false;
    }
    if (typeof value === 'number') return value !== 0;
    return Boolean(value);
  };

  const asNumber = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? Math.max(min, Math.min(max, num)) : null;
  };

  const asInteger = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const num = asNumber(value, min, max);
    return num !== null ? Math.round(num) : null;
  };

  const rawState = String(status.state || '').trim().toLowerCase();
  const state = VALID_WORKER_STATES.has(rawState) ? rawState : 'unknown';

  let position = null;
  if (status.position && typeof status.position === 'object' && !Array.isArray(status.position)) {
    const x = asNumber(status.position.x, -30000000, 30000000);
    const y = asNumber(status.position.y, -2048, 2048);
    const z = asNumber(status.position.z, -30000000, 30000000);
    if (x !== null && y !== null && z !== null) {
      position = { x, y, z };
    }
  }

  const sanitizeItemEntry = (item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const out = {};
    if (item.id !== undefined) out.id = item.id;
    const slotNum = asInteger(item.slot, 0, 100);
    if (slotNum !== null) out.slot = slotNum;
    if (item.name !== undefined) out.name = String(item.name || '').slice(0, 64);
    if (item.displayName !== undefined) out.displayName = String(item.displayName || '').slice(0, 128);
    if (item.count !== undefined) out.count = asInteger(item.count, 0, 6400) ?? 1;
    return out;
  };

  let sanitizedInventory;
  if (status.inventory === null) {
    sanitizedInventory = null;
  } else if (status.inventory && typeof status.inventory === 'object' && !Array.isArray(status.inventory)) {
    const rawInv = status.inventory;
    const items = Array.isArray(rawInv.items)
      ? rawInv.items.slice(0, 54).map(sanitizeItemEntry).filter(Boolean)
      : [];
    const slots = {};
    if (rawInv.slots && typeof rawInv.slots === 'object' && !Array.isArray(rawInv.slots)) {
      let slotCount = 0;
      for (const [k, v] of Object.entries(rawInv.slots)) {
        if (slotCount >= 60) break;
        const cleanItem = sanitizeItemEntry(v);
        if (cleanItem) {
          slots[String(k).slice(0, 8)] = cleanItem;
          slotCount += 1;
        }
      }
    }
    sanitizedInventory = {
      slots,
      items,
      revision: asInteger(rawInv.revision, 0) ?? 0
    };
    if (rawInv.armor && typeof rawInv.armor === 'object' && !Array.isArray(rawInv.armor)) {
      sanitizedInventory.armor = {
        head: sanitizeItemEntry(rawInv.armor.head),
        torso: sanitizeItemEntry(rawInv.armor.torso),
        legs: sanitizeItemEntry(rawInv.armor.legs),
        feet: sanitizeItemEntry(rawInv.armor.feet)
      };
    }
    if (rawInv.offhand !== undefined) {
      if (rawInv.offhand === null) {
        sanitizedInventory.offhand = null;
      } else if (typeof rawInv.offhand === 'object' && !Array.isArray(rawInv.offhand)) {
        sanitizedInventory.offhand = sanitizeItemEntry(rawInv.offhand);
      } else {
        sanitizedInventory.offhand = String(rawInv.offhand).slice(0, 64) || null;
      }
    }
    const selHotbar = asInteger(rawInv.selectedHotbar, 0, 8);
    if (selHotbar !== null) sanitizedInventory.selectedHotbar = selHotbar;
    for (const metricKey of ['health', 'food', 'totemCount', 'goldenAppleCount', 'foodCount']) {
      if (rawInv[metricKey] !== undefined) {
        const val = asInteger(rawInv[metricKey], 0, 6400);
        if (val !== null) sanitizedInventory[metricKey] = val;
      }
    }
  }

  let sanitizedWindow;
  if (status.currentWindow === null) {
    sanitizedWindow = null;
  } else if (status.currentWindow && typeof status.currentWindow === 'object' && !Array.isArray(status.currentWindow)) {
    const rawWin = status.currentWindow;
    sanitizedWindow = {
      ...(rawWin.id !== undefined && rawWin.id !== null ? { id: asInteger(rawWin.id, 0, 1000000) ?? String(rawWin.id).slice(0, 32) } : {}),
      title: String(rawWin.title || '').slice(0, 160),
      type: String(rawWin.type || '').slice(0, 64),
      revision: asInteger(rawWin.revision, 0) ?? 0,
      ...(rawWin.totalSlots !== undefined && rawWin.totalSlots !== null ? { totalSlots: asInteger(rawWin.totalSlots, 0, 256) ?? 0 } : {}),
      slots: Array.isArray(rawWin.slots)
        ? rawWin.slots.slice(0, 90).map(sanitizeItemEntry)
        : []
    };
  }

  const normalized = {
    state,
    online: asBoolean(status.online ?? status.connected, false),
    username: String(status.username || '').slice(0, 64),
    connectedAt: status.connectedAt && !Number.isNaN(new Date(status.connectedAt).getTime())
      ? new Date(status.connectedAt).toISOString()
      : null,
    uptimeSeconds: asInteger(status.uptimeSeconds, 0),
    pingMs: asNumber(status.pingMs, 0, 600000),
    managerLatencyMs: asNumber(status.managerLatencyMs, 0, 600000),
    transport: String(status.transport || '').slice(0, 24),
    reconnectAttempts: asInteger(status.reconnectAttempts, 0, 1000000000) || 0,
    reconnectCount: asInteger(status.reconnectCount, 0, 1000000000) || 0,
    afkMode: 'still',
    proxyEnabled: asBoolean(status.proxyEnabled, false),
    lastError: String(status.lastError || '').slice(0, 240),
    lastKickReason: String(status.lastKickReason || '').slice(0, 240),
    restriction: null,
    maintenanceWindow: asBoolean(status.maintenanceWindow, false),
    maintenanceTimeZone: String(status.maintenanceTimeZone || '').slice(0, 40),
    maintenanceStart: String(status.maintenanceStart || '').slice(0, 5),
    maintenanceEnd: String(status.maintenanceEnd || '').slice(0, 5),
    locationState: String(status.locationState || '').slice(0, 32) || 'unknown',
    tps: asNumber(status.tps, 0, 20),
    cpuPercent: asNumber(status.cpuPercent, 0, 100),
    rssMb: asNumber(status.rssMb, 0, 65536),
    heapUsedMb: asNumber(status.heapUsedMb, 0, 65536),
    netDownKb: (() => {
      const val = status.netDownKb !== undefined
        ? asNumber(status.netDownKb, 0, 1000000)
        : (Number(status.bandwidthRxBps) > 0 ? asNumber(Number(status.bandwidthRxBps) / 1024, 0, 1000000) : null);
      return val !== null ? Math.round(val * 10) / 10 : null;
    })(),
    netUpKb: (() => {
      const val = status.netUpKb !== undefined
        ? asNumber(status.netUpKb, 0, 1000000)
        : (Number(status.bandwidthTxBps) > 0 ? asNumber(Number(status.bandwidthTxBps) / 1024, 0, 1000000) : null);
      return val !== null ? Math.round(val * 10) / 10 : null;
    })(),
    health: asNumber(status.health, 0, 20),
    food: asNumber(status.food, 0, 20),
    totemCount: asInteger(status.totemCount, 0, 1000),
    goldenAppleCount: asInteger(status.goldenAppleCount, 0, 1000),
    foodCount: asInteger(status.foodCount, 0, 6400),
    position,
    dimension: String(status.dimension || '').slice(0, 40),
    serverHost: String(status.serverHost || status.server || '').trim().slice(0, 128) || null,
    server: String(status.server || status.serverHost || '').trim().slice(0, 128) || null,
    clientIp: String(status.clientIp || '').trim().slice(0, 64) || null,
    hostIp: String(status.hostIp || '').trim().slice(0, 64) || null,
    ip: String(status.ip || '').trim().slice(0, 64) || null,
    workerPeerIp: String(status.workerPeerIp || '').trim().slice(0, 48) || null,
    lastStateAt: status.lastStateAt && !Number.isNaN(new Date(status.lastStateAt).getTime())
      ? new Date(status.lastStateAt)
      : null,
    manuallyStopped: status.manuallyStopped !== undefined ? asBoolean(status.manuallyStopped, false) : undefined,
    updatedAt: new Date(),
    source
  };
  if (sanitizedInventory !== undefined) normalized.inventory = sanitizedInventory;
  if (sanitizedWindow !== undefined) normalized.currentWindow = sanitizedWindow;
  return normalized;
}

const COALESCE_REPEATABLE_EVENT_TYPES = new Set([
  'connection_error', 'connecting', 'window_open', 'window_close', 'window_click'
]);

function humanizeWorkerEventLog(eventType, cleanMsg, rawEvent = {}) {
  const type = String(eventType || '').trim().toLowerCase();
  const msg = String(cleanMsg || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (type === 'window_open' && !msg) {
    const title = extractChatMessage(rawEvent?.title || '');
    return title ? `Mở cửa sổ menu trong game: ${title}` : 'Mở cửa sổ menu trong game.';
  }
  if (type === 'window_close' && !msg) {
    return 'Đã đóng cửa sổ menu trong game.';
  }
  if (type === 'window_click' && !msg) {
    return 'Đã chọn ô trên menu trong game.';
  }
  if (type === 'stopped') {
    const stopCode = msg.toLowerCase();
    if (!stopCode || stopCode === 'manager_stop') return 'Đã dừng bot theo lệnh điều khiển.';
    if (stopCode === 'manager_restart') return 'Tạm dừng bot để khởi động lại...';
    if (stopCode === 'scheduled_stop') return 'Đã tự động dừng bot theo lịch hẹn giờ.';
    if (stopCode === 'manager_offline_stop') return 'Đã đồng bộ trạng thái dừng từ bảng điều khiển.';
    if (stopCode === 'process_shutdown' || stopCode === 'fleet_stop') return 'Bot tạm dừng do tiến trình Worker khởi động lại.';
  }
  if (type === 'connection_error' && /^minecraft connection (?:error|timed out)/i.test(msg)) {
    const paren = msg.match(/\(([^)]{1,40})\)/);
    return `Tạm mất kết nối tới máy chủ Minecraft${paren ? ` (${paren[1]})` : ''}, đang tự thử lại.`;
  }
  if ((type === 'credentials_missing' || /set this worker account/i.test(msg)) && (!msg || /set this worker account/i.test(msg))) {
    return 'Chưa cài đặt tài khoản Minecraft trước khi khởi chạy.';
  }
  if (type === 'maintenance_window' && (!msg || /reconnect is paused until|scheduled stop 04:30/i.test(msg))) {
    return 'Tạm nghỉ khung giờ bảo trì định kỳ (04:30 – 05:30 VN), sẽ tự kết nối lại lúc 05:30.';
  }
  if (type === 'maintenance' && (!msg || /server maintenance notice received/i.test(msg))) {
    return 'Máy chủ thông báo bảo trì, tạm ngắt kết nối và chờ vào lại.';
  }
  return msg;
}

function isRoutineMinecraftWorkerError(text = '', kickReason = '') {
  const combined = `${String(text || '')} ${String(kickReason || '')}`;
  return /kick|banned|ban\b|ip_limited|quitting|lobby|minecraft connection|connection_error|connect_failed|connection timed out|credentials are not configured|credentials_missing|invalid_proxy|socks|auth_failed|max_reconnects_reached|reconnect_exhausted|econnrefused|econnreset|etimedout|ehostunreach|enetunreach|epipe|enotfound|socket hang up/i.test(combined);
}

class WorkerRegistry {
  constructor({ store, accessStore, encryptionKey, renderApi, adminNotifier }) {
    this.store = store;
    this.accessStore = accessStore;
    this.encryptionKey = encryptionKey;
    this.renderApi = renderApi;
    this.adminNotifier = adminNotifier;

    // Cache và bộ đếm tuần tự chống race condition (Trụ cột 2.1)
    this.summaryCache = new Map();
    this.summaryRequestSeq = new Map();
    this.summaryLastAppliedSeq = new Map();
    this.botLogsCache = new Map(); // botId -> Array max 100
    this.botChatLogsCache = new Map(); // botId -> Array max 100
    this._lastLogRefreshAt = new Map(); // botId -> ms
    this.secretCache = new Map(); // botId -> decrypted secret
    this.liveHeartbeats = new Map(); // botId -> Date (live RAM heartbeat timestamp)
    this.lastDbStatusPersistAt = new Map(); // botId -> ms (coalesce redundant DB status writes)
    this.lastDbStatusFingerprint = new Map(); // botId -> string (state signature)
    this.workerStateRev = new Map(); // botId -> integer revision counter
    this.workerSettingsRev = new Map(); // botId -> integer settings revision counter
    this.botLogRev = new Map(); // botId -> integer log revision counter
    this.botChatLogRev = new Map(); // botId -> integer chat log revision counter
    this._secretRefreshPromises = new Map(); // botId -> in-flight credential lookup promise
    this._lastBypassReloadAt = new Map(); // botId -> ms (throttle 1-shot bypassCache reload on secret mismatch)
    this._hasActivePoller = null;
    this._wakeProxyPoller = null;
    this._proxyHostCache = new Map();
    this.snapshotRevision = 0;
    this._pulseListeners = new Set();
    this.maxPulseListeners = 256;
    this.statusLock = new AsyncKeyLock();
  }

  onPulse(listener) {
    if (typeof listener !== 'function') return () => false;
    if (this._pulseListeners.size >= this.maxPulseListeners && !this._pulseListeners.has(listener)) {
      const oldest = this._pulseListeners.values().next().value;
      if (oldest) this._pulseListeners.delete(oldest);
    }
    this._pulseListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return false;
      active = false;
      return this._pulseListeners.delete(listener);
    };
  }

  _emitPulse(workerId = null, reason = 'state_changed') {
    this.snapshotRevision = (this.snapshotRevision || 0) + 1;
    if (!this._pulseListeners || this._pulseListeners.size === 0) return;
    const payload = {
      rev: this.snapshotRevision,
      workerId: workerId ? String(workerId).trim().toLowerCase() : null,
      reason: String(reason || 'state_changed'),
      ts: Date.now()
    };
    for (const listener of [...this._pulseListeners]) {
      try {
        listener(payload);
      } catch (_) {}
    }
  }

  setPollerCheck(fn) {
    this._hasActivePoller = typeof fn === 'function' ? fn : null;
  }

  setProxyWakeHandler(fn) {
    this._wakeProxyPoller = typeof fn === 'function' ? fn : null;
  }

  resolveConfiguredProxyHost(settings) {
    const cipher = String(settings?.proxyCiphertext || '').trim();
    if (!cipher || !this.encryptionKey) return null;
    if (this._proxyHostCache.has(cipher)) {
      return this._proxyHostCache.get(cipher);
    }
    let host = null;
    const raw = safeDecryptText(cipher, this.encryptionKey);
    if (raw) {
      try {
        const parsed = new URL(raw);
        host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').trim() || null;
      } catch (_) {}
    }
    if (this._proxyHostCache.size > 500) {
      const oldest = this._proxyHostCache.keys().next().value;
      if (oldest !== undefined) this._proxyHostCache.delete(oldest);
    }
    this._proxyHostCache.set(cipher, host);
    return host;
  }

  resolveServerConnectionIp(record) {
    if (!record || typeof record !== 'object') return null;
    const settings = record.settings || {};
    const st = record.status || {};
    if (settings.proxyCiphertext) {
      return this.resolveConfiguredProxyHost(settings) || (st.proxyEnabled ? (st.ip || st.clientIp) : null) || null;
    }
    if (settings.proxyManaged === true) {
      return (!st.proxyEnabled && st.ip)
        || st.hostIp
        || st.lastDirectIp
        || (!st.proxyEnabled && st.clientIp)
        || st.workerPeerIp
        || null;
    }
    if (Object.hasOwn(record, 'ipAddress') && settings.proxyManaged === undefined) {
      return record.ipAddress || null;
    }
    return st.ip || st.hostIp || st.clientIp || st.workerPeerIp || record.clientIp || record.hostIp || null;
  }

  touchLiveHeartbeat(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id) return;
    this.liveHeartbeats.set(id, new Date());
  }

  isWorkerReachable(record) {
    if (!record) return false;
    const id = String(record.workerId || '').trim().toLowerCase();
    if (id && typeof this._hasActivePoller === 'function') {
      try {
        if (this._hasActivePoller(record.workerId) || this._hasActivePoller(id)) {
          return true;
        }
      } catch (_) {}
    }
    const now = Date.now();
    const liveHb = id ? this.liveHeartbeats.get(id) : null;
    if (liveHb && (now - new Date(liveHb).getTime() <= REACHABLE_WINDOW_MS)) {
      return true;
    }
    return Boolean(record.lastHeartbeat && (now - new Date(record.lastHeartbeat).getTime() <= REACHABLE_WINDOW_MS));
  }

  getLogRevisions(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    return {
      logRevision: this.botLogRev.get(id) || 0,
      chatLogRevision: this.botChatLogRev.get(id) || 0
    };
  }

  bumpSettingsRevision(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id) return 1;
    const next = (this.workerSettingsRev.get(id) || 1) + 1;
    this.workerSettingsRev.set(id, next);
    return next;
  }

  getSettingsRevision(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.workerSettingsRev.get(id) || 1;
  }

  async syncSettingsRevision(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id) return 1;
    await this.find(id).catch(() => null);
    return this.getSettingsRevision(id);
  }

  bumpRevision(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    const next = (this.workerStateRev.get(id) || 0) + 1;
    this.workerStateRev.set(id, next);
    return next;
  }

  getSnapshotRevision(worker, { inventory = null, logs = null } = {}) {
    if (!worker) return '0';
    const id = String(worker.workerId || '').trim().toLowerCase();
    const status = worker.status || {};
    const settings = worker.settings || {};
    const invRev = inventory?.revision ?? status.inventory?.revision ?? 0;
    let logsMeta;
    if (Array.isArray(logs)) {
      const lastLog = logs.length ? logs[logs.length - 1] : null;
      logsMeta = `${logs.length}|${lastLog ? String(lastLog.occurredAt || '') : ''}`;
    } else {
      const sysLogs = this.botLogsCache.get(id) || [];
      const chatLogs = this.botChatLogsCache.get(id) || [];
      const sysRev = this.botLogRev.get(id) || 0;
      const chatRev = this.botChatLogRev.get(id) || 0;
      const lastSysAt = sysLogs.length ? String(sysLogs[sysLogs.length - 1]?.occurredAt || '') : '';
      const lastChatAt = chatLogs.length ? String(chatLogs[chatLogs.length - 1]?.occurredAt || '') : '';
      logsMeta = `${sysRev}:${chatRev}:${sysLogs.length}:${chatLogs.length}|${lastSysAt}|${lastChatAt}`;
    }
    const keyParts = [
      this.workerStateRev.get(id) || 0,
      Boolean(worker.enabled),
      Boolean(worker.reachable),
      status.state || '',
      Boolean(status.online),
      status.username || '',
      status.locationState || '',
      status.dimension || '',
      status.health ?? '',
      status.food ?? '',
      status.totemCount ?? 0,
      status.goldenAppleCount ?? 0,
      status.reconnectAttempts ?? 0,
      Boolean(status.manuallyStopped),
      status.lastError || '',
      status.lastKickReason || '',
      status.restriction || '',
      status.position ? `${Math.round(status.position.x)},${Math.round(status.position.y ?? 0)},${Math.round(status.position.z)}` : '',
      status.currentWindow ? `${status.currentWindow.title || ''}:${Array.isArray(status.currentWindow.slots) ? status.currentWindow.slots.length : 0}` : '',
      invRev,
      logsMeta,
      settings.alias || '',
      settings.mcCredentialsCiphertext ? settings.mcCredentialsCiphertext.slice(-16) : '',
      settings.proxyCiphertext ? settings.proxyCiphertext.slice(-16) : '',
      settings.spawnCommands || '',
      JSON.stringify(settings.autoChatSchedules || []),
      JSON.stringify(settings.botSchedules || [])
    ].join('|');
    return crypto.createHash('sha1').update(keyParts).digest('hex').slice(0, 16);
  }

  clearBotMemory(workerId, { preserveSettingsRev = false } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id) return;
    this.summaryCache.delete(id);
    this.summaryRequestSeq.delete(id);
    this.summaryLastAppliedSeq.delete(id);
    this.botLogsCache.delete(id);
    this.botChatLogsCache.delete(id);
    this.botLogRev.delete(id);
    this.botChatLogRev.delete(id);
    this.secretCache.delete(id);
    this.liveHeartbeats.delete(id);
    this.lastDbStatusPersistAt.delete(id);
    this.lastDbStatusFingerprint.delete(id);
    this.workerStateRev.delete(id);
    if (!preserveSettingsRev) this.workerSettingsRev.delete(id);
    this._lastBypassReloadAt.delete(id);
    this._lastLogRefreshAt.delete(`chat:${id}`);
    this._lastLogRefreshAt.delete(`event:${id}`);
    this._lastLogRefreshAt.delete(`all:${id}`);
  }

  pruneStaleMemory() {
    const now = Date.now();
    for (const [botId, entry] of this.summaryCache.entries()) {
      if (now - entry.timestamp > REACHABLE_WINDOW_MS) {
        this.summaryCache.delete(botId);
      }
    }
    for (const [botId, logs] of this.botLogsCache.entries()) {
      if (Array.isArray(logs) && logs.length > MAX_LOGS_PER_BOT) {
        this.botLogsCache.set(botId, logs.slice(-MAX_LOGS_PER_BOT));
      }
    }
    for (const [botId, logs] of this.botChatLogsCache.entries()) {
      if (Array.isArray(logs) && logs.length > MAX_LOGS_PER_BOT) {
        this.botChatLogsCache.set(botId, logs.slice(-MAX_LOGS_PER_BOT));
      }
    }
    for (const [botId, entry] of this.secretCache.entries()) {
      const withinGrace = Boolean(entry?.graceUntil && now < entry.graceUntil);
      if (!withinGrace && entry?.cachedAt && now - entry.cachedAt > SECRET_CACHE_TTL_MS) {
        this.secretCache.delete(botId);
      }
    }
    for (const [botId, hbDate] of this.liveHeartbeats.entries()) {
      const hbTime = hbDate instanceof Date ? hbDate.getTime() : new Date(hbDate).getTime();
      if (!Number.isFinite(hbTime) || now - hbTime > 86400000) {
        this.liveHeartbeats.delete(botId);
      }
    }
    for (const [botId, reloadedAt] of this._lastBypassReloadAt.entries()) {
      if (now - Number(reloadedAt || 0) > 600000) {
        this._lastBypassReloadAt.delete(botId);
      }
    }
    if (this.summaryRequestSeq.size > 500 || this.lastDbStatusPersistAt.size > 500) {
      for (const botId of this.summaryRequestSeq.keys()) {
        if (!this.summaryCache.has(botId) && !this.liveHeartbeats.has(botId)) {
          this.summaryRequestSeq.delete(botId);
          this.summaryLastAppliedSeq.delete(botId);
        }
      }
      for (const botId of this.lastDbStatusPersistAt.keys()) {
        if (!this.summaryCache.has(botId) && !this.liveHeartbeats.has(botId)) {
          this.lastDbStatusPersistAt.delete(botId);
          this.lastDbStatusFingerprint.delete(botId);
        }
      }
    }
  }

  async add({ workerId, name, provider, serviceUrl = '', serviceId = '', secret: customSecret }) {
    const requestedId = String(workerId || '').trim().toLowerCase();
    const host = String(provider || 'wispbyte').trim().toLowerCase();
    let url = String(serviceUrl || '').trim().replace(/\/+$/, '');
    const renderServiceId = String(serviceId || '').trim();

    if (requestedId && !ID_PATTERN.test(requestedId)) {
      throw new Error('Worker ID must be 2–40 lowercase letters, numbers, underscores, or hyphens.');
    }
    if (!['render', 'wispbyte'].includes(host)) throw new Error('Provider must be render or wispbyte.');
    if (host === 'render' && !url && !renderServiceId) throw new Error('Render workers need a service URL or Render service ID.');
    if (url) {
      url = await validateWorkerServiceUrl(url);
    }

    if (customSecret !== undefined && customSecret !== null && String(customSecret).trim() !== '') {
      const trimmedSecret = typeof customSecret === 'string' ? customSecret.trim() : String(customSecret).trim();
      if (trimmedSecret.length > 0 && trimmedSecret.length < 32) {
        // Optional legacy secret accepted cleanly when provided; ID-only workers omit secrets.
      }
    }

    if (requestedId && await this.store.get(requestedId)) {
      throw new Error(`Worker ${requestedId} already exists.`);
    }

    if (host === 'render' && !url && renderServiceId) {
      if (!this.renderApi) throw new Error('Configure Render API key or provide worker HTTPS URL.');
      const service = await this.renderApi.getService(renderServiceId);
      url = await validateWorkerServiceUrl(service.url || '');
      if (!url) throw new Error('The selected Render service has no public HTTPS URL.');
    }

    const botNumber = await this.store.nextBotNumber();
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    const defaultId = pad(botNumber);
    const id = requestedId || defaultId;
    if (!ID_PATTERN.test(id)) throw new Error('Worker ID must be 2–40 lowercase letters, numbers, underscores, or hyphens.');
    if (await this.store.get(id)) throw new Error(`Worker ${id} already exists.`);

    const label = String(name || `KingMC Bot ${botNumber}`).trim().slice(0, 64);
    const secret = (typeof customSecret === 'string' && customSecret.trim()) ? customSecret.trim() : '';
    const now = new Date();
    const record = {
      botNumber,
      workerId: id,
      name: label,
      provider: host,
      serviceUrl: url,
      renderServiceId,
      secretCiphertext: secret ? encryptSecret(secret, this.encryptionKey) : '',
      enabled: true,
      settings: { afkMode: 'still', proxyCiphertext: null, mcCredentialsCiphertext: null, afkManaged: false, proxyManaged: false },
      status: { state: 'registered', online: false },
      events: [],
      createdAt: now,
      updatedAt: now
    };

    await this.store.create(record);
    this.clearBotMemory(id);
    this.secretCache.set(id, { secret, enabled: true, cachedAt: Date.now() });
    this.bumpRevision(id);
    this._emitPulse(id, 'register');
    return { worker: this.publicView(record), secret };
  }

  async register(opts = {}) {
    return this.add(opts);
  }

  async remove(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.statusLock.run(id, async () => {
      const removed = await this.store.remove(id);
      if (removed) {
        await this.accessStore?.removeWorkerAssignments?.(id);
        this.clearBotMemory(id);
        this._emitPulse(id, 'remove');
        // Do NOT shift remaining workers' botNumber on deletion (botNumber is a stable identity
        // backed by manager_bot_number_seq; shifting it causes cross-tenant IDOR & UNIQUE collisions).
      }
      return removed;
    });
  }

  computeReachable(record) {
    if (!record) return null;
    record.reachable = this.isWorkerReachable(record);
    return record;
  }

  applyLiveTelemetry(record) {
    if (!record) return null;
    const id = String(record.workerId || '').trim().toLowerCase();
    const persistedSettingsRev = Number(record?.settings?._settingsRevision);
    if (Number.isInteger(persistedSettingsRev) && persistedSettingsRev > (this.workerSettingsRev.get(id) || 1)) {
      this.workerSettingsRev.set(id, persistedSettingsRev);
    }
    const merged = { ...record };
    const dbRowUpdated = merged.updatedAt ? new Date(merged.updatedAt).getTime() : 0;
    const liveHeartbeat = this.liveHeartbeats.get(id);
    if (liveHeartbeat) {
      const dbHb = merged.lastHeartbeat ? new Date(merged.lastHeartbeat).getTime() : 0;
      if (liveHeartbeat.getTime() > dbHb) {
        merged.lastHeartbeat = liveHeartbeat;
      }
    }
    const cachedSummary = this.summaryCache.get(id);
    if (cachedSummary?.data) {
      const cacheUpdated = cachedSummary.data.updatedAt ? new Date(cachedSummary.data.updatedAt).getTime() : cachedSummary.timestamp;
      const dbStatusUpdated = merged.status?.updatedAt ? new Date(merged.status.updatedAt).getTime() : 0;
      const looksExternallyReset = Boolean(
        merged.status &&
        merged.status.state === 'offline' &&
        !merged.status.updatedAt &&
        dbRowUpdated > cacheUpdated + 50
      );
      if (!looksExternallyReset && cacheUpdated >= dbStatusUpdated) {
        merged.status = { ...(merged.status || {}), ...cachedSummary.data };
      }
    }
    return this.computeReachable(merged);
  }

  async find(workerId, opts = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    const record = opts?.bypassCache
      ? await this.store.get(id, { bypassCache: true })
      : await this.store.get(id);
    return this.applyLiveTelemetry(record);
  }

  async findByNumber(botNumber) {
    const number = Number(botNumber);
    if (!Number.isInteger(number) || number <= 0) return null;
    const record = await this.store.getByNumber(number);
    return this.applyLiveTelemetry(record);
  }

  async list(opts = {}) {
    const records = await this.store.list(opts?.omitHeavyFields ? { omitHeavyFields: true } : undefined);
    return records.map((record) => this.publicView(this.applyLiveTelemetry(record)));
  }

  async credential(workerId, { bypassCache = false } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    const cached = this.secretCache.get(id);
    const now = Date.now();
    let preservedGrace = null;
    if (cached && typeof cached === 'object' && cached.previousSecret && cached.graceUntil && now < cached.graceUntil) {
      preservedGrace = { previousSecret: cached.previousSecret, graceUntil: cached.graceUntil };
    }
    if (!bypassCache && cached) {
      const isExpired = cached.cachedAt && (now - cached.cachedAt > SECRET_CACHE_TTL_MS);
      if (!isExpired) {
        if (typeof cached === 'object') {
          if (cached.enabled === false) return null;
          return cached.secret;
        }
        return cached;
      }
    }

    const inflightKey = `${id}:${bypassCache ? 'bypass' : 'std'}`;
    if (this._secretRefreshPromises.has(inflightKey)) {
      return this._secretRefreshPromises.get(inflightKey);
    }

    const refreshPromise = (async () => {
      const record = await this.find(id, { bypassCache });
      if (!record || record.enabled === false) {
        this.secretCache.delete(id);
        return null;
      }
      const secret = safeDecryptText(record.secretCiphertext, this.encryptionKey);
      const latestCached = this.secretCache.get(id);
      const latestGrace = (latestCached && typeof latestCached === 'object' && latestCached.previousSecret && latestCached.graceUntil && Date.now() < latestCached.graceUntil)
        ? { previousSecret: latestCached.previousSecret, graceUntil: latestCached.graceUntil }
        : preservedGrace;
      if (secret) {
        this.secretCache.set(id, {
          secret,
          ...(latestGrace || {}),
          enabled: Boolean(record.enabled),
          cachedAt: Date.now()
        });
      }
      return secret || null;
    })().finally(() => {
      this._secretRefreshPromises.delete(inflightKey);
    });

    this._secretRefreshPromises.set(inflightKey, refreshPromise);
    return refreshPromise;
  }

  async rotateSecret(workerId) {
    const record = await this.find(workerId);
    if (!record || !record.enabled) {
      throw new Error(`Worker ${workerId} is not registered or is disabled.`);
    }
    const oldSecret = safeDecryptText(record.secretCiphertext, this.encryptionKey);
    const secret = generateWorkerSecret();
    await this.store.update(record.workerId, { secretCiphertext: encryptSecret(secret, this.encryptionKey) });
    this.secretCache.set(record.workerId, {
      secret,
      previousSecret: oldSecret || null,
      graceUntil: Date.now() + ROTATION_GRACE_PERIOD_MS,
      enabled: Boolean(record.enabled),
      cachedAt: Date.now()
    });
    return secret;
  }

  async setSecret(workerId, secret = '') {
    const record = await this.find(workerId);
    if (!record || !record.enabled) {
      throw new Error(`Worker ${workerId} is not registered or is disabled.`);
    }
    const trimmed = typeof secret === 'string' ? secret.trim() : '';
    await this.store.update(record.workerId, {
      secretCiphertext: trimmed ? encryptSecret(trimmed, this.encryptionKey) : ''
    });
    this.secretCache.set(record.workerId, {
      secret: trimmed,
      enabled: Boolean(record.enabled),
      cachedAt: Date.now()
    });
    return trimmed;
  }

  invalidateWorkerSecret(workerId) {
    if (!workerId) {
      this.secretCache.clear();
      return true;
    }
    const id = String(workerId).trim().toLowerCase();
    return this.secretCache.delete(id);
  }

  invalidate(workerId) {
    return this.invalidateWorkerSecret(workerId);
  }

  async resetData(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.statusLock.run(id, async () => {
      const record = await this.find(id, { bypassCache: true });
      if (!record || !record.enabled) throw new Error(`Worker ${workerId} is not registered or is disabled.`);
      const prevLogRev = this.botLogRev.get(id) || 0;
      const prevChatRev = this.botChatLogRev.get(id) || 0;
      const botNumStr = record.botNumber !== null && record.botNumber !== undefined ? String(record.botNumber).trim() : '';

      await this.store.resetData(record.workerId);
      if (typeof this.store?.clearLogs === 'function') {
        await this.store.clearLogs(record.workerId, { botNumber: record.botNumber || null, kind: 'chat' }).catch(() => {});
        await this.store.clearLogs(record.workerId, { botNumber: record.botNumber || null, kind: 'event' }).catch(() => {});
      }
      if (botNumStr && typeof this.store?.adapter?.deleteBotSettings === 'function') {
        await this.store.adapter.deleteBotSettings(botNumStr).catch(() => {});
      }
      if (typeof this.store?.client?.from === 'function') {
        for (const key of [...new Set([botNumStr, record.workerId].filter(Boolean))]) {
          try {
            await this.store.client.from('bot_settings').delete().eq('bot_id', key);
          } catch (_) {}
        }
      }

      this.clearBotMemory(record.workerId, { preserveSettingsRev: true });
      const recIdLower = String(record.workerId || id).trim().toLowerCase();
      this.botLogsCache.set(recIdLower, []);
      this.botChatLogsCache.set(recIdLower, []);
      this.botLogRev.set(recIdLower, prevLogRev + 1);
      this.botChatLogRev.set(recIdLower, prevChatRev + 1);
      this.bumpRevision(record.workerId);
      this.bumpSettingsRevision(record.workerId);
      const resetView = this.publicView(await this.find(record.workerId, { bypassCache: true }));
      this._emitPulse(record.workerId, 'reset');
      return resetView;
    });
  }

  async authenticate(workerId, _presentedSecret = '') {
    if (!workerId || typeof workerId !== 'string') return false;
    const id = String(workerId).trim().toLowerCase();
    if (!id) return false;

    const cached = this.secretCache.get(id);
    const now = Date.now();
    let preservedGrace = null;
    if (cached && typeof cached === 'object') {
      if (cached.previousSecret && cached.graceUntil && now < cached.graceUntil) {
        preservedGrace = { previousSecret: cached.previousSecret, graceUntil: cached.graceUntil };
      }
      if (cached.enabled === false) return false;
      const isExpired = cached.cachedAt && (now - cached.cachedAt > SECRET_CACHE_TTL_MS);
      if (!isExpired) return true;
    }

    const record = await this.find(id).catch(() => null);
    if (record && record.enabled !== false) {
      const storedSecret = safeDecryptText(record.secretCiphertext, this.encryptionKey);
      this.secretCache.set(id, {
        secret: storedSecret,
        ...(preservedGrace || {}),
        enabled: true,
        cachedAt: now
      });
      return true;
    }

    // 1-shot throttled bypassCache reload across multi-web instances
    const lastReloadAt = this._lastBypassReloadAt.get(id) || 0;
    if (now - lastReloadAt >= 5000) {
      this._lastBypassReloadAt.set(id, now);
      const reloaded = await this.find(id, { bypassCache: true }).catch(() => null);
      if (reloaded && reloaded.enabled !== false) {
        const storedSecret = safeDecryptText(reloaded.secretCiphertext, this.encryptionKey);
        this.secretCache.set(id, {
          secret: storedSecret,
          ...(preservedGrace || {}),
          enabled: true,
          cachedAt: now
        });
        return true;
      }
    }
    return false;
  }

  verifyBotSecretSync(workerId, secret = '') {
    if (!workerId || typeof workerId !== 'string') return false;
    const id = String(workerId).trim().toLowerCase();
    const cached = this.secretCache.get(id);
    if (!cached) return false;
    const now = Date.now();
    if (typeof cached === 'object' && cached.enabled === false) return false;
    const withinGrace = Boolean(typeof cached === 'object' && cached.previousSecret && cached.graceUntil && now < cached.graceUntil);
    if (withinGrace && secret && cached.previousSecret) {
      const prevLeft = Buffer.from(cached.previousSecret, 'utf8');
      const right = Buffer.from(String(secret), 'utf8');
      if (prevLeft.length === right.length && crypto.timingSafeEqual(prevLeft, right)) return true;
    }
    const isExpired = cached.cachedAt && (now - cached.cachedAt > SECRET_CACHE_TTL_MS);
    if (isExpired && !withinGrace) {
      this.secretCache.delete(id);
      return false;
    }
    return true;
  }

  async isBotSecretRequestForBot(presentedSecret, expectedBotId) {
    return this.authenticate(expectedBotId, presentedSecret);
  }

  async verifyBotSecret(workerId, secret) {
    return Boolean(await this.isBotSecretRequestForBot(secret, workerId));
  }

  async updateStatus(workerId, status, source) {
    const id = String(workerId || '').trim().toLowerCase();
    const rawStatus = status && typeof status === 'object' && !Array.isArray(status) ? status : {};
    // Allocate request sequence BEFORE entering statusLock so out-of-order concurrent calls preserve chronological arrival order (WORKER-CHAN-06).
    const requestSeq = (this.summaryRequestSeq.get(id) || 0) + 1;
    this.summaryRequestSeq.set(id, requestSeq);

    return this.statusLock.run(id, async () => {
      // 1. Kiểm tra worker tồn tại và đang enabled - không tự kích hoạt lại worker đã bị disable (Audit A-13)
      const existing = await this.find(id);
      if (!existing || existing.enabled === false) {
        this.secretCache.delete(id);
        return null;
      }

      // 2. Sequence check chống out-of-order race conditions ghi đè kết quả cũ (Audit A-08)
      const lastApplied = this.summaryLastAppliedSeq.get(id) || 0;
      if (requestSeq <= lastApplied) {
        return this.publicView(existing);
      }

      const safeStatus = validateWorkerStatus(rawStatus, source);
      if (source === 'user-stop' || source === 'discord-stop') {
        safeStatus.state = 'stopped';
        safeStatus.online = false;
        safeStatus.manuallyStopped = true;
        safeStatus.connectedAt = null;
        safeStatus.uptimeSeconds = 0;
      } else if (safeStatus.state === 'unknown' && existing.status?.state && !rawStatus.state) {
        safeStatus.state = existing.status.state;
      }

      const disconnectedNow = isDisconnectedBotStatus(safeStatus);

      // Preserve omitted partial telemetry fields from existing.status (WORKER-CHAN-03 / WORKER-CHAN-14)
      if (existing.status && typeof existing.status === 'object') {
        const ex = existing.status;
        if (!Object.hasOwn(rawStatus, 'online') && !Object.hasOwn(rawStatus, 'connected') && ex.online !== undefined && !disconnectedNow) {
          safeStatus.online = Boolean(ex.online);
        }
        if (!Object.hasOwn(rawStatus, 'username') && ex.username) {
          safeStatus.username = ex.username;
        }
        if (!Object.hasOwn(rawStatus, 'serverHost') && !Object.hasOwn(rawStatus, 'server')) {
          if (ex.serverHost) safeStatus.serverHost = ex.serverHost;
          if (ex.server) safeStatus.server = ex.server;
        }
        if (!Object.hasOwn(rawStatus, 'proxyEnabled') && ex.proxyEnabled !== undefined) {
          safeStatus.proxyEnabled = Boolean(ex.proxyEnabled);
        }
        if (!Object.hasOwn(rawStatus, 'ip') && ex.ip && Boolean(safeStatus.proxyEnabled) === Boolean(ex.proxyEnabled)) {
          safeStatus.ip = ex.ip;
        }
        if (!Object.hasOwn(rawStatus, 'dimension') && ex.dimension) {
          safeStatus.dimension = ex.dimension;
        }
        if (!Object.hasOwn(rawStatus, 'locationState') && ex.locationState) {
          safeStatus.locationState = ex.locationState;
        }
        for (const numKey of ['health', 'food', 'tps', 'pingMs', 'totemCount', 'goldenAppleCount', 'foodCount', 'uptimeSeconds', 'reconnectAttempts', 'reconnectCount', 'cpuPercent', 'rssMb', 'heapUsedMb', 'netDownKb', 'netUpKb']) {
          if (disconnectedNow && ['health', 'food', 'tps', 'pingMs', 'totemCount', 'goldenAppleCount', 'foodCount', 'uptimeSeconds', 'netDownKb', 'netUpKb'].includes(numKey)) {
            continue;
          }
          if (!Object.hasOwn(rawStatus, numKey) && ex[numKey] !== undefined && ex[numKey] !== null) {
            safeStatus[numKey] = ex[numKey];
          }
        }
        for (const strKey of ['lastError', 'lastKickReason', 'restriction', 'maintenanceTimeZone', 'maintenanceStart', 'maintenanceEnd']) {
          if (!Object.hasOwn(rawStatus, strKey) && ex[strKey] !== undefined) {
            safeStatus[strKey] = ex[strKey];
          }
        }
        if (!Object.hasOwn(rawStatus, 'maintenanceWindow') && ex.maintenanceWindow !== undefined) {
          safeStatus.maintenanceWindow = Boolean(ex.maintenanceWindow);
        }
        if (!safeStatus.transport && ex.transport && !(source === 'worker-heartbeat' && ex.transport === 'wispbyte-poll')) {
          safeStatus.transport = ex.transport;
        }
        if (!disconnectedNow && !Object.hasOwn(rawStatus, 'connectedAt') && ex.connectedAt) {
          safeStatus.connectedAt = ex.connectedAt;
        }
        if (!Object.hasOwn(rawStatus, 'lastStateAt') && !safeStatus.lastStateAt && ex.lastStateAt) {
          const prevStateAt = ex.lastStateAt instanceof Date ? ex.lastStateAt : new Date(ex.lastStateAt);
          if (!Number.isNaN(prevStateAt.getTime())) {
            safeStatus.lastStateAt = prevStateAt;
          }
        }
      }
      if (source === 'wispbyte-poll' && !safeStatus.transport) {
        safeStatus.transport = 'wispbyte-poll';
      }

      // Preserve manuallyStopped flag across status reports if not explicitly provided
      if (source === 'user-stop' || source === 'discord-stop') {
        safeStatus.manuallyStopped = true;
      } else if (rawStatus.manuallyStopped !== undefined) {
        safeStatus.manuallyStopped = Boolean(rawStatus.manuallyStopped);
      } else if (existing.status?.manuallyStopped !== undefined) {
        safeStatus.manuallyStopped = Boolean(existing.status.manuallyStopped);
      }

      safeStatus.workerPeerIp = safeStatus.workerPeerIp || existing.status?.workerPeerIp || null;
      if (!safeStatus.proxyEnabled) {
        const directCandidate = safeStatus.hostIp || safeStatus.ip || '';
        if (directCandidate) safeStatus.lastDirectIp = directCandidate;
        else if (existing.status?.lastDirectIp) safeStatus.lastDirectIp = existing.status.lastDirectIp;
      } else if (existing.status?.lastDirectIp) {
        safeStatus.lastDirectIp = existing.status.lastDirectIp;
      }
      if (!safeStatus.hostIp && !safeStatus.proxyEnabled && existing.status?.hostIp) {
        safeStatus.hostIp = existing.status.hostIp;
      }
      if (!safeStatus.clientIp && existing.status?.clientIp && Boolean(safeStatus.proxyEnabled) === Boolean(existing.status?.proxyEnabled)) {
        safeStatus.clientIp = existing.status.clientIp;
      }
      if (!safeStatus.clientIp) {
        safeStatus.clientIp = safeStatus.ip || safeStatus.hostIp || (!safeStatus.proxyEnabled ? safeStatus.workerPeerIp : null) || null;
      }

      if (disconnectedNow) {
        const hadOldItems = existing.status?.inventory && Object.keys(existing.status.inventory.slots || {}).length > 0;
        const nextInvRev = Math.max(
          Number(safeStatus.inventory?.revision) || 0,
          (Number(existing.status?.inventory?.revision) || 0) + (hadOldItems ? 1 : 0)
        );
        safeStatus.inventory = createEmptyInventorySnapshot(nextInvRev);
        safeStatus.currentWindow = null;
        safeStatus.totemCount = 0;
        safeStatus.goldenAppleCount = 0;
        safeStatus.foodCount = 0;
        safeStatus.uptimeSeconds = 0;
        safeStatus.connectedAt = null;
        delete safeStatus.health;
        delete safeStatus.food;
        delete safeStatus.tps;
        delete safeStatus.pingMs;
        delete safeStatus.netDownKb;
        delete safeStatus.netUpKb;
      } else if ((rawStatus.isLightweight === true || rawStatus.isPartial === true || rawStatus.inventory === undefined) && existing.status) {
        // Preserve rich telemetry if incoming report is lightweight/partial while online
        if (safeStatus.inventory === undefined && existing.status.inventory !== undefined) {
          safeStatus.inventory = existing.status.inventory;
        }
        if (safeStatus.currentWindow === undefined && existing.status.currentWindow !== undefined) {
          safeStatus.currentWindow = existing.status.currentWindow;
        }
        if (!Object.hasOwn(rawStatus, 'position') && !safeStatus.position && existing.status.position) {
          safeStatus.position = existing.status.position;
        }
      }

      const managerNow = new Date();

      // SYNC-16-01: Chống ghi đè trạng thái nếu payload cũ hơn trạng thái đang có (Worker time lastStateAt),
      // nhưng VẪN PHẢI cập nhật lastHeartbeat (Manager time) để tránh clock skew làm worker bị coi là offline/unreachable.
      // Riêng trường hợp bản ghi trước đó là offline-stop của Manager thì luôn cho phép worker thực ghi đè khi online lại.
      const wasOfflineStop = String(existing.status?.source || '').includes('offline-stop');
      if (!wasOfflineStop && safeStatus.lastStateAt && existing.status?.lastStateAt) {
        if (safeStatus.lastStateAt.getTime() < new Date(existing.status.lastStateAt).getTime()) {
          this.liveHeartbeats.set(id, managerNow);
          const lastPersistAt = this.lastDbStatusPersistAt.get(id) || 0;
          if (Date.now() - lastPersistAt >= 60000) {
            const refreshed = await this.store.update(id, { lastHeartbeat: managerNow }, { returning: false });
            this.lastDbStatusPersistAt.set(id, Date.now());
            return this.publicView(refreshed || { ...existing, lastHeartbeat: managerNow });
          }
          return this.publicView({ ...existing, lastHeartbeat: managerNow });
        }
      }

      this.summaryLastAppliedSeq.set(id, requestSeq);
      this.summaryCache.set(id, { timestamp: Date.now(), data: safeStatus });
      this.liveHeartbeats.set(id, managerNow);

      const posX = Number.isFinite(Number(safeStatus.position?.x)) ? Math.round(Number(safeStatus.position.x)) : '';
      const posY = Number.isFinite(Number(safeStatus.position?.y)) ? Math.round(Number(safeStatus.position.y)) : '';
      const posZ = Number.isFinite(Number(safeStatus.position?.z)) ? Math.round(Number(safeStatus.position.z)) : '';
      const fingerprint = [
        safeStatus.state,
        Boolean(safeStatus.online),
        safeStatus.transport || '',
        safeStatus.username || '',
        safeStatus.lastError || '',
        safeStatus.lastKickReason || '',
        safeStatus.restriction || '',
        Boolean(safeStatus.manuallyStopped),
        safeStatus.locationState || '',
        Boolean(safeStatus.maintenanceWindow),
        Boolean(safeStatus.proxyEnabled),
        safeStatus.ip || safeStatus.clientIp || '',
        safeStatus.reconnectAttempts || 0,
        safeStatus.health ?? '',
        safeStatus.totemCount ?? 0,
        `${posX},${posY},${posZ}`,
        safeStatus.dimension || '',
        safeStatus.inventory?.revision ?? '',
        safeStatus.currentWindow
          ? `${safeStatus.currentWindow.title || ''}:${Array.isArray(safeStatus.currentWindow.slots) ? safeStatus.currentWindow.slots.length : 0}:${safeStatus.currentWindow.revision ?? 0}`
          : (safeStatus.currentWindow === null ? 'closed' : '')
      ].join('|');

      const isPollWorker = source === 'wispbyte-poll' || safeStatus.transport === 'wispbyte-poll';
      const hasPanelUrl = isWispbyteControlPanelUrl(existing.serviceUrl);
      const hasRenderUrl = Boolean(String(existing.serviceUrl || '').trim()) && !hasPanelUrl;
      const isAdminOrRenderActive = existing.provider === 'render' && hasRenderUrl && (
        existing.status?.source === 'admin-config' || existing.status?.transport === 'render-http'
      );
      if (isPollWorker && isAdminOrRenderActive) {
        safeStatus.transport = 'render-http';
        safeStatus.source = existing.status?.source === 'admin-config' ? 'admin-config' : source;
      }
      const needsProviderHealToWispbyte = isPollWorker && ((existing.provider === 'render' && !hasRenderUrl) || hasPanelUrl);
      const needsProviderHealToRender = source === 'worker-heartbeat' &&
        safeStatus.transport === 'render-http' &&
        existing.provider === 'wispbyte' &&
        Boolean(existing.serviceUrl) &&
        !hasPanelUrl;
      const needsProviderHeal = needsProviderHealToWispbyte || needsProviderHealToRender;

      const prevFingerprint = this.lastDbStatusFingerprint.get(id);
      const stateChanged = prevFingerprint !== fingerprint || needsProviderHeal;
      if (stateChanged) {
        this.bumpRevision(id);
      }

      const isHeartbeatSource = source === 'worker-heartbeat' || source === 'wispbyte-poll';
      const lastPersistAt = this.lastDbStatusPersistAt.get(id) || 0;
      const isUnchangedHeartbeat = !needsProviderHeal && isHeartbeatSource && prevFingerprint === fingerprint;
      const canCoalesceDbWrite = isUnchangedHeartbeat && (Date.now() - lastPersistAt < 150000);

      if (canCoalesceDbWrite) {
        return { ...existing, status: safeStatus, lastHeartbeat: managerNow };
      }

      // Delta-only DB heartbeat write: when status + inventory fingerprint in DB is already identical,
      // persist ONLY lastHeartbeat (~48B) instead of re-sending the entire 8-12KB status + 46-slot inventory JSONB!
      const updatePatch = isUnchangedHeartbeat
        ? { lastHeartbeat: managerNow }
        : {
            status: safeStatus,
            lastHeartbeat: managerNow,
            ...(needsProviderHealToWispbyte ? { provider: 'wispbyte', ...(hasPanelUrl ? { serviceUrl: '' } : {}) } : {}),
            ...(needsProviderHealToRender ? { provider: 'render' } : {})
          };

      // Bảo tồn cờ enabled của admin, KHÔNG tự ý set enabled: true
      const rawUpdated = await this.store.update(id, updatePatch, { returning: false });
      const updated = rawUpdated || { ...existing, ...updatePatch, status: safeStatus, updatedAt: managerNow };
      this.lastDbStatusFingerprint.set(id, fingerprint);
      this.lastDbStatusPersistAt.set(id, Date.now());
      if (stateChanged) {
        this._emitPulse(id, 'status');
      }

      // Kiểm tra và gửi cảnh báo admin (bỏ qua sự cố kết nối / gameplay Minecraft bình thường)
      if (this.adminNotifier && updated && safeStatus.state === 'error') {
        const errText = safeStatus.lastError || '';
        const isRoutineMcEvent = isRoutineMinecraftWorkerError(errText, safeStatus.lastKickReason);
        if (!isRoutineMcEvent && errText) {
          void this.adminNotifier.sendAlert({
            source: 'Worker System',
            event: 'worker_system_error',
            message: `Tiến trình Worker **${updated.name || id}** (#${updated.botNumber}) gặp lỗi: ${errText}`,
            details: {
              workerId: id,
              botNumber: updated.botNumber,
              botName: updated.name,
              provider: updated.provider,
              error: errText
            },
            level: 'error'
          });
        }
      }

      return updated;
    });
  }

  async markOfflineStopped(workerId, { source = 'offline-stop' } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    const requestSeq = (this.summaryRequestSeq.get(id) || 0) + 1;
    this.summaryRequestSeq.set(id, requestSeq);

    return this.statusLock.run(id, async () => {
      const existing = await this.find(id, { bypassCache: true });
      if (!existing || existing.enabled === false) {
        this.secretCache.delete(id);
        return null;
      }

      const lastApplied = this.summaryLastAppliedSeq.get(id) || 0;
      if (requestSeq <= lastApplied) {
        return this.publicView(existing);
      }

      const baseStatus = existing.status && typeof existing.status === 'object' ? existing.status : {};
      const nextInvRev = (Number(baseStatus.inventory?.revision) || 0) + 1;
      const safeStatus = validateWorkerStatus({
        state: 'stopped',
        online: false,
        username: baseStatus.username || '',
        serverHost: baseStatus.serverHost || null,
        server: baseStatus.server || baseStatus.serverHost || null,
        transport: baseStatus.transport || '',
        proxyEnabled: Boolean(baseStatus.proxyEnabled),
        restriction: baseStatus.restriction || null,
        lastError: baseStatus.lastError || '',
        lastKickReason: baseStatus.lastKickReason || '',
        connectedAt: null,
        uptimeSeconds: 0,
        reconnectAttempts: 0,
        reconnectCount: baseStatus.reconnectCount || 0,
        manuallyStopped: true,
        totemCount: 0,
        goldenAppleCount: 0,
        foodCount: 0,
        inventory: createEmptyInventorySnapshot(nextInvRev),
        currentWindow: null,
        lastStateAt: baseStatus.lastStateAt || null
      }, source);
      delete safeStatus.health;
      delete safeStatus.food;
      delete safeStatus.tps;
      delete safeStatus.pingMs;

      this.summaryLastAppliedSeq.set(id, requestSeq);
      this.summaryCache.set(id, { timestamp: Date.now(), data: safeStatus });
      if (!(this._hasActivePoller?.(existing.workerId) || this._hasActivePoller?.(id))) {
        this.liveHeartbeats.delete(id);
      }
      // Preserve lastHeartbeat untouched so DB staleness remains honest when poller is offline.
      const rawUpdated = await this.store.update(id, { status: safeStatus }, { returning: false });
      this.lastDbStatusPersistAt.set(id, Date.now());
      this.lastDbStatusFingerprint.delete(id);
      this.bumpRevision(id);
      this.bumpSettingsRevision(id);
      this._emitPulse(id, 'offline_stop');
      return this.publicView(rawUpdated || { ...existing, status: safeStatus });
    });
  }

  async markWorkerUnavailable(workerId, { reason = 'Container Wispbyte mất kết nối hoặc đã dừng (Unavailable).' } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    const requestSeq = (this.summaryRequestSeq.get(id) || 0) + 1;
    this.summaryRequestSeq.set(id, requestSeq);

    return this.statusLock.run(id, async () => {
      const existing = await this.find(id, { bypassCache: true });
      if (!existing || existing.enabled === false) {
        this.secretCache.delete(id);
        return null;
      }

      const lastApplied = this.summaryLastAppliedSeq.get(id) || 0;
      if (requestSeq <= lastApplied) {
        return this.publicView(existing);
      }

      const baseStatus = existing.status && typeof existing.status === 'object' ? existing.status : {};
      const manuallyStopped = Boolean(baseStatus.manuallyStopped);
      const nextState = manuallyStopped ? 'stopped' : 'offline';
      const nextLastError = manuallyStopped
        ? (baseStatus.lastError || '')
        : String(reason || 'Container Wispbyte mất kết nối hoặc đã dừng (Unavailable).').slice(0, 240);
      const nextInvRev = (Number(baseStatus.inventory?.revision) || 0) + 1;
      const safeStatus = validateWorkerStatus({
        state: nextState,
        online: false,
        username: baseStatus.username || '',
        serverHost: baseStatus.serverHost || null,
        server: baseStatus.server || baseStatus.serverHost || null,
        transport: baseStatus.transport || '',
        proxyEnabled: Boolean(baseStatus.proxyEnabled),
        restriction: null,
        lastError: nextLastError,
        lastKickReason: baseStatus.lastKickReason || '',
        connectedAt: null,
        uptimeSeconds: 0,
        reconnectAttempts: 0,
        reconnectCount: baseStatus.reconnectCount || 0,
        manuallyStopped,
        totemCount: 0,
        goldenAppleCount: 0,
        foodCount: 0,
        inventory: createEmptyInventorySnapshot(nextInvRev),
        currentWindow: null,
        lastStateAt: baseStatus.lastStateAt || null
      }, 'wispbyte-monitor');
      delete safeStatus.health;
      delete safeStatus.food;
      delete safeStatus.tps;
      delete safeStatus.pingMs;

      this.summaryLastAppliedSeq.set(id, requestSeq);
      this.summaryCache.set(id, { timestamp: Date.now(), data: safeStatus });
      if (!(this._hasActivePoller?.(existing.workerId) || this._hasActivePoller?.(id))) {
        this.liveHeartbeats.delete(id);
      }
      const rawUpdated = await this.store.update(id, { status: safeStatus }, { returning: false });
      this.lastDbStatusPersistAt.set(id, Date.now());
      this.lastDbStatusFingerprint.delete(id);
      this.bumpRevision(id);
      this._emitPulse(id, 'worker_unavailable');
      return this.publicView(rawUpdated || { ...existing, status: safeStatus });
    });
  }

  async touchHeartbeat(workerId, { fromPoll = false } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.statusLock.run(id, async () => {
      const existing = await this.find(id);
      if (!existing || existing.enabled === false) return null;
      const now = new Date();
      this.liveHeartbeats.set(id, now);
      const hasPanelUrl = isWispbyteControlPanelUrl(existing.serviceUrl);
      const hasRenderUrl = Boolean(String(existing.serviceUrl || '').trim()) && !hasPanelUrl;
      const needsHeal = fromPoll && ((existing.provider === 'render' && !hasRenderUrl) || hasPanelUrl);
      const lastPersistAt = this.lastDbStatusPersistAt.get(id) || 0;
      const canCoalesce = Boolean(fromPoll) && !needsHeal && lastPersistAt > 0 && (Date.now() - lastPersistAt < 150000);
      const patch = {
        lastHeartbeat: now,
        ...(needsHeal ? { provider: 'wispbyte', ...(hasPanelUrl ? { serviceUrl: '' } : {}) } : {})
      };
      if (canCoalesce) {
        return this.publicView({ ...existing, ...patch });
      }
      const rawUpdated = await this.store.update(id, patch, { returning: false });
      this.lastDbStatusPersistAt.set(id, Date.now());
      if (needsHeal) {
        this.bumpRevision(id);
        this._emitPulse(id, 'provider_heal');
      }
      return this.publicView(rawUpdated || { ...existing, ...patch });
    });
  }

  async addEvent(workerId, event) {
    const id = String(workerId || '').trim().toLowerCase();
    const existing = await this.find(id);
    if (!existing || existing.enabled === false) {
      return null;
    }

    const rawMsg = event?.message || event?.reason || '';
    const cleanMsg = extractChatMessage(rawMsg);
    const safeType = String(event?.type || 'worker_event').slice(0, 48);
    let safeMessage = humanizeWorkerEventLog(safeType, cleanMsg, event).slice(0, 300);
    const isChat = safeType === 'chat' || safeType === 'message';
    const rawSource = isChat && event?.source ? String(event.source).slice(0, 24) : '';
    if (isChat && ['outgoing', 'spawn_command', 'auto_chat', 'scheduled_chat'].includes(rawSource) && safeMessage && !safeMessage.startsWith('→')) {
      safeMessage = `→ ${safeMessage}`.slice(0, 300);
    }
    const parsedRepeat = Number(event?.repeatCount);
    const incomingRepeat = Number.isFinite(parsedRepeat) && parsedRepeat >= 1
      ? Math.min(1000, Math.floor(parsedRepeat))
      : 1;
    let occurredAtDate = event?.occurredAt ? new Date(event.occurredAt) : new Date();
    if (Number.isNaN(occurredAtDate.getTime())) occurredAtDate = new Date();
    let incomingFirstAt = null;
    if (event?.firstOccurredAt) {
      const parsedFirst = new Date(event.firstOccurredAt);
      if (!Number.isNaN(parsedFirst.getTime())) incomingFirstAt = parsedFirst;
    }
    const safeEvent = {
      type: safeType,
      message: safeMessage,
      ...(rawSource ? { source: rawSource } : {}),
      ...(incomingRepeat > 1
        ? {
            firstOccurredAt: incomingFirstAt || occurredAtDate,
            repeatCount: incomingRepeat
          }
        : (incomingFirstAt ? { firstOccurredAt: incomingFirstAt } : {})),
      occurredAt: occurredAtDate
    };

    if (isChat) {
      // Chat messages stay in botChatLogsCache & best-effort persist to Supabase bot_chat_logs
      const chatLogs = this.botChatLogsCache.get(id) || [];
      chatLogs.push(safeEvent);
      if (chatLogs.length > MAX_LOGS_PER_BOT) chatLogs.shift();
      this.botChatLogsCache.set(id, chatLogs);
      this.botChatLogRev.set(id, (this.botChatLogRev.get(id) || 0) + 1);
      const chatText = String(safeEvent.message || '').trim();
      const isSeparatorOnly = !chatText || /^[=\-*_~#\s]{4,}$/.test(chatText);
      let isRecentDuplicate = false;
      if (!isSeparatorOnly) {
        if (!this._recentChatDbDedupe) this._recentChatDbDedupe = new Map();
        const dedupeKey = `${id}:${chatText}`;
        const nowMs = Date.now();
        const prevAt = this._recentChatDbDedupe.get(dedupeKey) || 0;
        if (nowMs - prevAt < 30000) {
          isRecentDuplicate = true;
        } else {
          this._recentChatDbDedupe.set(dedupeKey, nowMs);
          if (this._recentChatDbDedupe.size > 1000) {
            for (const [k, ts] of this._recentChatDbDedupe) {
              if (nowMs - ts >= 30000) this._recentChatDbDedupe.delete(k);
            }
          }
        }
      }
      if (!isSeparatorOnly && !isRecentDuplicate) {
        const stableBotKey = existing.botNumber ? String(existing.botNumber) : id;
        if (typeof this.store?.enqueueChatLog === 'function') {
          void this.store.enqueueChatLog(stableBotKey, safeEvent).catch(() => {});
        } else if (typeof this.store?.addChatLog === 'function') {
          void this.store.addChatLog(stableBotKey, safeEvent).catch(() => {});
        }
      }
    } else {
      // Coalesce consecutive identical noisy events within 45s (additive with Worker source-side repeatCount)
      const logs = this.botLogsCache.get(id) || [];
      const prev = logs.length > 0 ? logs[logs.length - 1] : null;
      const prevTimeMs = prev?.occurredAt ? new Date(prev.occurredAt).getTime() : NaN;
      const curTimeMs = safeEvent.occurredAt.getTime();
      const firstRefMs = incomingFirstAt ? incomingFirstAt.getTime() : curTimeMs;
      const withinCoalesceWindow = Number.isFinite(prevTimeMs) && (
        Math.abs(curTimeMs - prevTimeMs) <= 45000 ||
        Math.abs(firstRefMs - prevTimeMs) <= 45000
      );
      const canCoalesceRepeat = Boolean(
        COALESCE_REPEATABLE_EVENT_TYPES.has(safeEvent.type) &&
        prev &&
        prev.type === safeEvent.type &&
        prev.message === safeEvent.message &&
        withinCoalesceWindow
      );
      if (canCoalesceRepeat) {
        const prevCount = Math.max(1, Math.min(1000, Math.floor(Number(prev.repeatCount) || 1)));
        const nextCount = Math.min(1000, prevCount + incomingRepeat);
        if (!prev.firstOccurredAt) prev.firstOccurredAt = prev.occurredAt;
        prev.occurredAt = safeEvent.occurredAt;
        prev.repeatCount = nextCount;
        safeEvent.firstOccurredAt = prev.firstOccurredAt;
        safeEvent.repeatCount = nextCount;
        this.botLogsCache.set(id, logs);
        this.botLogRev.set(id, (this.botLogRev.get(id) || 0) + 1);
        if (Math.floor(prevCount / 10) !== Math.floor(nextCount / 10)) {
          await this.store.addEvent(id, { ...prev });
        }
      } else {
        logs.push(safeEvent);
        if (logs.length > MAX_LOGS_PER_BOT) logs.shift();
        this.botLogsCache.set(id, logs);
        this.botLogRev.set(id, (this.botLogRev.get(id) || 0) + 1);
        await this.store.addEvent(id, safeEvent);
      }
    }
    this.bumpRevision(id);
    this._emitPulse(id, isChat ? 'chat_event' : 'event');

    const ERROR_EVENT_TYPES = [
      'crash', 'process_error', 'system_error', 'error'
    ];
    const shouldAlertAdmin = ERROR_EVENT_TYPES.includes(safeEvent.type)
      && !(safeEvent.type === 'error' && isRoutineMinecraftWorkerError(rawMsg, existing.status?.lastKickReason));
    if (this.adminNotifier && shouldAlertAdmin) {
      void this.adminNotifier.sendAlert({
        source: 'BotWorker',
        event: `worker_${safeEvent.type}`,
        message: `Bot \`${existing.name || existing.alias || id}\` (#${existing.botNumber || id}) - [${safeEvent.type}]: ${safeEvent.message}`,
        details: {
          workerId: id,
          botNumber: existing.botNumber,
          botName: existing.name || existing.alias,
          eventType: safeEvent.type,
          host: existing.status?.serverHost || existing.status?.server || 'kingmc.vn',
          state: existing.status?.state,
          errorReason: rawMsg,
          eventDetails: event?.details || {}
        },
        level: 'error'
      });
    }

    return safeEvent;
  }

  publicView(record) {
    if (!record || typeof record !== 'object') return null;
    const { secretCiphertext, _id, ...safe } = record;
    const settings = record.settings || {};
    safe.alias = String(settings.alias || record.alias || record.name || '');
    safe.tags = Array.isArray(settings.tags)
      ? [...new Set(settings.tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))]
      : (Array.isArray(record.tags) ? record.tags : []);
    safe.rentable = settings.rentable === undefined
      ? record.rentable !== false
      : settings.rentable !== false;
    const proxyEnabled = settings.proxyManaged
      ? Boolean(settings.proxyCiphertext)
      : Boolean(settings.proxyCiphertext || record.status?.proxyEnabled);
    safe.proxyEnabled = proxyEnabled;
    safe.settings = {
      afkMode: 'still',
      proxyEnabled,
      credentialsConfigured: Boolean(settings.mcCredentialsCiphertext),
      ecoMode: settings.ecoMode !== false,
      autoTotem: settings.autoTotem !== false,
      antiHungry: settings.antiHungry !== false,
      autoReconnect: settings.autoReconnect !== false,
      antiAfkKick: settings.antiAfkKick !== false,
      userNotifyEnabled: settings.userNotifyEnabled !== false,
      notifyOnAfkKick: settings.notifyOnAfkKick !== false,
      notifyOnAfkRecover: settings.notifyOnAfkRecover !== false,
      notifyOnReconnectExhausted: settings.notifyOnReconnectExhausted !== false,
      spawnCommands: settings.spawnCommands || '',
      autoChatSchedules: Array.isArray(settings.autoChatSchedules) ? settings.autoChatSchedules : [],
      botSchedules: Array.isArray(settings.botSchedules) ? settings.botSchedules : []
    };
    safe.reachable = this.isWorkerReachable(record);
    safe.serverHost = record.status?.serverHost || record.status?.server || settings.serverHost || record.serverHost || 'kingmc.vn';
    safe.server = safe.serverHost;
    safe.ipAddress = this.resolveServerConnectionIp(record);
    safe.clientIp = safe.ipAddress;
    safe.hostIp = safe.ipAddress;
    return safe;
  }

  async bootstrap(workerId) {
    const worker = await this.find(workerId, { bypassCache: true });
    if (!worker || !worker.enabled) return null;
    const state = worker.status?.state || 'unknown';
    const settings = worker.settings || {};
    return {
      state,
      restriction: null,
      restricted: false,
      manuallyStopped: Boolean(worker.status?.manuallyStopped),
      settingsRevision: this.getSettingsRevision(worker.workerId),
      settings: {
        afkMode: 'still',
        ecoMode: settings.ecoMode !== false,
        autoTotem: settings.autoTotem !== false,
        antiHungry: settings.antiHungry !== false,
        autoReconnect: settings.autoReconnect !== false,
        antiAfkKick: settings.antiAfkKick !== false,
        spawnCommands: String(settings.spawnCommands || ''),
        autoChatSchedules: Array.isArray(settings.autoChatSchedules) ? settings.autoChatSchedules : [],
        botSchedules: Array.isArray(settings.botSchedules) ? settings.botSchedules : [],
        ...(settings.proxyManaged !== false
          ? { proxyUrl: settings.proxyCiphertext ? safeDecryptText(settings.proxyCiphertext, this.encryptionKey) : '' }
          : {})
      },
      credentials: safeDecryptJson(settings.mcCredentialsCiphertext, this.encryptionKey)
    };
  }

  async privateSettings(workerId) {
    const worker = await this.find(workerId);
    if (!worker) return null;
    const settings = worker.settings || {};
    const creds = safeDecryptJson(settings.mcCredentialsCiphertext, this.encryptionKey);
    return {
      afkMode: 'still',
      afkManaged: settings.afkManaged === true,
      proxyUrl: settings.proxyCiphertext ? safeDecryptText(settings.proxyCiphertext, this.encryptionKey) : '',
      proxyManaged: settings.proxyManaged === true,
      credentialsConfigured: Boolean(settings.mcCredentialsCiphertext),
      username: creds?.username || '',
      password: creds?.password || ''
    };
  }

  async updateCredentials(workerId, { username, password }) {
    const worker = await this.find(workerId);
    if (!worker || !worker.enabled) throw new Error('Worker is not registered or is disabled.');
    const name = String(username || '').trim();
    const hasSuppliedPassword = password !== undefined && password !== null && String(password) !== '';
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new Error('Minecraft username must contain 1–64 printable characters.');
    }
    const current = worker.settings || {};
    let passwordValue = hasSuppliedPassword ? String(password) : '';
    if (!hasSuppliedPassword && current.mcCredentialsCiphertext) {
      passwordValue = safeDecryptJson(current.mcCredentialsCiphertext, this.encryptionKey)?.password || '';
    }
    const idLower = String(worker.workerId || '').trim().toLowerCase();
    const nextSettingsRev = Math.max(this.getSettingsRevision(idLower), Number(current._settingsRevision) || 1) + 1;
    const mcCredentialsCiphertext = encryptSecret(JSON.stringify({ username: name, password: passwordValue }), this.encryptionKey);
    await this.store.patchSettings(worker.workerId, { mcCredentialsCiphertext, _settingsRevision: nextSettingsRev });
    this.workerSettingsRev.set(idLower, nextSettingsRev);
    this.bumpRevision(worker.workerId);
    this._emitPulse(worker.workerId, 'credentials');
    return { username: name, credentialsConfigured: true };
  }

  async updateSettings(workerId, rawPatch = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.statusLock.run(id, async () => {
      const worker = await this.find(id, { bypassCache: true });
      if (!worker) throw new Error('Worker is not registered.');
      const nested = (rawPatch && typeof rawPatch.settings === 'object' && !Array.isArray(rawPatch.settings))
        ? rawPatch.settings
        : {};
      const patch = { ...nested, ...(rawPatch || {}) };
      const next = {};
      const recordPatch = {};
      if (Object.hasOwn(patch, 'alias')) {
        const alias = String(patch.alias || '').trim().slice(0, 64);
        next.alias = alias;
      }
      if (Object.hasOwn(patch, 'tags')) {
        const tags = Array.isArray(patch.tags)
          ? [...new Set(patch.tags.map((tag) => String(tag || '').trim().toLowerCase().replace(/^#/, '').slice(0, 32)).filter(Boolean))].slice(0, 20)
          : [];
        next.tags = tags;
      }
      if (Object.hasOwn(patch, 'rentable')) next.rentable = patch.rentable !== false;
      const hasProvider = Object.hasOwn(patch, 'provider') && patch.provider !== undefined && patch.provider !== null;
      const hasServiceUrl = Object.hasOwn(patch, 'serviceUrl');
      if (hasProvider) {
        const nextProvider = String(patch.provider).trim().toLowerCase();
        if (!['render', 'wispbyte'].includes(nextProvider)) {
          throw Object.assign(new Error('Provider must be render or wispbyte.'), { status: 400 });
        }
        recordPatch.provider = nextProvider;
      }
      if (hasServiceUrl) {
        let serviceUrl;
        try {
          serviceUrl = await validateWorkerServiceUrl(patch.serviceUrl || '');
        } catch (urlErr) {
          if (urlErr && !urlErr.status) urlErr.status = 400;
          throw urlErr;
        }
        const targetProvider = recordPatch.provider || worker.provider;
        if (!serviceUrl && targetProvider === 'render' && !worker.renderServiceId) {
          if (hasProvider && recordPatch.provider === 'render') {
            throw Object.assign(new Error('Render workers need a service URL or Render service ID.'), { status: 400 });
          }
          recordPatch.provider = 'wispbyte';
        } else if (serviceUrl && !hasProvider && worker.provider === 'wispbyte') {
          recordPatch.provider = 'render';
        }
        recordPatch.serviceUrl = serviceUrl;
      }
      if (hasProvider || hasServiceUrl) {
        const effectiveProvider = recordPatch.provider || worker.provider;
        const rawCandidateUrl = Object.hasOwn(recordPatch, 'serviceUrl')
          ? recordPatch.serviceUrl
          : String(worker.serviceUrl || '').trim();
        const effectiveServiceUrl = isWispbyteControlPanelUrl(rawCandidateUrl) ? '' : rawCandidateUrl;
        if (effectiveProvider === 'render' && !effectiveServiceUrl && !worker.renderServiceId) {
          throw Object.assign(new Error('Render workers need a service URL or Render service ID.'), { status: 400 });
        }
        if (effectiveProvider === 'wispbyte') {
          if ((hasProvider && recordPatch.provider === 'wispbyte') || !effectiveServiceUrl) {
            recordPatch.serviceUrl = '';
          }
        }
        if (effectiveProvider === 'render' && (
          worker.status?.transport === 'wispbyte-poll' ||
          worker.status?.source === 'wispbyte-poll' ||
          (recordPatch.provider === 'render' && worker.provider !== 'render')
        )) {
          recordPatch.status = {
            ...(worker.status || {}),
            transport: 'render-http',
            source: 'admin-config',
            lastStateAt: null
          };
        } else if (effectiveProvider === 'wispbyte' && (
          worker.status?.transport === 'render-http' ||
          worker.status?.source === 'worker-heartbeat' ||
          (recordPatch.provider === 'wispbyte' && worker.provider !== 'wispbyte')
        )) {
          recordPatch.status = {
            ...(worker.status || {}),
            transport: 'wispbyte-poll',
            source: 'admin-config',
            lastStateAt: null
          };
        }
      }
    if (Object.hasOwn(patch, 'afkMode')) {
      next.afkMode = 'still';
      next.afkManaged = true;
    }
    if (Object.hasOwn(patch, 'afkManaged')) next.afkManaged = Boolean(patch.afkManaged);

    // Core bot gameplay/automation & notification settings (F-08)
    for (const boolKey of ['ecoMode', 'autoTotem', 'antiHungry', 'autoReconnect', 'antiAfkKick', 'userNotifyEnabled', 'notifyOnAfkKick', 'notifyOnAfkRecover', 'notifyOnReconnectExhausted']) {
      if (Object.hasOwn(patch, boolKey) && patch[boolKey] !== undefined) {
        next[boolKey] = Boolean(patch[boolKey]);
      }
    }
    if (Object.hasOwn(patch, 'spawnCommands') && patch.spawnCommands !== undefined) {
      next.spawnCommands = String(patch.spawnCommands || '').slice(0, 1000);
    }
    if (Object.hasOwn(patch, 'autoChatSchedules')) {
      if (!Array.isArray(patch.autoChatSchedules)) {
        throw new Error('autoChatSchedules must be an array.');
      }
      next.autoChatSchedules = patch.autoChatSchedules.slice(0, 20).map((item) => {
        const s = item && typeof item === 'object' ? item : {};
        const rawMessages = Array.isArray(s.messages)
          ? s.messages.map((m) => String(m || '').trim().slice(0, 256)).filter(Boolean)
          : (s.message || s.text ? [String(s.message || s.text).trim().slice(0, 256)].filter(Boolean) : []);
        const rawTimes = Array.isArray(s.times)
          ? s.times.map((t) => String(t || '').trim().slice(0, 16)).filter(Boolean)
          : (s.time ? [String(s.time).trim().slice(0, 16)].filter(Boolean) : []);
        return {
          id: String(s.id || crypto.randomUUID().slice(0, 8)).slice(0, 48),
          enabled: s.enabled !== false,
          mode: s.mode === 'fixed' ? 'fixed' : 'interval',
          messages: rawMessages.slice(0, 20),
          message: rawMessages[0] || '',
          times: rawTimes.slice(0, 24),
          time: rawTimes[0] || '',
          intervalSeconds: Math.max(10, Math.min(604800, Number(s.intervalSeconds ?? s.intervalSec ?? s.interval ?? 3600) || 3600)),
          messageDelaySeconds: Math.max(0, Math.min(3600, Number(s.messageDelaySeconds ?? 2) || 0))
        };
      }).filter((item) => item.messages.length > 0);
    }
    if (Object.hasOwn(patch, 'botSchedules')) {
      if (!Array.isArray(patch.botSchedules)) {
        throw new Error('botSchedules must be an array.');
      }
      next.botSchedules = patch.botSchedules.slice(0, 20).map((item) => {
        const s = item && typeof item === 'object' ? item : {};
        if (Array.isArray(s.items)) {
          const mode = s.mode === 'cycle' ? 'cycle' : 'fixed';
          return {
            id: String(s.id || crypto.randomUUID().slice(0, 8)).slice(0, 48),
            enabled: s.enabled !== false,
            mode,
            items: s.items.slice(0, 30).map((sub, idx) => {
              const it = sub && typeof sub === 'object' ? sub : {};
              const act = ['start', 'stop', 'command'].includes(String(it.action || '').toLowerCase())
                ? String(it.action).toLowerCase()
                : 'stop';
              const out = {
                id: String(it.id || `${idx + 1}`).slice(0, 48),
                action: act
              };
              if (mode === 'fixed') {
                out.time = String(it.time || '04:30').trim().slice(0, 16);
              } else {
                out.afterMinutes = Math.max(1, Math.min(43200, Number(it.afterMinutes) || 120));
              }
              if (act === 'command') {
                out.command = String(it.command || '').trim().slice(0, 256);
              }
              return out;
            })
          };
        }
        const act = String(s.action || 'start').trim().toLowerCase();
        return {
          id: String(s.id || crypto.randomUUID().slice(0, 8)).slice(0, 48),
          enabled: s.enabled !== false,
          action: ['start', 'stop', 'restart', 'reconnect', 'chat', 'command'].includes(act) ? act : 'start',
          time: String(s.time || '00:00').trim().slice(0, 16),
          days: Array.isArray(s.days) ? s.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [0, 1, 2, 3, 4, 5, 6],
          command: s.command ? String(s.command).trim().slice(0, 256) : '',
          message: s.message ? String(s.message).trim().slice(0, 256) : ''
        };
      });
    }

    if (Object.hasOwn(patch, 'proxyUrl') || Object.hasOwn(patch, 'proxy')) {
      const rawVal = Object.hasOwn(patch, 'proxyUrl') ? patch.proxyUrl : patch.proxy;
      const raw = (rawVal === null || rawVal === undefined) ? '' : String(rawVal).trim();
      if (raw) {
        let url;
        try {
          url = new URL(raw);
        } catch {
          throw new Error('Proxy must be a valid SOCKS5 URL.');
        }
        const port = Number(url.port);
        let username = '';
        let password = '';
        try {
          username = decodeURIComponent(url.username || '');
          password = decodeURIComponent(url.password || '');
        } catch {
          throw new Error('Proxy credentials are invalid.');
        }
        if (url.protocol !== 'socks5:' || !url.hostname || !Number.isInteger(port) || port < 1 || port > 65535
          || (url.pathname && url.pathname !== '/') || url.search || url.hash
          || username.length > 255 || password.length > 255 || /[\u0000-\u001f\u007f]/.test(username + password)) {
          throw new Error('Proxy must use socks5://host:port with optional username and password.');
        }
        if (isLocalOrPrivateHost(url.hostname)) throw new Error('Proxy cannot target a local or private network address.');
        await validateProxyUrl(raw);
        next.proxyCiphertext = encryptSecret(raw, this.encryptionKey);
      } else {
        next.proxyCiphertext = null;
      }
      next.proxyManaged = true;
    }
    if (Object.hasOwn(patch, 'proxyManaged')) next.proxyManaged = Boolean(patch.proxyManaged);
    if (Object.hasOwn(patch, 'serverHost') && patch.serverHost) {
      next.serverHost = String(patch.serverHost).trim().slice(0, 128);
    }
    if (Object.hasOwn(patch, 'serverPort') && patch.serverPort) {
      const serverPort = Number(patch.serverPort);
      if (Number.isInteger(serverPort) && serverPort > 0 && serverPort <= 65535) {
        next.serverPort = serverPort;
      }
    }
    if (Object.hasOwn(patch, 'version') && patch.version) {
      next.version = String(patch.version).trim().slice(0, 32);
    }
    if (Object.hasOwn(patch, 'username') && patch.username) {
      next.username = String(patch.username).trim().slice(0, 64);
    }
    const workerFacingKeys = [
      'ecoMode', 'autoTotem', 'antiHungry', 'autoReconnect', 'antiAfkKick',
      'spawnCommands', 'autoChatSchedules', 'botSchedules',
      'proxyCiphertext', 'proxyManaged', 'afkMode', 'afkManaged',
      'serverHost', 'serverPort', 'version', 'username'
    ];
    const bumpsWorkerSettings = workerFacingKeys.some((k) => Object.hasOwn(next, k));
    if (bumpsWorkerSettings) {
      next._settingsRevision = Math.max(this.getSettingsRevision(id), Number(worker.settings?._settingsRevision) || 1) + 1;
    }
    if (Object.keys(recordPatch).length > 0) {
      await this.store.update(worker.workerId, recordPatch);
      if (recordPatch.status || Object.hasOwn(recordPatch, 'provider')) {
        this.summaryCache.delete(id);
        if (recordPatch.status || (recordPatch.provider && recordPatch.provider !== worker.provider)) {
          this.lastDbStatusFingerprint.delete(id);
          this.lastDbStatusPersistAt.delete(id);
        }
      }
    }
    const updated = Object.keys(next).length > 0
      ? (typeof this.store.patchSettings === 'function'
          ? await this.store.patchSettings(worker.workerId, next)
          : await this.store.update(worker.workerId, { settings: { ...(worker.settings || {}), ...next } }))
      : worker.settings;
    if (Object.keys(next).length > 0 || Object.keys(recordPatch).length > 0) {
      this.bumpRevision(worker.workerId);
      if (bumpsWorkerSettings) {
        this.workerSettingsRev.set(id, next._settingsRevision);
      }
      this._emitPulse(worker.workerId, 'settings');
    }
    return {
      afkMode: 'still',
      proxyEnabled: Object.hasOwn(next, 'proxyCiphertext')
        ? Boolean(next.proxyCiphertext)
        : Boolean(updated?.proxyCiphertext ?? updated?.settings?.proxyCiphertext ?? worker.settings?.proxyCiphertext),
      alias: next.alias ?? worker.alias ?? worker.name,
      tags: next.tags ?? worker.tags ?? [],
      rentable: next.rentable ?? worker.rentable !== false,
      provider: recordPatch.provider ?? worker.provider,
      serviceUrl: recordPatch.serviceUrl ?? worker.serviceUrl,
      ecoMode: (next.ecoMode ?? worker.settings?.ecoMode) !== false,
      autoTotem: (next.autoTotem ?? worker.settings?.autoTotem) !== false,
      antiHungry: (next.antiHungry ?? worker.settings?.antiHungry) !== false,
      autoReconnect: (next.autoReconnect ?? worker.settings?.autoReconnect) !== false,
      antiAfkKick: (next.antiAfkKick ?? worker.settings?.antiAfkKick) !== false,
      userNotifyEnabled: (next.userNotifyEnabled ?? worker.settings?.userNotifyEnabled) !== false,
      notifyOnAfkKick: (next.notifyOnAfkKick ?? worker.settings?.notifyOnAfkKick) !== false,
      notifyOnAfkRecover: (next.notifyOnAfkRecover ?? worker.settings?.notifyOnAfkRecover) !== false,
      notifyOnReconnectExhausted: (next.notifyOnReconnectExhausted ?? worker.settings?.notifyOnReconnectExhausted) !== false,
      spawnCommands: next.spawnCommands ?? worker.settings?.spawnCommands ?? '',
      autoChatSchedules: next.autoChatSchedules ?? worker.settings?.autoChatSchedules ?? [],
      botSchedules: next.botSchedules ?? worker.settings?.botSchedules ?? []
    };
    });
  }

  async setEnabled(workerId, enabled) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.statusLock.run(id, async () => {
      const isEnabled = Boolean(enabled);
      const updated = await this.store.update(id, { enabled: isEnabled });
      if (!isEnabled) {
        this.secretCache.delete(id);
        this.summaryCache.delete(id);
      }
      this.bumpRevision(id);
      this._emitPulse(id, isEnabled ? 'enabled' : 'disabled');
      return updated;
    });
  }

  // Ergonomic helper delegates
  async get(workerId) {
    return this.find(workerId);
  }

  summary(workerId) {
    const id = String(workerId || '').trim().toLowerCase();
    return this.summaryCache.get(id) || null;
  }

  getSystemLogs(workerId, limit) {
    const id = String(workerId || '').trim().toLowerCase();
    const logs = this.botLogsCache.get(id);
    const filtered = Array.isArray(logs) ? logs.filter((l) => l && l.type !== 'chat' && l.type !== 'message') : [];
    if (Number.isInteger(limit) && limit > 0) {
      return filtered.slice(-limit);
    }
    return filtered;
  }

  async refreshLogsFromStore(workerId, { kind = 'all', maxAgeMs = 3000 } = {}) {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id || !this.store) return;
    const now = Date.now();
    const cacheKey = `${kind}:${id}`;
    const prevAt = this._lastLogRefreshAt.get(cacheKey) || 0;
    if (prevAt && (now - prevAt) < maxAgeMs) return;
    this._lastLogRefreshAt.set(cacheKey, now);

    const existing = await this.find(id).catch(() => null);
    if (!existing) return;

    if (kind === 'all' || kind === 'event') {
      if (typeof this.store.get === 'function') {
        try {
          const remote = await this.store.get(id, { includeEvents: true, bypassCache: true });
          if (remote && Array.isArray(remote.events)) {
            if (remote.events.length > 0 || remote.lastEvent === null) {
              const prevLogs = this.botLogsCache.get(id);
              const filtered = remote.events.filter((l) => l && l.type !== 'chat' && l.type !== 'message').slice(-MAX_LOGS_PER_BOT);
              const changed = prevLogs === undefined
                ? filtered.length > 0
                : logsListSignature(prevLogs) !== logsListSignature(filtered);
              this.botLogsCache.set(id, filtered);
              if (changed) {
                this.botLogRev.set(id, (this.botLogRev.get(id) || 0) + 1);
              }
            }
          }
        } catch (_) {}
      }
    }

    if (kind === 'all' || kind === 'chat') {
      if (typeof this.store.listChatLogs === 'function') {
        try {
          const stableKey = existing.botNumber ? String(existing.botNumber) : id;
          const remoteChats = await this.store.listChatLogs(stableKey, { limit: MAX_LOGS_PER_BOT });
          if (Array.isArray(remoteChats)) {
            const prevChats = this.botChatLogsCache.get(id);
            const nextChats = remoteChats.slice(-MAX_LOGS_PER_BOT);
            const changed = prevChats === undefined
              ? nextChats.length > 0
              : logsListSignature(prevChats) !== logsListSignature(nextChats);
            this.botChatLogsCache.set(id, nextChats);
            if (changed) {
              this.botChatLogRev.set(id, (this.botChatLogRev.get(id) || 0) + 1);
            }
          }
        } catch (_) {}
      }
    }
  }

  async clearLogs(workerId, kind = 'event') {
    const id = String(workerId || '').trim().toLowerCase();
    if (!id) return false;
    const existing = await this.find(id).catch(() => null);
    if (kind === 'chat') {
      this.botChatLogsCache.set(id, []);
      this.botChatLogRev.set(id, (this.botChatLogRev.get(id) || 0) + 1);
    } else {
      this.botLogsCache.set(id, []);
      this.botLogRev.set(id, (this.botLogRev.get(id) || 0) + 1);
    }
    this._lastLogRefreshAt.delete(`${kind}:${id}`);
    this._lastLogRefreshAt.delete(`all:${id}`);
    this.bumpRevision(id);
    this._emitPulse(id, 'logs_cleared');
    if (typeof this.store?.clearLogs === 'function') {
      await this.store.clearLogs(id, { botNumber: existing?.botNumber || null, kind }).catch(() => {});
    }
    return true;
  }

  getChatLogs(workerId, limit) {
    const id = String(workerId || '').trim().toLowerCase();
    const logs = this.botChatLogsCache.get(id);
    const result = Array.isArray(logs) ? logs.slice() : [];
    if (Number.isInteger(limit) && limit > 0) {
      return result.slice(-limit);
    }
    return result;
  }

  getLogs(workerId, limitOrOpts) {
    const id = String(workerId || '').trim().toLowerCase();
    const opts = typeof limitOrOpts === 'object' && limitOrOpts !== null ? limitOrOpts : {};
    const limit = typeof limitOrOpts === 'number' ? limitOrOpts : opts.limit;

    if (opts.systemOnly === true) {
      return this.getSystemLogs(id, limit);
    }
    if (opts.chatOnly === true) {
      return this.getChatLogs(id, limit);
    }

    const sysLogs = this.botLogsCache.get(id) || [];
    const chatLogs = this.botChatLogsCache.get(id) || [];
    const combined = [...sysLogs, ...chatLogs].sort((a, b) => {
      const ta = a?.occurredAt ? new Date(a.occurredAt).getTime() : 0;
      const tb = b?.occurredAt ? new Date(b.occurredAt).getTime() : 0;
      return ta - tb;
    });
    if (Number.isInteger(limit) && limit > 0) {
      return combined.slice(-limit);
    }
    return combined;
  }

  async updateAlias(workerId, alias) {
    return this.updateSettings(workerId, { alias });
  }

  async updateTags(workerId, tags) {
    return this.updateSettings(workerId, { tags });
  }

  async updateProxy(workerId, proxy) {
    const res = await this.updateSettings(workerId, { proxyUrl: proxy });
    try {
      this._wakeProxyPoller?.(workerId);
    } catch (_) {}
    return res;
  }

  async saveConfig(workerId, config = {}) {
    const existing = await this.find(workerId);
    if (!existing) {
      const added = await this.add({
        workerId,
        name: config.name || config.alias,
        provider: config.provider || 'wispbyte',
        serviceUrl: config.serviceUrl || config.url || '',
        serviceId: config.renderServiceId || config.serviceId || ''
      });
      if (config.settings || config.tags || config.alias || config.rentable !== undefined) {
        await this.updateSettings(added.worker.workerId, config);
      }
      return added.worker;
    }
    return this.updateSettings(workerId, config);
  }

  getAdminPassword() {
    return this.adminPassword || null;
  }

  setAdminPassword(password) {
    this.adminPassword = password;
  }

  async load() {
    if (typeof this.store?.invalidateCache === 'function') {
      this.store.invalidateCache();
    }
    const workers = await this.list();
    let healed = false;
    if (Array.isArray(workers) && typeof this.store?.update === 'function') {
      for (const w of workers) {
        if (!w || !w.workerId) continue;
        const hasPanelUrl = isWispbyteControlPanelUrl(w.serviceUrl);
        const pollTelemetryOnRender = w.provider === 'render'
          && (!String(w.serviceUrl || '').trim() || hasPanelUrl)
          && (w.status?.transport === 'wispbyte-poll' || w.status?.source === 'wispbyte-poll');
        if (hasPanelUrl || pollTelemetryOnRender) {
          try {
            await this.store.update(w.workerId, {
              provider: 'wispbyte',
              ...(hasPanelUrl ? { serviceUrl: '' } : {})
            }, { returning: false });
            this.bumpRevision(w.workerId);
            healed = true;
          } catch (_) {}
        }
      }
    }
    return healed ? this.list() : workers;
  }

  async save() {
    return true;
  }
}

WorkerRegistry.WorkerRegistry = WorkerRegistry;
WorkerRegistry.ACTIONS = ACTIONS;
WorkerRegistry.validateWorkerStatus = validateWorkerStatus;
WorkerRegistry.createEmptyInventorySnapshot = createEmptyInventorySnapshot;
WorkerRegistry.isDisconnectedBotStatus = isDisconnectedBotStatus;
WorkerRegistry.VALID_WORKER_STATES = VALID_WORKER_STATES;
WorkerRegistry.REACHABLE_WINDOW_MS = REACHABLE_WINDOW_MS;
WorkerRegistry.isRoutineMinecraftWorkerError = isRoutineMinecraftWorkerError;

module.exports = WorkerRegistry;
module.exports.WorkerRegistry = WorkerRegistry;
module.exports.ACTIONS = ACTIONS;
module.exports.validateWorkerStatus = validateWorkerStatus;
module.exports.createEmptyInventorySnapshot = createEmptyInventorySnapshot;
module.exports.isDisconnectedBotStatus = isDisconnectedBotStatus;
module.exports.VALID_WORKER_STATES = VALID_WORKER_STATES;
module.exports.REACHABLE_WINDOW_MS = REACHABLE_WINDOW_MS;
module.exports.isRoutineMinecraftWorkerError = isRoutineMinecraftWorkerError;
