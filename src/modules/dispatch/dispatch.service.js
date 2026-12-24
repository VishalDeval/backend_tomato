import { pool, withTx } from '../../config/db.js';
import { AppError } from '../../middleware/errors.js';
import { logger } from '../../config/logger.js';
import { nearestRiders } from '../riders/riders.service.js';
import { enqueueDispatch, enqueueOfferExpiry } from './dispatch.queue.js';
import { publishOrderStateAndEta } from '../tracking/tracking.service.js';

export async function getRiderPendingOffers(riderId) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id
     FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return rows;
}

export async function acceptOffer({ riderId, offerId }) {
  const accepted = await withTx(async (client) => {
    const { rows: lookup } = await client.query(
      'SELECT order_id FROM offers WHERE id = $1',
      [offerId]
    );
    if (lookup.length === 0) {
      throw new AppError(409, 'OFFER_CONFLICT', 'Offer not found');
    }
    const orderId = lookup[0].order_id;

    // Lock order -> offer -> rider
    const { rows: orderRows } = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    const { rows: offerRows } = await client.query(
      'SELECT * FROM offers WHERE id = $1 FOR UPDATE',
      [offerId]
    );
    const { rows: riderRows } = await client.query(
      'SELECT * FROM riders WHERE user_id = $1 FOR UPDATE',
      [riderId]
    );

    const order = orderRows[0];
    const offer = offerRows[0];
    const rider = riderRows[0];

    if (!order || !offer || !rider) {
      throw new AppError(409, 'OFFER_CONFLICT', 'Offer, order, or rider not found');
    }
    if (offer.rider_id !== riderId) {
      throw new AppError(409, 'OFFER_CONFLICT', 'Offer does not belong to this rider');
    }
    if (offer.status !== 'PENDING') {
      throw new AppError(409, 'OFFER_CONFLICT', `Offer is already ${offer.status}`);
    }
    if (order.status !== 'READY' || order.rider_id !== null) {
      throw new AppError(409, 'OFFER_CONFLICT', 'Order is no longer available for assignment');
    }
    if (rider.active_orders >= rider.capacity) {
      throw new AppError(409, 'OFFER_CONFLICT', 'Rider is at full capacity');
    }

    const claimed = await client.query(
      `UPDATE offers SET status = 'ACCEPTED'
       WHERE id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [offer.id]
    );
    if (!claimed.rowCount) throw new AppError(409, 'OFFER_CONFLICT', 'Offer has expired');

    await client.query(
      'UPDATE orders SET rider_id = $1, updated_at = now() WHERE id = $2',
      [riderId, order.id]
    );
    await client.query(
      'UPDATE riders SET active_orders = active_orders + 1 WHERE user_id = $1',
      [riderId]
    );
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, meta)
       VALUES ($1, 'READY', 'READY', $2, $3::jsonb)`,
      [order.id, riderId, JSON.stringify({ event: 'OFFER_ACCEPTED', offer_id: offer.id })]
    );

    return {
      ok: true,
      offer_id: offer.id,
      order_id: order.id,
      rider_id: riderId,
    };
  });

  await publishOrderStateAndEta(accepted.order_id);
  return accepted;
}

