import { execSync } from 'node:child_process';
import { env } from '../src/config/env.js';
import pg from 'pg';
import Redis from 'ioredis';

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  // 1. .env must NOT be tracked by git
  try {
    const tracked = execSync('git ls-files .env', { encoding: 'utf8' }).trim();
    record('git: .env not tracked', tracked === '', tracked || 'clean');
  } catch (e) {
    record('git: .env not tracked', false, e.message);
  }

  // 2. Env var presence & secret strength
  const dbUrl = process.env.DATABASE_URL || '';
  const redisUrl = process.env.REDIS_URL || '';
  const jwt = process.env.JWT_SECRET || '';
  const webhook = process.env.PAYMENT_WEBHOOK_SECRET || '';
  const isProd = process.env.NODE_ENV === 'production';

  record('env: DATABASE_URL set', Boolean(dbUrl));
  record('env: REDIS_URL set', Boolean(redisUrl));
  record('env: PAYMENT_WEBHOOK_SECRET set', Boolean(webhook));
  record('env: ENABLE_EVAL set', process.env.ENABLE_EVAL !== undefined, `ENABLE_EVAL=${process.env.ENABLE_EVAL}`);

  const weakSecrets = new Set(['change-me', 'dev-jwt-secret-change-in-prod', 'secret', 'test']);
  const jwtStrong = jwt.length >= 32 && !weakSecrets.has(jwt);
  record(
    'env: JWT_SECRET strong',
    isProd ? jwtStrong : Boolean(jwt),
    jwtStrong ? 'strong' : 'weak (replace before production deploy)'
  );

  if (isProd) {
    record('admin: explicit email and private password configured',
      Boolean(process.env.ADMIN_EMAIL && env.adminPassword.length >= 16 &&
      env.adminPassword !== 'admin-dev-password' && Buffer.byteLength(env.adminPassword) <= 72));
    if (env.enableEval) console.warn('Evaluation mode enabled. Use only on isolated test deployments.');
  }

  // 3. PostgreSQL connectivity & tables
  if (dbUrl) {
    const pool = new pg.Pool({
      connectionString: dbUrl,
      connectionTimeoutMillis: 5000,
      ssl: env.databaseSsl ? { rejectUnauthorized: true } : false,
    });
    try {
      await pool.query('SELECT 1');
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS cnt FROM schema_migrations`
      );
      record('postgres: connectivity & migrations', true, `${rows[0].cnt} migration(s) applied`);
    } catch (e) {
      record('postgres: connectivity & migrations', false, e.message);
    } finally {
      await pool.end();
    }
  }

  // 4. Redis connectivity & maxmemory-policy
  if (redisUrl) {
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 5000 });
    try {
      const pong = await redis.ping();
      record('redis: connectivity', pong === 'PONG', pong);
      try {
        const cfg = await redis.config('GET', 'maxmemory-policy');
        const policy = cfg?.[1] || 'unknown';
        record('redis: maxmemory-policy=noeviction', policy === 'noeviction', `policy=${policy}`);
      } catch {
        console.warn('Redis eviction policy unverified. Confirm noeviction in the provider dashboard.');
      }
    } catch (e) {
      record('redis: connectivity', false, e.message);
    } finally {
      redis.disconnect();
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\nPreflight: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
