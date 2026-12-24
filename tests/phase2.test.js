import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';

const app = createApp();

describe('Phase 2: Orders and state machine', () => {
  let actors;

  beforeAll(async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 2,
      });
    actors = res.body;
  });

  afterAll(async () => {
    await pool.end();
    await redis.quit();
  });

  it('parallel requests with same Idempotency-Key produce exactly one order', async () => {
    const key = `idem-parallel-${Date.now()}`;
    const body = {
      restaurant_id: actors.restaurants[0].id,
      items: [{ name: 'Dosa', qty: 2, price: 9000 }],
      drop: { lat: 28.99, lng: 77.71 },
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${actors.customers[0].token}`)
          .set('Idempotency-Key', key)
          .send(body)
      )
    );

    const ids = new Set(responses.map((r) => r.body.id));
    expect(ids.size).toBe(1);
    expect(responses.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(responses[0].body.total).toBe(18000);
    expect(responses[0].body.status).toBe('PLACED');
  });

  it('same Idempotency-Key with different body returns 422', async () => {
    const key = `idem-mismatch-${Date.now()}`;
    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', qty: 1, price: 9000 }],
        drop: { lat: 28.99, lng: 77.71 },
      });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Idli', qty: 3, price: 5000 }],
        drop: { lat: 28.99, lng: 77.71 },
      });
    expect(second.status).toBe(422);
    expect(second.body.error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('rejects illegal transitions with 409 and enforces ownership with 403', async () => {
    const key = `idem-trans-${Date.now()}`;
    const created = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Dosa', qty: 1, price: 9000 }],
        drop: { lat: 28.99, lng: 77.71 },
      });
    const orderId = created.body.id;

    // Unpaid order cannot be ACCEPTED
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Illegal jump PLACED -> READY
    const jumpReady = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurants[0].token}`)
      .send({ status: 'READY' });
    expect(jumpReady.status).toBe(409);
    expect(jumpReady.body.error.code).toBe('ILLEGAL_TRANSITION');

    // Another customer cannot view the order
    const otherCust = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${actors.customers[1].token}`);
    expect(otherCust.status).toBe(403);
  });

  it('allows customer cancellation only once on a placed order and rejects overflow', async () => {
    const auth = `Bearer ${actors.customers[0].token}`;
    const create = price => request(app).post('/api/orders').set('Authorization', auth)
      .set('Idempotency-Key', crypto.randomUUID()).send({
        restaurant_id: actors.restaurants[0].id, items: [{ name: 'Tea', qty: 2, price }],
        drop: { lat: 28, lng: 77 },
      });
    await create(2147483647).expect(400);
    const { body } = await create(100).expect(201);
    const cancel = () => request(app).post(`/api/orders/${body.id}/status`)
      .set('Authorization', auth).send({ status: 'CANCELLED' });
    await cancel().expect(200);
    await cancel().expect(409);
  });
});
