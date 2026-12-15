const crypto = require('crypto');

/**
 * API Key Authentication & Admin Authorization middleware for PulseBank.
 *
 * Authentication modes:
 *  - Enforced when API_AUTH_REQUIRED=true OR when API_KEYS env var is non-empty
 *    (unless API_AUTH_REQUIRED=false).
 *  - Callers may authenticate with:
 *      1. X-API-Key: <key>
 *      2. Authorization: Bearer <key>
 *      3. X-Admin-Token: <ADMIN_TOKEN> (valid admin token always passes API auth)
 *  - Keys can be provisioned via:
 *      - Env var API_KEYS="pk_key1,mer_cumberland_coffee:pk_key2"
 *      - Postgres table api_keys (SHA-256 hashed, managed via /api/v1/admin/api-keys)
 */

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey), 'utf8').digest('hex');
}

function generateApiKey() {
  const random = crypto.randomBytes(24).toString('base64url');
  return `pb_live_${random}`;
}

function parseEnvApiKeys() {
  const raw = process.env.API_KEYS || '';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry, idx) => {
      const colonIdx = entry.indexOf(':');
      if (colonIdx > 0) {
        return {
          id: `env_${idx + 1}`,
          merchant_id: entry.slice(0, colonIdx).trim(),
          key: entry.slice(colonIdx + 1).trim(),
        };
      }
      return { id: `env_${idx + 1}`, merchant_id: null, key: entry };
    })
    .filter((item) => item.key.length > 0);
}

function isAuthEnforced() {
  if (process.env.API_AUTH_REQUIRED === 'false') return false;
  if (process.env.API_AUTH_REQUIRED === 'true') return true;
  return parseEnvApiKeys().length > 0;
}

function extractPresentedApiKey(req) {
  const headerKey = req.header('X-API-Key');
  if (headerKey && headerKey.trim()) return headerKey.trim();
  const auth = req.header('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  return null;
}

function hasValidAdminToken(req) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return false;
  const headerToken = req.header('X-Admin-Token');
  if (headerToken && safeEqual(headerToken, expected)) return true;
  const auth = req.header('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer && safeEqual(bearer, expected)) return true;
  }
  return false;
}

function isPublicRoute(req) {
  if (req.method === 'OPTIONS') return true;
  const path = (req.path || '/').replace(/\/+$/, '') || '/';

  // Health & static pages
  if (path === '/health' || path === '/api/v1/health') return true;
  if (path === '/kyc' || path.startsWith('/kyc/')) return true;
  if (path === '/plaid' || path.startsWith('/plaid/')) return true;
  if (path.startsWith('/wallet/')) return true;

  // Public receipt/pass balance lookup
  if (req.method === 'GET' && /^\/api\/v1\/cards\/balance\/[^/]+$/.test(path)) return true;

  // Public provider status / health checks
  if (
    req.method === 'GET' &&
    [
      '/api/v1/kyc/status',
      '/api/v1/plaid/status',
      '/api/v1/lithic/status',
      '/api/v1/redotpay/status',
      '/api/v1/shopify/health',
      '/api/v1/square/status',
      '/api/v1/paypal/status',
      '/api/v1/integrations/status',
      '/api/v1/distributor/catalog',
    ].includes(path)
  ) {
    return true;
  }

  // Provider-signed webhooks (each verifies its own cryptographic signature)
  if (
    req.method === 'POST' &&
    [
      '/api/v1/stripe/webhook',
      '/api/v1/paypal/webhook',
      '/api/v1/redotpay/webhook',
      '/api/v1/kyc/webhook',
      '/api/v1/square/webhook',
    ].includes(path)
  ) {
    return true;
  }

  // OAuth callback & applicant-facing KYC session endpoints
  if (req.method === 'GET' && path === '/api/v1/square/oauth/callback') return true;
  if (path === '/api/v1/kyc/session' || path.startsWith('/api/v1/kyc/session/')) return true;

  // Admin routes perform their own strict requireAdmin check
  if (path === '/api/v1/admin' || path.startsWith('/api/v1/admin/')) return true;
  if (path === '/api/v1/kyc/admin/verify') return true;

  return false;
}

async function lookupDbApiKey(pool, rawKey) {
  if (!pool) return null;
  const keyHash = hashApiKey(rawKey);
  try {
    const { rows } = await pool.query(
      `SELECT id, name, merchant_id, scopes, active
         FROM api_keys
        WHERE key_hash = $1 AND active = true
        LIMIT 1`,
      [keyHash]
    );
    if (!rows[0]) return null;
    // Update last_used_at asynchronously; never block auth on stats write
    pool.query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [rows[0].id]).catch(() => {});
    return rows[0];
  } catch (e) {
    // Table may not exist yet on an unmigrated DB (42P01 = undefined_table)
    if (e && e.code === '42P01') return null;
    throw e;
  }
}

async function apiKeyAuth(req, res, next) {
  try {
    if (isPublicRoute(req)) {
      req.auth = { mode: 'public' };
      return next();
    }

    // Valid ADMIN_TOKEN always satisfies API authentication
    if (hasValidAdminToken(req)) {
      req.auth = { mode: 'admin', type: 'admin_token', merchant_id: null, scopes: ['*'] };
      return next();
    }

    const presentedKey = extractPresentedApiKey(req);
    const enforced = isAuthEnforced();

    if (!presentedKey) {
      if (!enforced) {
        req.auth = { mode: 'open', type: 'none', merchant_id: null, scopes: ['*'] };
        return next();
      }
      return res.status(401).json({
        error: 'api_key_required',
        message: 'Provide a valid API key via X-API-Key or Authorization: Bearer <key>',
      });
    }

    // 1. Check env-configured static keys
    const envKeys = parseEnvApiKeys();
    for (const entry of envKeys) {
      if (safeEqual(presentedKey, entry.key)) {
        req.auth = {
          mode: 'authenticated',
          type: 'env_api_key',
          key_id: entry.id,
          merchant_id: entry.merchant_id,
          scopes: ['*'],
        };
        return next();
      }
    }

    // 2. Check DB-backed hashed API keys
    const dbKey = await lookupDbApiKey(req.app.locals.pool, presentedKey);
    if (dbKey) {
      req.auth = {
        mode: 'authenticated',
        type: 'db_api_key',
        key_id: dbKey.id,
        name: dbKey.name,
        merchant_id: dbKey.merchant_id || null,
        scopes: Array.isArray(dbKey.scopes) && dbKey.scopes.length ? dbKey.scopes : ['*'],
      };
      return next();
    }

    return res.status(401).json({
      error: 'invalid_api_key',
      message: 'The provided API key is invalid or revoked',
    });
  } catch (err) {
    return next(err);
  }
}

function requireAdmin(req, res, next) {
  const token = process.env.ADMIN_TOKEN;
  if (!token) {
    return res.status(401).json({ error: 'ADMIN_TOKEN is not configured on the API service' });
  }
  const provided = req.header('X-Admin-Token');
  if (!provided || !safeEqual(provided, token)) {
    return res.status(401).json({ error: 'admin token required' });
  }
  req.auth = { mode: 'admin', type: 'admin_token', merchant_id: null, scopes: ['*'] };
  return next();
}

module.exports = {
  apiKeyAuth,
  requireAdmin,
  safeEqual,
  hashApiKey,
  generateApiKey,
  isAuthEnforced,
  isPublicRoute,
};
