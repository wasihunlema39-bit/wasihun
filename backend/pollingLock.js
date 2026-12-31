'use strict';

const crypto = require('crypto');
const db = require('./firebase');

const INSTANCE_ID = [
  process.env.RENDER_INSTANCE_ID || process.env.HOSTNAME || 'local',
  process.pid,
  crypto.randomBytes(8).toString('hex')
].join(':');

// Keep the old instance's polling lease long enough for Render's overlapping deploy drain.
const LEASE_MS = 120000;
const HEARTBEAT_MS = 15000;
const RETRY_MS = 15000;

function startPollingWithLease(bot, botName) {
  const lockRef = db.ref('_runtime/pollingLocks/' + botName);
  console.log('[' + botName + '] polling diagnostics:', JSON.stringify({ instance: INSTANCE_ID, hostname: process.env.HOSTNAME || null, renderInstance: process.env.RENDER_INSTANCE_ID || null, renderService: process.env.RENDER_SERVICE_ID || null, renderDeploy: process.env.RENDER_GIT_COMMIT || null, pid: process.pid }));
  let polling = false;
  let acquiring = false;
  let stopping = null;
  let stopped = false;
  let heartbeatTimer = null;
  let retryTimer = null;
  let retryDelay = RETRY_MS;

  function scheduleAcquire(delay = RETRY_MS) {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      acquireAndStart().catch(error => {
        console.error('[' + botName + '] polling lease error:', error.message);
        scheduleAcquire();
      });
    }, delay);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  async function releaseLease() {
    try {
      await lockRef.transaction(current => {
        if (!current || current.owner !== INSTANCE_ID) return;
        return null;
      }, undefined, false);
    } catch (error) {
      console.error('[' + botName + '] could not release polling lease:', error.message);
    }
  }

  async function stopOwnedPolling(release = true) {
    // Share one shutdown operation across concurrent heartbeat/409/shutdown events.
    // Do not release the Firebase lease until Telegram's active long poll is cancelled.
    if (stopping) return stopping;
    stopping = (async () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (polling) {
        polling = false;
        try { await bot.stopPolling({ cancel: true }); } catch (error) {
          console.error('[' + botName + '] stop polling error:', error.message);
        }
      }
      // During a Render deploy, keep the lease until it expires naturally.
      // The replacement instance must wait for the old process's lease TTL,
      // rather than polling while Render is still draining the old instance.
      if (release) await releaseLease();
      console.log('[' + botName + '] polling stop completed:', JSON.stringify({ instance: INSTANCE_ID, releaseLease: release, wasPolling: polling }));
    })();
    try {
      await stopping;
    } finally {
      stopping = null;
    }
  }

  async function renewLease() {
    const result = await lockRef.transaction(current => {
      if (!current || current.owner !== INSTANCE_ID) return;
      return { owner: INSTANCE_ID, expiresAt: Date.now() + LEASE_MS };
    }, undefined, false);

    if (!result.committed || !result.snapshot.val() ||
        result.snapshot.val().owner !== INSTANCE_ID) {
      console.warn('[' + botName + '] polling lease lost; stopping this poller.');
      await stopOwnedPolling();
      scheduleAcquire();
    }
  }

  async function acquireAndStart() {
    if (stopped || polling || acquiring || stopping) return;
    acquiring = true;
    try {
      const now = Date.now();
      const result = await lockRef.transaction(current => {
        if (current && current.owner !== INSTANCE_ID &&
            Number(current.expiresAt || 0) > now) return;
        return { owner: INSTANCE_ID, expiresAt: now + LEASE_MS };
      }, undefined, false);

      const lock = result.snapshot && result.snapshot.val();
      console.log('[' + botName + '] polling lease acquisition:', JSON.stringify({ instance: INSTANCE_ID, committed: result.committed, currentOwner: lock && lock.owner || null, expiresAt: lock && lock.expiresAt || null, acquiredByThisInstance: !!(result.committed && lock && lock.owner === INSTANCE_ID) }));
      if (!result.committed || !lock || lock.owner !== INSTANCE_ID) {
        scheduleAcquire();
        return;
      }

      polling = true;
      try {
        await bot.startPolling();
      } catch (startError) {
        const message = String(startError && startError.message || '');
        const isTelegramConflict =
          startError && startError.code === 'ETELEGRAM' &&
          /409 Conflict/.test(message);

        // A 409 means another getUpdates request is still active. Keep this
        // lease until it expires; releasing it here lets a second instance
        // acquire immediately and creates a repeated polling-conflict loop.
        await stopOwnedPolling(!isTelegramConflict);
        throw startError;
      }
      retryDelay = RETRY_MS;
      console.log('[' + botName + '] polling started; this instance owns the Telegram polling lease.');

      heartbeatTimer = setInterval(() => {
        renewLease().catch(error => {
          console.error('[' + botName + '] polling lease renewal failed:', error.message);
          stopOwnedPolling().finally(() => scheduleAcquire());
        });
      }, HEARTBEAT_MS);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    } finally {
      acquiring = false;
    }
  }

  bot.on('polling_error', error => {
    const message = String(error && error.message || '');
    console.error('[' + botName + '] polling error:', JSON.stringify({ instance: INSTANCE_ID, pid: process.pid, code: error && error.code || 'UNKNOWN', message }));
    if (error && error.code === 'ETELEGRAM' && /409 Conflict/.test(message)) {
      // A 409 can mean Telegram still has the previous long poll in flight.
      // Keep this lease until its TTL expires so another instance cannot start too early.
      stopOwnedPolling(false).finally(() => {
        const delay = retryDelay;
        retryDelay = Math.min(retryDelay * 2, 120000);
        console.warn('[' + botName + '] Telegram reports another poller; retrying lease in ' + delay / 1000 + 's.');
        scheduleAcquire(delay);
      });
    }
  });

  const shutdown = () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    stopOwnedPolling(false).catch(error =>
      console.error('[' + botName + '] shutdown error:', error.message)
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  acquireAndStart().catch(error => {
    console.error('[' + botName + '] could not start polling:', error.message);
    scheduleAcquire();
  });
}

module.exports = { startPollingWithLease };
