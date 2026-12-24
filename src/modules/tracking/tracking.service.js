import { haversineKm, planRoutes } from '../dispatch/routes.js';
export { haversineKm };
import { pool } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import { getRiderLocation } from '../riders/riders.service.js';

const SPEED_KMH = 20;

function travelSeconds(lat1, lng1, lat2, lng2) {
  const km = haversineKm(lat1, lng1, lat2, lng2);
  return Math.round((km / SPEED_KMH) * 3600);
}

export function computeOrderEtaSeconds(order, restaurant, riderLoc, via) {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return 0;
  }

  const toDrop = (lat, lng) => via
    ? travelSeconds(lat, lng, via.drop_lat, via.drop_lng)
      + travelSeconds(via.drop_lat, via.drop_lng, order.drop_lat, order.drop_lng)
    : travelSeconds(lat, lng, order.drop_lat, order.drop_lng);
  const restToDropSec = toDrop(restaurant.lat, restaurant.lng);

  if (order.status === 'PICKED_UP') {
    return riderLoc ? toDrop(riderLoc.lat, riderLoc.lng) : restToDropSec;
  }

  const prepSeconds =
    order.status === 'PLACED' ? 600 : order.status === 'ACCEPTED' ? 300 : 0;

  const elapsed = Math.max(0, Math.floor((Date.now() - new Date(order.updated_at).getTime()) / 1000) || 0);
  const prepRemainingSec = Math.max(0, prepSeconds - elapsed);

  if (riderLoc) {
    const riderToRestSec = travelSeconds(
      riderLoc.lat,
      riderLoc.lng,
      restaurant.lat,
      restaurant.lng
    );
    return Math.max(prepRemainingSec, riderToRestSec) + restToDropSec;
  }

  return prepRemainingSec + restToDropSec;
}

export function orderChannel(orderId) {
  return `order-${orderId}`;
}

export async function getOrderTrackingSnapshot(orderId) {
  const { rows } = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );
  if (rows.length === 0) return null;

  const row = rows[0];
  const active = row.rider_id && ['READY', 'PICKED_UP'].includes(row.status);
  const [riderLoc, assignments] = active
    ? await Promise.all([getRiderLocation(row.rider_id), riderAssignments(row.rider_id)])
    : [null, []];
  const via = planRoutes(assignments).get(orderId)?.via;
  const etaSeconds = computeOrderEtaSeconds(
    row,
    { lat: row.rest_lat, lng: row.rest_lng },
    riderLoc, via
  );

  return {
    order: row,
    riderLoc,
    etaSeconds,
  };
}

export async function publishOrderEvent(orderId, event, data) {
  const payload = JSON.stringify({ event, data });
  await redis.publish(orderChannel(orderId), payload);
}

export async function publishOrderStateAndEta(orderId) {
  const snap = await getOrderTrackingSnapshot(orderId);
  if (!snap) return;

  await publishOrderEvent(orderId, 'status', {
    order_id: orderId,
    status: snap.order.status,
    rider_id: snap.order.rider_id,
    payment_status: snap.order.payment_status,
    restaurant_lat: snap.order.rest_lat,
    restaurant_lng: snap.order.rest_lng,
    drop_lat: snap.order.drop_lat,
    drop_lng: snap.order.drop_lng,
  });

  if (snap.order.rider_id && snap.riderLoc && (snap.order.status === 'READY' || snap.order.status === 'PICKED_UP')) {
    await publishOrderEvent(orderId, 'location', {
      order_id: orderId,
      rider_id: snap.order.rider_id,
      lat: snap.riderLoc.lat,
      lng: snap.riderLoc.lng,
    });
  }

  await publishOrderEvent(orderId, 'eta', {
    order_id: orderId,
    eta_seconds: snap.etaSeconds,
    eta_minutes: Math.ceil(snap.etaSeconds / 60),
  });
}

export async function riderAssignments(riderId) {
  const { rows } = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP') ORDER BY o.created_at, o.id`,
    [riderId]
  );

  return rows;
}

export async function publishRiderLocationForAssignedOrders(riderId, lat, lng) {
  const rows = await riderAssignments(riderId);
  const routes = planRoutes(rows);
  for (const row of rows) {
    const etaSeconds = computeOrderEtaSeconds(
      row,
      { lat: row.rest_lat, lng: row.rest_lng },
      { lat, lng }, routes.get(row.id)?.via
    );
    await publishOrderEvent(row.id, 'location', {
      order_id: row.id,
      rider_id: riderId,
      lat,
      lng,
    });
    await publishOrderEvent(row.id, 'eta', {
      order_id: row.id,
      eta_seconds: etaSeconds,
      eta_minutes: Math.ceil(etaSeconds / 60),
    });
  }
}
