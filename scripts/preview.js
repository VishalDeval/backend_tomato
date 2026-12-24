// Private local-only QA environment. Never use the project's deployment URLs.
import { randomBytes } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { parse } from 'dotenv';

const dir = resolve('.tomato-preview');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = resolve(dir, 'settings.json');
const secret = () => randomBytes(32).toString('hex');
if (!existsSync(file)) {
  const accounts = ['customer', 'restaurant', 'rider', 'admin'].map(role => ({
    role, email: role + '@preview.tomato.test', password: randomBytes(15).toString('base64url'),
  }));
  writeFileSync(file, JSON.stringify({
    accounts, jwt: secret(), webhook: secret(), redis: secret(),
    database: 'tomato_preview_' + randomBytes(6).toString('hex'),
  }), { mode: 0o600, flag: 'wx' });
}
const config = JSON.parse(readFileSync(file, 'utf8'));
if (!/^tomato_preview_[a-f0-9]{12}$/.test(config.database)) throw new Error('Invalid preview database');
const admin = config.accounts.find(a => a.role === 'admin');
// Read only support settings. Never import deployment storage or auth settings.
const support = existsSync('.env') ? parse(readFileSync('.env')) : {};
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '/dev/null', NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '13682',
  DATABASE_URL: 'postgres://127.0.0.1:5432/' + config.database, DATABASE_SSL: 'false',
  REDIS_URL: 'redis://:' + config.redis + '@127.0.0.1:16382',
  ENABLE_EVAL: 'true', TRUST_PROXY: '0', CORS_ORIGIN: '',
  LLM_API_KEY: process.env.LLM_API_KEY ?? support.LLM_API_KEY ?? '',
  LLM_MODEL: process.env.LLM_MODEL || support.LLM_MODEL || '',
  RUN_WORKER_IN_PROCESS: 'false', ADMIN_EMAIL: admin.email, ADMIN_PASSWORD: admin.password,
  JWT_SECRET: config.jwt, PAYMENT_WEBHOOK_SECRET: config.webhook, LOG_LEVEL: 'warn',
});
const root = new pg.Client({ connectionString: 'postgres://127.0.0.1:5432/postgres' });
await root.connect();
try {
  const existing = await root.query('SELECT 1 FROM pg_database WHERE datname = $1', [config.database]);
  if (!existing.rowCount) await root.query('CREATE DATABASE ' + config.database);
} finally {
  await root.end();
}
execFileSync(process.execPath, ['migrations/run.js'], { stdio: 'inherit' });
const { loginUser, registerUser, seedAdmin } = await import('../src/modules/auth/auth.service.js');
const { pool } = await import('../src/config/db.js');
let restaurantId;
try {
  await seedAdmin();
  for (const account of config.accounts) {
    const existing = await pool.query('SELECT role FROM users WHERE email = $1', [account.email]);
    if (!existing.rowCount) await registerUser({ ...account, name: 'Preview ' + account.role });
    const { user } = await loginUser(account);
    if (user.role !== account.role) throw new Error('Preview role mismatch');
    if (user.role === 'restaurant') restaurantId = user.id;
  }
} finally {
  await pool.end();
}
process.env.PREVIEW_RESTAURANT_ID = restaurantId;
writeFileSync(resolve(dir, 'LOGINS.txt'), [
  'Local preview only    http://127.0.0.1:13682', '',
  'Role | Email | Password', ...config.accounts.map(a => [a.role, a.email, a.password].join(' | ')),
  '', 'Restaurant ID    ' + restaurantId, '',
].join('\n'), { mode: 0o600 });

const children = [];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
}
function run(command, args, options = {}) {
  const child = spawn(command, args, { stdio: 'inherit', ...options });
  children.push(child);
  child.on('error', err => { console.error(err.message); stop(1); });
  child.on('exit', () => stop(1));
  return child;
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
const cache = run('redis-server', ['-'], { stdio: ['pipe', 'inherit', 'inherit'], cwd: dir });
cache.stdin.on('error', () => stop(1));
cache.stdin.end(`bind 127.0.0.1
port 16382
requirepass ${config.redis}
maxmemory-policy noeviction
appendonly yes
loglevel warning
`);
await wait(500);
if (!stopping) {
  run(process.execPath, ['src/worker.js']);
  run(process.execPath, ['src/server.js']);
  console.log('Preview starting at http://127.0.0.1:13682  |  Open .tomato-preview/LOGINS.txt for the four accounts.');
}
