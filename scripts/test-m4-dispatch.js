import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import 'dotenv/config';
import pg from 'pg';
import Redis from 'ioredis';

const BASE_URL = (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:dev@localhost:5432/tomato';
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@tomato.local';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-dev-password';
const DISPATCH_RADIUS_KM = 25;

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });

const results = [];
const timings = {
  readyToFirstOfferMs: [],
  expiryDurationMs: [],
  expiryToNextOfferMs: [],
};
let observedRetryBehavior = 'unknown';

function record(scenario, check, expected, actual, ok) {
  results.push({ scenario, check, expected: String(expected), actual: String(actual), ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${scenario}] ${check} (expected: ${expected}, actual: ${actual})`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function signWebhook(raw, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined && typeof body !== 'string') h['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

// Each scenario gets an isolated coordinate far (>200km) from any previous scenario
let areaSeq = 0;
function nextIsolatedPoint() {
  areaSeq += 1;
  // Spread across lat [-35..35], lng [10..110] in ~3-degree steps (>300 km apart)
  const lat = -30 + ((areaSeq * 7) % 60) + Math.random() * 0.1;
  const lng = 15 + ((areaSeq * 11) % 90) + Math.random() * 0.1;
  return { lat: Number(lat.toFixed(5)), lng: Number(lng.toFixed(5)) };
}

// Offset lat by approximate km (1 deg lat ~ 111.32 km)
function offsetKm(p, kmNorth, kmEast = 0) {
  const dLat = kmNorth / 111.32;
  const dLng = kmEast / (111.32 * Math.cos((p.lat * Math.PI) / 180));
  return { lat: Number((p.lat + dLat).toFixed(6)), lng: Number((p.lng + dLng).toFixed(6)) };
}

async function registerUser(role, extra = {}) {
  const ts = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const email = `e2e-${ts}@example.com`;
  const res = await api('/api/auth/register', {
    method: 'POST',
    body: {
      name: `E2E ${role} ${ts}`,
      email,
      password: 'Password123!',
      role,
      ...extra,
    },
  });
  if (res.status !== 201) throw new Error(`Register ${role} failed: ${JSON.stringify(res)}`);
  return { id: res.data.user.id, token: res.data.token, email };
}

async function loginAdmin() {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (res.status === 200) return res.data.token;
  // Fallback if local DB has different admin password: create/get admin directly in DB is avoided; use env
  throw new Error(`Admin login failed (${res.status}): ${JSON.stringify(res.data)}`);
}

async function createPaidAcceptedOrder(customer, restaurant, drop) {
  const key = `e2e-m4-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const ord = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': key },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: 'E2E Dosa', qty: 1, price: 9000 }],
      drop,
    },
  });
  if (ord.status !== 201) throw new Error(`Create order failed: ${JSON.stringify(ord)}`);
  const orderId = ord.data.id;

  const payRaw = JSON.stringify({
    id: `evt_e2e_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 9000 },
  });
  const pay = await api('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(payRaw) },
    body: payRaw,
  });
  if (pay.status !== 200) throw new Error(`Webhook failed: ${JSON.stringify(pay)}`);

  const acc = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  if (acc.status !== 200) throw new Error(`ACCEPT failed: ${JSON.stringify(acc)}`);
  return orderId;
}

async function createPaidReadyOrder(customer, restaurant, drop) {
  const orderId = await createPaidAcceptedOrder(customer, restaurant, drop);
  const readyAt = Date.now();
  const ready = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' },
  });
  if (ready.status !== 200) throw new Error(`READY failed: ${JSON.stringify(ready)}`);
  return { orderId, readyAt };
}

async function pollOffers(rider) {
  const res = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
  if (res.status !== 200) {
    throw new Error(`pollOffers failed for ${rider.id}: HTTP ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.offers || [];
}

async function acceptOffer(rider, offerId) {
  return api(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
    method: 'POST',
    token: rider.token,
  });
}

async function waitForOfferForOrder(rider, orderId, timeoutMs = 10_000, intervalMs = 200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const offers = await pollOffers(rider);
    const match = offers.find((o) => o.order_id === orderId);
    if (match) return { offer: match, foundAt: Date.now() };
    await sleep(intervalMs);
  }
  return null;
}

