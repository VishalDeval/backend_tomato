import crypto from 'node:crypto';
import 'dotenv/config';
import { pool } from '../src/config/db.js';

const BASE_URL = process.env.SIM_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`;
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number(process.env.SIM_RIDERS || 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS || 200);
const DURATION_MS = Number(process.env.SIM_DURATION_MS || 120_000);

function signWebhook(bodyStr) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${bodyStr}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && typeof body !== 'string') {
    h['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${data.error?.code}`);
  return { status: res.status, data };
}

async function main() {
  console.log(`Starting simulation: ${NUM_RIDERS} riders, ${NUM_ORDERS} orders over ${DURATION_MS}ms against ${BASE_URL}`);

  const actorsRes = await api('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: 10,
      customers: 30,
      near: { lat: 28.98, lng: 77.70 },
      rider_capacity: 2,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create eval actors: ${JSON.stringify(actorsRes)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;
  const riderState = riders.map((r) => ({
    ...r,
    lat: 28.98 + (Math.random() - 0.5) * 0.02,
    lng: 77.70 + (Math.random() - 0.5) * 0.02,
    activeOrders: new Map(), // orderId -> stage ('PICKUP' | 'DELIVER')
  }));

  let running = true;
  let deliveredCount = 0;

  // Rider loop: ping every 5s, poll offers, accept, pick up, deliver
  const riderLoop = async (rider) => {
    while (running) {
      const tick = Date.now();
      rider.lat += (Math.random() - 0.5) * 0.002;
      rider.lng += (Math.random() - 0.5) * 0.002;
      await api(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat: rider.lat, lng: rider.lng },
      });

      const offersRes = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
      for (const off of offersRes.data.offers || []) {
        const acc = await api(`/api/riders/${rider.id}/offers/${off.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        });
        if (acc.status === 200) {
          rider.activeOrders.set(off.order_id, 'PICKUP');
        }
      }

      for (const [orderId, stage] of rider.activeOrders.entries()) {
        if (stage === 'PICKUP') {
          const p = await api(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'PICKED_UP' },
          });
          if (p.status === 200) {
            rider.activeOrders.set(orderId, 'DELIVER');
          }
        } else if (stage === 'DELIVER') {
          const d = await api(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: rider.token,
            body: { status: 'DELIVERED' },
          });
          if (d.status === 200) {
            rider.activeOrders.delete(orderId);
            deliveredCount++;
          }
        }
      }

      await new Promise((r) => setTimeout(r, Math.max(0, tick + 5000 - Date.now())));
    }
  };

  const riderPromises = riderState.map((r) => riderLoop(r));

  // Order generator: NUM_ORDERS spread across DURATION_MS
  const intervalMs = Math.max(10, Math.floor(DURATION_MS / NUM_ORDERS));
  const createdOrderIds = [];

  for (let i = 0; i < NUM_ORDERS; i++) {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];

    const createRes = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${Date.now()}-${i}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Dosa', qty: 1, price: 9000 }],
        drop: {
          lat: 28.98 + (Math.random() - 0.5) * 0.02,
          lng: 77.70 + (Math.random() - 0.5) * 0.02,
        },
      },
    });
    if (createRes.status !== 201 && createRes.status !== 200) {
      throw new Error(`Order create failed: ${JSON.stringify(createRes)}`);
    }
    const orderId = createRes.data.id;
    createdOrderIds.push(orderId);

    const payBody = JSON.stringify({
      id: `evt_sim_${Date.now()}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 9000 },
    });
    await api('/api/payments/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhook(payBody),
      },
      body: payBody,
    });

    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });

    await new Promise((r) => setTimeout(r, intervalMs));
  }

  // Allow remaining active deliveries to drain for 15s
  await new Promise((r) => setTimeout(r, 15_000));
  running = false;
  await Promise.all(riderPromises);

  // Replay assignment and release events in sequence. A final counter alone
  // would miss a rider who exceeded capacity and then finished all deliveries.
  const { rows: capViolations } = await pool.query(`
    WITH loads AS (
      SELECT o.rider_id, sum(CASE WHEN e.meta->>'event' = 'OFFER_ACCEPTED' THEN 1 ELSE -1 END)
        OVER (PARTITION BY o.rider_id ORDER BY e.id) AS active
      FROM order_events e JOIN orders o ON o.id = e.order_id
      WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS NOT NULL
        AND (e.meta->>'event' = 'OFFER_ACCEPTED' OR e.to_status IN ('DELIVERED','CANCELLED'))
    )
    SELECT DISTINCT rider_id FROM loads JOIN riders ON user_id = rider_id
    WHERE active < 0 OR active > capacity
  `, [createdOrderIds]);
  const { rows: assignmentViolations } = await pool.query(`
    SELECT o.id FROM orders o
    LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
    WHERE o.id = ANY($1::uuid[])
    GROUP BY o.id
    HAVING COUNT(f.id) <> COUNT(DISTINCT o.rider_id) OR bool_or(f.rider_id <> o.rider_id)
  `, [createdOrderIds]);
  const { rows: activeViolations } = await pool.query(`
    SELECT r.user_id FROM riders r LEFT JOIN orders o
      ON o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
    WHERE r.user_id = ANY($1::uuid[])
    GROUP BY r.user_id HAVING r.active_orders <> COUNT(o.id) OR COUNT(o.id) > r.capacity
  `, [riders.map(r => r.id)]);
  const { rows: statusSummary } = await pool.query(
    `SELECT status, COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) GROUP BY status`,
    [createdOrderIds]
  );

  // Database timestamps avoid comparing API and worker clocks.
  const { rows: [dispatchTiming] } = await pool.query(`
    WITH times AS (
      SELECT order_id,
        min(created_at) FILTER (WHERE from_status = 'ACCEPTED' AND to_status = 'READY') AS ready,
        min(created_at) FILTER (WHERE meta->>'event' = 'OFFER_CREATED') AS offered,
        min(created_at) FILTER (WHERE meta->>'event' = 'OFFER_ACCEPTED') AS accepted
      FROM order_events WHERE order_id = ANY($1::uuid[]) GROUP BY order_id
    )
    SELECT count(*)::int AS measured,
      round(extract(epoch FROM percentile_disc(0.95) WITHIN GROUP (ORDER BY offered - ready)) * 1000) AS offer_p95_ms,
      round(extract(epoch FROM max(offered - ready)) * 1000) AS offer_max_ms,
      round(extract(epoch FROM percentile_disc(0.95) WITHIN GROUP (ORDER BY accepted - ready)) * 1000) AS accepted_p95_ms
    FROM times WHERE ready IS NOT NULL AND offered IS NOT NULL AND accepted IS NOT NULL
  `, [createdOrderIds]);

  console.log('Simulation summary:', {
    dispatchTiming,
    created: createdOrderIds.length,
    deliveredByLoop: deliveredCount,
    statusSummary,
    assignmentViolations: assignmentViolations.length,
    capViolations: capViolations.length,
    activeViolations: activeViolations.length,
  });

  if (deliveredCount !== NUM_ORDERS || statusSummary.find(row => row.status === 'DELIVERED')?.cnt !== NUM_ORDERS) {
    throw new Error('Simulation did not deliver every order within the drain period');
  }
  if (dispatchTiming.measured !== NUM_ORDERS) throw new Error("Missing dispatch event history");
  if (assignmentViolations.length || capViolations.length > 0 || activeViolations.length > 0) {
    throw new Error('Invariant violation detected!');
  }
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool.end();
  process.exit(1);
});
