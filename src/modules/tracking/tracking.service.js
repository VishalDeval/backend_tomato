import { pool } from '../../config/db.js';
import { redis } from '../../config/redis.js';
import { getRiderLocation } from '../riders/riders.service.js';

const SPEED_KMH = 20;

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function travelSeconds(lat1, lng1, lat2, lng2) {
  const km = haversineKm(lat1, lng1, lat2, lng2);
  return Math.round((km / SPEED_KMH) * 3600);
}

export function computeOrderEtaSeconds(order, restaurant, riderLoc) {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return 0;
  }

  const restToDropSec = travelSeconds(
    restaurant.lat,
    restaurant.lng,
    order.drop_lat,
    order.drop_lng
  );

  if (order.status === 'PICKED_UP') {
    if (riderLoc) {
      return travelSeconds(riderLoc.lat, riderLoc.lng, order.drop_lat, order.drop_lng);
    }
    return restToDropSec;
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
  const riderLoc = row.rider_id && ['READY', 'PICKED_UP'].includes(row.status) ? await getRiderLocation(row.rider_id) : null;
  const etaSeconds = computeOrderEtaSeconds(
    row,
    { lat: row.rest_lat, lng: row.rest_lng },
    riderLoc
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

export async function publishRiderLocationForAssignedOrders(riderId, lat, lng) {
  const { rows } = await pool.query(
    `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
    [riderId]
  );

  for (const row of rows) {
    const etaSeconds = computeOrderEtaSeconds(
      row,
      { lat: row.rest_lat, lng: row.rest_lng },
      { lat, lng }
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