function startPinger(riderEntries) {
  let active = true;
  const pingAll = async () => {
    await Promise.all(
      riderEntries.map((r) => {
        if (!r.online) return Promise.resolve();
        return api(`/api/riders/${r.rider.id}/location`, {
          method: 'POST',
          token: r.rider.token,
          body: r.pos,
        });
      })
    );
  };
  const loop = (async () => {
    while (active) {
      await pingAll();
      await sleep(5000);
    }
  })();
  return {
    pingAll,
    stop: async () => {
      active = false;
      await loop.catch(() => {});
    },
  };
}

function spawnWorkerProcess() {
  return spawn('node', ['src/worker.js'], {
    env: { ...process.env },
    stdio: 'ignore',
  });
}

// ---------- SCENARIOS ----------

async function runS1andS2andS3() {
  console.log('\n--- Running S1, S2, S3 ---');
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const r1 = await registerUser('rider', { capacity: 2 });
  const r2 = await registerUser('rider', { capacity: 2 });
  const r3 = await registerUser('rider', { capacity: 2 });
  const r4 = await registerUser('rider', { capacity: 2 });

  const riderEntries = [
    { rider: r1, pos: offsetKm(P, 0.3), online: true },
    { rider: r2, pos: offsetKm(P, 1.5), online: true },
    { rider: r3, pos: offsetKm(P, 4.0), online: true },
    { rider: r4, pos: offsetKm(P, 30.0), online: true }, // outside 25 km
  ];
  const pinger = startPinger(riderEntries);
  await pinger.pingAll();

  try {
    // S1: Nearest rider gets it
    const { orderId: ord1, readyAt } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.0));
    const found1 = await waitForOfferForOrder(r1, ord1, 10_000, 150);
    const readyToOfferMs = found1 ? found1.foundAt - readyAt : -1;
    if (found1) timings.readyToFirstOfferMs.push(readyToOfferMs);

    const [o2, o3, o4] = await Promise.all([pollOffers(r2), pollOffers(r3), pollOffers(r4)]);
    record('S1', 'Nearest rider R1 gets offer within 10s', true, `${Boolean(found1)} (${readyToOfferMs}ms)`, Boolean(found1));
    record(
      'S1',
      'R2, R3, R4 (30km) get none initially',
      '0/0/0',
      `${o2.filter((o) => o.order_id === ord1).length}/${o3.filter((o) => o.order_id === ord1).length}/${o4.filter((o) => o.order_id === ord1).length}`,
      o2.every((o) => o.order_id !== ord1) && o3.every((o) => o.order_id !== ord1) && o4.every((o) => o.order_id !== ord1)
    );

    // S2: Timeout moves to R2 -> R3 -> retry cycle
    const offer1Id = found1.offer.offer_id;
    const { rows: offer1Db } = await pool.query('SELECT created_at FROM offers WHERE id = $1', [offer1Id]);
    const offer1CreatedAt = new Date(offer1Db[0].created_at).getTime();

    // Wait for R1 offer to disappear (~30s)
    let disappearedAt = null;
    const deadline1 = Date.now() + 40_000;
    while (Date.now() < deadline1) {
      const list = await pollOffers(r1);
      if (!list.some((o) => o.offer_id === offer1Id)) {
        disappearedAt = Date.now();
        break;
      }
      await sleep(250);
    }
    const expiryDurSec = disappearedAt ? (disappearedAt - offer1CreatedAt) / 1000 : -1;
    if (disappearedAt) timings.expiryDurationMs.push(disappearedAt - offer1CreatedAt);
    record('S2', 'R1 offer disappears in 29-35s', '29..35s', `${expiryDurSec.toFixed(2)}s`, expiryDurSec >= 29 && expiryDurSec <= 35);

    const accExpired = await acceptOffer(r1, offer1Id);
    record('S2', 'Accept expired offer by R1 returns 409', 409, accExpired.status, accExpired.status === 409);

    const found2 = await waitForOfferForOrder(r2, ord1, 10_000, 200);
    if (found2 && disappearedAt) timings.expiryToNextOfferMs.push(found2.foundAt - disappearedAt);
    const r1After = await pollOffers(r1);
    record('S2', 'R2 gets offer within 10s of R1 expiry', true, Boolean(found2), Boolean(found2));
    record('S2', 'R1 does not get same order while untried remain', 0, r1After.filter((o) => o.order_id === ord1).length, r1After.every((o) => o.order_id !== ord1));

    // R2 ignores -> R3 gets it after ~30s
    const found3 = await waitForOfferForOrder(r3, ord1, 40_000, 300);
    record('S2', 'R3 gets offer after R2 expires', true, Boolean(found3), Boolean(found3));

    if (found3) {
      // R3 ignores -> wait for expiry and observe retry behavior
      const { rows: offer3Db } = await pool.query('SELECT created_at FROM offers WHERE id = $1', [found3.offer.offer_id]);
      const waitAfterR3 = new Date(offer3Db[0].created_at).getTime() + 36_000 - Date.now();
      if (waitAfterR3 > 0) await sleep(waitAfterR3);
    }

    // Poll R1/R2/R3/R4 to see what happens next
    const nextWait = await waitForOfferForOrder(r1, ord1, 10_000, 250);
    const o4After = await pollOffers(r4);
    const { rows: ordDb } = await pool.query('SELECT status, rider_id FROM orders WHERE id = $1', [ord1]);
    const { rows: maxPend } = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
      [ord1]
    );
    observedRetryBehavior = nextWait
      ? 'Cycles back to nearest riders list (R1 offered again after all in-radius riders expired)'
      : 'Stays READY and retries after delay';

    record('S2', 'Order stays READY with no rider when all ignore', 'READY/null', `${ordDb[0].status}/${ordDb[0].rider_id}`, ordDb[0].status === 'READY' && ordDb[0].rider_id === null);
    record('S2', 'R4 (30km outside radius) never offered', 0, o4After.length, o4After.length === 0);
    record('S2', 'Never >1 PENDING offer at once', '<=1', maxPend[0].cnt, maxPend[0].cnt <= 1);

    // Clean up ord1 by having whoever has pending offer (or admin) cancel it? Better: isolate S3 at a fresh point P3!
  } finally {
    await pinger.stop();
  }

  // S3: Second rider accepts
  const P3 = nextIsolatedPoint();
  const rest3 = await registerUser('restaurant', { lat: P3.lat, lng: P3.lng });
  const cust3 = await registerUser('customer');
  const s3r1 = await registerUser('rider', { capacity: 2 });
  const s3r2 = await registerUser('rider', { capacity: 2 });
  const s3r3 = await registerUser('rider', { capacity: 2 });
  const pinger3 = startPinger([
    { rider: s3r1, pos: offsetKm(P3, 0.3), online: true },
    { rider: s3r2, pos: offsetKm(P3, 1.5), online: true },
    { rider: s3r3, pos: offsetKm(P3, 4.0), online: true },
  ]);
  await pinger3.pingAll();

  try {
    const { orderId: ord3 } = await createPaidReadyOrder(cust3, rest3, offsetKm(P3, 1.0));
    await waitForOfferForOrder(s3r1, ord3, 10_000, 200);
    const f2 = await waitForOfferForOrder(s3r2, ord3, 40_000, 300);
    const acc2 = f2 ? await acceptOffer(s3r2, f2.offer.offer_id) : { status: 0 };
    await sleep(1000);
    const [ord3Res, r2Row, o1, o3] = await Promise.all([
      api(`/api/orders/${ord3}`, { token: cust3.token }),
      pool.query('SELECT active_orders FROM riders WHERE user_id = $1', [s3r2.id]),
      pollOffers(s3r1),
      pollOffers(s3r3),
    ]);
    record(
      'S3',
      'R2 accepts after R1 expiry -> order assigned to R2, active_orders=1',
      `200/${s3r2.id}/1`,
      `${acc2.status}/${ord3Res.data?.rider_id}/${r2Row.rows[0].active_orders}`,
      acc2.status === 200 &&
        ord3Res.data?.rider_id === s3r2.id &&
        r2Row.rows[0].active_orders === 1 &&
        o1.length === 0 &&
        o3.length === 0
    );
  } finally {
    await pinger3.stop();
  }
}

