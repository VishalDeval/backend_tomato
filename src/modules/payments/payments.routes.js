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

export async function receiveWebhook(rawBody, sigHeader) {
  if (!Buffer.isBuffer(rawBody) || !verifyWebhookSignature(rawBody, sigHeader, env.paymentWebhookSecret)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid or expired webhook signature');
  }

  let json;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Malformed webhook JSON payload');
  }

  const parsed = webhookSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', {
      issues: parsed.error.issues,
    });
  }

  return processPaymentWebhook(parsed.data);
}

router.post('/webhook', async (req, res, next) => {
  try {
    const result = await receiveWebhook(req.body, req.headers['x-signature']);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
