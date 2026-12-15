/**
 * Rate Limiting Middleware for PulseBank API.
 *
 * Uses Redis (INCR + PEXPIRE) when the Redis client is ready so limits are shared
 * across replicas, and falls back to an in-memory fixed-window store when Redis
 * is unavailable (e.g., Render free tier or local dev).
 *
 * Env config:
 *   RATE_LIMIT_ENABLED=true|false (default: true)
 *   RATE_LIMIT_WINDOW_MS=60000    (default: 60s)
 *   RATE_LIMIT_MAX=120            (default: 120 req/window per API key or IP)
 */

function createRateLimiter(options = {}) {
  const buckets = new Map();
  let lastSweep = Date.now();

  function sweepExpired(now) {
    if (now - lastSweep < 30_000) return;
    lastSweep = now;
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(k);
    }
  }

  function getClientKey(req) {
    if (req.auth && req.auth.key_id) return `key:${req.auth.key_id}`;
    const apiKey = req.header('X-API-Key');
    if (apiKey) return `hdr:${apiKey.slice(0, 12)}`;
    const xff = req.header('X-Forwarded-For');
    const ip = xff ? xff.split(',')[0].trim() : req.ip || req.socket?.remoteAddress || 'unknown';
    return `ip:${ip}`;
  }

  async function incrementCounter(redis, key, windowMs) {
    const now = Date.now();
    if (redis && redis.isReady && typeof redis.incr === 'function') {
      try {
        const redisKey = `rl:${options.prefix || 'api'}:${key}`;
        const count = await redis.incr(redisKey);
        if (count === 1) {
          await redis.pExpire(redisKey, windowMs).catch(() =>
            redis.expire(redisKey, Math.ceil(windowMs / 1000))
          );
        }
        let ttlMs = windowMs;
        if (typeof redis.pTTL === 'function') {
          const t = await redis.pTTL(redisKey);
          if (t > 0) ttlMs = t;
        }
        return { count, resetAt: now + ttlMs };
      } catch (_) {
        // Fall through to in-memory store if Redis fails mid-request
      }
    }

    sweepExpired(now);
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const entry = { count: 1, resetAt: now + windowMs };
      buckets.set(key, entry);
      return entry;
    }
    existing.count += 1;
    return existing;
  }

  async function middleware(req, res, next) {
    if (process.env.RATE_LIMIT_ENABLED === 'false') return next();
    if (req.method === 'OPTIONS') return next();
    const path = (req.path || '/').replace(/\/+$/, '') || '/';
    if (path === '/health' || path === '/api/v1/health') return next();

    const windowMs = Number(options.windowMs || process.env.RATE_LIMIT_WINDOW_MS || 60_000);
    const max = Number(options.max || process.env.RATE_LIMIT_MAX || 120);
    if (!Number.isFinite(max) || max <= 0) return next();

    const clientKey = getClientKey(req);
    const { count, resetAt } = await incrementCounter(req.app.locals.redis, clientKey, windowMs);
    const remaining = Math.max(0, max - count);
    const resetEpochSec = Math.ceil(resetAt / 1000);

    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetEpochSec));

    if (count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        error: 'rate_limit_exceeded',
        message: 'Too many requests. Please retry after the cooldown window.',
        limit: max,
        window_ms: windowMs,
        retry_after_seconds: retryAfterSec,
      });
    }

    return next();
  }

  middleware._buckets = buckets;
  return middleware;
}

module.exports = { createRateLimiter };
