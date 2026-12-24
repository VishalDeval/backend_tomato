import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTx } from '../../config/db.js';
import { AppError } from '../../middleware/errors.js';
import { validate } from '../../middleware/validate.js';
import { requireRole } from '../../middleware/roles.js';
import { signToken, requireAuth } from '../../middleware/auth.js';
import { pool } from '../../config/db.js';
import { receiveWebhook } from '../payments/payments.routes.js';

const router = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-85.05112878).max(85.05112878),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

router.post('/actors', validate(evalActorsSchema), async (req, res, next) => {
  try {
    if (!env.enableEval) {
      throw new AppError(403, 'EVAL_DISABLED', 'Eval endpoint is disabled');
    }

    const { riders: nRiders, restaurants: nRestaurants, customers: nCustomers, near, rider_capacity } = req.body;
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 4);
    const batchId = crypto.randomBytes(4).toString('hex');

    const result = await withTx(async (client) => {
      const riders = [];
      for (let i = 0; i < nRiders; i++) {
        const email = `eval-rider-${batchId}-${i}@tomato.test`;
        const { rows } = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ('rider', $1, $2, $3) RETURNING id, role, email`,
          [`Eval Rider ${i + 1}`, email, passwordHash]
        );
        const user = rows[0];
        await client.query(
          'INSERT INTO riders (user_id, capacity) VALUES ($1, $2)',
          [user.id, rider_capacity]
        );
        riders.push({ id: user.id, token: signToken(user), capacity: rider_capacity });
      }

      const restaurants = [];
      for (let i = 0; i < nRestaurants; i++) {
        const email = `eval-rest-${batchId}-${i}@tomato.test`;
        const { rows } = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ('restaurant', $1, $2, $3) RETURNING id, role, email`,
          [`Eval Restaurant ${i + 1}`, email, passwordHash]
        );
        const user = rows[0];
        const lat = Math.max(-85.05112878, Math.min(85.05112878, near.lat + (Math.random() - 0.5) * 0.01));
        const lng = Math.max(-180, Math.min(180, near.lng + (Math.random() - 0.5) * 0.01));
        await client.query(
          'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)',
          [user.id, lat, lng]
        );
        restaurants.push({ id: user.id, token: signToken(user) });
      }

      const customers = [];
      for (let i = 0; i < nCustomers; i++) {
        const email = `eval-cust-${batchId}-${i}@tomato.test`;
        const { rows } = await client.query(
          `INSERT INTO users (role, name, email, password_hash)
           VALUES ('customer', $1, $2, $3) RETURNING id, role, email`,
          [`Eval Customer ${i + 1}`, email, passwordHash]
        );
        const user = rows[0];
        customers.push({ id: user.id, token: signToken(user) });
      }

      return { riders, restaurants, customers };
    });

    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

const evalPaySchema = z.object({
  order_id: z.string().uuid(),
});

router.post('/pay', requireAuth, requireRole('customer'), validate(evalPaySchema), async (req, res, next) => {
  try {
    if (!env.enableEval) {
      throw new AppError(403, 'EVAL_DISABLED', 'Eval endpoint is disabled');
    }
    const { rows } = await pool.query('SELECT id, total FROM orders WHERE id = $1 AND customer_id = $2', [req.body.order_id, req.user.id]);
    if (rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    const order = rows[0];
    const raw = Buffer.from(JSON.stringify({
      id: `evt_demo_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    }));
    const t = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac('sha256', env.paymentWebhookSecret)
      .update(`${t}.`).update(raw).digest('hex');
    const result = await receiveWebhook(raw, `t=${t},v1=${signature}`);
    res.status(200).json({ ...result, payment_status: 'PAID' });
  } catch (err) {
    next(err);
  }
});

export default router;
