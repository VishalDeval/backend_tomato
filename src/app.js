import express from 'express';
import { pool } from './config/db.js';
import { redis } from './config/redis.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import authRoutes from './modules/auth/auth.routes.js';
import evalRoutes from './modules/eval/eval.routes.js';
import ordersRoutes from './modules/orders/orders.routes.js';
import paymentsRoutes from './modules/payments/payments.routes.js';
import ridersRoutes from './modules/riders/riders.routes.js';

export function createApp() {
  const app = express();

  // Webhook needs raw body before express.json()
  app.use('/api/payments/webhook', express.raw({ type: '*/*' }));
  app.use(express.json());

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

  app.use('/api/auth', authRoutes);
  app.use('/api/eval', evalRoutes);
  app.use('/api/orders', ordersRoutes);
  app.use('/api/payments', paymentsRoutes);
  app.use('/api/riders', ridersRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
