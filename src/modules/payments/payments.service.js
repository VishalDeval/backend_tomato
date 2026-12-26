import { publishOrderStateAndEta } from '../tracking/tracking.service.js';
import crypto from 'node:crypto';
import { withTx } from '../../config/db.js';
import { AppError } from '../../middleware/errors.js';

export function verifyWebhookSignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const parts = {};
  for (const segment of String(header).split(',')) {
    const idx = segment.indexOf('=');
    if (idx === -1) continue;
    const k = segment.slice(0, idx).trim();
    const v = segment.slice(idx + 1).trim();
    parts[k] = v;
  }

  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) {
    return false;
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${t}.`).update(rawBody)
    .digest('hex');

  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(parts.v1 || '', 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function processPaymentWebhook({ id, type, data }) {
  if (type !== 'payment.succeeded') {
    return { ignored: true };
  }

  const { order_id: orderId, amount } = data;

  const result = await withTx(async (client) => {
    const { rows: orderRows } = await client.query(
      'SELECT id, total, status, payment_status FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    if (orderRows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = orderRows[0];

    if (amount !== order.total) {
      const duplicate = await client.query('SELECT 1 FROM payment_events WHERE event_id = $1', [id]);
      if (duplicate.rowCount) return { duplicate: true };
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total');
    }

    const inserted = await client.query(
      `INSERT INTO payment_events (event_id, order_id, amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [id, orderId, amount]
    );

    if (inserted.rowCount === 0) {
      return { duplicate: true };
    }

    if (order.payment_status === 'PAID') return { duplicate: true };

    if (order.status !== 'PLACED') {
      throw new AppError(409, 'ORDER_NOT_PAYABLE', 'Only placed orders can be paid');
    }

    await client.query(
      `UPDATE orders SET payment_status = 'PAID', updated_at = now() WHERE id = $1`,
      [orderId]
    );

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, meta)
       VALUES ($1, $2, $2, NULL, $3::jsonb)`,
      [orderId, order.status, JSON.stringify({ event: 'PAYMENT_SUCCEEDED', payment_event_id: id, amount })]
    );

    return { ok: true, order_id: orderId, payment_status: 'PAID' };
  });
  if (result.ok) await publishOrderStateAndEta(orderId);
  return result;
}
