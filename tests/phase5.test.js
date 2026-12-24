import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { env } from '../src/config/env.js';
import { RIDERS_GEO_KEY, RIDERS_SEEN_KEY } from '../src/modules/riders/riders.service.js';
import { dispatchOrder, expireOffer } from '../src/modules/dispatch/dispatch.service.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';

const app = createApp();

function signWebhook(bodyStr) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', env.paymentWebhookSecret).update(`${t}.${bodyStr}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function createPaidReadyOrder(customerToken, restaurantToken, restaurantId, idx) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', `p5-${Date.now()}-${idx}-${Math.random()}`)
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Dosa', qty: 1, price: 9000 }],
      drop: { lat: 29.01, lng: 77.73 },
    });
  const orderId = orderRes.body.id;

  const payBody = JSON.stringify({
    id: `evt_p5_${Date.now()}_${idx}_${Math.random()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 9000 },
  });
  await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhook(payBody))
    .send(payBody);

  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'ACCEPTED' });

  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'READY' });

  return orderId;
}

describe('Phase 5: Dispatch and concurrency', () => {
  afterAll(async () => {
    await dispatchQueue.close();
    await pool.end();
    await redis.quit();
  });

  it('20 parallel accepts on one offer: exactly one 200, rest 409', async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 2,
      });
    const { riders, restaurants, customers } = actorsRes.body;

    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 28.98, lng: 77.70 });

    const orderId = await createPaidReadyOrder(
      customers[0].token,
      restaurants[0].token,
      restaurants[0].id,
      1
    );

    await dispatchOrder(orderId);

    const offersRes = await request(app)
      .get(`/api/riders/${riders[0].id}/offers`)
      .set('Authorization', `Bearer ${riders[0].token}`);
    expect(offersRes.status).toBe(200);
    expect(offersRes.body.offers).toHaveLength(1);
    expect(Object.keys(offersRes.body.offers[0]).sort()).toEqual(['offer_id', 'order_id']);
    const offerId = offersRes.body.offers[0].offer_id;

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app)
          .post(`/api/riders/${riders[0].id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${riders[0].token}`)
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(19);
  });

  it('one rider flooded with 5 orders never exceeds capacity=2', async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 2,
      });
    const { riders, restaurants, customers } = actorsRes.body;

    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 28.98, lng: 77.70 });

    const orderIds = [];
    for (let i = 0; i < 5; i++) {
      orderIds.push(
        await createPaidReadyOrder(customers[0].token, restaurants[0].token, restaurants[0].id, 10 + i)
      );
    }

    // Even when the newest job runs first, protect the two oldest waiting orders.
    expect(await dispatchOrder(orderIds.at(-1))).toEqual({ requeued: 'surge_priority' });
    await Promise.all(orderIds.map((id) => dispatchOrder(id)));
    // SKIP LOCKED can defer one job until the rider reservation commits.
    await dispatchOrder(orderIds[0]);
    await dispatchOrder(orderIds[1]);

    const offersRes = await request(app)
      .get(`/api/riders/${riders[0].id}/offers`)
      .set('Authorization', `Bearer ${riders[0].token}`);
    expect(offersRes.body.offers.map(o => o.order_id).sort()).toEqual(orderIds.slice(0, 2).sort());

    // Accept the 2 offers
    for (const off of offersRes.body.offers) {
      const acc = await request(app)
        .post(`/api/riders/${riders[0].id}/offers/${off.offer_id}/accept`)
        .set('Authorization', `Bearer ${riders[0].token}`);
      expect(acc.status).toBe(200);
    }

    // Check DB capacity invariant
    const { rows: violations } = await pool.query(`
      SELECT rider_id FROM orders o JOIN riders r ON r.user_id = o.rider_id
      WHERE o.status IN ('READY','PICKED_UP')
      GROUP BY rider_id, r.capacity HAVING COUNT(*) > r.capacity
    `);
    expect(violations).toHaveLength(0);
  });

  it('keeps two rider deliveries independent through pickup and delivery', async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    const near = { lat: 29, lng: 78 };
    const { body: { riders, restaurants, customers } } = await request(app)
      .post('/api/eval/actors').send({ riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 }).expect(201);
    const rider = riders[0];
    const auth = `Bearer ${rider.token}`;
    const list = user => request(app).get('/api/orders/active').set('Authorization', `Bearer ${user.token}`);
    const change = (id, status) => request(app).post(`/api/orders/${id}/status`)
      .set('Authorization', auth).send({ status }).expect(200);
    await request(app).post(`/api/riders/${rider.id}/location`).set('Authorization', auth).send(near).expect(200);
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const id = await createPaidReadyOrder(customers[0].token, restaurants[0].token, restaurants[0].id, i);
      const { offered } = await dispatchOrder(id);
      await request(app).post(`/api/riders/${rider.id}/offers/${offered}/accept`).set('Authorization', auth).expect(200);
      ids.push(id);
    }
    const { body: { location, orders } } = await list(rider).expect(200);
    expect(orders.map(o => o.route.stop).sort()).toEqual([1, 2]);
    expect(orders[0].route.stops).toEqual(orders[1].route.stops);
    expect([...orders[0].route.stops].sort()).toEqual([...ids].sort());
    expect(location.lat).toBeCloseTo(near.lat, 4);
    expect(location.lng).toBeCloseTo(near.lng, 4);
    const active = async () => (await list(rider).expect(200)).body.orders.map(o => [o.id, o.status]);
    expect(await active()).toEqual(ids.map(id => [id, 'READY']));
    expect((await list(riders[1]).expect(200)).body.orders).toEqual([]);
    await list(customers[0]).expect(403);
    await change(ids[0], 'PICKED_UP');
    expect(await active()).toEqual([[ids[0], 'PICKED_UP'], [ids[1], 'READY']]);
    await change(ids[1], 'PICKED_UP');
    await change(ids[1], 'DELIVERED');
    expect(await active()).toEqual([[ids[0], 'PICKED_UP']]);
    expect((await list(rider)).body.orders[0].route).toBeUndefined();
    await change(ids[0], 'DELIVERED');
    expect(await active()).toEqual([]);
  });

  it('expires offer and re-dispatches to next nearest rider', async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
        rider_capacity: 2,
      });
    const { riders, restaurants, customers } = actorsRes.body;

    // Rider 0 is closer than Rider 1
    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 28.98, lng: 77.70 });
    await request(app)
      .post(`/api/riders/${riders[1].id}/location`)
      .set('Authorization', `Bearer ${riders[1].token}`)
      .send({ lat: 29.01, lng: 77.73 });

    const orderId = await createPaidReadyOrder(
      customers[0].token,
      restaurants[0].token,
      restaurants[0].id,
      99
    );

    const first = await dispatchOrder(orderId);
    let firstOfferId = first.offered;
    if (!firstOfferId) {
      const { rows } = await pool.query(
        `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1`,
        [orderId]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].rider_id).toBe(riders[0].id);
      firstOfferId = rows[0].id;
    } else {
      expect(first.riderId).toBe(riders[0].id);
    }

    expect(await expireOffer(firstOfferId, orderId)).toBe(false);
    await pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1", [firstOfferId]);
    const expired = await expireOffer(firstOfferId, orderId);
    expect(expired).toBe(true);

    const second = await dispatchOrder(orderId);
    if (second.riderId) {
      expect(second.riderId).toBe(riders[1].id);
    } else {
      const { rows } = await pool.query(
        `SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1`,
        [orderId]
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].rider_id).toBe(riders[1].id);
    }

    // A second pass must rotate again instead of repeatedly offering rider 0.
    for (const rider of riders) {
      await pool.query("UPDATE offers SET expires_at = now() WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
      expect((await dispatchOrder(orderId)).riderId).toBe(rider.id);
    }
  });

  it.runIf(process.env.TEST_REAL_EXPIRY === 'true')('worker reoffers after 30 seconds without a sweep', async () => {
    const { startDispatchWorker } = await import('../src/modules/dispatch/dispatch.worker.js');
    const near = { lat: -20, lng: 45 };
    const { body: { riders, restaurants, customers } } = await request(app)
      .post('/api/eval/actors').send({ riders: 2, restaurants: 1, customers: 1, near }).expect(201);
    for (const [i, rider] of riders.entries()) {
      await request(app).post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`).send({ ...near, lat: near.lat + i * 0.04 }).expect(200);
    }
    const worker = startDispatchWorker();
    try {
      const id = await createPaidReadyOrder(customers[0].token, restaurants[0].token, restaurants[0].id, 100);
      const deadline = Date.now() + 37000;
      let offers = [];
      while (Date.now() < deadline && offers.length < 2) {
        await new Promise(resolve => setTimeout(resolve, 250));
        offers = (await pool.query('SELECT * FROM offers WHERE order_id = $1 ORDER BY created_at', [id])).rows;
      }
      expect(offers.map(o => [o.rider_id, o.status])).toEqual([
        [riders[0].id, 'EXPIRED'], [riders[1].id, 'PENDING'],
      ]);
      expect(offers[1].created_at.getTime()).toBeGreaterThanOrEqual(offers[0].expires_at.getTime());
    } finally {
      await worker.close();
    }
  }, 42000);
});
