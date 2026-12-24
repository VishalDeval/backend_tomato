import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/auth.js';
import { requireRole } from '../../middleware/roles.js';
import { validate } from '../../middleware/validate.js';
import { askSupport, getDelayStats } from './support.service.js';

export const supportRouter = Router();
export const opsRouter = Router();

const askSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.string().uuid().optional(),
});

supportRouter.post(
  '/ask',
  requireAuth,
  requireRole('customer'),
  validate(askSchema),
  async (req, res, next) => {
    try {
      const result = await askSupport({
        customerId: req.user.id,
        question: req.body.question,
        orderId: req.body.order_id,
      });
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

opsRouter.get('/delays', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const stats = await getDelayStats();
    res.status(200).json(stats);
  } catch (err) {
    next(err);
  }
});
