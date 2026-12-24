import { z } from 'zod';
import { createRedisClient } from '../../config/redis.js';
import { AppError } from '../../middleware/errors.js';
import { extractBearerToken, verifyToken } from '../../middleware/auth.js';
import { assertOrderOwnership } from '../orders/transitions.js';
import { getOrderTrackingSnapshot, orderChannel } from './tracking.service.js';

const uuidSchema = z.string().uuid();

function writeSse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function trackOrderSseHandler(req, res, next) {
  const parsedId = uuidSchema.safeParse(req.params.id);
  if (!parsedId.success) {
    return next(new AppError(400, 'VALIDATION_ERROR', 'Invalid order ID'));
  }
  const orderId = parsedId.data;

  const token =
    extractBearerToken(req) ||
    (typeof req.query.token === 'string' ? req.query.token.trim() : null);

  if (!token) {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid authorization token'));
  }

  let user;
  let expires;
  try {
    const payload = verifyToken(token);
    expires = payload.exp * 1000;
    user = { id: payload.sub, role: payload.role, email: payload.email };
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
  }

  const sub = createRedisClient(`sse-${orderId}`);
  let heartbeat;
  const expiry = setTimeout(() => res.end(), Math.max(0, expires - Date.now()));
  res.once('close', () => {
    clearInterval(heartbeat);
    clearTimeout(expiry);
    sub.disconnect();
  });

  // Subscribe before reading. Retry the snapshot if an update raced with the read.
  let ready = false;
  let changed = false;
  sub.on('message', (_channel, msg) => {
    if (!ready) {
      changed = true;
      return;
    }
    try {
      const { event, data } = JSON.parse(msg);
      writeSse(res, event, data);
    } catch {
      // Ignore malformed pub/sub messages.
    }
  });
  let snap;
  try {
    await sub.subscribe(orderChannel(orderId));
    do {
      changed = false;
      snap = await getOrderTrackingSnapshot(orderId);
      if (!snap) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
      assertOrderOwnership(snap.order, user);
      if (res.destroyed) return;
    } while (changed);
  } catch (err) {
    sub.disconnect();
    return next(err);
  }
  ready = true;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  // Send immediate snapshot
  writeSse(res, 'status', {
    order_id: orderId,
    status: snap.order.status,
    rider_id: snap.order.rider_id,
    payment_status: snap.order.payment_status,
    restaurant_lat: snap.order.rest_lat,
    restaurant_lng: snap.order.rest_lng,
    drop_lat: snap.order.drop_lat,
    drop_lng: snap.order.drop_lng,
  });
  if (snap.riderLoc) {
    writeSse(res, 'location', {
      order_id: orderId,
      rider_id: snap.order.rider_id,
      lat: snap.riderLoc.lat,
      lng: snap.riderLoc.lng,
    });
  }
  writeSse(res, 'eta', {
    order_id: orderId,
    eta_seconds: snap.etaSeconds,
    eta_minutes: Math.ceil(snap.etaSeconds / 60),
  });

  heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15_000);
}
