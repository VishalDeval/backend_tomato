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

  it('allows public signup and login for all non-admin roles with evaluation disabled', async () => {
    const saved = { isProd: env.isProd, enableEval: env.enableEval };
    Object.assign(env, { isProd: true, enableEval: false });
    try {
      const app = createApp();
      await request(app).post('/api/eval/actors').send({ near: { lat: 28, lng: 77 } }).expect(403);
      const password = 'random-test-only';
      const name = 'Signup test';
      await request(app).post('/api/auth/register')
        .send({ name, role: 'admin', email: 'admin@example.com', password }).expect(400);
      const accounts = {};
      for (const role of ['customer', 'restaurant', 'rider']) {
        const email = crypto.randomUUID() + '@example.com';
        const signup = await request(app).post('/api/auth/register')
          .send({ name, role, email, password }).expect(201);
        const login = await request(app).post('/api/auth/login').send({ email, password }).expect(200);
        const me = await request(app).get('/api/auth/me')
          .set('Authorization', 'Bearer ' + login.body.token).expect(200);
        expect(me.body.user).toMatchObject({ id: signup.body.user.id, role, email });
        accounts[role] = login.body;
      }
      const directory = () => request(app).get('/api/restaurants');
      await directory().expect(401);
      for (const role of ['restaurant', 'rider']) {
        await directory().set('Authorization', 'Bearer ' + accounts[role].token).expect(403);
      }
      const { body } = await directory().set('Authorization', 'Bearer ' + accounts.customer.token).expect(200);
      expect(body.restaurants).toContainEqual({ id: accounts.restaurant.user.id, name });
      for (const role of ['customer', 'rider']) {
        expect(body.restaurants.some(row => row.id === accounts[role].user.id)).toBe(false);
      }
      const ready = await request(app).get('/ready').expect(200);
      expect(ready.body.staffSignup).toBe(true);
      const result = await request(app).get('/missing?token=should-be-private').expect(404);
      expect(result.body.error.message).not.toContain('should-be-private');
    } finally {
      Object.assign(env, saved);
    }
  });
});
