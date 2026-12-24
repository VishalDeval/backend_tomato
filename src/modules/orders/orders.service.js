import crypto from 'node:crypto';
import { pool, withTx } from '../../config/db.js';
import { AppError } from '../../middleware/errors.js';
import { assertOrderOwnership, validateTransition } from './transitions.js';
import { enqueueDispatch, enqueueWaitingSweep } from '../dispatch/dispatch.queue.js';
import { planRoutes } from '../dispatch/routes.js';
import { riderAssignments, publishOrderStateAndEta } from '../tracking/tracking.service.js';

export function formatOrder(row) {
  const base = {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    items: row.items,
    total: row.total,
    drop_lat: row.drop_lat,
    drop_lng: row.drop_lng,
    payment_status: row.payment_status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (row.rest_lat != null && row.rest_lng != null) {
    base.restaurant_lat = row.rest_lat;
    base.restaurant_lng = row.rest_lng;
  }
  return base;
}

function hashOrderRequest({ restaurantId, items, drop }) {
  const canonical = JSON.stringify({
    restaurant_id: restaurantId,
    items: items.map((i) => ({ name: i.name, qty: i.qty, price: i.price })),
    drop: { lat: drop.lat, lng: drop.lng },
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export async function createOrder({ customerId, restaurantId, items, drop, idempotencyKey }) {
  const total = items.reduce((sum, item) => sum + item.qty * item.price, 0);
  if (total > 2147483647) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order total exceeds the supported paise range');
  }
  const requestHash = hashOrderRequest({ restaurantId, items, drop });

  const restCheck = await pool.query('SELECT user_id FROM restaurants WHERE user_id = $1', [restaurantId]);
  if (restCheck.rowCount === 0) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }

  return withTx(async (client) => {
    const inserted = await client.query(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, items, total,
         drop_lat, drop_lng, payment_status, idempotency_key, request_hash
       )
       VALUES ($1, $2, 'PLACED', $3::jsonb, $4, $5, $6, 'UNPAID', $7, $8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [customerId, restaurantId, JSON.stringify(items), total, drop.lat, drop.lng, idempotencyKey, requestHash]
    );

    if (inserted.rowCount > 0) {
      const order = inserted.rows[0];
      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id)
         VALUES ($1, NULL, 'PLACED', $2)`,
        [order.id, customerId]
      );
      return { order: formatOrder(order), created: true };
    }

    const { rows } = await client.query(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
      [customerId, idempotencyKey]
    );
    const existing = rows[0];
    if (existing.request_hash !== requestHash) {
      throw new AppError(
        422,
        'IDEMPOTENCY_MISMATCH',
        'Idempotency-Key was already used with a different request body'
      );
    }

    return { order: formatOrder(existing), created: false };
  });
}

export async function getOrderById(orderId, user) {
  const { rows } = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );
  if (rows.length === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  const order = rows[0];
  assertOrderOwnership(order, user);
  return formatOrder(order);
}

export async function listActiveDeliveries(riderId) {
  const rows = await riderAssignments(riderId);
  const routes = planRoutes(rows);
  return rows.map(row => {
    const route = routes.get(row.id);
    const order = formatOrder(row);
    if (route) order.route = { stops: route.stops, stop: route.stop };
    return order;
  });
}

export async function listOrdersForUser(user, { limit = 50 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  let rows;
  if (user.role === 'admin') {
    ({ rows } = await pool.query(
      'SELECT * FROM orders ORDER BY created_at DESC LIMIT $1',
      [safeLimit]
    ));
  } else if (user.role === 'restaurant') {
    ({ rows } = await pool.query(
      'SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.id, safeLimit]
    ));
  } else if (user.role === 'rider') {
    ({ rows } = await pool.query(
      'SELECT * FROM orders WHERE rider_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.id, safeLimit]
    ));
  } else {
    ({ rows } = await pool.query(
      'SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT $2',
      [user.id, safeLimit]
    ));
  }
  return rows.map(formatOrder);
}

export async function transitionOrderStatus({ orderId, toStatus, actor }) {
  const result = await withTx(async (client) => {
    // Lock order first
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (rows.length === 0) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    const order = rows[0];
    assertOrderOwnership(order, actor);
    validateTransition(order, toStatus, actor);

    const freesRider =
      order.rider_id && (toStatus === 'DELIVERED' || toStatus === 'CANCELLED');

    if (toStatus === 'CANCELLED') {
      await client.query(
        `UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'`,
        [order.id]
      );
    }

    if (freesRider) {
      // Lock order -> offer -> rider
      await client.query('SELECT user_id FROM riders WHERE user_id = $1 FOR UPDATE', [order.rider_id]);
      await client.query(
        'UPDATE riders SET active_orders = GREATEST(0, active_orders - 1) WHERE user_id = $1',
        [order.rider_id]
      );
    }

    const { rows: updatedRows } = await client.query(
      `UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [toStatus, order.id]
    );

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id)
       VALUES ($1, $2, $3, $4)`,
      [order.id, order.status, toStatus, actor.id]
    );

    return {
      order: formatOrder(updatedRows[0]),
      freedRider: Boolean(freesRider),
    };
  });

  await publishOrderStateAndEta(result.order.id);

  if (toStatus === 'READY') {
    await enqueueDispatch(result.order.id, 0);
  }
  if (result.freedRider || toStatus === 'CANCELLED') {
    await enqueueWaitingSweep();
  }

  return result;
}
