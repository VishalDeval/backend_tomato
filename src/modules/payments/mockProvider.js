import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/roles.js';

export const mockCheckout = [
  requireAuth,
  requireRole('customer'),
  validate(z.object({ order_id: z.string().uuid() }).strict()),
  async (req, res, next) => {
    try {
      const { rows: [order] } = await pool.query(
        'SELECT id, total FROM orders WHERE id = $1 AND customer_id = $2',
        [req.body.order_id, req.user.id]
      );
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

      // Retries sign a fresh timestamp but retain the same provider event ID.
      const body = JSON.stringify({
        id: 'evt_mock_' + order.id,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      const t = Math.floor(Date.now() / 1000);
      const signature = crypto.createHmac('sha256', env.paymentWebhookSecret)
        .update(t + '.' + body).digest('hex');

      // Never use a client-supplied Host or follow redirects with a signed event.
      const url = 'http://127.0.0.1:' + req.socket.localPort + '/api/payments/webhook';
      const response = await fetch(url, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', 'X-Signature': 't=' + t + ',v1=' + signature },
      });
      const result = await response.json();
      if (!response.ok) return res.status(response.status).json(result);
      const { rows: [current] } = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [order.id]);
      if (current?.payment_status !== 'PAID') {
        throw new AppError(409, 'PAYMENT_UNCONFIRMED', 'Payment has not been confirmed');
      }
      res.json({ order_id: order.id, payment_status: current.payment_status, duplicate: !!result.duplicate });
    } catch (err) {
      next(err);
    }
  },
];
