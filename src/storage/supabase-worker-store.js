'use strict';

const crypto = require('node:crypto');
const AsyncKeyLock = require('../services/async-key-lock');
const { encryptUserPassword, isStoredCredentialCiphertext } = require('../utils/secrets');

const TABLE = 'manager_workers';
const REGISTRY_TABLE = 'bot_registry';
const SETTINGS_TABLE = 'bot_settings';

function isRpcUnavailableError(error) {
  if (!error) return false;
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '').toUpperCase();
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('could not find the function') ||
    msg.includes('function does not exist') ||
    msg.includes('does not exist') ||
    msg.includes('not found') ||
    msg.includes('not implemented') ||
    msg.includes('schema cache')
  );
}

const WORKER_LIST_COLUMNS = [
  'worker_id', 'bot_number', 'name', 'provider', 'service_url', 'render_service_id',
  'secret_ciphertext', 'enabled', 'settings', 'status', 'last_event',
  'last_heartbeat', 'created_at', 'updated_at'
].join(',');

const FIELDS = {
  workerId: 'worker_id', botNumber: 'bot_number', name: 'name', provider: 'provider',
  serviceUrl: 'service_url', renderServiceId: 'render_service_id', secretCiphertext: 'secret_ciphertext',
  enabled: 'enabled', settings: 'settings', status: 'status', events: 'events',
  lastEvent: 'last_event', lastHeartbeat: 'last_heartbeat', createdAt: 'created_at', updatedAt: 'updated_at'
};

function fromRow(row) {
  if (!row) return null;
  const out = {};
  for (const [key, column] of Object.entries(FIELDS)) out[key] = row[column];
  if (out.botNumber !== null && out.botNumber !== undefined) out.botNumber = Number(out.botNumber);
  return out;
}

function toRow(record, { omit = [] } = {}) {
  const out = {};
  for (const [key, column] of Object.entries(FIELDS)) {
    if (!omit.includes(key) && record[key] !== undefined) out[column] = record[key];
  }
  return out;
}

const WORKER_STALE_IF_ERROR_MS = 5 * 60 * 1000;
const MAX_WORKER_CACHE_ENTRIES = 500;

function isTransientWorkerStoreError(err) {
  if (!err) return false;
  const status = Number(err.status || err.statusCode || 0);
  if ([408, 429, 500, 502, 503, 504, 520, 521, 522, 524].includes(status)) return true;
  const msg = String(err.message || err.code || '');
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|timeout|aborted|HTTP 5\d\d|HTTP 429/i.test(msg);
}

class SupabaseWorkerStore {
  constructor(client, { cacheTtlMs = 5000 } = {}) {
    this.client = client;
    this.adapter = client.adapter || null;
    this.sequenceLock = new AsyncKeyLock();
    this._settingsLock = new AsyncKeyLock();
    this.lastAllocatedBotNumber = 0;
    const parsedTtl = Number(cacheTtlMs);
    this.cacheTtlMs = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : 5000;
    this._cacheGen = 0;
    this._listCache = null;
    this._listInFlight = null;
    this._itemCache = new Map();
    this._numberCache = new Map();
    this._itemInFlight = new Map();
    this._numberInFlight = new Map();
  }

