import { vi, describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { env } from '../src/config/env.js';
import { seedAdmin } from '../src/modules/auth/auth.service.js';

const app = createApp();

describe('Phase 8: AI support and ops delays', () => {
  let actors;
  let adminToken;
  let orderId;

  beforeAll(async () => {
    await seedAdmin();
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: env.adminEmail, password: env.adminPassword });
    adminToken = adminLogin.body.token;

    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 0,
        restaurants: 1,
        customers: 2,
        near: { lat: 28.98, lng: 77.70 },
      });
    actors = actorsRes.body;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', `sup-${Date.now()}`)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', qty: 1, price: 9000 }],
        drop: { lat: 28.99, lng: 77.71 },
      });
    orderId = orderRes.body.id;
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  it('answers customer support from DB tool data and returns not found for unknown/other order', async () => {
    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .send({ question: 'What is my order status?', order_id: orderId });

    expect(res.status).toBe(200);
    expect(res.body.answer).toContain('PLACED');
    expect(res.body.answer).toContain('PAYMENT_PENDING');
    expect(res.body.data.order.id).toBe(orderId);

    // Other customer cannot see this order
    const otherRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${actors.customers[1].token}`)
      .send({ question: 'Where is this order?', order_id: orderId });

    expect(otherRes.status).toBe(200);
    expect(otherRes.body.answer.toLowerCase()).toContain('not found');
    expect(otherRes.body.data.order).toBeNull();
  });

  it('exposes delay counts to admin on GET /api/ops/delays and blocks non-admin', async () => {
    const forbidden = await request(app)
      .get('/api/ops/delays')
      .set('Authorization', `Bearer ${actors.customers[0].token}`);
    expect(forbidden.status).toBe(403);

    const ok = await request(app)
      .get('/api/ops/delays')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.counts.PAYMENT_PENDING).toBeGreaterThanOrEqual(1);
  });

  it('never displays invented model text even when a key is configured', async () => {
    const key = env.llmApiKey;
    env.llmApiKey = 'mock';
    vi.stubGlobal('fetch', async () => Response.json({
      candidates: [{ content: { parts: [{ text: 'Your order is DELIVERED.' }] } }],
    }));
    try {
      const res = await request(app).post('/api/support/ask')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .send({ question: 'Why is it late?' }).expect(200);
      expect(res.body.answer).toContain('PAYMENT_PENDING');
      expect(res.body.answer).toContain('PLACED');
      expect(res.body.answer).not.toContain('DELIVERED');
    } finally {
      env.llmApiKey = key;
      vi.unstubAllGlobals();
    }
  });
});
