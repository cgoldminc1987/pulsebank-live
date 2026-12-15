const crypto = require('crypto');
const { randomUUID } = require('crypto');
const { emitMerchantEvent } = require('../services/webhooks');
// Node 18+ has global fetch; node-fetch v3 is ESM-only and breaks require()

/**
 * Square POS Middleware for PulseBank Gift Cards
 * For Cumberland / Courtenay brick-and-mortar pilot
 * Handles OAuth + redeem flow + offline queue + signed Square webhooks
 */

function squareStatusHandler(req, res) {
  res.json({
    ok: true,
    adapter: 'square',
    oauth_configured: Boolean(process.env.SQUARE_APP_ID && process.env.SQUARE_APP_SECRET),
    webhook_configured: Boolean(process.env.SQUARE_WEBHOOK_SIGNATURE_KEY),
    endpoints: [
      'GET /api/v1/square/status',
      'GET /api/v1/square/oauth/callback',
      'POST /api/v1/square/redeem',
      'POST /api/v1/square/webhook',
    ],
  });
}

// 1. OAuth - connect Square location to PulseBank merchant
async function squareOAuthCallback(req, res) {
  const { code, merchant_id } = req.query;
  if (!code || !merchant_id) {
    return res.status(400).json({ error: 'code and merchant_id query parameters are required' });
  }
  if (!process.env.SQUARE_APP_ID || !process.env.SQUARE_APP_SECRET) {
    return res.status(503).json({ error: 'SQUARE_APP_ID / SQUARE_APP_SECRET not configured' });
  }
  const tokenRes = await fetch('https://connect.squareup.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.SQUARE_APP_ID,
      client_secret: process.env.SQUARE_APP_SECRET,
      code,
      grant_type: 'authorization_code'
    })
  });
  const tokens = await tokenRes.json();
  if (!tokenRes.ok || !tokens.access_token) {
    return res.status(502).json({ error: 'Square OAuth token exchange failed', detail: tokens.message || tokenRes.status });
  }
  const pool = req.app.locals.pool;
  await pool.query('UPDATE merchants SET square_location_id=$1, square_access_token=$2 WHERE id=$3', [tokens.merchant_id, tokens.access_token, merchant_id]);
  res.json({ ok:true, message:`Connected Square location ${tokens.merchant_id} to PulseBank ${merchant_id}`, next: 'Scan gift cards at POS' });
}

// 2. Middleware that intercepts Square payment webhook or local POS scan
// POST /api/v1/square/redeem - called from Square Terminal custom app or local Electron POS
async function squareRedeemHandler(req, res) {
  const { barcode, amount_cad, merchant_id, square_payment_id } = req.body || {};
  const pool = req.app.locals.pool;

  if (!barcode || !merchant_id) return res.status(400).json({ error: 'barcode and merchant_id are required' });
  if (!Number.isInteger(amount_cad) || amount_cad <= 0) return res.status(400).json({ error: 'amount_cad must be a positive integer in cents' });

  const idemKey = `square_${square_payment_id || randomUUID()}`;

  // Idempotency: replay the same Square payment without double-debiting
  if (square_payment_id) {
    const dup = await pool.query('SELECT 1 FROM ledger_entries WHERE idempotency_key=$1', [idemKey]).catch(()=>({rows:[]}));
    if (dup.rows[0]) return res.status(200).json({ ok:true, idempotent_replay:true, square_payment_id });
  }

  // Find card: a barcode registered via /barcodes/register first, else the card own barcode
  let card = (await pool.query('SELECT c.* FROM cards c JOIN barcode_aliases b ON b.card_id=c.id WHERE b.barcode=$1 AND c.merchant_id=$2', [barcode, merchant_id])).rows[0];
  if (!card) card = (await pool.query('SELECT * FROM cards WHERE barcode=$1 AND merchant_id=$2', [barcode, merchant_id])).rows[0];
  if (!card) {
    // Card unknown locally: never block an island shop - queue the redemption for sync
    await pool.query("INSERT INTO offline_queue (id, merchant_id, barcode, action, amount_cad) VALUES ($1,$2,$3,'REDEEM',$4)", [randomUUID(), merchant_id, barcode, amount_cad]).catch(()=>{});
    return res.status(202).json({ queued:true, message:'Card not found locally - queued for sync (important for island shops)' });
  }
  if (card.status && card.status !== 'issued') {
    return res.status(400).json({ error: `card ${card.status}` });
  }
  if (card.balance_cad < amount_cad) return res.status(402).json({ error:'Insufficient balance', balance_cad: card.balance_cad, receipt_text: `Balance $${(card.balance_cad/100).toFixed(2)} - No expiry per BC BPCPA` });

  const newBal = card.balance_cad - amount_cad;
  await pool.query('BEGIN');
  try {
    await pool.query("UPDATE cards SET balance_cad=$1, status=CASE WHEN $1::int=0 THEN 'redeemed' ELSE status END WHERE id=$2", [newBal, card.id]);
    await pool.query("INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key) VALUES ($1,$2,$3,'REDEEM',$4,$5,$6)", [randomUUID(), card.id, merchant_id, -amount_cad, newBal, idemKey]);
    await pool.query('COMMIT');
  } catch(e) {
    await pool.query('ROLLBACK').catch(()=>{});
    throw e;
  }

  emitMerchantEvent(pool, merchant_id, 'card.redeemed', {
    id: card.id,
    merchant_id,
    redeemed_cad: amount_cad,
    balance_after: newBal,
    source: 'square_pos',
    square_payment_id: square_payment_id || null,
  });

  // Respond to Square POS with partial payment handling
  res.json({
    ok: true,
    redeemed_cad: amount_cad,
    balance_after_cad: newBal,
    square_partial_payment: {
      amount_money: { amount: amount_cad, currency: 'CAD' },
      tender_type: 'OTHER',
      note: `PulseBank GC ${barcode} - Remaining $${(newBal/100).toFixed(2)}`
    },
    receipt_footer: `PulseBank Gift Card - No expiry, No fees per BC BPCPA s.56 | Balance: $${(newBal/100).toFixed(2)} | Check: https://api.pulsebank.ca/api/v1/cards/balance/${barcode} | Funds held in segregated trust at Peoples Trust`
  });
}

