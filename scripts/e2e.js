import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import 'dotenv/config';
import pg from 'pg';

const BASE_URL = (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const REPORT_PATH = process.env.E2E_REPORT || 'e2e-report-before.md';
const TS = Date.now();

const rows = [];
function check(area, name, expected, actual, ok) {
  rows.push({ area, name, expected: String(expected), actual: String(actual), ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${name} (expected: ${expected}, actual: ${actual})`);
}

function signWebhook(raw, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function req(path, { method = 'GET', token, body, headers = {} } = {}) {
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
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

async function pollOffers(riderId, token, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await req(`/api/riders/${riderId}/offers`, { token });
    if (r.status === 200 && r.data?.offers?.length > 0) return r.data.offers;
    await new Promise((res) => setTimeout(res, 500));
  }
  return [];
}

async function main() {
  const started = Date.now();
  console.log(`Running E2E against ${BASE_URL}\n`);

  // A. Health & Docs
  const h = await req('/health');
  check('A', 'GET /health', 200, h.status, h.status === 200);
  const rd = await req('/ready');
  check('A', 'GET /ready', 200, rd.status, rd.status === 200);
  const docs = await req('/docs/');
  check('A', 'GET /docs/', 200, docs.status, docs.status === 200);

  // B. Real auth signup & login
  const custEmail = `e2e-cust-${TS}@example.com`;
  const restEmail = `e2e-rest-${TS}@example.com`;
  const riderEmail = `e2e-rider-${TS}@example.com`;

  const regCust = await req('/api/auth/register', {
    method: 'POST',
    body: { name: 'E2E Customer', email: custEmail, password: 'Password123!', role: 'customer' },
  });
  check('B', 'Register customer', 201, regCust.status, regCust.status === 201);

  const dupCust = await req('/api/auth/register', {
    method: 'POST',
    body: { name: 'E2E Customer', email: custEmail, password: 'Password123!', role: 'customer' },
  });
  check('B', 'Duplicate email rejected', 409, dupCust.status, dupCust.status === 409);

  const regAdmin = await req('/api/auth/register', {
    method: 'POST',
    body: { name: 'E2E Admin', email: `e2e-adm-${TS}@example.com`, password: 'Password123!', role: 'admin' },
  });
  check('B', 'Admin self-registration refused', 400, regAdmin.status, regAdmin.status === 400);

  const regRest = await req('/api/auth/register', {
    method: 'POST',
    body: { name: 'E2E Restaurant', email: restEmail, password: 'Password123!', role: 'restaurant', lat: 28.98, lng: 77.70 },
  });
  check('B', 'Register restaurant', 201, regRest.status, regRest.status === 201);

  const regRider = await req('/api/auth/register', {
    method: 'POST',
    body: { name: 'E2E Rider', email: riderEmail, password: 'Password123!', role: 'rider', capacity: 2 },
  });
  check('B', 'Register rider', 201, regRider.status, regRider.status === 201);

  const badLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: custEmail, password: 'wrong' },
  });
  check('B', 'Wrong password login rejected', 401, badLogin.status, badLogin.status === 401);

  const cust = { id: regCust.data.user.id, token: regCust.data.token };
  const rest = { id: regRest.data.user.id, token: regRest.data.token };
  const rider = { id: regRider.data.user.id, token: regRider.data.token };

  const meOk = await req('/api/auth/me', { token: cust.token });
  check('B', 'GET /api/auth/me with token', 200, meOk.status, meOk.status === 200);
  const meBad = await req('/api/auth/me', { token: 'invalid.token' });
  check('B', 'GET /api/auth/me bad token', 401, meBad.status, meBad.status === 401);

  // C. Rider location
  const locOk = await req(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: { lat: 28.98, lng: 77.70 },
  });
  check('C', 'Rider location valid', 200, locOk.status, locOk.status === 200);

  const locBad = await req(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: { lat: 999, lng: 77.70 },
  });
  check('C', 'Rider location invalid coords', 400, locBad.status, locBad.status === 400);

  const locCust = await req(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: cust.token,
    body: { lat: 28.98, lng: 77.70 },
  });
  check('C', 'Customer cannot update rider location', 403, locCust.status, locCust.status === 403);

  // D. Order creation & idempotency
  const idemKey = `e2e-order-${TS}`;
  const orderBody = {
    restaurant_id: rest.id,
    items: [
      { name: 'E2E Dosa', qty: 2, price: 9000 },
      { name: 'E2E Idli', qty: 1, price: 5000 },
    ],
    drop: { lat: 29.01, lng: 77.73 },
  };
  const parallel = await Promise.all(
    Array.from({ length: 15 }, () =>
      req('/api/orders', { method: 'POST', token: cust.token, headers: { 'Idempotency-Key': idemKey }, body: orderBody })
    )
  );
  const uniqueIds = new Set(parallel.map((r) => r.data?.id).filter(Boolean));
  const orderId = [...uniqueIds][0];
  check('D', '15 parallel orders -> 1 order', 1, uniqueIds.size, uniqueIds.size === 1);
  check('D', 'Server-calculated total', 23000, parallel[0].data?.total, parallel[0].data?.total === 23000);

  const mismatch = await req('/api/orders', {
    method: 'POST',
    token: cust.token,
    headers: { 'Idempotency-Key': idemKey },
    body: { ...orderBody, items: [{ name: 'E2E Other', qty: 1, price: 1000 }] },
  });
  check('D', 'Idempotency mismatch', 422, mismatch.status, mismatch.status === 422);

  // E. Payment webhook
  const acceptUnpaid = await req(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: rest.token,
    body: { status: 'ACCEPTED' },
  });
  check('E', 'Accept unpaid order refused', 409, acceptUnpaid.status, acceptUnpaid.status === 409);

  const payEvt = { id: `evt_e2e_${TS}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 23000 } };
  const prettyRaw = JSON.stringify(payEvt, null, 2);
  const forged = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=deadbeef` },
    body: prettyRaw,
  });
  check('E', 'Forged webhook rejected', 401, forged.status, forged.status === 401);

  const stale = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(prettyRaw, Math.floor(Date.now() / 1000) - 600) },
    body: prettyRaw,
  });
  check('E', 'Stale webhook rejected', 401, stale.status, stale.status === 401);

  const payParallel = await Promise.all(
    Array.from({ length: 10 }, () =>
      req('/api/payments/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(prettyRaw) },
        body: prettyRaw,
      })
    )
  );
  const paidOk = payParallel.filter((r) => r.status === 200 && r.data?.payment_status === 'PAID').length;
  const dupOk = payParallel.filter((r) => r.status === 200 && r.data?.duplicate === true).length;
  check('E', '10 parallel webhooks -> 1 apply, 9 dup', '1/9', `${paidOk}/${dupOk}`, paidOk === 1 && dupOk === 9);

  // F. Restaurant transitions
  const jump = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
  check('F', 'Illegal jump PLACED->READY', 409, jump.status, jump.status === 409);

  const acc = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rest.token, body: { status: 'ACCEPTED' } });
  check('F', 'Restaurant ACCEPT paid order', 200, acc.status, acc.status === 200 && acc.data?.status === 'ACCEPTED');

  const ready = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rest.token, body: { status: 'READY' } });
  check('F', 'Restaurant READY enqueues dispatch', 200, ready.status, ready.status === 200 && ready.data?.status === 'READY');

  // G. Dispatch & parallel accept
  const offers = await pollOffers(rider.id, rider.token, 12_000);
  check('G', 'Nearest rider gets offer within 12s', true, offers.length > 0, offers.length > 0);
  if (offers.length > 0) {
    const offerId = offers[0].offer_id;
    const accParallel = await Promise.all(
      Array.from({ length: 20 }, () =>
        req(`/api/riders/${rider.id}/offers/${offerId}/accept`, { method: 'POST', token: rider.token })
      )
    );
    const ok200 = accParallel.filter((r) => r.status === 200).length;
    const c409 = accParallel.filter((r) => r.status === 409).length;
    check('G', '20 parallel accepts -> 1x200, 19x409', '1/19', `${ok200}/${c409}`, ok200 === 1 && c409 === 19);
  }

  // J. Pickup & Deliver
  const picked = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rider.token, body: { status: 'PICKED_UP' } });
  check('J', 'Rider PICKED_UP', 200, picked.status, picked.status === 200 && picked.data?.status === 'PICKED_UP');
  const delivered = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rider.token, body: { status: 'DELIVERED' } });
  check('J', 'Rider DELIVERED', 200, delivered.status, delivered.status === 200 && delivered.data?.status === 'DELIVERED');
  const afterFinal = await req(`/api/orders/${orderId}/status`, { method: 'POST', token: rider.token, body: { status: 'PICKED_UP' } });
  check('J', 'DELIVERED is final', 409, afterFinal.status, afterFinal.status === 409);

  // K. Support
  const sup = await req('/api/support/ask', {
    method: 'POST',
    token: cust.token,
    body: { question: 'Where is my order?', order_id: orderId },
  });
  check('K', 'Support matches DB status DELIVERED', true, sup.status === 200 && String(sup.data?.answer).includes('DELIVERED'), sup.status === 200 && String(sup.data?.answer).includes('DELIVERED'));

  const supMissing = await req('/api/support/ask', {
    method: 'POST',
    token: cust.token,
    body: { question: 'Status?', order_id: crypto.randomUUID() },
  });
  check('K', 'Support unknown order -> not found', true, String(supMissing.data?.answer).toLowerCase().includes('not found'), String(supMissing.data?.answer).toLowerCase().includes('not found'));

  const opsCust = await req('/api/ops/delays', { token: cust.token });
  check('K', 'Customer blocked from /api/ops/delays', 403, opsCust.status, opsCust.status === 403);

  // N. DB Invariants (when DATABASE_URL is available)
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
    });
    try {
      const cap = await pool.query(`
        SELECT rider_id FROM orders o JOIN riders r ON r.user_id = o.rider_id
        WHERE o.status IN ('READY','PICKED_UP')
        GROUP BY rider_id, r.capacity HAVING COUNT(*) > r.capacity
      `);
      check('N', 'Zero rider capacity violations', 0, cap.rowCount, cap.rowCount === 0);

      const neg = await pool.query(`SELECT user_id FROM riders WHERE active_orders < 0 OR active_orders > capacity`);
      check('N', 'Zero invalid active_orders counts', 0, neg.rowCount, neg.rowCount === 0);
    } finally {
      await pool.end();
    }
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(2);
  const passed = rows.filter((r) => r.ok).length;
  const failed = rows.length - passed;

  const md = [
    `# E2E Report (${BASE_URL})`,
    '',
    `- **Passed**: ${passed}/${rows.length}`,
    `- **Failed**: ${failed}`,
    `- **Duration**: ${elapsed}s`,
    '',
    '| Area | Check | Expected | Actual | Result |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.area} | ${r.name} | ${r.expected} | ${r.actual} | ${r.ok ? 'PASS' : 'FAIL'} |`),
    '',
  ].join('\n');
  await fs.writeFile(REPORT_PATH, md, 'utf8');
  console.log(`\nReport saved to ${REPORT_PATH} (${passed}/${rows.length} passed in ${elapsed}s)`);

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
