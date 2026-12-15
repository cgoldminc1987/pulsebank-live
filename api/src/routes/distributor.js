const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { emitMerchantEvent } = require('../services/webhooks');

// Unified proxy for Givex, DataCandy, Tango
const DistributorIssueSchema = z.object({
  aggregator: z.enum(['givex', 'datacandy', 'tango']),
  amount_cad: z.number().int().min(100).max(99900),
  merchant_id: z.string().min(1),
  brand: z.string().max(80).optional(),
  recipient: z.object({
    email: z.string().email().optional(),
    phone: z.string().optional(),
    first_name: z.string().optional(),
  }).optional(),
  external_reference: z.string().max(120).optional(),
});

router.get('/catalog', (req, res) => {
  res.json({
    aggregators: [
      { id: 'givex', name: 'Givex', region: 'CA/BC restaurants & retail', configured: Boolean(process.env.GIVEX_KEY) },
      { id: 'datacandy', name: 'DataCandy', region: 'CA retail & hospitality', configured: Boolean(process.env.DATACANDY_KEY) },
      { id: 'tango', name: 'Tango Card', region: 'Global digital catalog', configured: Boolean(process.env.TANGO_KEY) },
    ],
    limits: { min_cents: 100, max_cents: 99900, currency: 'CAD' },
    compliance: { no_expiry: true, law_ref: 'BC BPCPA s.56' },
  });
});

router.post('/issue', async (req, res, next) => {
  let data;
  try {
    data = DistributorIssueSchema.parse(req.body);
  } catch (e) {
    return res.status(400).json({
      error: 'invalid body',
      issues: e.issues ? e.issues.map((i) => i.message) : [e.message],
    });
  }

  const pool = req.app.locals.pool;
  const redis = req.app.locals.redis;

  try {
    if (req.idemKey) {
      const seen = await pool.query(
        "SELECT card_id FROM ledger_entries WHERE idempotency_key=$1 AND type='ISSUE'",
        [req.idemKey]
      );
      if (seen.rows[0]) {
        const { rows: c2 } = await pool.query('SELECT * FROM cards WHERE id=$1', [seen.rows[0].card_id]);
        if (c2[0]) {
          return res.status(200).json({
            idempotent_replay: true,
            id: c2[0].id,
            provider: c2[0].aggregator,
            barcode: c2[0].barcode,
            balance: c2[0].balance_cad,
            pulsebank_normalized: true,
          });
        }
      }
    }

    let externalCard = null;
    const suffix = uuidv4().replace(/-/g, '').slice(0, 10).toUpperCase();
    if (data.aggregator === 'givex') {
      externalCard = { provider: 'givex', barcode: `GIVEX-${suffix}`, balance: data.amount_cad };
    } else if (data.aggregator === 'datacandy') {
      externalCard = { provider: 'datacandy', barcode: `DC-${suffix}`, balance: data.amount_cad };
    } else if (data.aggregator === 'tango') {
      externalCard = { provider: 'tango', barcode: `TANGO-${suffix}`, balance: data.amount_cad, brand: data.brand || 'amazon' };
    }

    // Normalize to PulseBank card object + create local ledger atomically
    const id = `card_dist_${uuidv4().slice(0, 8)}`;
    const ledgerId = uuidv4();
    await pool.query('BEGIN');
    await pool.query(
      `INSERT INTO cards (id, merchant_id, amount_cad, balance_cad, type, status, barcode, no_expiry, recipient_email, aggregator, external_reference)
       VALUES ($1,$2,$3,$3,'closed_loop','issued',$4,true,$5,$6,$7)`,
      [id, data.merchant_id, data.amount_cad, externalCard.barcode, data.recipient?.email || null, data.aggregator, data.external_reference || null]
    );
    await pool.query(
      `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key)
       VALUES ($1,$2,$3,'ISSUE',$4,$4,$5)`,
      [ledgerId, id, data.merchant_id, data.amount_cad, req.idemKey || ledgerId]
    );
    await pool.query('COMMIT');

    const response = {
      id,
      merchant_id: data.merchant_id,
      ...externalCard,
      pulsebank_normalized: true,
      bc_compliant: { no_expiry: true, law_ref: 'BPCPA s.56' },
    };

    if (req.idemKey && redis?.isReady) {
      await redis.set(`idem:${req.idemKey}`, JSON.stringify(response), { EX: 86400 }).catch(() => {});
    }
    emitMerchantEvent(pool, data.merchant_id, 'card.issued', response);
    return res.status(201).json(response);
  } catch (e) {
    await pool.query('ROLLBACK').catch(() => {});
    return next(e);
  }
});

module.exports = router;
