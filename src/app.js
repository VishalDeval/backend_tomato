import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { pool } from './config/db.js';
import { env } from './config/env.js';
import { redis } from './config/redis.js';
import { logger } from './config/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { createRateLimiter } from './middleware/rateLimit.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import { requireAuth } from './middleware/auth.js';
import { requireRole } from './middleware/roles.js';
import authRoutes from './modules/auth/auth.routes.js';
import evalRoutes from './modules/eval/eval.routes.js';
import ordersRoutes from './modules/orders/orders.routes.js';
import { mockCheckout } from './modules/payments/mockProvider.js';
import paymentsRoutes from './modules/payments/payments.routes.js';
import ridersRoutes from './modules/riders/riders.routes.js';
import { supportRouter, opsRouter } from './modules/support/support.routes.js';

export function createApp(options = {}) {
  const app = express();

  app.set('trust proxy', env.trustProxy);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          scriptSrc: ["'self'", 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
          imgSrc: ["'self'", 'data:', 'https://unpkg.com', 'https://server.arcgisonline.com'],
          upgradeInsecureRequests: env.isProd && env.host !== '127.0.0.1' ? [] : null,
        },
      },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  const corsOrigins =
    env.corsOrigin === '*'
      ? true
      : env.corsOrigin.split(',').map((s) => s.trim()).filter(Boolean);
  app.use(cors({ origin: corsOrigins, credentials: false }));

  // Request ID + structured pino access log (never logs bodies or auth headers)
  app.use((req, res, next) => {
    const supplied = req.headers['x-request-id'];
    const reqId = supplied && /^[a-zA-Z0-9_-]{1,100}$/.test(supplied) ? supplied : crypto.randomUUID();
    req.id = String(reqId);
    res.setHeader('X-Request-Id', req.id);
    const start = Date.now();
    res.on('finish', () => {
      logger.info(
        {
          reqId: req.id,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          ms: Date.now() - start,
        },
        'http_request'
      );
    });
    next();
  });

  const defaultLimit = options.rateLimitDefault ?? env.rateLimitDefault;
  const ordersLimit = options.rateLimitOrders ?? env.rateLimitOrders;
  const locationLimit = options.rateLimitLocation ?? env.rateLimitLocation;

  // Webhook needs raw body before express.json()
  app.use('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Liveness: process is up
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', uptime: Math.floor(process.uptime()) });
  });

  // Readiness: checks PostgreSQL and Redis
  app.get('/ready', async (_req, res) => {
    try {
      if (redis.status !== 'ready') throw new Error('Redis unavailable');
      const [, heartbeat] = await Promise.all([
        pool.query('SELECT 1 FROM orders LIMIT 1'),
        redis.get('dispatch:heartbeat'),
      ]);
      res.status(200).json({
        status: 'ok', postgres: 'ok', redis: 'ok', worker: heartbeat ? 'ok' : 'offline',
        evaluation: env.enableEval,
        staffSignup: true,
        signupPasswordMin: env.signupPasswordMin,
        previewRestaurantId: env.host === '127.0.0.1' && env.enableEval ? process.env.PREVIEW_RESTAURANT_ID : undefined,
      });
    } catch (err) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Readiness check failed',
          details: {},
        },
      });
    }
  });

  // Static production frontend
  app.use(express.static('public'));

  // Exempt /health, /ready, /docs, /api/eval/actors, /api/payments/webhook
  const openApiSpec = buildOpenApiSpec();
  app.get('/docs/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
  app.use('/api/eval', evalRoutes);
  app.use('/api/payments', paymentsRoutes);

  const defaultLimiter = createRateLimiter({ name: 'default', max: defaultLimit });
  const ordersLimiter = createRateLimiter({ name: 'orders', max: ordersLimit });
  const locationLimiter = createRateLimiter({ name: 'location', max: locationLimit });

  app.post('/api/payments/mock', defaultLimiter, ...mockCheckout);
  app.use('/api/auth', defaultLimiter, authRoutes);
  app.get('/api/restaurants', requireAuth, requireRole('customer'), defaultLimiter, async (_req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT u.id, u.name FROM restaurants r
         JOIN users u ON u.id = r.user_id
         WHERE u.role = 'restaurant' ORDER BY lower(u.name), u.id`
      );
      res.set('Cache-Control', 'private, no-store').json({ restaurants: rows });
    } catch (err) {
      next(err);
    }
  });
  app.use('/api/orders', ordersLimiter, ordersRoutes);
  app.use('/api/riders', locationLimiter, ridersRoutes);
  app.use('/api/support', defaultLimiter, supportRouter);
  app.use('/api/ops', defaultLimiter, opsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
