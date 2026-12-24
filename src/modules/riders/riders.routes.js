import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/roles.js';
import { validate } from '../../middleware/validate.js';
import { AppError } from '../../middleware/errors.js';
import { updateRiderLocation } from './riders.service.js';
import { getRiderPendingOffers, acceptOffer } from '../dispatch/dispatch.service.js';
import { publishRiderLocationForAssignedOrders } from '../tracking/tracking.service.js';

const router = Router();

const idParamSchema = z.object({
  id: z.string().uuid(),
});

const acceptParamSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

const locationSchema = z.object({
  lat: z.number().min(-85.05112878).max(85.05112878),
  lng: z.number().min(-180).max(180),
});

router.post(
  '/:id/location',
  requireAuth,
  requireRole('rider'),
  validate(idParamSchema, 'params'),
  validate(locationSchema),
  async (req, res, next) => {
    try {
      if (req.params.id !== req.user.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
      }
      await updateRiderLocation(req.params.id, req.body.lat, req.body.lng);
      await publishRiderLocationForAssignedOrders(req.params.id, req.body.lat, req.body.lng);
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/:id/offers',
  requireAuth,
  requireRole('rider'),
  validate(idParamSchema, 'params'),
  async (req, res, next) => {
    try {
      if (req.params.id !== req.user.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }
      const offers = await getRiderPendingOffers(req.params.id);
      res.status(200).json({ offers });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  requireRole('rider'),
  validate(acceptParamSchema, 'params'),
  async (req, res, next) => {
    try {
      if (req.params.id !== req.user.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }
      const result = await acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
