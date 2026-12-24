import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { redis } from '../src/config/redis.js';
import { pool } from '../src/config/db.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { planRoutes } from '../src/modules/dispatch/routes.js';
import { computeOrderEtaSeconds } from '../src/modules/tracking/tracking.service.js';

const app = createApp();
afterAll(async () => {
  await dispatchQueue.close();
  await pool.end();
  await redis.quit();
});

describe('Evaluation contract', () => {
  it('documents the method and path of each required endpoint', async () => {
    const { body } = await request(app).get('/docs/openapi.json').expect(200);
    for (const path of [
      'orders', 'orders/{id}/status', 'riders/{id}/location', 'riders/{id}/offers/{offerId}/accept',
      'eval/actors', 'payments/webhook', 'support/ask',
    ]) expect(body.paths['/api/' + path]?.post).toBeDefined();
    for (const path of ['orders/{id}', 'orders/{id}/track', 'riders/{id}/offers', 'ops/delays']) {
      expect(body.paths['/api/' + path]?.get).toBeDefined();
    }
  });

  it('preserves actor keys, order totals, authenticated offers and an empty inbox', async () => {
    const { body } = await request(app).post('/api/eval/actors')
      .send({ riders: 2, restaurants: 1, customers: 1, near: { lat: 28, lng: 77 }, rider_capacity: 2 }).expect(201);
    expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    const actor = { id: expect.any(String), token: expect.any(String) };
    expect(body.customers).toEqual([actor]);
    expect(body.restaurants).toEqual([actor]);
    expect(body.riders).toEqual([{ ...actor, capacity: 2 }, { ...actor, capacity: 2 }]);
    const inbox = '/api/riders/' + body.riders[0].id + '/offers';
    await request(app).get(inbox).set('Authorization', 'Bearer ' + body.riders[0].token).expect(200, { offers: [] });
    await request(app).get(inbox).set('Authorization', 'Bearer ' + body.riders[1].token).expect(403);
    const auth = 'Bearer ' + body.customers[0].token;
    const created = await request(app).post('/api/orders').set('Authorization', auth)
      .set('Idempotency-Key', crypto.randomUUID()).send({
        restaurantId: body.restaurants[0].id, items: [{ name: 'Test', qty: 2, price: 45 }],
        drop: { lat: 28, lng: 77 }, total: 1,
      }).expect(201);
    const read = await request(app).get('/api/orders/' + created.body.id).set('Authorization', auth).expect(200);
    for (const response of [created, read]) {
      expect(response.body).toMatchObject({ id: created.body.id, status: 'PLACED', total: 90 });
    }
  });
});

it('plans a common pickup and a two-stop ETA only for compatible drops', () => {
  const origin = { lat: 0, lng: 0 };
  const first = { id: 'a', rider_id: 'r', restaurant_id: 'k', rest_lat: 0, rest_lng: 0,
    status: 'PICKED_UP', drop_lat: 0.005, drop_lng: 0 };
  const second = { ...first, id: 'b', drop_lat: 0, drop_lng: 0.01 };
  const plans = planRoutes([second, first]);
  expect(plans.get('b').stops).toEqual(['a', 'b']);
  expect(computeOrderEtaSeconds(second, origin, origin, plans.get('b').via))
    .toBeGreaterThan(computeOrderEtaSeconds(second, origin, origin));
  for (const change of [{ restaurant_id: 'other' }, { rider_id: 'other' }, { drop_lat: 1 }]) {
    expect(planRoutes([first, { ...second, ...change }]).size).toBe(0);
  }
});
