import 'dotenv/config';
import { z } from 'zod';

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';

const envSchema = z.object({
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).optional(),
  DATABASE_SSL: z.string().optional(),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }).optional(),
  JWT_SECRET: z.string().min(1).optional(),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  ENABLE_EVAL: z.string().optional(),
  LLM_API_KEY: z.string().trim().default(''),
  LLM_MODEL: z.string().regex(/^[a-zA-Z0-9._-]*$/).default(''),
  ADMIN_EMAIL: z.string().email().default('admin@tomato.local'),
  ADMIN_PASSWORD: z.string().min(1).default('admin-dev-password'),
  CORS_ORIGIN: z.string().default(''),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  RATE_LIMIT_DEFAULT: z.coerce.number().int().min(1).default(120),
  RATE_LIMIT_ORDERS: z.coerce.number().int().min(1).default(1000),
  RATE_LIMIT_LOCATION: z.coerce.number().int().min(1).default(5000),
  RUN_WORKER_IN_PROCESS: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

const raw = parsed.data;

const WEAK_SECRETS = new Set(['change-me', 'dev-jwt-secret-change-in-prod', 'secret', 'test']);

if (isProd) {
  const errors = [];
  if (!raw.DATABASE_URL) errors.push('DATABASE_URL is required in production');
  if (!raw.REDIS_URL) errors.push('REDIS_URL is required in production');
  if (!raw.JWT_SECRET || raw.JWT_SECRET.length < 32 || WEAK_SECRETS.has(raw.JWT_SECRET)) {
    errors.push('JWT_SECRET must be set to a strong value (>= 32 chars) in production');
  }
  if (!process.env.PAYMENT_WEBHOOK_SECRET ||
      (raw.ENABLE_EVAL !== 'true' && (raw.PAYMENT_WEBHOOK_SECRET.length < 24 ||
       raw.PAYMENT_WEBHOOK_SECRET === raw.JWT_SECRET))) {
    errors.push('Set a dedicated PAYMENT_WEBHOOK_SECRET (24+ characters outside evaluation)');
  }
  if (raw.CORS_ORIGIN.split(',').some(origin => origin.trim() === '*')) {
    errors.push('Use explicit CORS origins or leave CORS_ORIGIN empty for same-origin access');
  }
  if (raw.DATABASE_URL && [...new URL(raw.DATABASE_URL).searchParams.keys()].some(k => k.startsWith('ssl'))) {
    errors.push('Configure DATABASE_SSL separately and remove sslmode from DATABASE_URL');
  }
  if (errors.length > 0) {
    console.error('Production env validation failed:\n- ' + errors.join('\n- '));
    process.exit(1);
  }
}

export const env = {
  signupPasswordMin: isProd ? 12 : 6,
  host: raw.HOST,
  port: raw.PORT,
  nodeEnv: raw.NODE_ENV,
  isProd,
  databaseUrl: raw.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/tomato',
  databaseSsl:
    raw.DATABASE_SSL === 'true' ||
    (isProd &&
      raw.DATABASE_SSL !== 'false' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(raw.DATABASE_URL).hostname)),
  redisUrl: raw.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: raw.JWT_SECRET || 'dev-jwt-secret-change-in-prod',
  paymentWebhookSecret: raw.PAYMENT_WEBHOOK_SECRET,
  enableEval: raw.ENABLE_EVAL === 'true',
  llmApiKey: raw.LLM_API_KEY,
  llmModel: raw.LLM_MODEL || 'gemini-3.1-flash-lite',
  adminEmail: raw.ADMIN_EMAIL,
  adminPassword: raw.ADMIN_PASSWORD,
  corsOrigin: raw.CORS_ORIGIN,
  trustProxy: raw.TRUST_PROXY,
  rateLimitDefault: raw.RATE_LIMIT_DEFAULT,
  rateLimitOrders: raw.RATE_LIMIT_ORDERS,
  rateLimitLocation: raw.RATE_LIMIT_LOCATION,
  runWorkerInProcess: raw.RUN_WORKER_IN_PROCESS === 'true',
};
