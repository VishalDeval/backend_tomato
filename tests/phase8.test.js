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
    expect(res.body.source).toBe('fallback');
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

  it('uses Gemini for intent only and never sends order data or the key in the URL', async () => {
    const key = env.llmApiKey;
    env.llmApiKey = 'mock-secret';
    const classify = vi.fn(async () => Response.json({
      candidates: [{ content: { parts: [{ text: 'PAYMENT' }] } }],
    }));
    vi.stubGlobal('fetch', classify);
    try {
      const res = await request(app).post('/api/support/ask')
        .set('Authorization', `Bearer ${actors.customers[0].token}`)
        .send({ question: 'Did I pay for ' + orderId + '?', order_id: orderId }).expect(200);
      expect(res.body).toMatchObject({ source: 'gemini', intent: 'PAYMENT' });
      expect(res.body.answer).toContain('₹90.00');
      expect(res.body.answer).toContain('UNPAID');
      const [url, options] = classify.mock.calls[0];
      expect(url).not.toContain(env.llmApiKey);
      expect(options.headers['x-goog-api-key']).toBe(env.llmApiKey);
      expect(options.body).not.toContain(orderId);
      expect(options.body).not.toContain('Dosa');
      await request(app).post('/api/support/ask')
        .set('Authorization', `Bearer ${actors.customers[1].token}`)
        .send({ question: 'Payment?', order_id: orderId }).expect(200);
      expect(classify).toHaveBeenCalledTimes(1);
    } finally {
      env.llmApiKey = key;
      vi.unstubAllGlobals();
    }
  });

  it('uses local tools when Gemini is unavailable', async () => {
    const key = env.llmApiKey;
    env.llmApiKey = 'mock-secret';
    vi.stubGlobal('fetch', async () => new Response(null, { status: 429 }));
    try {
      for (const [question, expected] of [
        ['What did I order?', 'Dosa'], ['Why is it late?', 'PAYMENT_PENDING'],
        ['When will it arrive?', 'Waiting for payment'], ['List my orders', orderId],
      ]) {
        const res = await request(app).post('/api/support/ask')
          .set('Authorization', `Bearer ${actors.customers[0].token}`).send({ question }).expect(200);
        expect(res.body.source).toBe('fallback');
        expect(res.body.answer).toContain(expected);
      }
    } finally {
      env.llmApiKey = key;
      vi.unstubAllGlobals();
    }
  });
});
