// Readiness probe: creates no actors and cannot mark an order paid.
import { createHmac } from 'node:crypto';

const base = new URL(process.argv[2] || 'http://127.0.0.1:3000');
if (base.pathname !== '/' || base.search || base.hash || base.username || base.password) {
  throw new Error('Supply only the public API origin, never a deploy hook.');
}
async function check(path, expected, valid, payload) {
  const options = { redirect: 'error', signal: AbortSignal.timeout(90000) };
  if (payload) {
    const body = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const headers = { 'Content-Type': 'application/json' };
    if (path.endsWith('/webhook')) {
      const signature = createHmac('sha256', 'whsec_aiopen_r2_test').update(t + '.' + body).digest('hex');
      headers['X-Signature'] = 't=' + t + ',v1=' + signature;
    }
    Object.assign(options, { method: 'POST', body, headers });
  }
  const response = await fetch(new URL(path, base), options);
  const data = await response.json();
  const ok = response.status === expected && valid(data);
  console.log(ok ? 'PASS' : 'FAIL', path, response.status, data.error?.code || '');
  if (!ok) process.exitCode = 1;
}
await check('/ready', 200, d => d.status === 'ok' && d.evaluation && d.worker === 'ok');
await check('/api/eval/actors', 201, d => ['customers','restaurants','riders'].every(k => d[k]?.length === 0),
  { riders: 0, restaurants: 0, customers: 0, rider_capacity: 2, near: { lat: 28.98, lng: 77.70 } });
// A valid signature must reach schema validation. An incorrect secret gives 401.
await check('/api/payments/webhook', 400, d => d.error?.code === 'VALIDATION_ERROR', {});
