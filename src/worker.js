import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './config/logger.js';

async function startWorker() {
  await pool.query('SELECT 1');
  await redis.ping();
  logger.info('Tomato dispatch worker started');
}

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down worker');
  try {
    await pool.end();
    await redis.quit();
    logger.info('Worker shut down cleanly');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'Error during worker shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startWorker().catch((err) => {
  logger.error({ err }, 'Worker failed to start');
  process.exit(1);
});
