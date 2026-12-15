const express = require('express');
const { randomUUID } = require('crypto');
const router = express.Router();
const { requireAdmin } = require('../middleware/auth');

/**
 * PayPal webhook receiver & status/event log.
 * Env: PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID (from the PayPal dashboard),
 *      PAYPAL_ENV = "live" (default) | "sandbox"
 * Fails closed: without all three env vars it answers 503 and trusts nothing.
 */
function paypalBase() {
  return (process.env.PAYPAL_ENV || 'live') === 'sandbox'
    ? 'https://api-m.sandbox.paypal.com'
    : 'https://api-m.paypal.com';
}

function isConfigured() {
  return Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET && process.env.PAYPAL_WEBHOOK_ID);
}

async function ensureProviderEventsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS provider_webhook_events (
      id UUID PRIMARY KEY,
      provider TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_type TEXT,
      merchant_id TEXT,
      payload JSONB NOT NULL,
      received_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (provider, event_id)
    )
  `);
}

async function accessToken() {
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`${paypalBase()}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`PayPal token ${r.status}`);
  return j.access_token;
}

async function verifySignature(req, event) {
  const token = await accessToken();
  const r = await fetch(`${paypalBase()}/v1/notifications/verify-webhook-signature`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      auth_algo: req.header('paypal-auth-algo'),
      cert_url: req.header('paypal-cert-url'),
      transmission_id: req.header('paypal-transmission-id'),
      transmission_sig: req.header('paypal-transmission-sig'),
      transmission_time: req.header('paypal-transmission-time'),
      webhook_id: process.env.PAYPAL_WEBHOOK_ID,
      webhook_event: event
    })
  });
  const j = await r.json().catch(() => ({}));
  return r.ok && j.verification_status === 'SUCCESS';
}

router.get('/status', (req, res) => {
  res.json({
    provider: 'paypal',
    environment: process.env.PAYPAL_ENV || 'live',
    configured: isConfigured(),
    endpoints: ['GET /api/v1/paypal/status', 'POST /api/v1/paypal/webhook', 'GET /api/v1/paypal/events'],
  });
});

router.post('/webhook', async (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({ error: 'PayPal webhook not configured on this host' });
  }
  let event;
  try { event = req.rawBody ? JSON.parse(req.rawBody.toString('utf8')) : req.body; }
  catch (e) { return res.status(400).json({ error: 'invalid JSON' }); }

  let ok = false;
  try { ok = await verifySignature(req, event); }
  catch (e) { console.error('paypal verify error:', e.message); return res.status(502).json({ error: 'verification unavailable' }); }
  if (!ok) return res.status(401).json({ error: 'invalid signature' });

  const type = event.event_type;
  const r = event.resource || {};
  switch (type) {
    case 'PAYMENT.CAPTURE.COMPLETED':
    case 'PAYMENT.CAPTURE.PENDING':
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED':
    case 'PAYMENT.CAPTURE.REFUNDED':
    case 'PAYMENT.CAPTURE.REVERSED':
      console.log(`paypal ${type} id=${r.id} amount=${r.amount && r.amount.value} ${r.amount && r.amount.currency_code} event=${event.id}`);
      break;
    default:
      console.log(`paypal event ignored: ${type} event=${event.id}`);
  }

  let duplicate = false;
  const pool = req.app.locals.pool;
  if (pool && event.id) {
    try {
      await ensureProviderEventsTable(pool);
      const ins = await pool.query(
        `INSERT INTO provider_webhook_events (id, provider, event_id, event_type, payload)
         VALUES ($1,'paypal',$2,$3,$4::jsonb)
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING id`,
        [randomUUID(), String(event.id), String(type || 'unknown'), JSON.stringify(event)]
      );
      duplicate = ins.rowCount === 0;
    } catch (e) {
      console.warn('paypal event persistence skipped:', e.message);
    }
  }

  res.json({ received: true, event_id: event.id || null, duplicate });
});

router.get('/events', requireAdmin, async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureProviderEventsTable(pool);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { rows } = await pool.query(
      `SELECT id, event_id, event_type, payload, received_at
         FROM provider_webhook_events
        WHERE provider='paypal'
        ORDER BY received_at DESC
        LIMIT $1`,
      [limit]
    );
    res.json({ provider: 'paypal', items: rows });
  } catch (e) { next(e); }
});

module.exports = router;