// 3. Verify Square HMAC-SHA256 webhook signature (base64 HMAC of notificationUrl + rawBody)
function verifySquareWebhookSignature(signatureHeader, rawBody, signatureKey, notificationUrl) {
  if (!signatureHeader || !rawBody || !signatureKey || !notificationUrl) return false;
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expected = crypto
    .createHmac('sha256', signatureKey)
    .update(notificationUrl + bodyStr, 'utf8')
    .digest('base64');
  const a = Buffer.from(String(signatureHeader), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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

// POST /api/v1/square/webhook - receives signed Square events and persists idempotently
async function squareWebhookHandler(req, res) {
  const sigKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  if (!sigKey) {
    return res.status(503).json({ error: 'SQUARE_WEBHOOK_SIGNATURE_KEY is not configured on this host' });
  }
  const notificationUrl =
    process.env.SQUARE_WEBHOOK_URL ||
    `${process.env.PUBLIC_BASE_URL || 'https://api.pulsebank.ca'}/api/v1/square/webhook`;
  const sig = req.header('x-square-hmacsha256-signature');
  const rawBody = req.rawBody || JSON.stringify(req.body || {});
  if (!verifySquareWebhookSignature(sig, rawBody, sigKey, notificationUrl)) {
    return res.status(401).json({ error: 'invalid Square webhook signature' });
  }

  let event;
  try {
    event = Buffer.isBuffer(rawBody) ? JSON.parse(rawBody.toString('utf8')) : (typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody);
  } catch {
    return res.status(400).json({ error: 'invalid JSON' });
  }

  const eventId = String(event.event_id || randomUUID());
  const eventType = String(event.type || 'unknown');
  const merchantId = event.merchant_id ? String(event.merchant_id) : null;
  const pool = req.app.locals.pool;

  if (pool) {
    try {
      await ensureProviderEventsTable(pool);
      const ins = await pool.query(
        `INSERT INTO provider_webhook_events (id, provider, event_id, event_type, merchant_id, payload)
         VALUES ($1,'square',$2,$3,$4,$5::jsonb)
         ON CONFLICT (provider, event_id) DO NOTHING
         RETURNING id`,
        [randomUUID(), eventId, eventType, merchantId, JSON.stringify(event)]
      );
      return res.json({ received: true, event_id: eventId, event_type: eventType, duplicate: ins.rowCount === 0 });
    } catch (e) {
      console.error('square webhook persistence failed:', e.message);
      return res.status(500).json({ error: 'failed to persist square event' });
    }
  }

  return res.json({ received: true, event_id: eventId, event_type: eventType });
}

module.exports = {
  squareStatusHandler,
  squareOAuthCallback,
  squareRedeemHandler,
  squareWebhookHandler,
  verifySquareWebhookSignature,
};