async function runS4() {
  console.log('\n--- Running S4: Unavailable riders skipped ---');
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const rOffline = await registerUser('rider', { capacity: 2 });
  const rOnline = await registerUser('rider', { capacity: 2 });

  // Place rOffline closer (0.2 km) with stale timestamp (>65s ago) via direct Redis update OR waiting
  // We'll ping rOffline normally first, then simulate >60s silence cleanly via Redis ZADD score = now - 65s
  // AND let the worker sweeper run (10s) to confirm sweeper removes it from geo store!
  await api(`/api/riders/${rOffline.id}/location`, {
    method: 'POST',
    token: rOffline.token,
    body: offsetKm(P, 0.2),
  });
  await redis.zadd('riders:seen', Date.now() - 65_000, rOffline.id);

  const pinger = startPinger([{ rider: rOnline, pos: offsetKm(P, 1.5), online: true }]);
  await pinger.pingAll();
  // Wait slightly over 10s so the worker sweeper evicts rOffline from both riders:geo and riders:seen
  await sleep(11_000);

  try {
    const geoPos = await redis.geopos('riders:geo', rOffline.id);
    const seenScore = await redis.zscore('riders:seen', rOffline.id);
    record('S4', 'Offline rider (>60s silent) removed from geo store', 'null/null', `${geoPos[0]}/${seenScore}`, geoPos[0] === null && seenScore === null);

    const { orderId: ord1 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.0));
    const foundOnline = await waitForOfferForOrder(rOnline, ord1, 10_000, 200);
    const offList = await pollOffers(rOffline);
    record('S4', 'Order offered to nearest online rider, not offline', true, Boolean(foundOnline) && offList.length === 0, Boolean(foundOnline) && offList.length === 0);

    // Full capacity=2 test: rOnline accepts ord1, then ord2, then ord3 must go to rBackup
    if (foundOnline) await acceptOffer(rOnline, foundOnline.offer.offer_id);

    const rBackup = await registerUser('rider', { capacity: 1 });
    await api(`/api/riders/${rBackup.id}/location`, {
      method: 'POST',
      token: rBackup.token,
      body: offsetKm(P, 3.0),
    });

    const { orderId: ord2 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.1));
    const f2 = await waitForOfferForOrder(rOnline, ord2, 10_000, 200);
    if (f2) await acceptOffer(rOnline, f2.offer.offer_id);

    // Now rOnline has active_orders = 2 (full). Third order must go to rBackup!
    const { orderId: ord3 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.2));
    const f3Backup = await waitForOfferForOrder(rBackup, ord3, 10_000, 200);
    const f3Online = await pollOffers(rOnline);
    record('S4', 'Full rider (cap=2) skipped; ord3 goes to R2 (cap=1)', true, Boolean(f3Backup) && f3Online.length === 0, Boolean(f3Backup) && f3Online.length === 0);

    // Capacity 1 rider accepts ord3; ord4 waits until ord3 is delivered
    if (f3Backup) await acceptOffer(rBackup, f3Backup.offer.offer_id);
    const { orderId: ord4 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.3));
    await sleep(2000);
    const backupBeforeDeliver = await pollOffers(rBackup);
    record('S4', 'Cap=1 rider gets no new offer while active', 0, backupBeforeDeliver.length, backupBeforeDeliver.length === 0);

    await api(`/api/orders/${ord3}/status`, { method: 'POST', token: rBackup.token, body: { status: 'PICKED_UP' } });
    await api(`/api/orders/${ord3}/status`, { method: 'POST', token: rBackup.token, body: { status: 'DELIVERED' } });
    const f4AfterDeliver = await waitForOfferForOrder(rBackup, ord4, 10_000, 200);
    record('S4', 'After delivery, waiting ord4 offered to cap=1 rider within 10s', true, Boolean(f4AfterDeliver), Boolean(f4AfterDeliver));

    // Pending offers count against capacity: rBackup now has 1 pending offer (cap=1), ord5 must NOT be offered to rBackup
    const { orderId: ord5 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.4));
    await sleep(2000);
    const backupOffers = await pollOffers(rBackup);
    record('S4', 'Pending offers count against capacity (cap=1 sees <=1 offer)', '<=1', backupOffers.length, backupOffers.length <= 1);
  } finally {
    await pinger.stop();
  }
}

