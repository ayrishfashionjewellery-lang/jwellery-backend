import { ERROR_CODES } from '../constants/api.js';
import { rateLimit } from 'express-rate-limit';

import { ApiError } from '../utils/ApiError.js';

/**
 * Baseline per-IP limiter for the API. In-memory store: correct for a single instance only.
 * A shared store (e.g. Redis) is required before running more than one instance.
 *
 * On Vercel, set TRUST_PROXY=1 (one platform hop). Never set Express trust proxy to boolean
 * `true` — express-rate-limit rejects that as trivially spoofable. The default key
 * generator uses Express `req.ip`, which honours X-Forwarded-For only when trust proxy
 * hops are configured. The standardized Forwarded header is ignored by Express, so that
 * validator is disabled to prevent ERR_ERL_FORWARDED_HEADER when platforms also send it.
 */
export function apiRateLimiter({ windowMs, max, id, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(id ? { identifier: id } : {}),
    ...(keyGenerator ? { keyGenerator } : {}),
    validate: {
      forwardedHeader: false,
    },
    handler: (_req, _res, next) => {
      next(
        new ApiError(429, ERROR_CODES.RATE_LIMITED, 'Too many requests, please try again later'),
      );
    },
  });
}
