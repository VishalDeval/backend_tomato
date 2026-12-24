import { afterAll, describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import request from 'supertest';
import { env } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { redis } from '../src/config/redis.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { pool } from '../src/config/db.js';

describe('Production defaults', () => {
  afterAll(async () => {
    await dispatchQueue.close();
    await redis.quit();
    await pool.end();
  });

  it('rejects evaluation secrets and wildcard origins on a public deployment', () => {
    const result = spawnSync(process.execPath, ['src/config/env.js'], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'production', ENABLE_EVAL: 'false',
        JWT_SECRET: 'short', PAYMENT_WEBHOOK_SECRET: 'short', CORS_ORIGIN: '*' },
    });
    expect(result.status).toBe(1);
    for (const key of ['JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET', 'CORS']) expect(result.stderr).toContain(key);
  });

  it('blocks public staff creation and actor generation without evaluation mode', async () => {
    const saved = { isProd: env.isProd, enableEval: env.enableEval };
    Object.assign(env, { isProd: true, enableEval: false });
    try {
      const app = createApp();
      await request(app).post('/api/eval/actors').send({ near: { lat: 28, lng: 77 } }).expect(403);
      for (const role of ['restaurant', 'rider']) {
        await request(app).post('/api/auth/register')
          .send({ name: 'Staff', role, email: 'staff@example.com', password: 'random-test-only' }).expect(403);
      }
      const result = await request(app).get('/missing?token=should-be-private').expect(404);
      expect(result.body.error.message).not.toContain('should-be-private');
    } finally {
      Object.assign(env, saved);
    }
  });
});
