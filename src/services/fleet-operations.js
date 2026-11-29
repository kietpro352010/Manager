'use strict';

const BOT_MAX_PARALLEL_REQUESTS = 8;

class FleetOperations {
  constructor({ registry, broker, renderApi, store = null, commandStore = null, logger }) {
    this.registry = registry;
    this.broker = broker;
    this.renderApi = renderApi;
    this.store = store || null;
    this.commandStore = commandStore || null;
    this.logger = logger;
    this.running = false;
  }

  async runExclusive(operation) {
    if (this.running) throw new Error('Một tác vụ fleet khác đang chạy. Vui lòng thử lại sau vài giây.');
    this.running = true;
    try {
      return await operation();
    } finally {
      this.running = false;
    }
  }

  async runInParallel(items, handler, limit = BOT_MAX_PARALLEL_REQUESTS) {
    const results = [];
    for (let i = 0; i < items.length; i += limit) {
      const chunk = items.slice(i, i + limit);
      const chunkResults = await Promise.all(chunk.map((item) => handler(item)));
      results.push(...chunkResults);
    }
    return results;
  }

  async _dispatchWorkerAction(worker, action, logEvent) {
    try {
      const result = await this.broker.dispatch(worker.workerId, action);
      const detail = result?.result?.detail || result?.result || {};
      return {
        workerId: worker.workerId,
        ok: Boolean(result && result.ok !== false && !result.timedOut && result.result?.ok !== false && detail.ok !== false),
        pending: Boolean(result?.timedOut)
      };
    } catch (error) {
      this.logger.warn(logEvent, { workerId: worker.workerId, error: error.message });
      return { workerId: worker.workerId, ok: false, error: error.message };
    }
  }

  async stopAll() {
    return this.runExclusive(async () => {
      const workers = (await this.registry.list()).filter((w) => w.enabled);
      const results = await this.runInParallel(workers, (worker) => this._dispatchWorkerAction(worker, 'stop', 'fleet_stop_failed'));
      return { total: workers.length, results };
    });
  }

  async startAll({ respectManuallyStopped = true } = {}) {
    return this.runExclusive(async () => {
      const workers = (await this.registry.list()).filter((w) => w.enabled);
      const eligible = workers.filter((w) => {
        if (!respectManuallyStopped) return true;
        return w.status?.manuallyStopped !== true;
      });

      const results = await this.runInParallel(eligible, (worker) => this._dispatchWorkerAction(worker, 'start', 'fleet_start_failed'));
      return { total: eligible.length, skipped: workers.length - eligible.length, results };
    });
  }

  async reconnectErrors() {
    return this.runExclusive(async () => {
      const workers = (await this.registry.list()).filter((worker) => {
        if (!worker.enabled || !worker.reachable) return false;
        const st = String(worker.status?.state || '').toLowerCase();
        if (['error', 'kicked', 'banned', 'ip_limited'].includes(st)) return true;
        return st === 'offline' && !worker.status?.manuallyStopped;
      });

      const results = await this.runInParallel(workers, (worker) => this._dispatchWorkerAction(worker, 'restart', 'fleet_reconnect_error_failed'));
      return { total: workers.length, results };
    });
  }

  async resetAll({ removeAssignments = false, store = null, commandStore = null } = {}) {
    return this.runExclusive(async () => {
      const targetStore = store || this.store;
      const targetCommandStore = commandStore || this.commandStore;
      const workers = (await this.registry.list()).filter((w) => w.enabled !== false);
      const stopReason = removeAssignments ? 'reset-customer' : 'reset-data';

      const results = await this.runInParallel(workers, async (worker) => {
        if (this.broker && typeof this.broker.dispatch === 'function') {
          let stopTimer = null;
          try {
            await Promise.race([
              this.broker.dispatch(worker.workerId, 'stop', { reason: stopReason }).catch(() => null),
              new Promise((resolve) => {
                stopTimer = setTimeout(resolve, 4000);
                stopTimer.unref?.();
              })
            ]);
          } finally {
            if (stopTimer) clearTimeout(stopTimer);
          }
        }
        try {
          await this.registry.resetData(worker.workerId);
          try {
            await targetCommandStore?.clearWorker?.(worker.workerId);
          } catch (_) {}
          return { workerId: worker.workerId, ok: true };
        } catch (err) {
          this.logger?.warn?.('fleet_reset_worker_failed', { workerId: worker.workerId, error: err?.message || String(err) });
          return { workerId: worker.workerId, ok: false, error: err?.message || String(err) };
        }
      }, 5);

      let assignmentsCleared = false;
      if (removeAssignments && targetStore) {
        if (typeof targetStore.removeAllWorkerAssignments === 'function') {
          await targetStore.removeAllWorkerAssignments();
          assignmentsCleared = true;
        } else if (typeof targetStore.removeWorkerAssignments === 'function') {
          for (const worker of workers) {
            await targetStore.removeWorkerAssignments(worker.workerId);
          }
          assignmentsCleared = true;
        }
      }

      const okCount = results.filter((r) => r.ok).length;
      return {
        total: workers.length,
        okCount,
        failedCount: results.length - okCount,
        removeAssignments: Boolean(removeAssignments),
        assignmentsCleared,
        results
      };
    });
  }

  async restartAll() {
    return this.runExclusive(async () => {
      const workers = (await this.registry.list()).filter((w) => w.enabled);
      const results = await this.runInParallel(workers, (worker) => this._dispatchWorkerAction(worker, 'restart', 'fleet_restart_failed'));
      return { total: workers.length, results };
    });
  }

  async cleanDead() {
    return this.runExclusive(async () => {
      const workers = (await this.registry.list()).filter((w) => w.enabled && w.provider === 'render' && w.renderServiceId);
      const removed = [];
      const retained = [];
      for (const worker of workers) {
        try {
          await this.renderApi.getService(worker.renderServiceId);
          retained.push(worker.workerId);
        } catch (error) {
          if (Number(error.status) === 404) {
            await this.broker?.cancelWorker?.(worker.workerId);
            await this.registry.remove(worker.workerId);
            removed.push(worker.workerId);
          } else {
            this.logger.warn('fleet_clean_dead_lookup_failed', { workerId: worker.workerId, status: Number(error.status) || null });
            retained.push(worker.workerId);
          }
        }
      }
      return { checked: workers.length, removed, retained };
    });
  }

  async stopWorker(workerId, reason) {
    return this.broker.dispatch(workerId, 'stop', { reason });
  }
}

module.exports = FleetOperations;
module.exports.FleetOperations = FleetOperations;
