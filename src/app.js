import express from 'express';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';

export function createApp() {
  const app = express();

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      res.status(200).json({ status: 'ok', postgres: 'ok', redis: 'ok' });
    } catch (err) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Health check failed',
          details: { reason: err.message },
        },
      });
    }
  });

  return app;
}
