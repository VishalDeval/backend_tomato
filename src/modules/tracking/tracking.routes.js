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
  try {
    const payload = verifyToken(token);
    user = { id: payload.sub, role: payload.role, email: payload.email };
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
  }

  const snap = await getOrderTrackingSnapshot(orderId);
  if (!snap) {
    return next(new AppError(404, 'ORDER_NOT_FOUND', 'Order not found'));
  }

  try {
    assertOrderOwnership(snap.order, user);
  } catch (err) {
    return next(err);
  }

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

  const sub = createRedisClient(`sse-${orderId}`);
  const channel = orderChannel(orderId);

  sub.on('message', (_ch, msg) => {
    try {
      const parsed = JSON.parse(msg);
      writeSse(res, parsed.event, parsed.data);
    } catch {
      // Ignore malformed pubsub messages
    }
  });

  await sub.subscribe(channel);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 15_000);

  req.on('close', async () => {
    clearInterval(heartbeat);
    try {
      await sub.unsubscribe(channel);
      await sub.quit();
    } catch {
      // Ignore cleanup errors on closed socket
    }
  });
}
