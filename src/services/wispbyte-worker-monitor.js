'use strict';

function isWispbyteWorker(worker) {
  if (!worker || worker.enabled === false) return false;
  const provider = String(worker.provider || '').trim().toLowerCase();
  const transport = String(worker.status?.transport || '').trim().toLowerCase();
  const serviceUrl = String(worker.serviceUrl || '').trim();
  return provider === 'wispbyte' || transport === 'wispbyte-poll' || !serviceUrl;
}

function formatDurationCompactVi(ms) {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalSec = Math.floor(safeMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin} phút`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

class WispbyteWorkerMonitor {
  constructor({
    registry,
    store = null,
    adminNotifier = null,
    logger = null,
    intervalMs = 60000,
    startupGraceMs = 120000,
    unconfiguredGraceMs = 300000,
    reAlertCooldownMs = 6 * 3600 * 1000,
    shouldSkipCheck = null,
    nowFn = () => Date.now()
  } = {}) {
    this.registry = registry;
    this.store = store || null;
    this.adminNotifier = adminNotifier || null;
    this.logger = logger || null;
    this.intervalMs = Math.max(1000, Number(intervalMs) || 60000);
    this.startupGraceMs = Math.max(0, Number(startupGraceMs ?? 120000));
    this.unconfiguredGraceMs = Math.max(0, Number(unconfiguredGraceMs ?? 300000));
    this.reAlertCooldownMs = Math.max(60000, Number(reAlertCooldownMs) || 6 * 3600 * 1000);
    this.shouldSkipCheck = typeof shouldSkipCheck === 'function' ? shouldSkipCheck : null;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => Date.now();
    this.startedAt = this.nowFn();
    this.timer = null;
    this.initialTimer = null;
    this.isChecking = false;
    this.seenReachable = new Set();
    this.downWorkers = new Map();
  }

  async _resolveAssignedUsername(worker) {
    if (worker?.assignedUsername) return String(worker.assignedUsername);
    const id = String(worker?.workerId || '').trim().toLowerCase();
    if (!id || !this.store || typeof this.store.assignedUser !== 'function') return '';
    try {
      const assignment = await this.store.assignedUser(id);
      if (!assignment?.userId) return '';
      if (typeof this.store.getAccess === 'function') {
        const userRec = await this.store.getAccess(assignment.userId).catch(() => null);
        if (userRec?.username) return String(userRec.username);
      }
      return String(assignment.userId);
    } catch (_) {
      return '';
    }
  }

  async checkAll() {
    if (!this.registry || typeof this.registry.list !== 'function') {
      return { checked: 0, unavailableCount: 0, alertedCount: 0, recoveredCount: 0, skipped: true };
    }
    if (this.isChecking) {
      return { checked: 0, unavailableCount: 0, alertedCount: 0, recoveredCount: 0, skipped: true, reason: 'in_flight' };
    }
    if (this.shouldSkipCheck && this.shouldSkipCheck()) {
      return { checked: 0, unavailableCount: 0, alertedCount: 0, recoveredCount: 0, skipped: true, reason: 'standby' };
    }

    const now = Number(this.nowFn());
    if (this.startupGraceMs > 0 && now - this.startedAt < this.startupGraceMs) {
      return { checked: 0, unavailableCount: 0, alertedCount: 0, recoveredCount: 0, skipped: true, reason: 'startup_grace' };
    }

    this.isChecking = true;
    try {
      const allWorkers = await this.registry.list();
      const wispbyteWorkers = (Array.isArray(allWorkers) ? allWorkers : []).filter(isWispbyteWorker);
      const activeIds = new Set(wispbyteWorkers.map((w) => String(w.workerId || '').trim().toLowerCase()).filter(Boolean));
      for (const knownId of [...this.downWorkers.keys()]) {
        if (!activeIds.has(knownId)) {
          this.downWorkers.delete(knownId);
          this.seenReachable.delete(knownId);
        }
      }

      const newlyAlerted = [];
      const recoveredList = [];
      let unavailableCount = 0;

      for (const worker of wispbyteWorkers) {
        const id = String(worker.workerId || '').trim().toLowerCase();
        if (!id) continue;
        const botNum = worker.botNumber || id;
        const label = worker.alias || worker.name || `Bot #${botNum}`;
        const isReachable = typeof this.registry.isWorkerReachable === 'function'
          ? this.registry.isWorkerReachable(worker)
          : worker.reachable === true;

        if (isReachable) {
          this.seenReachable.add(id);
          if (this.downWorkers.has(id)) {
            const prevDown = this.downWorkers.get(id);
            this.downWorkers.delete(id);
            recoveredList.push({
              workerId: id,
              botNumber: botNum,
              label,
              downDurationMs: Math.max(0, now - (prevDown?.firstDetectedAt || now))
            });
            if (typeof this.registry.addEvent === 'function') {
              await this.registry.addEvent(id, {
                type: 'worker_recovered',
                message: 'Worker Wispbyte đã kết nối lại với Manager.'
              }).catch(() => null);
            }
          }
          continue;
        }

        // Only monitor workers that have previously checked in, have active settings/MC credentials,
        // or have existed past unconfiguredGraceMs with a configured username.
        const hasSeenHeartbeat = Boolean(worker.lastHeartbeat || this.seenReachable.has(id));
        const hasCredentials = Boolean(worker.settings?.credentialsConfigured || worker.status?.username);
        const createdMs = worker.createdAt ? new Date(worker.createdAt).getTime() : NaN;
        const pastCreationGrace = Number.isFinite(createdMs) ? (now - createdMs >= this.unconfiguredGraceMs) : true;
        if (!hasSeenHeartbeat && !(hasCredentials && pastCreationGrace)) {
          continue;
        }

        unavailableCount += 1;
        const lastHbMs = worker.lastHeartbeat ? new Date(worker.lastHeartbeat).getTime() : NaN;
        const staleAgeText = Number.isFinite(lastHbMs)
          ? `mất kết nối ${formatDurationCompactVi(now - lastHbMs)} trước`
          : 'chưa phản hồi';
        const reason = `Container Wispbyte mất kết nối / sập hoặc đã dừng (Unavailable — ${staleAgeText}).`;
        const prevEntry = this.downWorkers.get(id);
        const isFirstDetection = !prevEntry;
        const needsStateMark = isFirstDetection
          || worker.status?.online === true
          || !['offline', 'stopped'].includes(String(worker.status?.state || '').toLowerCase());

        if (needsStateMark && typeof this.registry.markWorkerUnavailable === 'function') {
          await this.registry.markWorkerUnavailable(id, { reason }).catch((err) => {
            this.logger?.warn?.('wispbyte_mark_unavailable_failed', { workerId: id, error: err?.message });
          });
        }

        if (isFirstDetection && typeof this.registry.addEvent === 'function') {
          await this.registry.addEvent(id, {
            type: 'worker_unavailable',
            reason,
            message: reason
          }).catch(() => null);
        }

        const shouldAlert = isFirstDetection || (now - (prevEntry?.lastAlertAt || 0) >= this.reAlertCooldownMs);
        if (shouldAlert) {
          const assignedUsername = await this._resolveAssignedUsername(worker);
          this.downWorkers.set(id, {
            firstDetectedAt: prevEntry?.firstDetectedAt || now,
            lastAlertAt: now,
            staleAgeText,
            assignedUsername
          });
          newlyAlerted.push({
            workerId: id,
            botNumber: botNum,
            label,
            assignedUsername,
            staleAgeText,
            mcUsername: worker.status?.username || ''
          });
        }
      }

      if (newlyAlerted.length > 0) {
        this.logger?.warn?.('wispbyte_workers_unavailable', {
          count: newlyAlerted.length,
          workerIds: newlyAlerted.map((x) => x.workerId)
        });
        if (this.adminNotifier && typeof this.adminNotifier.sendAlert === 'function') {
          const summaryLines = newlyAlerted.slice(0, 10).map((w) => (
            `• **Bot #${w.botNumber}** (\`${w.workerId}\`)${w.mcUsername ? ` • MC: \`${w.mcUsername}\`` : ''}${w.assignedUsername ? ` • Khách: \`${w.assignedUsername}\`` : ''} — Unavailable (${w.staleAgeText})`
          ));
          if (newlyAlerted.length > 10) {
            summaryLines.push(`• *...và ${newlyAlerted.length - 10} Worker khác*`);
          }
          await Promise.resolve(this.adminNotifier.sendAlert({
            source: 'Wispbyte Monitor',
            event: 'wispbyte_worker_unavailable',
            message: `🚨 Phát hiện **${newlyAlerted.length}** Worker Wispbyte **Unavailable / Mất kết nối / Sập container**:\n${summaryLines.join('\n')}`,
            details: {
              unavailableCount: newlyAlerted.length,
              workers: newlyAlerted.map((w) => ({
                workerId: w.workerId,
                botNumber: w.botNumber,
                label: w.label,
                assignedUsername: w.assignedUsername || undefined,
                stale: w.staleAgeText
              })),
              actionRequired: 'Kiểm tra container trên Wispbyte (có thể đã Stopped / OOM crash / mất mạng).'
            },
            level: 'error',
            bypassInGameFilter: true
          })).catch(() => {});
        }
      }

      if (recoveredList.length > 0) {
        this.logger?.info?.('wispbyte_workers_recovered', {
          count: recoveredList.length,
          workerIds: recoveredList.map((x) => x.workerId)
        });
        if (this.adminNotifier && typeof this.adminNotifier.sendAlert === 'function') {
          const recLines = recoveredList.slice(0, 10).map((w) => (
            `• **Bot #${w.botNumber}** (\`${w.workerId}\`) đã kết nối lại (gián đoạn ${formatDurationCompactVi(w.downDurationMs)})`
          ));
          await Promise.resolve(this.adminNotifier.sendAlert({
            source: 'Wispbyte Monitor',
            event: 'wispbyte_worker_recovered',
            message: `✅ **${recoveredList.length}** Worker Wispbyte đã kết nối lại Manager:\n${recLines.join('\n')}`,
            details: {
              recoveredCount: recoveredList.length,
              workerIds: recoveredList.map((x) => x.workerId)
            },
            level: 'info',
            bypassInGameFilter: true
          })).catch(() => {});
        }
      }

      return {
        checked: wispbyteWorkers.length,
        unavailableCount,
        alertedCount: newlyAlerted.length,
        recoveredCount: recoveredList.length,
        skipped: false
      };
    } finally {
      this.isChecking = false;
    }
  }

  start() {
    if (this.timer) return;
    this.startedAt = this.nowFn();
    this.logger?.info?.('wispbyte_worker_monitor_started', {
      intervalSec: Math.round(this.intervalMs / 1000),
      startupGraceSec: Math.round(this.startupGraceMs / 1000)
    });
    const firstCheckDelayMs = Math.max(this.intervalMs, this.startupGraceMs + 5000);
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkAll().catch((err) => {
        this.logger?.warn?.('wispbyte_worker_monitor_check_failed', { error: err?.message });
      });
    }, firstCheckDelayMs);
    this.initialTimer.unref?.();

    this.timer = setInterval(() => {
      void this.checkAll().catch((err) => {
        this.logger?.warn?.('wispbyte_worker_monitor_check_failed', { error: err?.message });
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  WispbyteWorkerMonitor,
  isWispbyteWorker
};
