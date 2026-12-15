const express = require('express');
const router = express.Router();
const { isAuthEnforced } = require('../middleware/auth');

router.get('/health', async (req,res)=>{
  const pool = req.app.locals.pool;
  let dbOk = false;
  try { await pool.query('SELECT 1'); dbOk = true; } catch(e){}
  const redisOk = req.app.locals.redis?.isReady ?? false;
  res.status(dbOk ? 200 : 503).json({
    ok: dbOk,
    timestamp: new Date().toISOString(),
    host: 'own-host',
    trust_account_id: 'trust_bc_001',
    bc_compliance: true,
    bins: ['469344 Visa','511340 MC','492726 Vanilla-style'],
    security: {
      api_key_auth_enforced: isAuthEnforced(),
      rate_limiting_enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    },
    services: { postgres: dbOk?'up':'down', redis: redisOk?'up':'down', processor: process.env.PROCESSOR||'thredd' },
    endpoints: [
      'GET /api/v1/health',
      'GET /api/v1/integrations/status',
      'GET /api/v1/integrations/offline-queue',
      'POST /api/v1/integrations/offline-queue/sync',
      'POST /api/v1/cards/issue',
      'GET /api/v1/cards/:id',
      'POST /api/v1/cards/:id/redeem',
      'POST /api/v1/cards/:id/reload',
      'POST /api/v1/cards/:id/freeze',
      'POST /api/v1/cards/:id/unfreeze',
      'POST /api/v1/cards/:id/void',
      'GET /api/v1/cards/:id/balance',
      'GET /api/v1/cards/balance/:barcode',
      'GET /api/v1/cards/:id/transactions',
      'POST /api/v1/cards/:id/wallet',
      'GET /api/v1/square/status',
      'POST /api/v1/square/redeem',
      'POST /api/v1/square/webhook',
      'GET /api/v1/shopify/health',
      'POST /api/v1/shopify/redeem',
      'POST /api/v1/barcodes/register',
      'DELETE /api/v1/barcodes/:barcode',
      'GET /api/v1/merchants/:id/settlement',
      'GET /api/v1/merchants/:id/summary',
      'GET /api/v1/merchants/:id/ledger',
      'POST /api/v1/merchants/:id/webhooks',
      'GET /api/v1/merchants/:id/webhooks',
      'GET /api/v1/distributor/catalog',
      'POST /api/v1/distributor/issue',
      'POST /api/v1/refunds',
      'GET /api/v1/refunds/:id',
      'GET /api/v1/paypal/status',
      'POST /api/v1/paypal/webhook',
      'POST /api/v1/kyc/session',
      'GET /api/v1/kyc/session/:reference',
      'GET /api/v1/kyc/session/:reference/refresh',
      'GET /api/v1/kyc',
      'GET /api/v1/kyc/status',
      'GET /kyc (verify your identity)'
    ],
    kyc: { provider: 'stripe_identity', checks: ['government_id_document','selfie_match','live_capture'], webhook: Boolean(process.env.STRIPE_WEBHOOK_SECRET) }
  });
});
module.exports = router;
