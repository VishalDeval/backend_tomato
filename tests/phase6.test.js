import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import http from 'node:http';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { redis } from '../src/config/redis.js';
import { env } from '../src/config/env.js';
import { RIDERS_GEO_KEY, RIDERS_SEEN_KEY } from '../src/modules/riders/riders.service.js';
import { dispatchOrder } from '../src/modules/dispatch/dispatch.service.js';
import { dispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';

const app = createApp();

function signWebhook(bodyStr) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', env.paymentWebhookSecret).update(`${t}.${bodyStr}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Phase 6: SSE tracking and ETA', () => {
  let server;
  let baseUrl;

  beforeAll(async () => {
    await redis.del(RIDERS_GEO_KEY, RIDERS_SEEN_KEY);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await dispatchQueue.close();
    await pool.end();
    await redis.quit();
  });

  it('streams status, location, and decreasing ETA over SSE', async () => {
    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 28.98, lng: 77.70 },
      });
    const { riders, restaurants, customers } = actorsRes.body;

    // Rider starts far from drop (29.02, 77.74)
    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 28.98, lng: 77.70 });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customers[0].token}`)
      .set('Idempotency-Key', `sse-${Date.now()}`)
      .send({
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Dosa', qty: 1, price: 9000 }],
        drop: { lat: 29.02, lng: 77.74 },
      });
    const orderId = orderRes.body.id;

    const payBody = JSON.stringify({
      id: `evt_sse_${Date.now()}`,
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
      .set('Authorization', `Bearer ${restaurants[0].token}`)
      .send({ status: 'ACCEPTED' });
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurants[0].token}`)
      .send({ status: 'READY' });

    const disp = await dispatchOrder(orderId);
    let offerId = disp.offered;
    if (!offerId) {
      const { rows } = await pool.query(
        `SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1`,
        [orderId]
      );
      offerId = rows[0]?.id;
    }
    expect(offerId).toBeTruthy();

    await request(app)
      .post(`/api/riders/${riders[0].id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${riders[0].token}`);
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ status: 'PICKED_UP' });

    // Connect SSE client using ?token= fallback
    const events = [];
    const sseReq = http.get(`${baseUrl}/api/orders/${orderId}/track?token=${customers[0].token}`);
    await new Promise((resolve) => {
      let buf = '';
      sseReq.on('response', (res) => {
        expect(res.statusCode).toBe(200);
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const block of parts) {
            const lines = block.split('\n');
            const evLine = lines.find((l) => l.startsWith('event: '));
            const dataLine = lines.find((l) => l.startsWith('data: '));
            if (evLine && dataLine) {
              events.push({
                event: evLine.slice(7),
                data: JSON.parse(dataLine.slice(6)),
              });
            }
          }
          if (events.some((e) => e.event === 'eta')) {
            resolve();
          }
        });
      });
    });

    // Rider moves closer to drop (29.02, 77.74)
    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 29.00, lng: 77.72 });

    await new Promise((r) => setTimeout(r, 80));

    await request(app)
      .post(`/api/riders/${riders[0].id}/location`)
      .set('Authorization', `Bearer ${riders[0].token}`)
      .send({ lat: 29.015, lng: 77.735 });

    await new Promise((r) => setTimeout(r, 120));
    sseReq.destroy();

    const statusEvents = events.filter((e) => e.event === 'status');
    const locEvents = events.filter((e) => e.event === 'location');
    const etaEvents = events.filter((e) => e.event === 'eta');

    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
    expect(locEvents.length).toBeGreaterThanOrEqual(2);
    expect(etaEvents.length).toBeGreaterThanOrEqual(3);
    expect(etaEvents[etaEvents.length - 1].data.eta_seconds).toBeLessThan(
      etaEvents[0].data.eta_seconds
    );
  });
});
