import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errors.js';
import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { registerUser, loginUser } from './auth.service.js';

const router = Router();

const registerSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.string().email(),
  password: z.string().min(env.isProd ? 12 : 6).refine(value => Buffer.byteLength(value) <= 72, 'Maximum password length is 72 bytes'),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-85.05112878).max(85.05112878).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    if (env.isProd && !env.enableEval && req.body.role !== 'customer') {
      throw new AppError(403, 'FORBIDDEN', 'Staff accounts require operator provisioning');
    }
    const result = await registerUser(req.body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/login', validate(loginSchema), async (req, res, next) => {
  try {
    const result = await loginUser(req.body);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.status(200).json({ user: req.user });
});

export default router;
