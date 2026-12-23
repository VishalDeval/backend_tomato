import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/roles.js';
import { validate } from '../../middleware/validate.js';
import { AppError } from '../../middleware/errors.js';
import { updateRiderLocation } from './riders.service.js';

const router = Router();

const idParamSchema = z.object({
  id: z.string().uuid(),
});

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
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
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