export async function dispatchOrder(orderId) {
  const { rows: orderRows } = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (orderRows.length === 0) return { skipped: 'not_found' };
  const orderInfo = orderRows[0];
  if (orderInfo.status !== 'READY' || orderInfo.rider_id !== null) {
    return { skipped: 'not_ready_or_assigned' };
  }

  const nearby = await nearestRiders(orderInfo.rest_lat, orderInfo.rest_lng, 25);
  if (nearby.length === 0) {
    await enqueueDispatch(orderId, 3000);
    return { requeued: 'no_nearby_riders' };
  }

  // A snapshot avoids probing every full rider with a separate transaction.
  // Capacity is always rechecked under the rider lock before reserving a slot.
  const { rows: available } = await pool.query(
    `SELECT r.user_id, r.capacity - r.active_orders - COUNT(f.id)::int AS slots
     FROM riders r LEFT JOIN offers f ON f.rider_id = r.user_id
       AND f.status = 'PENDING' AND f.expires_at > now()
     WHERE r.user_id = ANY($1::uuid[]) AND r.active_orders < r.capacity
     GROUP BY r.user_id HAVING r.active_orders + COUNT(f.id) < r.capacity`,
    [nearby.map(r => r.riderId)]
  );
  const slots = available.reduce((sum, r) => sum + r.slots, 0);
  if (!slots) {
    await enqueueDispatch(orderId, 3000);
    return { requeued: 'no_free_riders' };
  }

  // Under a surge, reserve this restaurant's available slots for the oldest
  // waiting orders. The worker still selects riders by distance for each order.
  const { rows: waiting } = await pool.query(
    `SELECT o.id FROM orders o
     WHERE o.restaurant_id = $1 AND o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id
         AND f.status = 'PENDING' AND f.expires_at > now())
     ORDER BY o.updated_at, o.id LIMIT $2`,
    [orderInfo.restaurant_id, slots + 1]
  );
  const surge = waiting.length > slots;
  if (surge && !waiting.slice(0, slots).some(row => row.id === orderId)) {
    await enqueueDispatch(waiting[0].id);
    await enqueueDispatch(orderId, 1500);
    return { requeued: 'surge_priority' };
  }
  const eligible = new Set(available.map(r => r.user_id));

  const { rows: prevOffers } = await pool.query(
    `SELECT rider_id, COUNT(*)::int AS attempts FROM offers
     WHERE order_id = $1 AND status IN ('EXPIRED', 'PENDING') GROUP BY rider_id`,
    [orderId]
  );
  // Start a new pass after everyone has missed an offer. Stable sorting keeps
  // GEO distance order within each pass and lets busy candidates be skipped.
  const attempts = new Map(prevOffers.map(r => [r.rider_id, r.attempts]));
  const candidates = nearby.filter(r => eligible.has(r.riderId)).sort((a, b) =>
    (attempts.get(a.riderId) ?? 0) - (attempts.get(b.riderId) ?? 0)
  );

  for (const candidate of candidates) {
    const result = await withTx(async (client) => {
      // Lock order first
      const { rows: lockedOrder } = await client.query(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [orderId]
      );
      if (
        lockedOrder.length === 0 ||
        lockedOrder[0].status !== 'READY' ||
        lockedOrder[0].rider_id !== null
      ) {
        return { stop: true };
      }

      await expirePending(client, orderId);

      const { rows: existingPending } = await client.query(
        `SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
      if (existingPending.length > 0) {
        return { stop: true };
      }

      // Lock rider with SKIP LOCKED
      const { rows: lockedRider } = await client.query(
        'SELECT * FROM riders WHERE user_id = $1 FOR UPDATE SKIP LOCKED',
        [candidate.riderId]
      );
      if (lockedRider.length === 0) {
        return { next: true };
      }
      const rider = lockedRider[0];

      const { rows: pendingCountRows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()`,
        [candidate.riderId]
      );
      const pendingOffers = pendingCountRows[0].cnt;

      if (rider.active_orders + pendingOffers >= rider.capacity) {
        return { next: true };
      }

      const { rows: offerRows } = await client.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', clock_timestamp() + interval '30 seconds')
         RETURNING *`,
        [orderId, candidate.riderId]
      );
      const offer = offerRows[0];

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id, meta)
         VALUES ($1, 'READY', 'READY', NULL, $2::jsonb)`,
        [orderId, JSON.stringify({ event: 'OFFER_CREATED', surge, offer_id: offer.id, rider_id: candidate.riderId })]
      );

      return { offer };
    });

    if (result.stop) {
      return { skipped: 'already_handled' };
    }
    if (result.offer) {
      await enqueueOfferExpiry(result.offer.id, orderId, 30_000);
      return { offered: result.offer.id, riderId: candidate.riderId };
    }
  }

  // No rider free right now -> re-enqueue with short delay
  await enqueueDispatch(orderId, 3000);
  return { requeued: 'no_free_riders' };
}

async function expirePending(client, orderId, offerId = null) {
  const { rows } = await client.query(
    `UPDATE offers SET status = 'EXPIRED'
     WHERE order_id = $1 AND ($2::uuid IS NULL OR id = $2)
       AND status = 'PENDING' AND expires_at <= clock_timestamp()
     RETURNING id, order_id, rider_id`,
    [orderId, offerId]
  );
  const offer = rows[0];
  if (!offer) return null;
  await client.query(
    `INSERT INTO order_events (order_id, from_status, to_status, actor_id, meta)
     VALUES ($1, 'READY', 'READY', NULL, $2::jsonb)`,
    [orderId, JSON.stringify({ event: 'OFFER_EXPIRED', offer_id: offer.id, rider_id: offer.rider_id })]
  );
  return offer;
}

export async function expireOffer(offerId, orderId) {
  const expired = await withTx(async (client) => {
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    return expirePending(client, orderId, offerId);
  });

  if (expired) {
    await enqueueDispatch(expired.order_id || orderId, 0);
  }
  return Boolean(expired);
}

export async function dispatchWaitingOrders() {
  const { rows } = await pool.query(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f
         WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > now()
       ) ORDER BY o.updated_at, o.id`
  );
  for (const row of rows) {
    await enqueueDispatch(row.id, 0);
  }
  if (rows.length > 0) {
    logger.debug({ count: rows.length }, 'Swept waiting READY orders into dispatch queue');
  }
  return rows.length;
}
