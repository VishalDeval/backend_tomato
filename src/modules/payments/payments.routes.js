import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { verifyWebhookSignature, processPaymentWebhook } from './payments.service.js';

const router = Router();

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().int().min(0),
  }),
});

router.post('/webhook', async (req, res, next) => {
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    const sigHeader = req.headers['x-signature'];

    if (!verifyWebhookSignature(rawBody, sigHeader, env.paymentWebhookSecret)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid or expired webhook signature');
    }

    let json;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Malformed webhook JSON payload');
    }

    const parsed = webhookSchema.safeParse(json);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', {
        issues: parsed.error.issues,
      });
    }

    const result = await processPaymentWebhook(parsed.data);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