  _setBoundedMap(map, key, value, maxEntries = MAX_WORKER_CACHE_ENTRIES) {
    if (!map.has(key) && map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
  }

  invalidateCache(workerId = null) {
    this._cacheGen += 1;
    this._listCache = null;
    this._listInFlight = null;
    if (workerId) {
      const id = String(workerId);
      const prev = this._itemCache.get(id);
      this._itemCache.delete(id);
      this._itemInFlight.delete(id);
      if (prev?.data?.botNumber !== undefined && prev?.data?.botNumber !== null) {
        const num = Number(prev.data.botNumber);
        this._numberCache.delete(num);
        this._numberInFlight.delete(num);
      } else {
        this._numberCache.clear();
        this._numberInFlight.clear();
      }
    } else {
      this._itemCache.clear();
      this._numberCache.clear();
      this._itemInFlight.clear();
      this._numberInFlight.clear();
    }
  }

  _cloneWorker(worker, { omitHeavyFields = false } = {}) {
    if (!worker) return null;
    return {
      ...worker,
      ...(worker.settings && typeof worker.settings === 'object' ? { settings: { ...worker.settings } } : {}),
      ...(worker.status && typeof worker.status === 'object' ? { status: { ...worker.status } } : {}),
      ...(!omitHeavyFields && Array.isArray(worker.events) ? { events: worker.events.slice() } : {})
    };
  }

  _applyPatchToCaches(workerId, patch, updatedAtIso, mapped = null) {
    this._cacheGen += 1;
    const id = String(workerId || '');
    const now = Date.now();
    this._itemInFlight.delete(id);
    const buildUpdated = (entry) => {
      if (!entry) return null;
      if (mapped) return this._cloneWorker(mapped);
      const next = { ...entry, ...patch, updatedAt: updatedAtIso };
      if (patch.settings && typeof patch.settings === 'object') next.settings = patch.settings;
      if (patch.status && typeof patch.status === 'object') next.status = patch.status;
      return next;
    };

    const cachedHit = this._itemCache.get(id);
    const existingItem = cachedHit?.data || mapped;
    const prevNumber = existingItem?.botNumber;
    if (prevNumber !== undefined && prevNumber !== null) {
      this._numberInFlight.delete(Number(prevNumber));
    }
    if (mapped?.botNumber !== undefined && mapped?.botNumber !== null) {
      this._numberInFlight.delete(Number(mapped.botNumber));
    }
    if (mapped) {
      if (prevNumber !== undefined && prevNumber !== null && prevNumber !== mapped.botNumber) {
        this._numberCache.delete(Number(prevNumber));
      }
      this._cacheWorker(mapped);
    } else if (existingItem && this.cacheTtlMs > 0) {
      const nextItem = buildUpdated(existingItem);
      if (prevNumber !== undefined && prevNumber !== null && nextItem.botNumber !== prevNumber) {
        this._numberCache.delete(Number(prevNumber));
      }
      if (nextItem.botNumber !== undefined && nextItem.botNumber !== null) {
        this._numberInFlight.delete(Number(nextItem.botNumber));
      }
      this._cacheWorker(nextItem);
    } else {
      this._itemCache.delete(id);
      this._numberCache.clear();
      this._numberInFlight.clear();
    }

    if (this._listCache && now < this._listCache.expiresAt && Array.isArray(this._listCache.data)) {
      const idx = this._listCache.data.findIndex((w) => String(w?.workerId || '') === id);
      if (idx !== -1) {
        const listEntry = buildUpdated(this._listCache.data[idx]);
        this._listCache.data[idx] = listEntry;
        if (listEntry && !mapped && this.cacheTtlMs > 0) {
          this._cacheWorker(listEntry);
        }
      } else {
        this._listCache = null;
      }
    } else {
      this._listCache = null;
    }
  }

  _cacheWorker(worker) {
    if (!worker || !worker.workerId || this.cacheTtlMs <= 0) return;
    const expiresAt = Date.now() + this.cacheTtlMs;
    const staleUntil = expiresAt + WORKER_STALE_IF_ERROR_MS;
    const entry = { data: worker, expiresAt, staleUntil };
    this._setBoundedMap(this._itemCache, String(worker.workerId), entry);
    if (worker.botNumber !== null && worker.botNumber !== undefined && Number.isFinite(Number(worker.botNumber))) {
      this._setBoundedMap(this._numberCache, Number(worker.botNumber), entry);
    }
  }

  async initialize() {
    try {
      const { error } = await this.client.from(TABLE).select('worker_id').limit(1);
      if (error && error.code !== 'PGRST116') {
        console.warn(`[WORKER_STORE] Table ${TABLE} check notice: ${error.message}`);
      }
    } catch (_) {}
  }

  async close() {
    // Managed fetch connection pooling in Node.js
  }

  async get(workerId, { includeEvents = false, bypassCache = false } = {}) {
    const id = String(workerId || '');
    if (includeEvents || bypassCache) {
      const gen = this._cacheGen;
      const columns = includeEvents ? '*' : WORKER_LIST_COLUMNS;
      const { data, error } = await this.client.from(TABLE).select(columns).eq('worker_id', workerId).maybeSingle();
      if (error && error.code !== 'PGRST116') throw error;
      const mapped = fromRow(data);
      if (!includeEvents && gen === this._cacheGen) {
        if (mapped) {
          this._cacheWorker(mapped);
        } else {
          const prev = this._itemCache.get(id);
          if (prev) {
            this._itemCache.delete(id);
            if (prev.data?.botNumber !== undefined && prev.data?.botNumber !== null) {
              this._numberCache.delete(Number(prev.data.botNumber));
            }
          }
        }
      }
      return this._cloneWorker(mapped);
    }

    if (this.cacheTtlMs > 0) {
      const now = Date.now();
      const hit = this._itemCache.get(id);
      if (hit) {
        if (now < hit.expiresAt) {
          return this._cloneWorker(hit.data);
        }
        if (now >= (hit.staleUntil || hit.expiresAt)) {
          this._itemCache.delete(id);
        }
      }
    }

    const existing = this._itemInFlight.get(id);
    if (existing) {
      const shared = await existing;
      return this._cloneWorker(shared);
    }

    const fetchItem = async () => {
      const gen = this._cacheGen;
      const { data, error } = await this.client.from(TABLE).select(WORKER_LIST_COLUMNS).eq('worker_id', workerId).maybeSingle();
      if (error && error.code !== 'PGRST116') throw error;
      const mapped = fromRow(data);
      if (gen === this._cacheGen) {
        if (mapped) {
          this._cacheWorker(mapped);
        } else {
          const prev = this._itemCache.get(id);
          if (prev) {
            this._itemCache.delete(id);
            if (prev.data?.botNumber !== undefined && prev.data?.botNumber !== null) {
              this._numberCache.delete(Number(prev.data.botNumber));
            }
          }
        }
      }
      return mapped;
    };

    const promise = fetchItem()
      .catch((err) => {
        const stale = this._itemCache.get(id);
        if (isTransientWorkerStoreError(err) && stale && Date.now() < (stale.staleUntil || 0)) {
          return stale.data;
        }
        throw err;
      })
      .finally(() => {
        if (this._itemInFlight.get(id) === promise) {
          this._itemInFlight.delete(id);
        }
      });

    this._setBoundedMap(this._itemInFlight, id, promise);
    const mapped = await promise;
    return this._cloneWorker(mapped);
  }

  async getByNumber(botNumber, { bypassCache = false } = {}) {
    const num = Number(botNumber);
    if (bypassCache || !Number.isFinite(num)) {
      const gen = this._cacheGen;
      const { data, error } = await this.client.from(TABLE).select(WORKER_LIST_COLUMNS).eq('bot_number', num).maybeSingle();
      if (error && error.code !== 'PGRST116') throw error;
      const mapped = fromRow(data);
      if (mapped && gen === this._cacheGen) this._cacheWorker(mapped);
      return this._cloneWorker(mapped);
    }

    if (this.cacheTtlMs > 0) {
      const now = Date.now();
      const hit = this._numberCache.get(num);
      if (hit) {
        if (now < hit.expiresAt) {
          return this._cloneWorker(hit.data);
        }
        if (now >= (hit.staleUntil || hit.expiresAt)) {
          this._numberCache.delete(num);
        }
      }
    }

    const existing = this._numberInFlight.get(num);
    if (existing) {
      const shared = await existing;
      return this._cloneWorker(shared);
    }

    const fetchByNumber = async () => {
      const gen = this._cacheGen;
      const { data, error } = await this.client.from(TABLE).select(WORKER_LIST_COLUMNS).eq('bot_number', num).maybeSingle();
      if (error && error.code !== 'PGRST116') throw error;
      const mapped = fromRow(data);
      if (gen === this._cacheGen) {
        if (mapped) {
          this._cacheWorker(mapped);
        } else {
          const prev = this._numberCache.get(num);
          if (prev) {
            this._numberCache.delete(num);
            if (prev.data?.workerId) {
              this._itemCache.delete(String(prev.data.workerId));
            }
          }
        }
      }
      return mapped;
    };

    const promise = fetchByNumber()
      .catch((err) => {
        const stale = this._numberCache.get(num);
        if (isTransientWorkerStoreError(err) && stale && Date.now() < (stale.staleUntil || 0)) {
          return stale.data;
        }
        throw err;
      })
      .finally(() => {
        if (this._numberInFlight.get(num) === promise) {
          this._numberInFlight.delete(num);
        }
      });

    this._setBoundedMap(this._numberInFlight, num, promise);
    const mapped = await promise;
    return this._cloneWorker(mapped);
  }

  async list({ bypassCache = false, omitHeavyFields = false } = {}) {
    const cloneOpts = omitHeavyFields ? { omitHeavyFields: true } : undefined;
    if (!bypassCache && this.cacheTtlMs > 0 && this._listCache && Date.now() < this._listCache.expiresAt) {
      return this._listCache.data.map((w) => this._cloneWorker(w, cloneOpts));
    }
    if (!bypassCache && this._listInFlight) {
      const shared = await this._listInFlight;
      return shared.map((w) => this._cloneWorker(w, cloneOpts));
    }
    const fetchList = async () => {
      const gen = this._cacheGen;
      const { data, error } = await this.client.from(TABLE).select(WORKER_LIST_COLUMNS).order('bot_number', { ascending: true }).order('created_at', { ascending: true });
      if (error && error.code !== 'PGRST116') throw error;
      const mapped = (data || []).map(fromRow);
      if (this.cacheTtlMs > 0 && gen === this._cacheGen) {
        const expiresAt = Date.now() + this.cacheTtlMs;
        this._listCache = { data: mapped, expiresAt, staleUntil: expiresAt + WORKER_STALE_IF_ERROR_MS };
        this._itemCache.clear();
        this._numberCache.clear();
        for (const w of mapped) this._cacheWorker(w);
      }
      return mapped;
    };
    if (bypassCache) {
      const mapped = await fetchList();
      return mapped.map((w) => this._cloneWorker(w, cloneOpts));
    }
    const promise = fetchList()
      .catch((err) => {
        if (isTransientWorkerStoreError(err) && this._listCache && Date.now() < (this._listCache.staleUntil || 0)) {
          return this._listCache.data;
        }
        throw err;
      })
      .finally(() => {
        if (this._listInFlight === promise) {
          this._listInFlight = null;
        }
      });
    this._listInFlight = promise;
    const mapped = await promise;
    return mapped.map((w) => this._cloneWorker(w, cloneOpts));
  }

  async nextBotNumber() {
    return this.sequenceLock.run('next_bot_number', async () => {
      let rpcError = null;
      try {
        const { data, error } = await this.client.rpc('manager_next_bot_number');
        if (!error && data !== null && data !== undefined) {
          const num = Number(data);
          if (Number.isInteger(num) && num > 0) {
            this.lastAllocatedBotNumber = Math.max(this.lastAllocatedBotNumber, num);
            return num;
          }
        }
        rpcError = error;
      } catch (err) {
        rpcError = err;
      }

      if (rpcError && !isRpcUnavailableError(rpcError)) {
        throw rpcError;
      }

      // Fallback: tính max bot_number + 1
      const workers = await this.list({ bypassCache: true });
      const numbers = workers.map((w) => Number(w.botNumber || 0)).filter((n) => Number.isInteger(n) && n > 0);
      const dbMax = numbers.length > 0 ? Math.max(...numbers) : 0;
      const nextNum = Math.max(dbMax, this.lastAllocatedBotNumber) + 1;
      this.lastAllocatedBotNumber = nextNum;
      return nextNum;
    });
  }

  async create(worker) {
    const row = toRow(worker);
    const { error } = await this.client.from(TABLE).insert(row);
    if (error) throw error;
    this.invalidateCache();
    return worker;
  }

  async update(workerId, patch, { returning = true } = {}) {
    const updatedAtIso = new Date().toISOString();
    const query = this.client.from(TABLE).update({ ...toRow(patch), updated_at: updatedAtIso })
      .eq('worker_id', workerId);
    if (!returning) {
      const { error } = await query;
      if (error) throw error;
      this._applyPatchToCaches(workerId, patch, updatedAtIso, null);
      return null;
    }
    const { data, error } = await query.select(WORKER_LIST_COLUMNS).maybeSingle();
    if (error) throw error;
    const mapped = fromRow(data);
    if (mapped) {
      this._applyPatchToCaches(workerId, patch, updatedAtIso, mapped);
    } else {
      this.invalidateCache(workerId);
    }
    return this._cloneWorker(mapped);
  }

  async patchSettings(workerId, patch) {
    return this._settingsLock.run(String(workerId), async () => {
      let rpcError = null;
      try {
        const { data, error } = await this.client.rpc('manager_patch_worker_settings', {
          p_worker_id: workerId,
          p_patch: patch
        });
        if (!error) {
          this.invalidateCache(workerId);
          return data;
        }
        rpcError = error;
      } catch (err) {
        rpcError = err;
      }

      if (rpcError && !isRpcUnavailableError(rpcError)) {
        throw rpcError;
      }

      // Fallback: đọc trực tiếp và update JSON settings
      const current = await this.get(workerId, { bypassCache: true });
      if (!current) throw new Error(`Worker ${workerId} không tồn tại.`);
      const merged = { ...(current.settings || {}), ...patch };
      await this.update(workerId, { settings: merged });
      return merged;
    });
  }

  async resetData(workerId) {
    let rpcError = null;
    try {
      const { data, error } = await this.client.rpc('manager_reset_worker_data', { p_worker_id: workerId });
      if (!error) {
        if (data === true) {
          this.invalidateCache(workerId);
          return;
        }
        throw new Error(`Worker ${workerId} could not be reset or does not exist.`);
      }
      rpcError = error;
    } catch (err) {
      if (err.message && err.message.includes('could not be reset')) {
        throw err;
      }
      rpcError = err;
    }

    if (rpcError && !isRpcUnavailableError(rpcError)) {
      throw rpcError;
    }

    // Fallback: reset settings về rỗng (verify worker exists to match RPC semantics)
    const updated = await this.update(workerId, {
      settings: {},
      status: { state: 'offline', online: false },
      events: [],
      lastEvent: null
    });
    if (!updated) {
      throw new Error(`Worker ${workerId} could not be reset or does not exist.`);
    }
  }

  async remove(workerId) {
    const { data, error } = await this.client.from(TABLE).delete().eq('worker_id', workerId).select('worker_id');
    if (error) throw error;
    this.invalidateCache();
    return Boolean(data?.length);
  }

  async addEvent(workerId, event) {
    let rpcError = null;
    try {
      const { error } = await this.client.rpc('manager_append_worker_event', { p_worker_id: workerId, p_event: event });
      if (!error) {
        this._applyPatchToCaches(workerId, { lastEvent: event }, new Date().toISOString(), null);
        return;
      }
      rpcError = error;
    } catch (err) {
      rpcError = err;
    }

    if (rpcError && !isRpcUnavailableError(rpcError)) {
      throw rpcError;
    }

    // SYNC-16-02: Fallback đáng tin cậy khi RPC manager_append_worker_event chưa khả dụng:
    // Đọc worker hiện tại, kiểm tra idempotency key/nội dung để tránh duplicate,
    // duy trì mảng events bounded 100 phần tử (tương đồng logic SQL) và cập nhật lastEvent
    const current = await this.get(workerId, { includeEvents: true, bypassCache: true });
    if (!current) throw new Error(`Worker ${workerId} không tồn tại.`);

    const eventId = String(event?.id || event?.eventId || '').trim() ||
      `${event?.type || 'event'}_${new Date(event?.occurredAt || Date.now()).getTime()}_${Math.random().toString(36).slice(2, 8)}`;
    const safeEvent = { ...(event || {}), id: eventId };

    const existingEvents = Array.isArray(current.events) ? current.events : [];
    const isDuplicate = existingEvents.some((e) =>
      (safeEvent.id && e.id === safeEvent.id) ||
      (Boolean(safeEvent.message) && Boolean(safeEvent.occurredAt) &&
       e.type === safeEvent.type && e.message === safeEvent.message && String(e.occurredAt) === String(safeEvent.occurredAt))
    );

    const updatedEvents = isDuplicate ? existingEvents : [...existingEvents, safeEvent].slice(-100);

    await this.update(workerId, {
      lastEvent: safeEvent,
      events: updatedEvents
    });
  }

  // --------------------------------------------------------------------------
  // IN-GAME TELEMETRY & POSITION TRACKING (V12.1 Enterprise)
  // --------------------------------------------------------------------------
  async recordPositionChange(telemetry) {
    if (this.adapter && typeof this.adapter.recordBotPositionChange === 'function') {
      return await this.adapter.recordBotPositionChange(telemetry);
    }
    const { data, error } = await this.client.rpc('record_bot_position_change', {
      p_id: telemetry.id || null,
      p_bot_id: String(telemetry.botId),
      p_changed_at: telemetry.changedAt || new Date().toISOString(),
      p_to_position: telemetry.position || {},
      p_to_dimension: telemetry.dimension || 'unknown',
      p_location_state: telemetry.locationState || 'Unknown',
      p_reason: telemetry.reason || 'MOVE',
      p_event_key: telemetry.eventKey,
      p_min_distance: telemetry.minDistance || 5.0
    });
    if (error) throw error;
    return data;
  }

  // --------------------------------------------------------------------------
  // DIFFERENTIAL REGISTRY PATCHING (V12.1 Enterprise)
  // --------------------------------------------------------------------------
  async patchRegistry(patch = {}, pendingResets = {}, pendingResetDeletes = []) {
    if (this.adapter && typeof this.adapter.patchManagerRegistry === 'function') {
      return await this.adapter.patchManagerRegistry(patch, pendingResets, pendingResetDeletes);
    }
    const { data, error } = await this.client.rpc('patch_manager_registry', {
      p_patch: patch,
      p_pending_reset_patch: pendingResets,
      p_pending_reset_deletes: pendingResetDeletes
    });
    if (error) throw error;
    return data;
  }

  async getRegistry() {
    if (this.adapter && typeof this.adapter.fetchRegistry === 'function') {
      return await this.adapter.fetchRegistry();
    }
    const { data, error } = await this.client.from(REGISTRY_TABLE).select('*').eq('id', 'default').maybeSingle();
    if (error && error.code !== 'PGRST116') throw error;
    return data?.data || null;
  }

  async getBotSettings(botId) {
    if (this.adapter && typeof this.adapter.fetchBotSettings === 'function') {
      return await this.adapter.fetchBotSettings(botId);
    }
    const { data, error } = await this.client.from(SETTINGS_TABLE).select('*').eq('bot_id', String(botId)).maybeSingle();
    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  }

  async saveBotSettings(botId, payload = {}) {
    if (this.adapter && typeof this.adapter.saveBotSettings === 'function') {
      return await this.adapter.saveBotSettings(botId, payload);
    }
    const protectCredential = (raw, label) => {
      const val = String(raw ?? '');
      if (!val || val === '********') return '';
      if (isStoredCredentialCiphertext(val)) return val;
      const encrypted = encryptUserPassword(val);
      if (!encrypted) throw new Error(`Không tạo được ciphertext cho ${label}.`);
      return encrypted;
    };
    const settingsObj = payload.settings && typeof payload.settings === 'object' ? { ...payload.settings } : {};
    const proxyObj = payload.proxy && typeof payload.proxy === 'object' ? { ...payload.proxy } : {};
    if (Object.prototype.hasOwnProperty.call(proxyObj, 'password')) {
      proxyObj.password = protectCredential(proxyObj.password, 'password Proxy');
    }
    if (settingsObj.proxy && typeof settingsObj.proxy === 'object' && Object.prototype.hasOwnProperty.call(settingsObj.proxy, 'password')) {
      settingsObj.proxy = { ...settingsObj.proxy, password: protectCredential(settingsObj.proxy.password, 'password Proxy') };
    }
    const row = {
      bot_id: String(botId),
      settings: settingsObj,
      proxy: proxyObj,
      schedules: payload.schedules || [],
      auto_chat: payload.autoChat || [],
      updated_at: new Date().toISOString()
    };
    if (payload.username) row.username = payload.username;
    if (payload.password) row.password = protectCredential(payload.password, 'password bot');
    const { error } = await this.client.from(SETTINGS_TABLE).upsert(row, { onConflict: 'bot_id' });
    if (error) throw error;
  }

  _ensureChatBatchState() {
    if (!this._chatQueues) this._chatQueues = new Map();
    if (!this._chatTimers) this._chatTimers = new Map();
    if (!this._chatLastSendAt) this._chatLastSendAt = new Map();
    if (!this._chatWriteCounts) this._chatWriteCounts = new Map();
  }

  _buildChatLogRow(botKey, event) {
    const occurredIso = event?.occurredAt ? new Date(event.occurredAt).toISOString() : new Date().toISOString();
    return {
      id: `chat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      bot_id: botKey,
      created_at: occurredIso,
      sender: 'MINECRAFT',
      event_type: String(event?.type || 'chat').slice(0, 32),
      message: String(event?.message || '').slice(0, 500),
      metadata: {}
    };
  }

  async _maybeTrimChatLogs(botKey, writtenCount = 1) {
    if (!botKey || !this.client || typeof this.client.from !== 'function') return;
    this._ensureChatBatchState();
    const nextCount = (this._chatWriteCounts.get(botKey) || 0) + Math.max(1, Number(writtenCount) || 1);
    if (nextCount < 40) {
      this._chatWriteCounts.set(botKey, nextCount);
      return;
    }
    this._chatWriteCounts.set(botKey, 0);
    try {
      const { data: rows, error } = await this.client
        .from('bot_chat_logs')
        .select('id, created_at')
        .eq('bot_id', botKey)
        .order('created_at', { ascending: false })
        .limit(150);
      if (error || !Array.isArray(rows) || rows.length <= 50) return;
      const staleIds = rows.slice(50).map((r) => r.id).filter(Boolean);
      if (staleIds.length > 0) {
        await this.client.from('bot_chat_logs').delete().in('id', staleIds);
      }
    } catch (_) {}
  }

  async enqueueChatLog(botNumberOrId, event) {
    const botKey = String(botNumberOrId || '').trim();
    if (!botKey || !this.client || typeof this.client.from !== 'function') return false;
    this._ensureChatBatchState();
    const row = this._buildChatLogRow(botKey, event);
    const now = Date.now();
    const lastSendAt = this._chatLastSendAt.get(botKey) || 0;
    const queue = this._chatQueues.get(botKey) || [];

    // Leading-edge immediate write after >= 4s idle keeps single chat lines real-time
    // while burst chat floods within 4s coalesce into one batch INSERT.
    if (queue.length === 0 && (now - lastSendAt) >= 4000) {
      this._chatLastSendAt.set(botKey, now);
      const { error } = await this.client.from('bot_chat_logs').insert(row);
      if (error) throw error;
      void this._maybeTrimChatLogs(botKey, 1);
      return true;
    }

    queue.push(row);
    this._chatQueues.set(botKey, queue);

    if (queue.length >= 20) {
      return this.flushChatLogs(botKey);
    }

    if (!this._chatTimers.has(botKey)) {
      const delayMs = Math.max(250, 4000 - Math.max(0, now - lastSendAt));
      const timer = setTimeout(() => {
        this._chatTimers.delete(botKey);
        void this.flushChatLogs(botKey).catch(() => {});
      }, delayMs);
      timer.unref?.();
      this._chatTimers.set(botKey, timer);
    }
    return true;
  }

  async flushChatLogs(botNumberOrId) {
    const botKey = String(botNumberOrId || '').trim();
    if (!botKey || !this.client || typeof this.client.from !== 'function') return 0;
    this._ensureChatBatchState();
    const timer = this._chatTimers.get(botKey);
    if (timer) {
      clearTimeout(timer);
      this._chatTimers.delete(botKey);
    }
    const queue = this._chatQueues.get(botKey);
    if (!Array.isArray(queue) || queue.length === 0) return 0;
    this._chatQueues.delete(botKey);
    this._chatLastSendAt.set(botKey, Date.now());
    const payload = queue.length === 1 ? queue[0] : queue;
    const { error } = await this.client.from('bot_chat_logs').insert(payload);
    if (error) throw error;
    void this._maybeTrimChatLogs(botKey, queue.length);
    return queue.length;
  }

  async addChatLog(botNumberOrId, event) {
    const botKey = String(botNumberOrId || '').trim();
    if (!botKey || !this.client || typeof this.client.from !== 'function') return false;
    const row = this._buildChatLogRow(botKey, event);
    const { error } = await this.client.from('bot_chat_logs').insert(row);
    if (error) throw error;
    void this._maybeTrimChatLogs(botKey, 1);
    return true;
  }

  async listChatLogs(botNumberOrId, { limit = 100 } = {}) {
    const botKey = String(botNumberOrId || '').trim();
    if (!botKey) return null;
    if (this.adapter && typeof this.adapter.fetchBotLogs === 'function' && /^[1-9][0-9]{0,8}$/.test(botKey)) {
      const res = await this.adapter.fetchBotLogs(botKey, 'chat', { limit, page: 1 });
      if (res && Array.isArray(res.rows)) {
        return res.rows.slice().reverse().map((r) => ({
          type: String(r.event_type || 'chat'),
          message: String(r.message || ''),
          occurredAt: r.created_at || new Date().toISOString()
        }));
      }
    }
    if (!this.client || typeof this.client.from !== 'function') return null;
    const { data, error } = await this.client
      .from('bot_chat_logs')
      .select('event_type,message,created_at')
      .eq('bot_id', botKey)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw error;
    if (!Array.isArray(data)) return [];
    return data.slice().reverse().map((r) => ({
      type: String(r.event_type || 'chat'),
      message: String(r.message || ''),
      occurredAt: r.created_at || new Date().toISOString()
    }));
  }

  async clearLogs(workerId, { botNumber = null, kind = 'event' } = {}) {
    const id = String(workerId || '').trim();
    const botNumStr = botNumber !== null && botNumber !== undefined ? String(botNumber).trim() : '';
    const candidateKeys = [...new Set([botNumStr, id].filter(Boolean))];
    const cutoffIso = new Date().toISOString();
    if (kind === 'chat') {
      this._ensureChatBatchState();
      for (const key of candidateKeys) {
        const timer = this._chatTimers.get(key);
        if (timer) {
          clearTimeout(timer);
          this._chatTimers.delete(key);
        }
        this._chatQueues.delete(key);
      }
      if (botNumStr && this.adapter && typeof this.adapter.clearBotLogs === 'function') {
        await this.adapter.clearBotLogs(botNumStr, 'chat', cutoffIso).catch(() => {});
      } else if (/^[1-9][0-9]{0,8}$/.test(botNumStr) && this.client && typeof this.client.rpc === 'function') {
        await Promise.resolve(this.client.rpc('set_bot_log_clear_cutoff', {
          p_bot_id: botNumStr,
          p_kind: 'chat',
          p_cutoff: cutoffIso
        })).catch(() => {});
      }
      if (this.client && typeof this.client.from === 'function') {
        for (const key of candidateKeys) {
          try {
            await this.client.from('bot_chat_logs').delete().eq('bot_id', key);
          } catch (_) {}
        }
      }
      return true;
    }
    await this.update(id, { events: [], lastEvent: null }, { returning: false }).catch(() => {});
    if (botNumStr && this.adapter && typeof this.adapter.clearBotLogs === 'function') {
      await this.adapter.clearBotLogs(botNumStr, 'event', cutoffIso).catch(() => {});
    } else if (/^[1-9][0-9]{0,8}$/.test(botNumStr) && this.client && typeof this.client.rpc === 'function') {
      await Promise.resolve(this.client.rpc('set_bot_log_clear_cutoff', {
        p_bot_id: botNumStr,
        p_kind: 'event',
        p_cutoff: cutoffIso
      })).catch(() => {});
    }
    if (this.client && typeof this.client.from === 'function') {
      for (const tbl of ['bot_event_logs', 'bot_position_logs', 'bot_position_state']) {
        for (const key of candidateKeys) {
          try {
            await this.client.from(tbl).delete().eq('bot_id', key);
          } catch (_) {}
        }
      }
    }
    this.invalidateCache(id);
    return true;
  }
}

SupabaseWorkerStore.isRpcUnavailableError = isRpcUnavailableError;

module.exports = SupabaseWorkerStore;
