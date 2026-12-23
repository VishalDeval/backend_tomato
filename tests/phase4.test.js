import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import {
  nearestRiders,
  sweepStaleRiders,
  updateRiderLocation,
  RIDERS_GEO_KEY,
  RIDERS_SEEN_KEY,
} from '../src/modules/riders/riders.service.js';

const app = createApp();

describe('Phase 4: Rider locations', () => {
  let actors;

  beforeAll(async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 0,
        customers: 0,
        near: { lat: 28.98, lng: 77.70 },
      });
    actors = res.body;
  });

  afterAll(async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    await pool.end();
    await redis.quit();
  });

  it('orders nearest riders correctly and enforces rider ownership', async () => {
    const r0 = actors.riders[0];
    const r1 = actors.riders[1];

    // r0 tries to update r1's location -> 403
    const forbidden = await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r0.token}`)
      .send({ lat: 28.98, lng: 77.70 });
    expect(forbidden.status).toBe(403);

    // r0 is closer (28.981, 77.701), r1 is farther (28.995, 77.715)
    const ok0 = await request(app)
      .post(`/api/riders/${r0.id}/location`)
      .set('Authorization', `Bearer ${r0.token}`)
      .send({ lat: 28.981, lng: 77.701 });
    expect(ok0.status).toBe(200);

    const ok1 = await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: 28.995, lng: 77.715 });
    expect(ok1.status).toBe(200);

    const nearest = await nearestRiders(28.98, 77.70, 10);
    expect(nearest.map((r) => r.riderId)).toEqual([r0.id, r1.id]);
    expect(nearest[0].distanceKm).toBeLessThan(nearest[1].distanceKm);
  });

  it('removes silent riders after 60 seconds via sweeper', async () => {
    const r2 = actors.riders[2];
    const oldTime = Date.now() - 65_000;
    await updateRiderLocation(r2.id, 28.98, 77.70, oldTime);

    // Even before sweep, nearestRiders filters out stale riders
    const beforeSweep = await nearestRiders(28.98, 77.70, 10);
    expect(beforeSweep.find((r) => r.riderId === r2.id)).toBeUndefined();

    const swept = await sweepStaleRiders();
    expect(swept).toBeGreaterThanOrEqual(1);

    const score = await redis.zscore(RIDERS_SEEN_KEY, r2.id);
    expect(score).toBeNull();
  });
});
