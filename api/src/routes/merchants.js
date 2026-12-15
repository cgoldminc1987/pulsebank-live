const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const {
  SUPPORTED_EVENTS,
  generateWebhookSecret,
  validateWebhookUrl,
  ensureWebhookTables,
  deliverSingleWebhook,
} = require('../services/webhooks');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertMerchantScope(req, res, next) {
  if (req.auth && req.auth.merchant_id && req.auth.merchant_id !== req.params.id) {
    return res.status(403).json({
      error: 'merchant_scope_mismatch',
      message: `API key is scoped to merchant '${req.auth.merchant_id}'`,
    });
  }
  return next();
}

function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function validateDateParam(value, name) {
  if (!value) return null;
  if (!ISO_DATE_RE.test(String(value))) {
    const err = new Error(`${name} must be YYYY-MM-DD`);
    err.status = 400;
    throw err;
  }
  return String(value);
}

// GET /api/v1/merchants/:id/settlement
// Supports legacy ?period=YYYY-MM-DD (defaults to yesterday) OR ?from=YYYY-MM-DD&to=YYYY-MM-DD,
// plus optional ?breakdown=true for day-by-day totals.
router.get('/:id/settlement', assertMerchantScope, async (req, res, next) => {
  try {
    const { id } = req.params;
    const period = validateDateParam(req.query.period, 'period');
    const fromDate = validateDateParam(req.query.from, 'from');
    const toDate = validateDateParam(req.query.to, 'to');
    const wantBreakdown = req.query.breakdown === 'true' || Boolean(fromDate || toDate);
    const pool = req.app.locals.pool;

    let whereDate;
    let params;
    let periodLabel;

    if (fromDate || toDate) {
      const start = fromDate || toDate;
      const end = toDate || fromDate;
      whereDate = 'created_at::date BETWEEN $2::date AND $3::date';
      params = [id, start, end];
      periodLabel = `${start}..${end}`;
    } else {
      whereDate = "created_at::date = COALESCE($2::date, CURRENT_DATE - INTERVAL '1 day')";
      params = [id, period || null];
      periodLabel = period || 'yesterday';
    }

    const { rows } = await pool.query(
      `SELECT
          COALESCE(SUM(CASE WHEN type='REDEEM' THEN -amount_cad ELSE 0 END), 0)::bigint AS gross_redeemed,
          COALESCE(SUM(CASE WHEN type='ISSUE'  THEN amount_cad  ELSE 0 END), 0)::bigint AS gross_issued,
          COALESCE(SUM(CASE WHEN type='RELOAD' THEN amount_cad  ELSE 0 END), 0)::bigint AS gross_reloaded,
          COALESCE(SUM(CASE WHEN type='REFUND' THEN -amount_cad ELSE 0 END), 0)::bigint AS gross_refunded,
          COALESCE(SUM(CASE WHEN type='VOID'   THEN -amount_cad ELSE 0 END), 0)::bigint AS gross_voided,
          COUNT(*)::int AS tx_count
       FROM ledger_entries
      WHERE merchant_id=$1 AND ${whereDate}`,
      params
    );

    const agg = rows[0] || {};
    const grossCents = Number(agg.gross_redeemed || 0);
    const { rows: m } = await pool.query('SELECT fee_bps, trust_account_id FROM merchants WHERE id=$1', [id]);
    const feeBps = m[0]?.fee_bps || 700;
    const feesCents = Math.floor((grossCents * feeBps) / 10000);
    const netCents = grossCents - feesCents;

    const result = {
      merchant_id: id,
      period: periodLabel,
      tx_count: Number(agg.tx_count || 0),
      gross_redeemed_cad: grossCents / 100,
      gross_issued_cad: Number(agg.gross_issued || 0) / 100,
      gross_reloaded_cad: Number(agg.gross_reloaded || 0) / 100,
      gross_refunded_cad: Number(agg.gross_refunded || 0) / 100,
      gross_voided_cad: Number(agg.gross_voided || 0) / 100,
      fee_bps: feeBps,
      fees_cad: feesCents / 100,
      net_payout_cad: netCents / 100,
      payout_status: 'pending_daily_eft',
      trust_account_id: m[0]?.trust_account_id || 'trust_bc_001',
      trust_reconciliation: 'required',
    };

    if (wantBreakdown) {
      const { rows: dailyRows } = await pool.query(
        `SELECT
            created_at::date::text AS date,
            COALESCE(SUM(CASE WHEN type='REDEEM' THEN -amount_cad ELSE 0 END), 0)::bigint AS gross_redeemed_cents,
            COALESCE(SUM(CASE WHEN type='ISSUE'  THEN amount_cad  ELSE 0 END), 0)::bigint AS gross_issued_cents,
            COALESCE(SUM(CASE WHEN type='RELOAD' THEN amount_cad  ELSE 0 END), 0)::bigint AS gross_reloaded_cents,
            COALESCE(SUM(CASE WHEN type='REFUND' THEN -amount_cad ELSE 0 END), 0)::bigint AS gross_refunded_cents,
            COUNT(*)::int AS tx_count
         FROM ledger_entries
        WHERE merchant_id=$1 AND ${whereDate}
        GROUP BY created_at::date
        ORDER BY created_at::date ASC`,
        params
      );
      result.daily = dailyRows.map((r) => {
        const g = Number(r.gross_redeemed_cents || 0);
        const f = Math.floor((g * feeBps) / 10000);
        return {
          date: r.date,
          tx_count: Number(r.tx_count || 0),
          gross_redeemed_cad: g / 100,
          gross_issued_cad: Number(r.gross_issued_cents || 0) / 100,
          gross_reloaded_cad: Number(r.gross_reloaded_cents || 0) / 100,
          gross_refunded_cad: Number(r.gross_refunded_cents || 0) / 100,
          fees_cad: f / 100,
          net_payout_cad: (g - f) / 100,
        };
      });
    }

    res.json(result);
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    return next(e);
  }
});

