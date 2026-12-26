import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { env } from '../src/config/env.js';

const app = createApp();

function signPayload(payloadStr, timestampSec, secret = env.paymentWebhookSecret) {
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${payloadStr}`)
    .digest('hex');
  return `t=${timestampSec},v1=${v1}`;
}

describe('Phase 3: Payment webhook', () => {
  let actors;
  let orderId;

  beforeAll(async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 0,
        restaurants: 1,
        customers: 2,
        near: { lat: 28.98, lng: 77.70 },
      });
    actors = res.body;

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', `pay-test-${Date.now()}`)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', qty: 2, price: 9000 }],
        drop: { lat: 28.99, lng: 77.71 },
      });
    orderId = orderRes.body.id;
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  it('rejects forged signature with 401', async () => {
    const body = JSON.stringify({
      id: `evt_forged_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 18000 },
    });
    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`)
      .send(body);

    expect(res.status).toBe(401);
  });

  it('rejects stale timestamp (> 5 min) with 401', async () => {
    const body = JSON.stringify({
      id: `evt_stale_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 18000 },
    });
    const staleT = Math.floor(Date.now() / 1000) - 400;
    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signPayload(body, staleT))
      .send(body);

    expect(res.status).toBe(401);
  });

  it('rejects wrong amount with 422', async () => {
    const body = JSON.stringify({
      id: `evt_wrong_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 9999 },
    });
    const nowT = Math.floor(Date.now() / 1000);
    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signPayload(body, nowT))
      .send(body);

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
  });

  it('marks order paid on valid webhook and returns duplicate:true on replay', async () => {
    const evtId = `evt_ok_${Date.now()}`;
    const body = JSON.stringify({
      id: evtId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 18000 },
    });
    const nowT = Math.floor(Date.now() / 1000);
    const sig = signPayload(body, nowT);

    const first = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(body);
    expect(first.status).toBe(200);
    expect(first.body.payment_status).toBe('PAID');

    // Duplicate event
    const second = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(body);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);

    // Restaurant can now ACCEPT the order
    const accept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'ACCEPTED' });
    expect(accept.status).toBe(200);
    expect(accept.body.status).toBe('ACCEPTED');
  });

  it('restricts demo payment to the customer who owns the order', async () => {
    const pay = () => request(app).post('/api/eval/pay').send({ order_id: orderId });
    await pay().expect(401);
    await pay().set('Authorization', `Bearer ${actors.restaurants[0].token}`).expect(403);
    await pay().set('Authorization', `Bearer ${actors.customers[1].token}`).expect(404);
    await pay().set('Authorization', `Bearer ${actors.customers[0].token}`).expect(200);
  });

  it('requires a confirmed payment and applies parallel mock checkouts once without eval', async () => {
    const previous = env.enableEval;
    env.enableEval = false;
    try {
      const owner = actors.customers[0].token;
      const restaurant = actors.restaurants[0];
      const create = async () => {
        const res = await request(app).post('/api/orders')
          .set('Authorization', 'Bearer ' + owner).set('Idempotency-Key', crypto.randomUUID())
          .send({ restaurant_id: restaurant.id, items: [{ name: 'Dosa', qty: 2, price: 9000 }],
            drop: { lat: 28.99, lng: 77.71 } }).expect(201);
        return res.body.id;
      };
      const id = await create();
      const accept = () => request(app).post('/api/orders/' + id + '/status')
        .set('Authorization', 'Bearer ' + restaurant.token).send({ status: 'ACCEPTED' });
      const pay = (token = owner, target = id) => request(app).post('/api/payments/mock')
        .set('Authorization', 'Bearer ' + token).send({ order_id: target });
      await request(app).post('/api/eval/pay').set('Authorization', 'Bearer ' + owner).send({ order_id: id }).expect(403);
      await request(app).post('/api/payments/mock').send({ order_id: id }).expect(401);
      await pay(restaurant.token).expect(403);
      await pay(actors.customers[1].token).expect(404);
      await request(app).post('/api/payments/mock').set('Authorization', 'Bearer ' + owner)
        .send({ order_id: id, amount: 1 }).expect(400);
      await accept().expect(409);
      const responses = await Promise.all(Array.from({ length: 8 }, () => pay().expect(200)));
      expect(responses.filter(r => !r.body.duplicate)).toHaveLength(1);
      expect(responses.every(r => r.body.payment_status === 'PAID')).toBe(true);
      await accept().expect(200);
      await pay().expect(200);
      const events = await pool.query('SELECT amount FROM payment_events WHERE order_id = $1', [id]);
      expect(events.rows).toEqual([{ amount: 18000 }]);
      const timeline = await pool.query("SELECT id FROM order_events WHERE order_id = $1 AND meta->>'event' = 'PAYMENT_SUCCEEDED'", [id]);
      expect(timeline.rowCount).toBe(1);
      const cancelled = await create();
      await request(app).post('/api/orders/' + cancelled + '/status')
        .set('Authorization', 'Bearer ' + owner).send({ status: 'CANCELLED' }).expect(200);
      await pay(owner, cancelled).expect(409);
    } finally {
      env.enableEval = previous;
    }
  });
});
