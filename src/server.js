import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { logger } from './config/logger.js';
import { seedAdmin } from './modules/auth/auth.service.js';

const app = createApp();

let server;

async function start() {
  await seedAdmin();
  server = app.listen(env.port, () => {
    logger.info({ port: env.port }, 'Tomato API server listening');
  });
}

async function shutdown(signal) {
  logger.info({ signal }, 'Shutting down API server');
  if (server) {
    server.close(async () => {
      try {
        await pool.end();
        await redis.quit();
        logger.info('API server shut down cleanly');
        process.exit(0);
      } catch (err) {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      }
    });
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start().catch((err) => {
  logger.error({ err }, 'Failed to start API server');
  process.exit(1);
});