// GET /api/v1/merchants/:id/summary - card portfolio & segregated trust liability overview
router.get('/:id/summary', assertMerchantScope, async (req, res, next) => {
  try {
    const { id } = req.params;
    const pool = req.app.locals.pool;
    const [merchantRes, cardRes, ledgerRes] = await Promise.all([
      pool.query('SELECT id, name, city, trust_account_id, fee_bps, created_at FROM merchants WHERE id=$1', [id]),
      pool.query(
        `SELECT
            COUNT(*)::int AS total_cards,
            COUNT(*) FILTER (WHERE status IN ('issued','active'))::int AS active_cards,
            COUNT(*) FILTER (WHERE status='frozen')::int AS frozen_cards,
            COUNT(*) FILTER (WHERE status='redeemed')::int AS redeemed_cards,
            COUNT(*) FILTER (WHERE status='voided')::int AS voided_cards,
            COUNT(*) FILTER (WHERE status='refunded')::int AS refunded_cards,
            COALESCE(SUM(balance_cad), 0)::bigint AS outstanding_float_cents
         FROM cards
        WHERE merchant_id=$1`,
        [id]
      ),
      pool.query(
        `SELECT
            COUNT(*)::int AS total_transactions,
            COALESCE(SUM(CASE WHEN type='ISSUE'  THEN amount_cad  ELSE 0 END), 0)::bigint AS issued_cents,
            COALESCE(SUM(CASE WHEN type='RELOAD' THEN amount_cad  ELSE 0 END), 0)::bigint AS reloaded_cents,
            COALESCE(SUM(CASE WHEN type='REDEEM' THEN -amount_cad ELSE 0 END), 0)::bigint AS redeemed_cents,
            COALESCE(SUM(CASE WHEN type='REFUND' THEN -amount_cad ELSE 0 END), 0)::bigint AS refunded_cents,
            COALESCE(SUM(CASE WHEN type='VOID'   THEN -amount_cad ELSE 0 END), 0)::bigint AS voided_cents
         FROM ledger_entries
        WHERE merchant_id=$1`,
        [id]
      ),
    ]);

    const c = cardRes.rows[0] || {};
    const l = ledgerRes.rows[0] || {};
    const outstandingCents = Number(c.outstanding_float_cents || 0);

    res.json({
      merchant_id: id,
      merchant: merchantRes.rows[0] || null,
      currency: 'CAD',
      trust_account_id: merchantRes.rows[0]?.trust_account_id || 'trust_bc_001',
      cards: {
        total: Number(c.total_cards || 0),
        active: Number(c.active_cards || 0),
        frozen: Number(c.frozen_cards || 0),
        redeemed: Number(c.redeemed_cards || 0),
        voided: Number(c.voided_cards || 0),
        refunded: Number(c.refunded_cards || 0),
      },
      float: {
        outstanding_cents: outstandingCents,
        outstanding_cad: outstandingCents / 100,
      },
      ledger: {
        total_transactions: Number(l.total_transactions || 0),
        issued_cents: Number(l.issued_cents || 0),
        reloaded_cents: Number(l.reloaded_cents || 0),
        redeemed_cents: Number(l.redeemed_cents || 0),
        refunded_cents: Number(l.refunded_cents || 0),
        voided_cents: Number(l.voided_cents || 0),
      },
    });
  } catch (e) { next(e); }
});

