import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { Request } from 'express';
import { env } from './config/env';

const options = {
  windowMs: 60_000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests' },
} as const;

function peerKey(req: Request): string {
  return ipKeyGenerator(req.socket.remoteAddress ?? 'unknown');
}

export const authLimit = rateLimit({ ...options, limit: env.AUTH_REQUESTS_PER_MINUTE, keyGenerator: peerKey });
export const publicReadLimit = rateLimit({ ...options, limit: env.READ_REQUESTS_PER_MINUTE, keyGenerator: peerKey });
export const userReadLimit = rateLimit({ ...options, limit: env.READ_REQUESTS_PER_MINUTE, keyGenerator: req => req.userId });
