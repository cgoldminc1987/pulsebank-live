const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { isAuthEnforced } = require('../middleware/auth');
const { emitMerchantEvent } = require('../services/webhooks');

// GET /api/v1/integrations/status - unified status of all connected rails & providers
router.get('/status', (req, res) => {
  const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY);
  const stripeWebhookConfigured = Boolean(process.env.STRIPE_WEBHOOK_SECRET);
  const plaidEnv = process.env.PLAID_ENV || 'production';
  const lithicBase = process.env.LITHIC_BASE_URL || 'https://sandbox.lithic.com/v1';

  res.json({
    timestamp: new Date().toISOString(),
    security: {
      api_key_auth_enforced: isAuthEnforced(),
      admin_token_configured: Boolean(process.env.ADMIN_TOKEN),
      rate_limiting_enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    },
    providers: {
      stripe: {
        configured: stripeConfigured,
        webhook_configured: stripeWebhookConfigured,
        connect_configured: Boolean(process.env.STRIPE_CONNECT_ACCOUNT_ID),
        endpoints: ['POST /api/v1/stripe/webhook', 'GET /api/v1/stripe/orders/:sessionId', 'POST /api/v1/refunds'],
      },
      kyc_stripe_identity: {
        provider: process.env.KYC_PROVIDER || 'stripe_identity',
        configured: stripeConfigured,
        manual_review_fallback: process.env.KYC_MANUAL_REVIEW !== 'off',
        endpoints: ['POST /api/v1/kyc/session', 'GET /api/v1/kyc/status', 'POST /api/v1/kyc/webhook'],
      },
      square: {
        oauth_configured: Boolean(process.env.SQUARE_APP_ID && process.env.SQUARE_APP_SECRET),
        webhook_configured: Boolean(process.env.SQUARE_WEBHOOK_SIGNATURE_KEY),
        pos_redemption_ready: true,
        endpoints: ['GET /api/v1/square/status', 'POST /api/v1/square/redeem', 'POST /api/v1/square/webhook', 'GET /api/v1/square/oauth/callback'],
      },
      shopify: {
        configured: true,
        mode: 'redemption-only',
        endpoints: ['GET /api/v1/shopify/health', 'POST /api/v1/shopify/redeem'],
      },
      plaid: {
        configured: Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET),
        environment: plaidEnv,
        endpoints: ['GET /api/v1/plaid/status', 'POST /api/v1/plaid/link-token', 'POST /api/v1/plaid/exchange'],
      },
      lithic: {
        configured: Boolean(process.env.LITHIC_API_KEY),
        environment: lithicBase.includes('sandbox') ? 'sandbox' : 'production',
        endpoints: ['GET /api/v1/lithic/status', 'POST /api/v1/lithic/cards'],
      },
      paypal: {
        configured: Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET && process.env.PAYPAL_WEBHOOK_ID),
        environment: process.env.PAYPAL_ENV || 'live',
        endpoints: ['GET /api/v1/paypal/status', 'POST /api/v1/paypal/webhook', 'GET /api/v1/paypal/events'],
      },
      redotpay: {
        configured: Boolean(process.env.REDOTPAY_APP_KEY),
        environment: 'sandbox',
        endpoints: ['GET /api/v1/redotpay/status', 'POST /api/v1/redotpay/orders', 'POST /api/v1/redotpay/webhook'],
      },
      distributors: {
        supported: ['givex', 'datacandy', 'tango'],
        givex_configured: Boolean(process.env.GIVEX_KEY),
        datacandy_configured: Boolean(process.env.DATACANDY_KEY),
        tango_configured: Boolean(process.env.TANGO_KEY),
        endpoints: ['GET /api/v1/distributor/catalog', 'POST /api/v1/distributor/issue'],
      },
    },
  });
});

// GET /api/v1/integrations/offline-queue - inspect offline Square/Shopify POS redemptions
router.get('/offline-queue', async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    const merchantId = req.query.merchant_id || (req.auth && req.auth.merchant_id) || null;
    const onlyPending = req.query.pending !== 'false';
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

    const params = [];
    const clauses = [];
    if (merchantId) {
      params.push(String(merchantId));
      clauses.push(`merchant_id = $${params.length}`);
    }
    if (onlyPending) {
      clauses.push('synced_at IS NULL');
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);

    const { rows } = await pool.query(
      `SELECT id, merchant_id, barcode, action, amount_cad, queued_at, synced_at
         FROM offline_queue
         ${where}
        ORDER BY queued_at ASC
        LIMIT $${params.length}`,
      params
    );

    res.json({
      merchant_id: merchantId,
      pending_only: onlyPending,
      count: rows.length,
      items: rows,
    });
  } catch (e) { next(e); }
});