// GET /api/v1/merchants/:id/ledger - filterable ledger history & CSV/JSON export
router.get('/:id/ledger', assertMerchantScope, async (req, res, next) => {
  try {
    const { id } = req.params;
    const fromDate = validateDateParam(req.query.from, 'from');
    const toDate = validateDateParam(req.query.to, 'to');
    const format = String(req.query.format || 'json').toLowerCase();
    if (!['json', 'csv'].includes(format)) {
      return res.status(400).json({ error: 'format must be json or csv' });
    }

    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || (format === 'csv' ? 1000 : 100)));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const types = req.query.type
      ? String(req.query.type).split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
      : null;

    const params = [id];
    let where = 'WHERE merchant_id=$1';
    if (fromDate) {
      params.push(fromDate);
      where += ` AND created_at::date >= $${params.length}::date`;
    }
    if (toDate) {
      params.push(toDate);
      where += ` AND created_at::date <= $${params.length}::date`;
    }
    if (types && types.length) {
      params.push(types);
      where += ` AND type = ANY($${params.length}::text[])`;
    }

    const pool = req.app.locals.pool;
    const listParams = [...params, limit, offset];
    const { rows } = await pool.query(
      `SELECT id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key, created_at
         FROM ledger_entries
         ${where}
        ORDER BY created_at DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    if (format === 'csv') {
      const header = 'id,card_id,merchant_id,type,amount_cad_cents,amount_cad_dollars,balance_after_cents,idempotency_key,created_at';
      const lines = rows.map((r) => [
        csvEscape(r.id),
        csvEscape(r.card_id),
        csvEscape(r.merchant_id),
        csvEscape(r.type),
        csvEscape(r.amount_cad),
        csvEscape((Number(r.amount_cad || 0) / 100).toFixed(2)),
        csvEscape(r.balance_after),
        csvEscape(r.idempotency_key || ''),
        csvEscape(r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at),
      ].join(','));
      const safeName = String(id).replace(/[^A-Za-z0-9_-]/g, '_');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="ledger-${safeName}.csv"`);
      return res.send([header, ...lines].join('\n') + '\n');
    }

    const countRes = await pool.query(
      `SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(CASE WHEN type='ISSUE'  THEN amount_cad  ELSE 0 END), 0)::bigint AS issued_cents,
          COALESCE(SUM(CASE WHEN type='RELOAD' THEN amount_cad  ELSE 0 END), 0)::bigint AS reloaded_cents,
          COALESCE(SUM(CASE WHEN type='REDEEM' THEN -amount_cad ELSE 0 END), 0)::bigint AS redeemed_cents,
          COALESCE(SUM(CASE WHEN type='REFUND' THEN -amount_cad ELSE 0 END), 0)::bigint AS refunded_cents,
          COALESCE(SUM(CASE WHEN type='VOID'   THEN -amount_cad ELSE 0 END), 0)::bigint AS voided_cents
       FROM ledger_entries
       ${where}`,
      params
    );
    const agg = countRes.rows[0] || {};

    return res.json({
      merchant_id: id,
      filters: { from: fromDate, to: toDate, type: types },
      total_count: Number(agg.total || 0),
      limit,
      offset,
      summary: {
        issued_cents: Number(agg.issued_cents || 0),
        reloaded_cents: Number(agg.reloaded_cents || 0),
        redeemed_cents: Number(agg.redeemed_cents || 0),
        refunded_cents: Number(agg.refunded_cents || 0),
        voided_cents: Number(agg.voided_cents || 0),
      },
      items: rows,
    });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    return next(e);
  }
});

// === Merchant Webhook Subscriptions ===

