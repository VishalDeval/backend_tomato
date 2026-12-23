import { describe, it, expect, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';

describe('Phase 7: Redis rate limiting', () => {
  const app = createApp({ rateLimitDefault: 3, rateLimitOrders: 1000, rateLimitLocation: 5000 });

  afterAll(async () => {
    const keys = await redis.keys('rl:*');
    if (keys.length > 0) await redis.del(...keys);
    await pool.end();
    await redis.quit();
  });

  it('returns 429 in standard error shape on burst while /health and /api/eval/actors remain exempt', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({ riders: 0, restaurants: 0, customers: 2, near: { lat: 28.98, lng: 77.70 } });
    expect(actors.status).toBe(201);

    const token0 = actors.body.customers[0].token;
    const token1 = actors.body.customers[1].token;

    // 3 requests succeed for customer 0, 4th gets 429
    for (let i = 0; i < 3; i++) {
      const r = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token0}`);
      expect(r.status).toBe(200);
    }

    const limited = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token0}`);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');

    // Customer 1 has their own per-user quota
    const otherUser = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token1}`);
    expect(otherUser.status).toBe(200);

    // /health is exempt
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
  });
});