// POST /api/v1/integrations/offline-queue/sync - reconcile queued POS redemptions against cards/ledger
router.post('/offline-queue/sync', async (req, res, next) => {
  const pool = req.app.locals.pool;
  try {
    const merchantId = (req.body && req.body.merchant_id) || (req.auth && req.auth.merchant_id) || null;
    const limit = Math.min(100, Math.max(1, Number((req.body && req.body.limit) || 50)));

    const params = [];
    let where = 'WHERE synced_at IS NULL';
    if (merchantId) {
      params.push(String(merchantId));
      where += ` AND merchant_id = $${params.length}`;
    }
    params.push(limit);

    const { rows: queued } = await pool.query(
      `SELECT id, merchant_id, barcode, action, amount_cad, queued_at
         FROM offline_queue
         ${where}
        ORDER BY queued_at ASC
        LIMIT $${params.length}`,
      params
    );

    const results = [];
    let syncedCount = 0;
    let skippedCount = 0;

    for (const item of queued) {
      if (item.action !== 'REDEEM' || !Number.isInteger(item.amount_cad) || item.amount_cad <= 0) {
        skippedCount += 1;
        results.push({ queue_id: item.id, status: 'skipped', reason: `unsupported action or amount (${item.action})` });
        continue;
      }

      const idemKey = `offline_${item.id}`;
      await pool.query('BEGIN');
      try {
        // Resolve card by alias or primary barcode with row lock
        let cardRes = await pool.query(
          `SELECT c.*
             FROM cards c
             JOIN barcode_aliases b ON b.card_id = c.id
            WHERE b.barcode = $1 AND c.merchant_id = $2
            FOR UPDATE OF c`,
          [item.barcode, item.merchant_id]
        );
        if (!cardRes.rows[0]) {
          cardRes = await pool.query(
            'SELECT * FROM cards WHERE barcode = $1 AND merchant_id = $2 FOR UPDATE',
            [item.barcode, item.merchant_id]
          );
        }

        const card = cardRes.rows[0];
        if (!card) {
          await pool.query('ROLLBACK');
          skippedCount += 1;
          results.push({ queue_id: item.id, barcode: item.barcode, status: 'pending', reason: 'card_not_found' });
          continue;
        }
        if (card.status !== 'issued') {
          await pool.query('ROLLBACK');
          skippedCount += 1;
          results.push({ queue_id: item.id, card_id: card.id, status: 'blocked', reason: `card_${card.status}` });
          continue;
        }
        if (card.balance_cad < item.amount_cad) {
          await pool.query('ROLLBACK');
          skippedCount += 1;
          results.push({
            queue_id: item.id,
            card_id: card.id,
            status: 'insufficient_balance',
            balance_cad: card.balance_cad,
            requested_cad: item.amount_cad,
          });
          continue;
        }

        const newBal = card.balance_cad - item.amount_cad;
        await pool.query(
          "UPDATE cards SET balance_cad=$1, status=CASE WHEN $1::int=0 THEN 'redeemed' ELSE status END WHERE id=$2",
          [newBal, card.id]
        );
        await pool.query(
          `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key)
           VALUES ($1,$2,$3,'REDEEM',$4,$5,$6)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [uuidv4(), card.id, item.merchant_id, -item.amount_cad, newBal, idemKey]
        );
        await pool.query('UPDATE offline_queue SET synced_at=NOW() WHERE id=$1', [item.id]);
        await pool.query('COMMIT');

        syncedCount += 1;
        results.push({
          queue_id: item.id,
          card_id: card.id,
          status: 'synced',
          redeemed_cad: item.amount_cad,
          balance_after: newBal,
        });
        emitMerchantEvent(pool, item.merchant_id, 'card.redeemed', {
          id: card.id,
          merchant_id: item.merchant_id,
          redeemed_cad: item.amount_cad,
          balance_after: newBal,
          source: 'offline_queue_sync',
        });
      } catch (innerErr) {
        await pool.query('ROLLBACK').catch(() => {});
        skippedCount += 1;
        results.push({ queue_id: item.id, status: 'error', reason: innerErr.message });
      }
    }

    res.json({
      processed: queued.length,
      synced: syncedCount,
      skipped: skippedCount,
      results,
    });
  } catch (e) { next(e); }
});

module.exports = router;
