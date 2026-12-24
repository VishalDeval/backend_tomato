import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

export function createRedisClient(name = 'default') {
  const client = new Redis(env.redisUrl, {
    maxRetriesPerRequest: name === 'main' ? 1 : null,
    ...(name === 'main' ? { commandTimeout: 5000 } : {}),
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 200, 3_000);
    },
  });
  client.on('error', (err) => {
    logger.error({ err: err.message, client: name }, 'Redis connection error');
  });
  return client;
}

export const redis = createRedisClient('main');