// POST /api/v1/merchants/:id/webhooks - register a signed webhook endpoint
router.post('/:id/webhooks', assertMerchantScope, async (req, res, next) => {
  try {
    const { id: merchantId } = req.params;
    const { url, events } = req.body || {};
    const urlCheck = validateWebhookUrl(url);
    if (!urlCheck.valid) {
      return res.status(400).json({ error: urlCheck.error });
    }

    const subscribed = Array.isArray(events) && events.length ? events.map(String) : ['*'];
    const invalidEvents = subscribed.filter((ev) => !SUPPORTED_EVENTS.includes(ev));
    if (invalidEvents.length) {
      return res.status(400).json({
        error: 'unsupported event types',
        invalid_events: invalidEvents,
        supported_events: SUPPORTED_EVENTS,
      });
    }

    const pool = req.app.locals.pool;
    await ensureWebhookTables(pool);
    const webhookId = uuidv4();
    const secret = generateWebhookSecret();

    await pool.query(
      `INSERT INTO merchant_webhooks (id, merchant_id, url, secret, events, active)
       VALUES ($1,$2,$3,$4,$5,true)`,
      [webhookId, merchantId, urlCheck.url, secret, subscribed]
    );

    res.status(201).json({
      id: webhookId,
      merchant_id: merchantId,
      url: urlCheck.url,
      events: subscribed,
      active: true,
      secret,
      signature_header: 'X-PulseBank-Signature',
      note: 'Store this signing secret now — it will not be shown in full again.',
    });
  } catch (e) { next(e); }
});

// GET /api/v1/merchants/:id/webhooks - list registered webhooks (secret redacted)
router.get('/:id/webhooks', assertMerchantScope, async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureWebhookTables(pool);
    const { rows } = await pool.query(
      `SELECT id, merchant_id, url, secret, events, active, created_at, updated_at
         FROM merchant_webhooks
        WHERE merchant_id=$1
        ORDER BY created_at DESC`,
      [req.params.id]
    );
    res.json({
      merchant_id: req.params.id,
      supported_events: SUPPORTED_EVENTS,
      items: rows.map((r) => ({
        id: r.id,
        merchant_id: r.merchant_id,
        url: r.url,
        secret_preview: r.secret ? `${r.secret.slice(0, 10)}...` : null,
        events: r.events,
        active: r.active,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
    });
  } catch (e) { next(e); }
});

// DELETE /api/v1/merchants/:id/webhooks/:webhookId - deactivate/remove webhook
router.delete('/:id/webhooks/:webhookId', assertMerchantScope, async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureWebhookTables(pool);
    const { rowCount } = await pool.query(
      'DELETE FROM merchant_webhooks WHERE id=$1 AND merchant_id=$2',
      [req.params.webhookId, req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'webhook not found' });
    res.json({ ok: true, deleted: req.params.webhookId });
  } catch (e) { next(e); }
});

// GET /api/v1/merchants/:id/webhooks/:webhookId/deliveries - recent delivery attempts
router.get('/:id/webhooks/:webhookId/deliveries', assertMerchantScope, async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureWebhookTables(pool);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { rows } = await pool.query(
      `SELECT id, webhook_id, event_type, status, response_status, error, attempts, created_at, delivered_at
         FROM webhook_deliveries
        WHERE webhook_id=$1 AND merchant_id=$2
        ORDER BY created_at DESC
        LIMIT $3`,
      [req.params.webhookId, req.params.id, limit]
    );
    res.json({ webhook_id: req.params.webhookId, items: rows });
  } catch (e) { next(e); }
});

// POST /api/v1/merchants/:id/webhooks/:webhookId/test - fire a signed test event
router.post('/:id/webhooks/:webhookId/test', assertMerchantScope, async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureWebhookTables(pool);
    const { rows } = await pool.query(
      'SELECT id, merchant_id, url, secret, events, active FROM merchant_webhooks WHERE id=$1 AND merchant_id=$2',
      [req.params.webhookId, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'webhook not found' });
    const delivery = await deliverSingleWebhook(
      pool,
      rows[0],
      'webhook.test',
      { message: 'PulseBank webhook test event', merchant_id: req.params.id },
      { maxAttempts: 1 }
    );
    res.status(delivery.status === 'delivered' ? 200 : 502).json(delivery);
  } catch (e) { next(e); }
});

module.exports = router;