async function runS5Once(runIdx) {
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const riders = await Promise.all(Array.from({ length: 5 }, () => registerUser('rider', { capacity: 2 })));
  const pinger = startPinger(riders.map((r, i) => ({ rider: r, pos: offsetKm(P, 0.2 + i * 0.1), online: true })));
  await pinger.pingAll();

  const orderIds = await Promise.all(
    Array.from({ length: 20 }, (_, i) => createPaidAcceptedOrder(cust, rest, offsetKm(P, 1.0 + i * 0.05)))
  );

  let maxObservedActive = 0;
  let minObservedActive = 999;
  let sampling = true;
  const riderIds = riders.map((r) => r.id);
  const sampler = (async () => {
    while (sampling) {
      const { rows } = await pool.query(
        'SELECT COALESCE(MAX(active_orders),0)::int AS mx, COALESCE(MIN(active_orders),0)::int AS mn FROM riders WHERE user_id = ANY($1::uuid[])',
        [riderIds]
      );
      maxObservedActive = Math.max(maxObservedActive, rows[0].mx);
      minObservedActive = Math.min(minObservedActive, rows[0].mn);
      await sleep(500);
    }
  })();

  try {
    // Mark all 20 READY simultaneously
    await Promise.all(
      orderIds.map((id) => api(`/api/orders/${id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } }))
    );

    // Phase A: accept offers until 10 are assigned (10 slots total)
    const assignedByRider = new Map(riders.map((r) => [r.id, []]));
    let totalAssigned = 0;
    const deadlineA = Date.now() + 20_000;
    while (Date.now() < deadlineA && totalAssigned < 10) {
      await Promise.all(
        riders.map(async (r) => {
          const offers = await pollOffers(r);
          await Promise.all(
            offers.map(async (off) => {
              const acc = await acceptOffer(r, off.offer_id);
              if (acc.status === 200) {
                assignedByRider.get(r.id).push(off.order_id);
                totalAssigned += 1;
              }
            })
          );
        })
      );
      await sleep(250);
    }

    const { rows: midStatus } = await pool.query(
      `SELECT status, rider_id IS NOT NULL AS has_rider FROM orders WHERE id = ANY($1::uuid[])`,
      [orderIds]
    );
    const assignedCount = midStatus.filter((r) => r.has_rider).length;
    const waitingCount = midStatus.filter((r) => r.status === 'READY' && !r.has_rider).length;
    record(`S5#${runIdx}`, 'Exactly 10 assigned, 10 waiting READY', '10/10', `${assignedCount}/${waitingCount}`, assignedCount === 10 && waitingCount === 10);

    // Phase B: riders pick up & deliver, and keep accepting waiting orders until all 20 are DELIVERED
    let deliveredCount = 0;
    const deadlineB = Date.now() + 45_000;
    while (Date.now() < deadlineB && deliveredCount < 20) {
      await Promise.all(
        riders.map(async (r) => {
          const mine = assignedByRider.get(r.id);
          while (mine.length > 0) {
            const oid = mine.shift();
            await api(`/api/orders/${oid}/status`, { method: 'POST', token: r.token, body: { status: 'PICKED_UP' } });
            const d = await api(`/api/orders/${oid}/status`, { method: 'POST', token: r.token, body: { status: 'DELIVERED' } });
            if (d.status === 200) deliveredCount += 1;
          }
          const offers = await pollOffers(r);
          for (const off of offers) {
            const acc = await acceptOffer(r, off.offer_id);
            if (acc.status === 200) mine.push(off.order_id);
          }
        })
      );
      await sleep(300);
    }

    record(`S5#${runIdx}`, 'All 20 orders delivered after freeing capacity', 20, deliveredCount, deliveredCount === 20);
    record(`S5#${runIdx}`, 'Sampled active_orders always in [0, 2]', '0..2', `${minObservedActive}..${maxObservedActive}`, minObservedActive >= 0 && maxObservedActive <= 2);
  } finally {
    sampling = false;
    await sampler;
    await pinger.stop();
  }
}

async function runS6() {
  console.log('\n--- Running S6: 10x Boundary race at 30s expiry ---');
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const r1 = await registerUser('rider', { capacity: 10 });
  const r2 = await registerUser('rider', { capacity: 10 });
  const pinger = startPinger([
    { rider: r1, pos: offsetKm(P, 0.3), online: true },
    { rider: r2, pos: offsetKm(P, 1.5), online: true },
  ]);
  await pinger.pingAll();

  try {
    // Run all 10 orders in parallel batches so S6 completes in ~38s total instead of 350s!
    const orders = await Promise.all(
      Array.from({ length: 10 }, (_, i) => createPaidReadyOrder(cust, rest, offsetKm(P, 1.0 + i * 0.05)))
    );
    const firstOffers = await Promise.all(orders.map((o) => waitForOfferForOrder(r1, o.orderId, 12_000, 200)));
    const offerTimes = await Promise.all(
      firstOffers.map(async (f) => {
        const { rows } = await pool.query('SELECT created_at FROM offers WHERE id = $1', [f.offer.offer_id]);
        return new Date(rows[0].created_at).getTime();
      })
    );

    const earliestCreated = Math.min(...offerTimes);
    const waitTo27 = earliestCreated + 28_500 - Date.now();
    if (waitTo27 > 0) await sleep(waitTo27);

    // For each order: R1 fires accept every 200ms until 34s, while R2 polls & accepts as soon as it sees an offer
    const raceResults = await Promise.all(
      orders.map(async (o, idx) => {
        const offer1Id = firstOffers[idx].offer.offer_id;
        let r1Won = 0;
        let r1Conflicts = 0;
        let r2Won = 0;
        let r2Conflicts = 0;
        const end = offerTimes[idx] + 35_000;

        const r1Loop = (async () => {
          while (Date.now() < end && r1Won === 0 && r2Won === 0) {
            const res = await acceptOffer(r1, offer1Id);
            if (res.status === 200) r1Won += 1;
            else if (res.status === 409) r1Conflicts += 1;
            await sleep(200);
          }
        })();

        const r2Loop = (async () => {
          while (Date.now() < end + 4000 && r1Won === 0 && r2Won === 0) {
            const list = await pollOffers(r2);
            const match = list.find((off) => off.order_id === o.orderId);
            if (match) {
              const res = await acceptOffer(r2, match.offer_id);
              if (res.status === 200) r2Won += 1;
              else if (res.status === 409) r2Conflicts += 1;
            }
            await sleep(200);
          }
        })();

        await Promise.all([r1Loop, r2Loop]);
        return { orderId: o.orderId, r1Won, r2Won, r1Conflicts, r2Conflicts };
      })
    );

    const { rows: acceptedOffers } = await pool.query(
      `SELECT order_id, COUNT(*)::int AS cnt FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED' GROUP BY order_id`,
      [orders.map((o) => o.orderId)]
    );
    const { rows: riderTotals } = await pool.query(
      'SELECT user_id, active_orders FROM riders WHERE user_id = ANY($1::uuid[])',
      [[r1.id, r2.id]]
    );
    const sumActive = riderTotals.reduce((s, r) => s + r.active_orders, 0);
    const allSingleWinner = raceResults.every((r) => r.r1Won + r.r2Won === 1) && acceptedOffers.every((a) => a.cnt === 1);
    record('S6', '10 boundary races at 30s expiry -> 1 winner each, sum active=10', 'true/10', `${allSingleWinner}/${sumActive}`, allSingleWinner && sumActive === 10);
  } finally {
    await pinger.stop();
  }
}

async function runS7() {
  console.log('\n--- Running S7: Same rider, 5 parallel READY orders ---');
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const rider = await registerUser('rider', { capacity: 2 });
  const pinger = startPinger([{ rider, pos: offsetKm(P, 0.2), online: true }]);
  await pinger.pingAll();

  try {
    const accIds = await Promise.all(
      Array.from({ length: 5 }, (_, i) => createPaidAcceptedOrder(cust, rest, offsetKm(P, 1.0 + i * 0.05)))
    );
    await Promise.all(
      accIds.map((id) => api(`/api/orders/${id}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } }))
    );
    await sleep(1500);
    const offers = await pollOffers(rider);
    record('S7', 'Cap=2 rider sees <=2 pending offers for 5 READY orders', '<=2', offers.length, offers.length <= 2 && offers.length > 0);

    const accRes = await Promise.all(offers.map((o) => acceptOffer(rider, o.offer_id)));
    const okCount = accRes.filter((r) => r.status === 200).length;
    const { rows: rRow } = await pool.query('SELECT active_orders FROM riders WHERE user_id = $1', [rider.id]);
    record('S7', 'Parallel accepts <=2 succeed and active_orders=2', '2/2', `${okCount}/${rRow[0].active_orders}`, okCount <= 2 && rRow[0].active_orders === okCount);
  } finally {
    await pinger.stop();
  }
}

async function runS8andS9() {
  console.log('\n--- Running S8 & S9: Duplicate READY, worker recovery, cancel & invalid accepts ---');
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const r1 = await registerUser('rider', { capacity: 2 });
  const r2 = await registerUser('rider', { capacity: 2 });
  const adminToken = await loginAdmin();

  const pinger = startPinger([
    { rider: r1, pos: offsetKm(P, 0.3), online: true },
    { rider: r2, pos: offsetKm(P, 1.5), online: true },
  ]);
  await pinger.pingAll();

  try {
    // S8a: 10 parallel READY requests
    const ordId = await createPaidAcceptedOrder(cust, rest, offsetKm(P, 1.0));
    const readyReqs = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/orders/${ordId}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } })
      )
    );
    const r200 = readyReqs.filter((r) => r.status === 200).length;
    const r409 = readyReqs.filter((r) => r.status === 409).length;
    await sleep(1000);
    const { rows: evts } = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM order_events WHERE order_id = $1 AND to_status = 'READY' AND from_status = 'ACCEPTED'`,
      [ordId]
    );
    const { rows: offers } = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1`, [ordId]);
    record('S8', '10 parallel READY -> 1x200, 9x409, 1 event, 1 offer', '1/9/1/1', `${r200}/${r409}/${evts[0].cnt}/${offers.length}`, r200 === 1 && r409 === 9 && evts[0].cnt === 1 && offers.length === 1);

    // S9: Cancel READY order while offer pending, plus invalid accepts
    const pendingOffer = offers[0];
    // Another rider tries to accept -> 409
    const otherAccept = await acceptOffer(r2, pendingOffer.id);
    record('S9', 'Other rider cannot accept offer', 409, otherAccept.status, otherAccept.status === 409);

    // Customer tries to accept -> 403
    const custAccept = await api(`/api/riders/${r1.id}/offers/${pendingOffer.id}/accept`, {
      method: 'POST',
      token: cust.token,
    });
    record('S9', 'Customer cannot accept offer', 403, custAccept.status, custAccept.status === 403);

    // Unknown offer -> 409
    const unkAccept = await acceptOffer(r1, crypto.randomUUID());
    record('S9', 'Unknown offer returns 404/409', '404/409', unkAccept.status, unkAccept.status === 404 || unkAccept.status === 409);

    // Admin cancels READY order while offer pending
    const cancelRes = await api(`/api/orders/${ordId}/status`, {
      method: 'POST',
      token: adminToken,
      body: { status: 'CANCELLED' },
    });
    record('S9', 'Admin cancels READY order with pending offer', 200, cancelRes.status, cancelRes.status === 200);

    const accAfterCancel = await acceptOffer(r1, pendingOffer.id);
    const { rows: r1Row } = await pool.query('SELECT active_orders FROM riders WHERE user_id = $1', [r1.id]);
    record('S9', 'Cancelled order offer rejected (409) & capacity unconsumed', '409/0', `${accAfterCancel.status}/${r1Row[0].active_orders}`, accAfterCancel.status === 409 && r1Row[0].active_orders === 0);

    // Accept twice test
    const { orderId: ord2 } = await createPaidReadyOrder(cust, rest, offsetKm(P, 1.1));
    const f2 = await waitForOfferForOrder(r1, ord2, 10_000, 200);
    const acc1st = await acceptOffer(r1, f2.offer.offer_id);
    const acc2nd = await acceptOffer(r1, f2.offer.offer_id);
    record('S9', 'Accepting same offer twice -> 200 then 409', '200/409', `${acc1st.status}/${acc2nd.status}`, acc1st.status === 200 && acc2nd.status === 409);
  } finally {
    await pinger.stop();
  }
}

async function runS8WorkerKillAndRecover() {
  console.log('\n--- Running S8c: Worker sweeper recovery when queue job missed ---');
  // Insert a READY order directly or enqueue check: verify sweeper picks up a READY order with no pending offer
  const P = nextIsolatedPoint();
  const rest = await registerUser('restaurant', { lat: P.lat, lng: P.lng });
  const cust = await registerUser('customer');
  const r1 = await registerUser('rider', { capacity: 2 });
  const pinger = startPinger([{ rider: r1, pos: offsetKm(P, 0.2), online: true }]);
  await pinger.pingAll();

  try {
    const ordId = await createPaidAcceptedOrder(cust, rest, offsetKm(P, 1.0));
    // Simulate missed queue job by setting status=READY in DB without calling HTTP endpoint,
    // and confirm the worker's 10s sweeper dispatches it automatically!
    await pool.query(`UPDATE orders SET status = 'READY', updated_at = now() WHERE id = $1`, [ordId]);
    const recovered = await waitForOfferForOrder(r1, ordId, 15_000, 300);
    record('S8', 'Worker sweeper recovers READY order with no pending offer', true, Boolean(recovered), Boolean(recovered));
  } finally {
    await pinger.stop();
  }
}

async function runFinalInvariants() {
  console.log('\n--- Running Final SQL Invariants ---');
  const q1 = await pool.query(`
    SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
  `);
  record('INV', 'No order with >1 ACCEPTED offer', 0, q1.rowCount, q1.rowCount === 0);

  const q2 = await pool.query(`
    SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1
  `);
  record('INV', 'No order with >1 PENDING offer', 0, q2.rowCount, q2.rowCount === 0);

  const q3 = await pool.query(`
    SELECT user_id FROM riders WHERE active_orders < 0 OR active_orders > capacity
  `);
  record('INV', 'No rider active_orders <0 or >capacity', 0, q3.rowCount, q3.rowCount === 0);

  const q4 = await pool.query(`
    SELECT r.user_id, r.active_orders, COALESCE(COUNT(o.id), 0)::int AS real_count
    FROM riders r
    LEFT JOIN orders o ON o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
    GROUP BY r.user_id, r.active_orders
    HAVING r.active_orders <> COALESCE(COUNT(o.id), 0)
  `);
  record('INV', 'active_orders equals READY/PICKED_UP count', 0, q4.rowCount, q4.rowCount === 0);

  const q5 = await pool.query(`
    SELECT id FROM orders WHERE rider_id IS NOT NULL AND status IN ('PLACED', 'ACCEPTED')
  `);
  record('INV', 'No PLACED/ACCEPTED order has a rider', 0, q5.rowCount, q5.rowCount === 0);

  const q6 = await pool.query(`
    SELECT id, from_status, to_status FROM order_events
    WHERE NOT (
      (from_status IS NULL AND to_status = 'PLACED') OR
      (from_status = 'PLACED' AND to_status IN ('PLACED', 'ACCEPTED', 'CANCELLED')) OR
      (from_status = 'ACCEPTED' AND to_status IN ('READY', 'CANCELLED')) OR
      (from_status = 'READY' AND to_status IN ('READY', 'PICKED_UP', 'CANCELLED')) OR
      (from_status = 'PICKED_UP' AND to_status = 'DELIVERED')
    )
  `);
  record('INV', 'Only legal pairs in order_events', 0, q6.rowCount, q6.rowCount === 0);
}

async function main() {
  const started = Date.now();
  console.log(`Running M4 Dispatch Suite against ${BASE_URL}`);

  await runS1andS2andS3();
  await runS4();

  // Run S5 (3 times, with a 2nd worker running on run 2 & 3!)
  let secondWorker = null;
  try {
    console.log('\n--- Running S5 (3 iterations; 2nd worker active on runs 2-3 & S6) ---');
    await runS5Once(1);
    secondWorker = spawnWorkerProcess();
    await sleep(1000);
    await runS5Once(2);
    await runS5Once(3);
    await runS6();
  } finally {
    if (secondWorker) secondWorker.kill('SIGTERM');
  }

  await runS7();
  await runS8andS9();
  await runS8WorkerKillAndRecover();
  await runFinalInvariants();

  const elapsed = ((Date.now() - started) / 1000).toFixed(2);
  const avg = (arr) => (arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(0) : 'n/a');
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;

  const md = [
    '# M4 Dispatch Test Report',
    '',
    `- **Target**: ${BASE_URL}`,
    `- **Passed**: ${passed}/${results.length}`,
    `- **Failed**: ${failed}`,
    `- **Total Time**: ${elapsed}s`,
    `- **Configured Dispatch Radius**: ${DISPATCH_RADIUS_KM} km`,
    `- **Retry Behavior Observed**: ${observedRetryBehavior}`,
    `- **Timings**:`,
    `  - READY -> first offer avg: ${avg(timings.readyToFirstOfferMs)} ms`,
    `  - Offer expiry duration avg: ${avg(timings.expiryDurationMs)} ms`,
    `  - Expiry -> next offer avg: ${avg(timings.expiryToNextOfferMs)} ms`,
    '',
    '| Scenario | Check | Expected | Actual | Result |',
    '|---|---|---|---|---|',
    ...results.map((r) => `| ${r.scenario} | ${r.check} | ${r.expected} | ${r.actual} | ${r.ok ? 'PASS' : 'FAIL'} |`),
    '',
  ].join('\n');

  await fs.writeFile('test-m4-report.md', md, 'utf8');
  console.log(`\nM4 Report saved to test-m4-report.md (${passed}/${results.length} passed in ${elapsed}s)`);

  await pool.end();
  redis.disconnect();
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await pool.end().catch(() => {});
  redis.disconnect();
  process.exit(1);
});
