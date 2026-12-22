import 'dotenv/config';

export const env = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'change-me',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEval: process.env.ENABLE_EVAL === 'true',
  llmApiKey: process.env.LLM_API_KEY || '',
  adminEmail: process.env.ADMIN_EMAIL || 'admin@tomato.local',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin-dev-password',
  rateLimitDefault: Number(process.env.RATE_LIMIT_DEFAULT || 120),
  rateLimitOrders: Number(process.env.RATE_LIMIT_ORDERS || 1000),
  rateLimitLocation: Number(process.env.RATE_LIMIT_LOCATION || 5000),
  runWorkerInProcess: process.env.RUN_WORKER_IN_PROCESS === 'true',
};
