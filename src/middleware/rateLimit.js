import { rateLimit } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import { redis } from '../config/redis.js';
import { extractBearerToken, verifyToken } from './auth.js';

function getUserOrIpKey(req) {
  if (req.path === '/login' || req.path === '/register') return `ip:${req.ip || 'unknown'}`;
  const token =
    extractBearerToken(req) ||
    (typeof req.query.token === 'string' ? req.query.token.trim() : null);

  if (token) {
    try {
      const payload = verifyToken(token);
      if (payload?.sub) {
        return `user:${payload.sub}`;
      }
    } catch {
      // Fall back to IP for invalid tokens
    }
  }
  return `ip:${req.ip || 'unknown'}`;
}

export function createRateLimiter({ name, max, windowMs = 60_000 }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `${name}:${getUserOrIpKey(req)}`,
    store: new RedisStore({
      prefix: `rl:${name}:`,
      sendCommand: (...args) => redis.call(...args),
    }),
    handler: (_req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests, please try again later',
          details: {},
        },
      });
    },
  });
}
