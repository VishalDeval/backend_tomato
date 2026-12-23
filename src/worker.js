import crypto from 'node:crypto';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './config/logger.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { dispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { sweepStaleRiders } from './modules/riders/riders.service.js';
import { dispatchWaitingOrders } from './modules/dispatch/dispatch.service.js';

let worker;
let sweepInterval;

async function runLockedSweep() {
  const lockId = crypto.randomUUID();
  const acquired = await redis.set('lock:sweeper', lockId, 'PX', 9000, 'NX');
  if (!acquired) return;
  try {
    await sweepStaleRiders();
    await dispatchWaitingOrders();
  } catch (err) {
    logger.error({ err: err.message }, 'Sweeper tick failed');
  }
}

async function startWorker() {
  await pool.query('SELECT 1');
  await redis.ping();

  worker = startDispatchWorker();

  sweepInterval = setInterval(() => {
    runLockedSweep().catch((err) => {
      logger.error({ err: err.message }, 'Sweeper lock error');
    });
  }, 10_000);

  logger.info('Tomato dispatch worker started');
}

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down worker');
  try {
    if (sweepInterval) clearInterval(sweepInterval);
    if (worker) await worker.close();
    await dispatchQueue.close();
    await pool.end();
    await redis.quit();
    logger.info('Worker shut down cleanly');
    process.exit(0);
  } catch (err) {
    logger.error({ err: err.message }, 'Error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startWorker().catch((err) => {
  logger.error({ err: err.message }, 'Worker failed to start');
  process.exit(1);
});
