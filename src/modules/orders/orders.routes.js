import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/roles.js';
import { validate } from '../../middleware/validate.js';
import { AppError } from '../../middleware/errors.js';
import { createOrder, getOrderById, listActiveDeliveries, listOrdersForUser, transitionOrderStatus } from './orders.service.js';
import { getRiderLocation } from '../riders/riders.service.js';
import { trackOrderSseHandler } from '../tracking/tracking.routes.js';

const router = Router();

const createOrderSchema = z
  .object({
    restaurant_id: z.string().uuid().optional(),
    restaurantId: z.string().uuid().optional(),
    items: z
      .array(
        z.object({
          name: z.string().min(1),
          qty: z.number().int().min(1),
          price: z.number().int().min(0),
        })
      )
      .min(1),
    drop: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
  })
  .refine((d) => Boolean(d.restaurant_id || d.restaurantId), {
    message: 'restaurant_id is required',
    path: ['restaurant_id'],
  });

const statusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

router.post(
  '/',
  requireAuth,
  requireRole('customer'),
  validate(createOrderSchema),
  async (req, res, next) => {
    try {
      const idempotencyKey = req.headers['idempotency-key'];
      if (!idempotencyKey || typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header is required');
      }

      const restaurantId = req.body.restaurant_id || req.body.restaurantId;
      const { order, created } = await createOrder({
        customerId: req.user.id,
        restaurantId,
        items: req.body.items,
        drop: req.body.drop,
        idempotencyKey: idempotencyKey.trim(),
      });

      res.status(created ? 201 : 200).json(order);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', requireAuth, validate(z.object({
  limit: z.coerce.number().int().positive().optional(),
}), 'query'), async (req, res, next) => {
  try {
    const orders = await listOrdersForUser(req.user, { limit: req.query.limit });
    res.status(200).json({ orders });
  } catch (err) {
    next(err);
  }
});

router.get('/active', requireAuth, requireRole('rider'), async (req, res, next) => {
  try {
    const [orders, location] = await Promise.all([
      listActiveDeliveries(req.user.id),
      getRiderLocation(req.user.id),
    ]);
    res.json({ orders, location });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/track', trackOrderSseHandler);

router.get('/:id', requireAuth, validate(idParamSchema, 'params'), async (req, res, next) => {
  try {
    const order = await getOrderById(req.params.id, req.user);
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/status',
  requireAuth,
  validate(idParamSchema, 'params'),
  validate(statusSchema),
  async (req, res, next) => {
    try {
      const { order } = await transitionOrderStatus({
        orderId: req.params.id,
        toStatus: req.body.status,
        actor: req.user,
      });
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
