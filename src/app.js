import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { redis } from './config/redis.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import authRoutes from './modules/auth/auth.routes.js';
import evalRoutes from './modules/eval/eval.routes.js';
import ordersRoutes from './modules/orders/orders.routes.js';
import paymentsRoutes from './modules/payments/payments.routes.js';
import ridersRoutes from './modules/riders/riders.routes.js';
import { supportRouter, opsRouter } from './modules/support/support.routes.js';

export function createApp(options = {}) {
  const app = express();

  const defaultLimit = options.rateLimitDefault ?? env.rateLimitDefault;
  const ordersLimit = options.rateLimitOrders ?? env.rateLimitOrders;
  const locationLimit = options.rateLimitLocation ?? env.rateLimitLocation;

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

  // Static production frontend
  app.use(express.static('public'));

  // Exempt /health, /docs, /api/eval/actors, /api/payments/webhook
  const openApiSpec = buildOpenApiSpec();
  app.get('/docs/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
  app.use('/api/eval', evalRoutes);
  app.use('/api/payments', paymentsRoutes);

  const defaultLimiter = createRateLimiter({ name: 'default', max: defaultLimit });
  const ordersLimiter = createRateLimiter({ name: 'orders', max: ordersLimit });
  const locationLimiter = createRateLimiter({ name: 'location', max: locationLimit });

  app.use('/api/auth', defaultLimiter, authRoutes);
  app.use('/api/orders', ordersLimiter, ordersRoutes);
  app.use('/api/riders/:id/location', locationLimiter);
  app.use('/api/riders', defaultLimiter, ridersRoutes);
  app.use('/api/support', defaultLimiter, supportRouter);
  app.use('/api/ops', defaultLimiter, opsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
