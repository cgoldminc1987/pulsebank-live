const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const SUPPORTED_EVENTS = [
  'card.issued',
  'card.redeemed',
  'card.reloaded',
  'card.voided',
  'card.frozen',
  'card.unfrozen',
  'refund.created',
  'webhook.test',
  '*',
];

function generateWebhookSecret() {
  return `whsec_${crypto.randomBytes(24).toString('base64url')}`;
}

function isPrivateHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [, a, b] = ipv4.map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

function validateWebhookUrl(urlString) {
  if (typeof urlString !== 'string' || urlString.length > 2048) {
    return { valid: false, error: 'url must be a string up to 2048 characters' };
  }
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { valid: false, error: 'url is not a valid URL' };
  }
  const allowPrivate = process.env.ALLOW_PRIVATE_WEBHOOK_URLS === 'true';
  if (parsed.protocol !== 'https:' && !(allowPrivate && parsed.protocol === 'http:')) {
    return { valid: false, error: 'webhook url must use https://' };
  }
  if (!allowPrivate && isPrivateHostname(parsed.hostname)) {
    return { valid: false, error: 'webhook url must not target private or loopback addresses' };
  }
  return { valid: true, url: parsed.toString() };
}

function signWebhookPayload(secret, timestampSec, bodyString) {
  const sig = crypto
    .createHmac('sha256', String(secret))
    .update(`${timestampSec}.${bodyString}`, 'utf8')
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

function verifyWebhookSignature(secret, signatureHeader, bodyString, toleranceSec = 300) {
  if (!secret || !signatureHeader || typeof bodyString !== 'string') return false;
  const parts = {};
  for (const item of String(signatureHeader).split(',')) {
    const [k, v] = item.split('=');
    if (k && v) parts[k.trim()] = v.trim();
  }
  if (!parts.t || !parts.v1 || !/^\d+$/.test(parts.t)) return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(parts.t));
  if (age > toleranceSec) return false;

  const expected = crypto
    .createHmac('sha256', String(secret))
    .update(`${parts.t}.${bodyString}`, 'utf8')
    .digest('hex');

  const a = Buffer.from(parts.v1, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function ensureWebhookTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS merchant_webhooks (
      id UUID PRIMARY KEY,
      merchant_id TEXT NOT NULL,
      url TEXT NOT NULL,
      secret TEXT NOT NULL,
      events TEXT[] NOT NULL DEFAULT ARRAY['*'],
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id UUID PRIMARY KEY,
      webhook_id UUID NOT NULL,
      merchant_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      status TEXT NOT NULL,
      response_status INT,
      error TEXT,
      attempts INT NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      delivered_at TIMESTAMPTZ
    )
  `);
}

async function deliverSingleWebhook(pool, webhook, eventType, data, options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const maxAttempts = Number.isInteger(options.maxAttempts) ? Math.max(1, options.maxAttempts) : 2;
  const timeoutMs = Number(options.timeoutMs || 5000);

  const deliveryId = uuidv4();
  const timestampSec = Math.floor(Date.now() / 1000);
  const envelope = {
    id: deliveryId,
    event: eventType,
    created_at: new Date(timestampSec * 1000).toISOString(),
    merchant_id: webhook.merchant_id,
    data,
  };
  const bodyString = JSON.stringify(envelope);
  const signature = signWebhookPayload(webhook.secret, timestampSec, bodyString);

  let attempts = 0;
  let status = 'failed';
  let responseStatus = null;
  let lastError = null;
  let deliveredAt = null;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const resp = await fetchImpl(webhook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'PulseBank-Webhooks/1.0',
          'X-PulseBank-Event': eventType,
          'X-PulseBank-Delivery-Id': deliveryId,
          'X-PulseBank-Signature': signature,
        },
        body: bodyString,
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      responseStatus = resp.status;
      if (resp.ok) {
        status = 'delivered';
        deliveredAt = new Date().toISOString();
        lastError = null;
        break;
      }
      lastError = `HTTP ${resp.status}`;
      if (resp.status >= 400 && resp.status < 500) break; // do not retry 4xx
    } catch (err) {
      lastError = err.message || 'delivery error';
    }
  }

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO webhook_deliveries
           (id, webhook_id, merchant_id, event_type, payload, status, response_status, error, attempts, delivered_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)`,
        [
          deliveryId,
          webhook.id,
          webhook.merchant_id,
          eventType,
          bodyString,
          status,
          responseStatus,
          lastError,
          attempts,
          deliveredAt,
        ]
      );
    } catch (e) {
      if (!e || e.code !== '42P01') console.warn('webhook_deliveries insert skipped:', e.message);
    }
  }

  return {
    delivery_id: deliveryId,
    webhook_id: webhook.id,
    url: webhook.url,
    event: eventType,
    status,
    response_status: responseStatus,
    attempts,
    error: lastError,
    delivered_at: deliveredAt,
  };
}

async function dispatchMerchantEvent(pool, merchantId, eventType, data, options = {}) {
  if (!pool || !merchantId) return [];
  let webhooks = [];
  try {
    const { rows } = await pool.query(
      `SELECT id, merchant_id, url, secret, events
         FROM merchant_webhooks
        WHERE merchant_id = $1
          AND active = true
          AND ($2 = ANY(events) OR '*' = ANY(events))`,
      [merchantId, eventType]
    );
    webhooks = rows;
  } catch (e) {
    if (e && e.code === '42P01') return [];
    console.warn('merchant webhook lookup skipped:', e.message);
    return [];
  }

  if (!webhooks.length) return [];
  return Promise.all(
    webhooks.map((wh) => deliverSingleWebhook(pool, wh, eventType, data, options))
  );
}

function emitMerchantEvent(pool, merchantId, eventType, data) {
  dispatchMerchantEvent(pool, merchantId, eventType, data).catch((err) => {
    console.warn(`webhook dispatch error (${eventType}):`, err.message);
  });
}

module.exports = {
  SUPPORTED_EVENTS,
  generateWebhookSecret,
  validateWebhookUrl,
  signWebhookPayload,
  verifyWebhookSignature,
  ensureWebhookTables,
  deliverSingleWebhook,
  dispatchMerchantEvent,
  emitMerchantEvent,
};
