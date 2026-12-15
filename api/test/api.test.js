process.env.NODE_ENV = 'test';
process.env.REDIS_DISABLE = 'true';
process.env.ADMIN_TOKEN = 'test_admin_secret_123';
process.env.RATE_LIMIT_ENABLED = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const app = require('../src/server');
const { createRateLimiter } = require('../src/middleware/rateLimit');
const {
  signWebhookPayload,
  verifyWebhookSignature,
  validateWebhookUrl,
  deliverSingleWebhook,
} = require('../src/services/webhooks');
const { verifySquareWebhookSignature } = require('../src/adapters/square');

/**
 * Lightweight in-memory Postgres mock supporting the exact queries used by
 * PulseBank routes (cards, ledger_entries, merchants, barcode_aliases,
 * api_keys, merchant_webhooks, webhook_deliveries, offline_queue,
 * provider_webhook_events, customers, kyc_verifications).
 */
function createMockPool() {
  const db = {
    merchants: [
      { id: 'mer_cumberland_coffee', name: 'Cumberland Village Coffee', city: 'Cumberland', trust_account_id: 'trust_bc_001', fee_bps: 700, created_at: new Date().toISOString() },
      { id: 'mer_comox_boutique', name: 'Comox Boutique Collective', city: 'Comox', trust_account_id: 'trust_bc_001', fee_bps: 500, created_at: new Date().toISOString() },
    ],
    cards: [],
    ledger_entries: [],
    barcode_aliases: [],
    api_keys: [],
    merchant_webhooks: [],
    webhook_deliveries: [],
    offline_queue: [],
    provider_webhook_events: [],
    customers: [],
    kyc_verifications: [],
  };

  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(q)) return { rows: [], rowCount: 0 };
    if (/^CREATE TABLE|^CREATE INDEX|^ALTER TABLE/i.test(q)) return { rows: [], rowCount: 0 };
    if (/^SELECT 1$/i.test(q)) return { rows: [{ '?column?': 1 }], rowCount: 1 };

    // --- api_keys ---
    if (/^INSERT INTO api_keys/i.test(q)) {
      const [id, name, key_prefix, key_hash, merchant_id, scopes] = params;
      db.api_keys.push({ id, name, key_prefix, key_hash, merchant_id, scopes, active: true, last_used_at: null, created_at: new Date().toISOString() });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM api_keys WHERE key_hash = \$1/i.test(q)) {
      const row = db.api_keys.find((k) => k.key_hash === params[0] && k.active);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^UPDATE api_keys SET last_used_at/i.test(q)) {
      const row = db.api_keys.find((k) => k.id === params[0]);
      if (row) row.last_used_at = new Date().toISOString();
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (/FROM api_keys ORDER BY/i.test(q)) {
      return { rows: [...db.api_keys], rowCount: db.api_keys.length };
    }
    if (/^UPDATE api_keys SET active=false WHERE id=\$1/i.test(q)) {
      const row = db.api_keys.find((k) => k.id === params[0] && k.active);
      if (!row) return { rows: [], rowCount: 0 };
      row.active = false;
      return { rows: [], rowCount: 1 };
    }

    // --- cards ---
    if (/^INSERT INTO cards/i.test(q)) {
      if (q.includes('payment_rail')) {
        const [id, merchant_id, amount_cad, type, barcode, recipient_email, aggregator, external_reference, payment_rail, stripe_payment_intent_id] = params;
        db.cards.push({
          id, merchant_id, amount_cad, balance_cad: amount_cad, type, status: 'issued',
          barcode, no_expiry: true, recipient_email: recipient_email || null, aggregator,
          external_reference, payment_rail, stripe_payment_intent_id,
          network: null, bin: null, is_reloadable: false, cdic_eligible: true,
          frozen_reason: null, frozen_at: null, issued_at: new Date().toISOString(),
        });
      } else {
        // distributor insert
        const [id, merchant_id, amount_cad, barcode, recipient_email, aggregator, external_reference] = params;
        db.cards.push({
          id, merchant_id, amount_cad, balance_cad: amount_cad, type: 'closed_loop', status: 'issued',
          barcode, no_expiry: true, recipient_email, aggregator, external_reference,
          payment_rail: null, stripe_payment_intent_id: null, network: null, bin: null,
          is_reloadable: false, cdic_eligible: true, frozen_reason: null, frozen_at: null,
          issued_at: new Date().toISOString(),
        });
      }
      return { rows: [], rowCount: 1 };
    }

    if (/SELECT c\.barcode, c\.balance_cad, c\.status, c\.no_expiry FROM cards c/i.test(q)) {
      const bc = params[0];
      const alias = db.barcode_aliases.find((b) => b.barcode === bc);
      const card = db.cards.find((c) => c.barcode === bc || (alias && c.id === alias.card_id));
      return { rows: card ? [{ barcode: card.barcode, balance_cad: card.balance_cad, status: card.status, no_expiry: card.no_expiry }] : [], rowCount: card ? 1 : 0 };
    }

    if (/FROM cards c JOIN barcode_aliases b ON b\.card_id\s*=\s*c\.id WHERE b\.barcode\s*=\s*\$1 AND c\.merchant_id\s*=\s*\$2/i.test(q)) {
      const alias = db.barcode_aliases.find((b) => b.barcode === params[0]);
      const card = alias ? db.cards.find((c) => c.id === alias.card_id && c.merchant_id === params[1]) : null;
      return { rows: card ? [{ ...card }] : [], rowCount: card ? 1 : 0 };
    }

    if (/SELECT \* FROM cards WHERE barcode\s*=\s*\$1 AND merchant_id\s*=\s*\$2/i.test(q)) {
      const card = db.cards.find((c) => c.barcode === params[0] && c.merchant_id === params[1]);
      return { rows: card ? [{ ...card }] : [], rowCount: card ? 1 : 0 };
    }

    if (/FROM cards WHERE id=\$1/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[0]);
      return { rows: card ? [{ ...card }] : [], rowCount: card ? 1 : 0 };
    }

    if (/^UPDATE cards SET balance_cad=\$1, status='issued' WHERE id=\$2/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[1]);
      if (card) { card.balance_cad = params[0]; card.status = 'issued'; }
      return { rows: [], rowCount: card ? 1 : 0 };
    }

    if (/^UPDATE cards SET balance_cad=\$1, status=CASE WHEN \$1::int=0 THEN 'redeemed'/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[1]);
      if (card) {
        card.balance_cad = params[0];
        if (params[0] === 0) card.status = 'redeemed';
      }
      return { rows: [], rowCount: card ? 1 : 0 };
    }

    if (/^UPDATE cards SET status='frozen', frozen_reason=\$2, frozen_at=NOW\(\) WHERE id=\$1/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[0]);
      if (card) { card.status = 'frozen'; card.frozen_reason = params[1]; card.frozen_at = new Date().toISOString(); }
      return { rows: [], rowCount: card ? 1 : 0 };
    }

    if (/^UPDATE cards SET status=\$1, frozen_reason=NULL, frozen_at=NULL WHERE id=\$2/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[1]);
      if (card) { card.status = params[0]; card.frozen_reason = null; card.frozen_at = null; }
      return { rows: [], rowCount: card ? 1 : 0 };
    }

    if (/^UPDATE cards SET status='voided', balance_cad=0 WHERE id=\$1/i.test(q)) {
      const card = db.cards.find((c) => c.id === params[0]);
      if (card) { card.status = 'voided'; card.balance_cad = 0; }
      return { rows: [], rowCount: card ? 1 : 0 };
    }

    // --- ledger_entries ---
    if (/^INSERT INTO ledger_entries/i.test(q)) {
      const typeMatch = q.match(/'(ISSUE|REDEEM|RELOAD|VOID|FREEZE|UNFREEZE|REFUND)'/);
      const type = typeMatch ? typeMatch[1] : 'ISSUE';
      const id = params[0];
      const card_id = params[1];
      const merchant_id = params[2];
      let amount_cad = 0;
      let balance_after = 0;
      let idempotency_key = null;
      if (type === 'ISSUE') {
        amount_cad = params[3];
        balance_after = params[3];
        idempotency_key = params[4];
      } else if (type === 'FREEZE' || type === 'UNFREEZE') {
        amount_cad = 0;
        balance_after = params[3];
      } else if (type === 'VOID') {
        amount_cad = params[3];
        balance_after = 0;
      } else {
        amount_cad = params[3];
        balance_after = params[4];
        idempotency_key = params[5] || null;
      }
      if (idempotency_key && db.ledger_entries.some((e) => e.idempotency_key === idempotency_key)) {
        if (/ON CONFLICT/i.test(q)) return { rows: [], rowCount: 0 };
        const err = new Error('duplicate idempotency_key');
        err.code = '23505';
        throw err;
      }
      db.ledger_entries.push({
        id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key,
        created_at: new Date().toISOString(),
      });
      return { rows: [], rowCount: 1 };
    }

    if (/FROM ledger_entries WHERE idempotency_key=\$1 AND type='(ISSUE|RELOAD|REDEEM)'/i.test(q)) {
      const type = q.match(/type='([^']+)'/)[1];
      const entry = db.ledger_entries.find((e) => e.idempotency_key === params[0] && e.type === type);
      return { rows: entry ? [entry] : [], rowCount: entry ? 1 : 0 };
    }

    if (/SELECT 1 FROM ledger_entries WHERE idempotency_key=\$1/i.test(q)) {
      const entry = db.ledger_entries.find((e) => e.idempotency_key === params[0]);
      return { rows: entry ? [{ '?column?': 1 }] : [], rowCount: entry ? 1 : 0 };
    }

    if (/SELECT COUNT\(\*\)::int AS total FROM ledger_entries WHERE card_id=\$1/i.test(q)) {
      let list = db.ledger_entries.filter((e) => e.card_id === params[0]);
      if (params[1] && Array.isArray(params[1])) list = list.filter((e) => params[1].includes(e.type));
      return { rows: [{ total: list.length }], rowCount: 1 };
    }

    if (/FROM ledger_entries WHERE card_id=\$1/i.test(q)) {
      let list = db.ledger_entries.filter((e) => e.card_id === params[0]);
      const hasTypes = q.includes('type = ANY');
      if (hasTypes) list = list.filter((e) => params[1].includes(e.type));
      const limit = params[hasTypes ? 2 : 1];
      const offset = params[hasTypes ? 3 : 2];
      const ordered = [...list].reverse().slice(offset, offset + limit);
      return { rows: ordered, rowCount: ordered.length };
    }

    // Merchant settlement aggregates
    if (/AS gross_redeemed.*FROM ledger_entries WHERE merchant_id=\$1/i.test(q)) {
      const list = db.ledger_entries.filter((e) => e.merchant_id === params[0]);
      const sum = (t, neg = false) => list.filter((e) => e.type === t).reduce((a, e) => a + (neg ? -e.amount_cad : e.amount_cad), 0);
      return {
        rows: [{
          gross_redeemed: sum('REDEEM', true),
          gross_issued: sum('ISSUE'),
          gross_reloaded: sum('RELOAD'),
          gross_refunded: sum('REFUND', true),
          gross_voided: sum('VOID', true),
          tx_count: list.length,
        }],
        rowCount: 1,
      };
    }

    if (/GROUP BY created_at::date/i.test(q)) {
      const list = db.ledger_entries.filter((e) => e.merchant_id === params[0]);
      const byDate = new Map();
      for (const e of list) {
        const d = String(e.created_at).slice(0, 10);
        if (!byDate.has(d)) byDate.set(d, { date: d, gross_redeemed_cents: 0, gross_issued_cents: 0, gross_reloaded_cents: 0, gross_refunded_cents: 0, tx_count: 0 });
        const b = byDate.get(d);
        b.tx_count += 1;
        if (e.type === 'REDEEM') b.gross_redeemed_cents += -e.amount_cad;
        if (e.type === 'ISSUE') b.gross_issued_cents += e.amount_cad;
        if (e.type === 'RELOAD') b.gross_reloaded_cents += e.amount_cad;
        if (e.type === 'REFUND') b.gross_refunded_cents += -e.amount_cad;
      }
      return { rows: [...byDate.values()], rowCount: byDate.size };
    }

    // Merchant summary
    if (/AS total_cards.*FROM cards WHERE merchant_id=\$1/i.test(q)) {
      const list = db.cards.filter((c) => c.merchant_id === params[0]);
      return {
        rows: [{
          total_cards: list.length,
          active_cards: list.filter((c) => ['issued', 'active'].includes(c.status)).length,
          frozen_cards: list.filter((c) => c.status === 'frozen').length,
          redeemed_cards: list.filter((c) => c.status === 'redeemed').length,
          voided_cards: list.filter((c) => c.status === 'voided').length,
          refunded_cards: list.filter((c) => c.status === 'refunded').length,
          outstanding_float_cents: list.reduce((a, c) => a + c.balance_cad, 0),
        }],
        rowCount: 1,
      };
    }

    if (/AS total_transactions.*FROM ledger_entries WHERE merchant_id=\$1/i.test(q)) {
      const list = db.ledger_entries.filter((e) => e.merchant_id === params[0]);
      const sum = (t, neg = false) => list.filter((e) => e.type === t).reduce((a, e) => a + (neg ? -e.amount_cad : e.amount_cad), 0);
      return {
        rows: [{
          total_transactions: list.length,
          issued_cents: sum('ISSUE'),
          reloaded_cents: sum('RELOAD'),
          redeemed_cents: sum('REDEEM', true),
          refunded_cents: sum('REFUND', true),
          voided_cents: sum('VOID', true),
        }],
        rowCount: 1,
      };
    }

    // Merchant ledger export & summary
    if (/SELECT COUNT\(\*\)::int AS total,.*FROM ledger_entries WHERE merchant_id=\$1/i.test(q)) {
      const list = db.ledger_entries.filter((e) => e.merchant_id === params[0]);
      const sum = (t, neg = false) => list.filter((e) => e.type === t).reduce((a, e) => a + (neg ? -e.amount_cad : e.amount_cad), 0);
      return {
        rows: [{
          total: list.length,
          issued_cents: sum('ISSUE'),
          reloaded_cents: sum('RELOAD'),
          redeemed_cents: sum('REDEEM', true),
          refunded_cents: sum('REFUND', true),
          voided_cents: sum('VOID', true),
        }],
        rowCount: 1,
      };
    }

    if (/FROM ledger_entries WHERE merchant_id=\$1/i.test(q)) {
      let list = db.ledger_entries.filter((e) => e.merchant_id === params[0]);
      const typesParam = params.find((p) => Array.isArray(p));
      if (typesParam) list = list.filter((e) => typesParam.includes(e.type));
      const limit = params[params.length - 2];
      const offset = params[params.length - 1];
      const rows = [...list].reverse().slice(offset, offset + limit);
      return { rows, rowCount: rows.length };
    }

    // --- merchants ---
    if (/FROM merchants WHERE id=\$1/i.test(q)) {
      const m = db.merchants.find((x) => x.id === params[0]);
      return { rows: m ? [m] : [], rowCount: m ? 1 : 0 };
    }

    // --- merchant_webhooks & webhook_deliveries ---
    if (/^INSERT INTO merchant_webhooks/i.test(q)) {
      const [id, merchant_id, url, secret, events] = params;
      db.merchant_webhooks.push({ id, merchant_id, url, secret, events, active: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM merchant_webhooks WHERE id=\$1 AND merchant_id=\$2/i.test(q)) {
      const row = db.merchant_webhooks.find((w) => w.id === params[0] && w.merchant_id === params[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/FROM merchant_webhooks WHERE merchant_id\s*=\s*\$1 AND active = true/i.test(q)) {
      const rows = db.merchant_webhooks.filter((w) => w.merchant_id === params[0] && w.active && (w.events.includes(params[1]) || w.events.includes('*')));
      return { rows, rowCount: rows.length };
    }
    if (/FROM merchant_webhooks WHERE merchant_id=\$1/i.test(q)) {
      const rows = db.merchant_webhooks.filter((w) => w.merchant_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (/^DELETE FROM merchant_webhooks WHERE id=\$1 AND merchant_id=\$2/i.test(q)) {
      const idx = db.merchant_webhooks.findIndex((w) => w.id === params[0] && w.merchant_id === params[1]);
      if (idx === -1) return { rows: [], rowCount: 0 };
      db.merchant_webhooks.splice(idx, 1);
      return { rows: [], rowCount: 1 };
    }
    if (/^INSERT INTO webhook_deliveries/i.test(q)) {
      const [id, webhook_id, merchant_id, event_type, payload, status, response_status, error, attempts, delivered_at] = params;
      db.webhook_deliveries.push({ id, webhook_id, merchant_id, event_type, payload: JSON.parse(payload), status, response_status, error, attempts, delivered_at, created_at: new Date().toISOString() });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM webhook_deliveries WHERE webhook_id=\$1/i.test(q)) {
      const rows = db.webhook_deliveries.filter((d) => d.webhook_id === params[0] && d.merchant_id === params[1]);
      return { rows, rowCount: rows.length };
    }

    // --- offline_queue ---
    if (/^INSERT INTO offline_queue/i.test(q)) {
      const [id, merchant_id, barcode, amount_cad] = params;
      db.offline_queue.push({ id, merchant_id, barcode, action: 'REDEEM', amount_cad, queued_at: new Date().toISOString(), synced_at: null });
      return { rows: [], rowCount: 1 };
    }
    if (/FROM offline_queue/i.test(q)) {
      let rows = [...db.offline_queue];
      if (q.includes('synced_at IS NULL')) rows = rows.filter((r) => !r.synced_at);
      if (q.includes('merchant_id = $1')) rows = rows.filter((r) => r.merchant_id === params[0]);
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE offline_queue SET synced_at=NOW\(\) WHERE id=\$1/i.test(q)) {
      const item = db.offline_queue.find((r) => r.id === params[0]);
      if (item) item.synced_at = new Date().toISOString();
      return { rows: [], rowCount: item ? 1 : 0 };
    }

    // --- provider_webhook_events ---
    if (/^INSERT INTO provider_webhook_events/i.test(q)) {
      const provider = q.includes("'square'") ? 'square' : 'paypal';
      const id = params[0];
      const event_id = params[1];
      const event_type = params[2];
      const merchant_id = provider === 'square' ? params[3] : null;
      const payload = provider === 'square' ? params[4] : params[3];
      if (db.provider_webhook_events.some((e) => e.provider === provider && e.event_id === event_id)) {
        return { rows: [], rowCount: 0 };
      }
      db.provider_webhook_events.push({ id, provider, event_id, event_type, merchant_id, payload: JSON.parse(payload), received_at: new Date().toISOString() });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (/FROM provider_webhook_events WHERE provider='paypal'/i.test(q)) {
      const rows = db.provider_webhook_events.filter((e) => e.provider === 'paypal');
      return { rows, rowCount: rows.length };
    }

    // --- customers & kyc_verifications ---
    if (/FROM customers WHERE email=\$1/i.test(q)) {
      const row = db.customers.find((c) => c.email === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/FROM kyc_verifications WHERE reference=\$1/i.test(q)) {
      const row = db.kyc_verifications.find((k) => k.reference === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    throw new Error(`MockPool unhandled SQL: ${q}`);
  }

  return { query, db };
}

let server;
let baseUrl;
let mockPool;

test.before(async () => {
  mockPool = createMockPool();
  app.locals.pool = mockPool;
  app.locals.redis = { isReady: false };
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function req(path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

// =========================================================================
// 1. API KEY AUTHENTICATION & ADMIN KEY MANAGEMENT
// =========================================================================
test('API key authentication enforces keys on protected routes while keeping public routes open', async () => {
  process.env.API_AUTH_REQUIRED = 'true';
  process.env.API_KEYS = 'pb_env_master,mer_cumberland_coffee:pb_env_cumberland';

  try {
    // Public routes succeed without API key
    const health = await req('/api/v1/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.security.api_key_auth_enforced, true);

    const status = await req('/api/v1/integrations/status');
    assert.equal(status.status, 200);
    assert.ok(status.json.providers.stripe);
    assert.ok(status.json.providers.square);

    // Protected route rejects missing API key
    const unauth = await req('/api/v1/merchants/mer_cumberland_coffee/summary');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.error, 'api_key_required');

    // Invalid API key rejected
    const badKey = await req('/api/v1/merchants/mer_cumberland_coffee/summary', {
      headers: { 'X-API-Key': 'wrong_key' },
    });
    assert.equal(badKey.status, 401);
    assert.equal(badKey.json.error, 'invalid_api_key');

    // Valid env key succeeds
    const okEnv = await req('/api/v1/merchants/mer_cumberland_coffee/summary', {
      headers: { 'X-API-Key': 'pb_env_master' },
    });
    assert.equal(okEnv.status, 200);

    // Merchant-scoped env key succeeds for own merchant and is 403 for another
    const ownMerchant = await req('/api/v1/merchants/mer_cumberland_coffee/summary', {
      headers: { Authorization: 'Bearer pb_env_cumberland' },
    });
    assert.equal(ownMerchant.status, 200);

    const otherMerchant = await req('/api/v1/merchants/mer_comox_boutique/summary', {
      headers: { Authorization: 'Bearer pb_env_cumberland' },
    });
    assert.equal(otherMerchant.status, 403);
    assert.equal(otherMerchant.json.error, 'merchant_scope_mismatch');

    // Admin creates DB-backed API key, uses it, lists it, revokes it
    const created = await req('/api/v1/admin/api-keys', {
      method: 'POST',
      headers: { 'X-Admin-Token': process.env.ADMIN_TOKEN },
      body: { name: 'POS Terminal #1', merchant_id: 'mer_cumberland_coffee' },
    });
    assert.equal(created.status, 201);
    assert.ok(created.json.api_key.startsWith('pb_live_'));

    const withDbKey = await req('/api/v1/merchants/mer_cumberland_coffee/summary', {
      headers: { 'X-API-Key': created.json.api_key },
    });
    assert.equal(withDbKey.status, 200);

    const listed = await req('/api/v1/admin/api-keys', {
      headers: { 'X-Admin-Token': process.env.ADMIN_TOKEN },
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.json.items.length, 1);

    const revoked = await req(`/api/v1/admin/api-keys/${created.json.id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': process.env.ADMIN_TOKEN },
    });
    assert.equal(revoked.status, 200);

    const afterRevoke = await req('/api/v1/merchants/mer_cumberland_coffee/summary', {
      headers: { 'X-API-Key': created.json.api_key },
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    delete process.env.API_AUTH_REQUIRED;
    delete process.env.API_KEYS;
  }
});

// =========================================================================
// 2. RATE LIMITING MIDDLEWARE
// =========================================================================
test('Rate limiter enforces window max, sets standard headers, and returns 429', async () => {
  const prevEnabled = process.env.RATE_LIMIT_ENABLED;
  process.env.RATE_LIMIT_ENABLED = 'true';
  try {
    const limiter = createRateLimiter({ max: 2, windowMs: 60_000 });
    const makeReq = (path = '/api/v1/cards/card_1/balance') => ({
      method: 'GET',
      path,
      ip: '203.0.113.10',
      header: () => undefined,
      app: { locals: { redis: { isReady: false } } },
    });
    const makeRes = () => {
      const headers = {};
      return {
        statusCode: 200,
        body: null,
        headers,
        setHeader(k, v) { headers[k] = v; },
        status(code) { this.statusCode = code; return this; },
        json(obj) { this.body = obj; return this; },
      };
    };

    let nextCalls = 0;
    const res1 = makeRes();
    await limiter(makeReq(), res1, () => { nextCalls += 1; });
    assert.equal(nextCalls, 1);
    assert.equal(res1.headers['X-RateLimit-Limit'], '2');
    assert.equal(res1.headers['X-RateLimit-Remaining'], '1');

    const res2 = makeRes();
    await limiter(makeReq(), res2, () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);
    assert.equal(res2.headers['X-RateLimit-Remaining'], '0');

    const res3 = makeRes();
    await limiter(makeReq(), res3, () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);
    assert.equal(res3.statusCode, 429);
    assert.equal(res3.body.error, 'rate_limit_exceeded');
    assert.ok(Number(res3.headers['Retry-After']) >= 1);

    // Health endpoint is exempt
    const resHealth = makeRes();
    await limiter(makeReq('/api/v1/health'), resHealth, () => { nextCalls += 1; });
    assert.equal(nextCalls, 3);
  } finally {
    process.env.RATE_LIMIT_ENABLED = prevEnabled;
  }
});

// =========================================================================
// 3. CARD LIFECYCLE: ISSUE, DETAILS, RELOAD, FREEZE/UNFREEZE, TRANSACTIONS
// =========================================================================
test('Card lifecycle supports reload, freeze/unfreeze guards, and transaction history', async () => {
  // Issue a closed-loop card
  const issued = await req('/api/v1/cards/issue', {
    method: 'POST',
    headers: { 'X-Admin-Token': process.env.ADMIN_TOKEN, 'X-Idempotency-Key': 'idem_issue_1' },
    body: { merchant_id: 'mer_cumberland_coffee', amount_cad: 5000, type: 'closed_loop' },
  });
  assert.equal(issued.status, 201);
  const cardId = issued.json.id;
  const barcode = issued.json.barcode;

  // Card details endpoint
  const detail = await req(`/api/v1/cards/${cardId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.balance_cad, 5000);
  assert.equal(detail.json.status, 'issued');

  // Reload card + idempotent replay
  const reload1 = await req(`/api/v1/cards/${cardId}/reload`, {
    method: 'POST',
    headers: { 'X-Idempotency-Key': 'idem_reload_1' },
    body: { amount_cad: 2500, reason: 'top-up at counter' },
  });
  assert.equal(reload1.status, 200);
  assert.equal(reload1.json.reloaded_cad, 2500);
  assert.equal(reload1.json.balance_after, 7500);

  const reloadReplay = await req(`/api/v1/cards/${cardId}/reload`, {
    method: 'POST',
    headers: { 'X-Idempotency-Key': 'idem_reload_1' },
    body: { amount_cad: 2500 },
  });
  assert.equal(reloadReplay.status, 200);
  assert.equal(reloadReplay.json.idempotent_replay, true);

  // Enforce $999 closed-loop balance cap
  const overCap = await req(`/api/v1/cards/${cardId}/reload`, {
    method: 'POST',
    body: { amount_cad: 95000 },
  });
  assert.equal(overCap.status, 400);

  // Freeze card
  const frozen = await req(`/api/v1/cards/${cardId}/freeze`, {
    method: 'POST',
    body: { reason: 'suspected lost card' },
  });
  assert.equal(frozen.status, 200);
  assert.equal(frozen.json.status, 'frozen');

  // Redeem blocked while frozen (direct & Square POS)
  const blockedRedeem = await req(`/api/v1/cards/${cardId}/redeem`, {
    method: 'POST',
    body: { amount_cad: 1000 },
  });
  assert.equal(blockedRedeem.status, 400);
  assert.match(blockedRedeem.json.error, /frozen/);

  const blockedSquare = await req('/api/v1/square/redeem', {
    method: 'POST',
    body: { barcode, amount_cad: 1000, merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(blockedSquare.status, 400);
  assert.match(blockedSquare.json.error, /frozen/);

  // Unfreeze card & redeem
  const unfrozen = await req(`/api/v1/cards/${cardId}/unfreeze`, { method: 'POST' });
  assert.equal(unfrozen.status, 200);
  assert.equal(unfrozen.json.status, 'issued');

  const redeemOk = await req(`/api/v1/cards/${cardId}/redeem`, {
    method: 'POST',
    body: { amount_cad: 1500 },
  });
  assert.equal(redeemOk.status, 200);
  assert.equal(redeemOk.json.balance_after, 6000);

  // Transaction history & type filter
  const txAll = await req(`/api/v1/cards/${cardId}/transactions`);
  assert.equal(txAll.status, 200);
  assert.equal(txAll.json.total_count, 5); // ISSUE, RELOAD, FREEZE, UNFREEZE, REDEEM
  assert.equal(txAll.json.balance_cad, 6000);

  const txReload = await req(`/api/v1/cards/${cardId}/transactions?type=RELOAD`);
  assert.equal(txReload.status, 200);
  assert.equal(txReload.json.total_count, 1);
  assert.equal(txReload.json.transactions[0].type, 'RELOAD');

  // Non-reloadable open-loop card cannot be reloaded
  mockPool.db.cards.push({
    id: 'card_visa_single1', merchant_id: 'mer_cumberland_coffee', amount_cad: 5000, balance_cad: 5000,
    type: 'mall_open_loop', status: 'issued', barcode: '4693440000000001', no_expiry: true,
    is_reloadable: false, recipient_email: null,
  });
  const singleReload = await req('/api/v1/cards/card_visa_single1/reload', {
    method: 'POST',
    body: { amount_cad: 1000 },
  });
  assert.equal(singleReload.status, 400);
  assert.match(singleReload.json.error, /non-reloadable/i);

  // Reloadable open-loop card >= $1,000 triggers FINTRAC KYC gate (409)
  mockPool.db.cards.push({
    id: 'card_visa_reload1', merchant_id: 'mer_cumberland_coffee', amount_cad: 50000, balance_cad: 50000,
    type: 'mall_open_loop', status: 'issued', barcode: '4693440000000002', no_expiry: true,
    is_reloadable: true, recipient_email: 'unverified@example.com',
  });
  const kycBlocked = await req('/api/v1/cards/card_visa_reload1/reload', {
    method: 'POST',
    body: { amount_cad: 60000 },
  });
  assert.equal(kycBlocked.status, 409);
  assert.match(kycBlocked.json.fintrac, /FINTRAC|MSB|RPAA/i);
});

// =========================================================================
// 4. MERCHANT REPORTING, CSV EXPORT & SIGNED WEBHOOKS
// =========================================================================
test('Merchant summary, settlement breakdown, CSV ledger export, and webhooks work end-to-end', async () => {
  const summary = await req('/api/v1/merchants/mer_cumberland_coffee/summary');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.currency, 'CAD');
  assert.ok(summary.json.cards.total >= 1);
  assert.ok(summary.json.float.outstanding_cents > 0);

  const today = new Date().toISOString().slice(0, 10);
  const settlement = await req(`/api/v1/merchants/mer_cumberland_coffee/settlement?from=${today}&to=${today}&breakdown=true`);
  assert.equal(settlement.status, 200);
  assert.equal(settlement.json.gross_redeemed_cad, 15);
  assert.equal(settlement.json.gross_reloaded_cad, 25);
  assert.ok(Array.isArray(settlement.json.daily));
  assert.equal(settlement.json.daily.length, 1);

  const ledgerJson = await req('/api/v1/merchants/mer_cumberland_coffee/ledger');
  assert.equal(ledgerJson.status, 200);
  assert.ok(ledgerJson.json.items.length >= 5);
  assert.equal(ledgerJson.json.summary.redeemed_cents, 1500);

  const ledgerCsv = await req('/api/v1/merchants/mer_cumberland_coffee/ledger?format=csv');
  assert.equal(ledgerCsv.status, 200);
  assert.match(ledgerCsv.headers.get('content-type'), /text\/csv/);
  assert.match(ledgerCsv.text, /^id,card_id,merchant_id,type,amount_cad_cents/);
  assert.match(ledgerCsv.text, /RELOAD/);

  // Webhook URL validation blocks private/http URLs by default
  assert.equal(validateWebhookUrl('http://example.com/hook').valid, false);
  assert.equal(validateWebhookUrl('https://169.254.169.254/latest/meta-data').valid, false);
  assert.equal(validateWebhookUrl('https://merchant.example.com/webhooks/pulsebank').valid, true);

  // Register, list, verify signature & deliver, then delete webhook
  const created = await req('/api/v1/merchants/mer_cumberland_coffee/webhooks', {
    method: 'POST',
    body: { url: 'https://merchant.example.com/webhooks/pulsebank', events: ['card.issued', 'card.redeemed'] },
  });
  assert.equal(created.status, 201);
  assert.ok(created.json.secret.startsWith('whsec_'));

  const list = await req('/api/v1/merchants/mer_cumberland_coffee/webhooks');
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  assert.equal(list.json.items[0].secret, undefined);
  assert.ok(list.json.items[0].secret_preview.endsWith('...'));

  // Test HMAC signature & delivery using mocked fetch
  let capturedHeaders = null;
  let capturedBody = null;
  const delivery = await deliverSingleWebhook(
    mockPool,
    { id: created.json.id, merchant_id: 'mer_cumberland_coffee', url: created.json.url, secret: created.json.secret },
    'card.redeemed',
    { id: 'card_demo', redeemed_cad: 500 },
    {
      fetchImpl: async (url, opts) => {
        capturedHeaders = opts.headers;
        capturedBody = opts.body;
        return { ok: true, status: 200 };
      },
    }
  );
  assert.equal(delivery.status, 'delivered');
  assert.equal(verifyWebhookSignature(created.json.secret, capturedHeaders['X-PulseBank-Signature'], capturedBody), true);
  assert.equal(verifyWebhookSignature('wrong_secret', capturedHeaders['X-PulseBank-Signature'], capturedBody), false);

  const deliveries = await req(`/api/v1/merchants/mer_cumberland_coffee/webhooks/${created.json.id}/deliveries`);
  assert.equal(deliveries.status, 200);
  assert.equal(deliveries.json.items.length, 1);

  const del = await req(`/api/v1/merchants/mer_cumberland_coffee/webhooks/${created.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
});

// =========================================================================
// 5. EXPANDED PROVIDER INTEGRATIONS: OFFLINE QUEUE SYNC, SQUARE, PAYPAL, DISTRIBUTOR
// =========================================================================
test('Offline POS queue sync, Square webhook verification, PayPal status, and distributor ledger work', async () => {
  // Queue a Square POS redemption for a card not yet in DB
  const queued = await req('/api/v1/square/redeem', {
    method: 'POST',
    body: { barcode: '999888777666', amount_cad: 1200, merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(queued.status, 202);
  assert.equal(queued.json.queued, true);

  // Inspect pending offline queue
  const queueList = await req('/api/v1/integrations/offline-queue?merchant_id=mer_cumberland_coffee');
  assert.equal(queueList.status, 200);
  assert.equal(queueList.json.count, 1);

  // Now the card arrives in the DB -> run offline-queue/sync
  mockPool.db.cards.push({
    id: 'card_island_sync1', merchant_id: 'mer_cumberland_coffee', amount_cad: 5000, balance_cad: 5000,
    type: 'closed_loop', status: 'issued', barcode: '999888777666', no_expiry: true,
  });

  const syncRes = await req('/api/v1/integrations/offline-queue/sync', {
    method: 'POST',
    body: { merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.json.synced, 1);
  assert.equal(syncRes.json.results[0].balance_after, 3800);

  // Queue is now empty
  const afterSync = await req('/api/v1/integrations/offline-queue?merchant_id=mer_cumberland_coffee');
  assert.equal(afterSync.json.count, 0);

  // Square webhook HMAC verification + duplicate detection
  process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'sq_test_sig_key';
  process.env.SQUARE_WEBHOOK_URL = 'https://api.pulsebank.ca/api/v1/square/webhook';
  try {
    const sqPayload = JSON.stringify({ event_id: 'sq_evt_001', type: 'payment.completed', merchant_id: 'M123' });
    const goodSig = crypto
      .createHmac('sha256', process.env.SQUARE_WEBHOOK_SIGNATURE_KEY)
      .update(process.env.SQUARE_WEBHOOK_URL + sqPayload, 'utf8')
      .digest('base64');

    assert.equal(verifySquareWebhookSignature(goodSig, sqPayload, process.env.SQUARE_WEBHOOK_SIGNATURE_KEY, process.env.SQUARE_WEBHOOK_URL), true);

    const badWebhook = await req('/api/v1/square/webhook', {
      method: 'POST',
      headers: { 'x-square-hmacsha256-signature': 'invalid_sig' },
      body: sqPayload,
    });
    assert.equal(badWebhook.status, 401);

    const okWebhook = await req('/api/v1/square/webhook', {
      method: 'POST',
      headers: { 'x-square-hmacsha256-signature': goodSig },
      body: sqPayload,
    });
    assert.equal(okWebhook.status, 200);
    assert.equal(okWebhook.json.duplicate, false);

    const dupWebhook = await req('/api/v1/square/webhook', {
      method: 'POST',
      headers: { 'x-square-hmacsha256-signature': goodSig },
      body: sqPayload,
    });
    assert.equal(dupWebhook.status, 200);
    assert.equal(dupWebhook.json.duplicate, true);
  } finally {
    delete process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
    delete process.env.SQUARE_WEBHOOK_URL;
  }

  // PayPal status
  const ppStatus = await req('/api/v1/paypal/status');
  assert.equal(ppStatus.status, 200);
  assert.equal(ppStatus.json.provider, 'paypal');

  // Distributor catalog & validated/idempotent issue with ledger entry
  const catalog = await req('/api/v1/distributor/catalog');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.json.aggregators.length, 3);

  const distInvalid = await req('/api/v1/distributor/issue', {
    method: 'POST',
    body: { aggregator: 'unknown', amount_cad: 5000, merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(distInvalid.status, 400);

  const distOk = await req('/api/v1/distributor/issue', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': 'idem_dist_1' },
    body: { aggregator: 'givex', amount_cad: 2500, merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(distOk.status, 201);
  assert.equal(distOk.json.provider, 'givex');
  assert.ok(mockPool.db.ledger_entries.some((e) => e.card_id === distOk.json.id && e.type === 'ISSUE'));

  const distReplay = await req('/api/v1/distributor/issue', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': 'idem_dist_1' },
    body: { aggregator: 'givex', amount_cad: 2500, merchant_id: 'mer_cumberland_coffee' },
  });
  assert.equal(distReplay.status, 200);
  assert.equal(distReplay.json.idempotent_replay, true);
});
