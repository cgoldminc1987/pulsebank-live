
const express = require('express');
const { z } = require('zod');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { issueOpenLoopCard, requireKYCVerified } = require('../adapters/visa_mc');
const { generateGiftCardPass } = require('../wallet/apple');
const { requireAdmin } = require('../middleware/auth');
const { emitMerchantEvent } = require('../services/webhooks');

const IssueSchema = z.object({
  merchant_id: z.string(),
  amount_cad: z.number().int().min(100).max(99900), // $1 - $999 in cents
  type: z.enum(['closed_loop','mall_open_loop']).default('closed_loop'),
  delivery: z.enum(['email','sms','apple_wallet','google_pay']).default('email'),
  recipient: z.object({ email: z.string().email().optional(), phone: z.string().optional(), first_name: z.string().optional() }).optional(),
  compliance: z.object({
    no_expiry: z.boolean().default(true),
    trust_account_id: z.string().default('trust_bc_001'),
    lang: z.enum(['en','fr']).default('en')
  }).optional(),
  external_reference: z.string().optional(),
  payment: z.object({
    rail: z.enum(['stripe','cash','invoiced','other']).default('cash'), // how the buyer funded this gift card
    stripe_payment_intent_id: z.string().optional() // enables "refund to original card"
  }).optional(),
  aggregator: z.enum(['givex','datacandy','tango']).optional()
});

const ReloadSchema = z.object({
  amount_cad: z.number().int().min(100).max(500000), // $1 - $5,000 in cents (FINTRAC gate >= $1,000)
  reason: z.string().max(255).optional(),
  payment: z.object({
    rail: z.enum(['stripe','cash','invoiced','other']).default('cash'),
    stripe_payment_intent_id: z.string().optional()
  }).optional()
});

const FreezeSchema = z.object({
  reason: z.string().max(255).optional()
});

// POST /issue - core issuing endpoint for PulseBank /commands
router.post('/issue', requireAdmin, async (req,res,next) => {
  try {
    const data = IssueSchema.parse(req.body);
    const pool = req.app.locals.pool;
    const redis = req.app.locals.redis;

    // Replay guard when redis is down: same X-Idempotency-Key must not double-issue
    if (req.idemKey) {
      const seen = await pool.query("SELECT card_id FROM ledger_entries WHERE idempotency_key=$1 AND type='ISSUE'", [req.idemKey]);
      if (seen.rows[0]) {
        const { rows: c2 } = await pool.query('SELECT * FROM cards WHERE id=$1', [seen.rows[0].card_id]);
        if (c2[0]) {
          const c = c2[0];
          return res.status(201).json({ idempotent_replay: true, id: c.id, merchant_id: c.merchant_id, amount_cad: c.amount_cad, balance_cad: c.balance_cad, type: c.type, barcode: c.barcode, status: c.status });
        }
      }
    }

    // BC Compliance: closed-loop must have no_expiry = true, no fees
    if (data.type === 'closed_loop' && data.compliance && data.compliance.no_expiry === false) {
      const err = new Error('BC expiry not allowed'); err.code = 'BC_EXPIRY_NOT_ALLOWED'; throw err;
    }
    // Block reload attempt for closed-loop at issue time handled in /load

    // Visa/Mastercard open-loop issuance is delegated BEFORE any local write, otherwise the
    // merchant is charged twice (one closed-loop card + one open-loop card for a single POST).
    if (data.type === 'mall_open_loop' && (req.body.network === 'visa' || req.body.network === 'mastercard')) {
      const openCard = await issueOpenLoopCard({
        pool, merchant_id: data.merchant_id, amount_cad: data.amount_cad,
        network: req.body.network, type: req.body.reloadable ? 'reloadable' : 'single_load_non_reloadable',
        recipient: data.recipient || {}, idemKey: req.idemKey
      });
      if (req.idemKey && redis?.isReady) {
        await redis.set(`idem:${req.idemKey}`, JSON.stringify(openCard), { EX: 86400 }).catch(()=>{});
      }
      emitMerchantEvent(pool, data.merchant_id, 'card.issued', openCard);
      return res.status(201).json(openCard);
    }

    const cardId = `card_${uuidv4().slice(0,8)}`;
    const barcode = `${Math.floor(Math.random()*1e12)}`.padStart(12,'0');

    // Insert card + ledger entry in transaction
    await pool.query('BEGIN');
    await pool.query(
      `INSERT INTO cards (id, merchant_id, amount_cad, balance_cad, type, status, barcode, no_expiry, recipient_email, aggregator, external_reference, payment_rail, stripe_payment_intent_id)
       VALUES ($1,$2,$3,$3,$4,'issued',$5,true,$6,$7,$8,$9,$10)`,
      [cardId, data.merchant_id, data.amount_cad, data.type, barcode, data.recipient?.email, data.aggregator || null, data.external_reference || null, data.payment?.rail || 'cash', data.payment?.stripe_payment_intent_id || null]
    );
    const ledgerId = uuidv4();
    await pool.query(
      `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key)
       VALUES ($1,$2,$3,'ISSUE',$4,$4,$5)`,
      [ledgerId, cardId, data.merchant_id, data.amount_cad, req.idemKey || ledgerId]
    );
    await pool.query('COMMIT');

    const response = {
      id: cardId,
      merchant_id: data.merchant_id,
      amount_cad: data.amount_cad,
      balance_cad: data.amount_cad,
      type: data.type,
      barcode,
      status: 'issued',
      wallet_url: data.delivery === 'apple_wallet' ? `https://api.pulsebank.ca/wallet/${cardId}.pkpass` : null,
      compliance: {
        no_expiry: true,
        fees_disclosure: data.type === 'mall_open_loop' 
          ? 'Mall card: $1.50 activation fee, $2.50/mo dormancy after 15mo per BC Reg 292/2008' 
          : 'No fees. No expiry per BC BPCPA s.56',
        trust_account_id: data.compliance?.trust_account_id || 'trust_bc_001',
        balance_check_url: `https://api.pulsebank.ca/api/v1/cards/balance/${barcode}`
      },
      external_reference: data.external_reference
    };

    if (req.idemKey && redis?.isReady) {
      await redis.set(`idem:${req.idemKey}`, JSON.stringify(response), { EX: 86400 }).catch(()=>{});
    }

    emitMerchantEvent(pool, data.merchant_id, 'card.issued', response);

    res.status(201).json(response);
  } catch(e){
 await req.app.locals.pool.query('ROLLBACK').catch(()=>{}); next(e); }
});

router.get('/:id/balance', async (req,res) => {
  const { rows } = await req.app.locals.pool.query('SELECT balance_cad, status, barcode FROM cards WHERE id=$1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({error:'card not found'});
  res.json(rows[0]);
});

// Public balance lookup by barcode (printed on the card / linked from receipts)
router.get('/balance/:barcode', async (req,res) => {
  const { rows } = await req.app.locals.pool.query(
    `SELECT c.barcode, c.balance_cad, c.status, c.no_expiry
       FROM cards c
      WHERE c.barcode=$1
         OR EXISTS (SELECT 1 FROM barcode_aliases b WHERE b.card_id=c.id AND b.barcode=$1)
      LIMIT 1`, [req.params.barcode]);
  if (!rows[0]) return res.status(404).json({error:'card not found'});
  res.json({ ...rows[0], balance_check: 'no expiry, no fees per BC BPCPA s.56' });
});

// GET /:id - card details
router.get('/:id', async (req, res, next) => {
  try {
    const { rows } = await req.app.locals.pool.query(
      `SELECT id, merchant_id, amount_cad, balance_cad, type, status, barcode, no_expiry,
              network, bin, is_reloadable, cdic_eligible, recipient_email, aggregator,
              external_reference, payment_rail, frozen_reason, frozen_at, issued_at
         FROM cards
        WHERE id=$1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'card not found' });
    res.json(rows[0]);
  } catch (e) { next(e); }
});

// GET /:id/transactions - immutable ledger history for a card
router.get('/:id/transactions', async (req, res, next) => {
  const pool = req.app.locals.pool;
  try {
    const { rows: cardRows } = await pool.query(
      'SELECT id, merchant_id, status, balance_cad FROM cards WHERE id=$1',
      [req.params.id]
    );
    if (!cardRows[0]) return res.status(404).json({ error: 'card not found' });
    const card = cardRows[0];

    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const types = req.query.type
      ? String(req.query.type).split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)
      : null;

    const params = [card.id];
    let where = 'WHERE card_id=$1';
    if (types && types.length) {
      params.push(types);
      where += ` AND type = ANY($${params.length}::text[])`;
    }

    const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM ledger_entries ${where}`, params);
    const listParams = [...params, limit, offset];
    const { rows } = await pool.query(
      `SELECT id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key, created_at
         FROM ledger_entries
         ${where}
        ORDER BY created_at DESC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    res.json({
      card_id: card.id,
      merchant_id: card.merchant_id,
      status: card.status,
      balance_cad: card.balance_cad,
      total_count: countRes.rows[0]?.total || 0,
      limit,
      offset,
      transactions: rows,
    });
  } catch (e) { next(e); }
});

// POST /:id/reload - top up card balance (row-locked, idempotent, FINTRAC/BC compliant)
router.post('/:id/reload', async (req, res, next) => {
  const pool = req.app.locals.pool;
  const redis = req.app.locals.redis;
  let data;
  try {
    data = ReloadSchema.parse(req.body);
  } catch (e) {
    return res.status(400).json({ error: 'invalid body', issues: e.issues ? e.issues.map((i) => i.message) : [e.message] });
  }

  try {
    if (req.idemKey) {
      const seen = await pool.query(
        "SELECT card_id, amount_cad, balance_after FROM ledger_entries WHERE idempotency_key=$1 AND type='RELOAD'",
        [req.idemKey]
      );
      if (seen.rows[0]) {
        return res.status(200).json({
          idempotent_replay: true,
          id: seen.rows[0].card_id,
          reloaded_cad: seen.rows[0].amount_cad,
          balance_after: seen.rows[0].balance_after,
        });
      }
    }

    await pool.query('BEGIN');
    const { rows } = await pool.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [req.params.id]);
    const card = rows[0];
    if (!card) {
      await pool.query('ROLLBACK');
      return res.status(404).json({ error: 'card not found' });
    }
    if (!['issued', 'redeemed'].includes(card.status)) {
      await pool.query('ROLLBACK');
      return res.status(400).json({ error: `cannot reload card in status ${card.status}` });
    }
    if (card.type === 'mall_open_loop' && !card.is_reloadable) {
      await pool.query('ROLLBACK');
      return res.status(400).json({
        error: 'card is non-reloadable single-load (Vanilla-style)',
        policy: 'Single-load open-loop cards cannot be reloaded',
      });
    }

    const newBal = card.balance_cad + data.amount_cad;

    if (card.type === 'closed_loop' && newBal > 99900) {
      await pool.query('ROLLBACK');
      return res.status(400).json({
        error: 'closed-loop card balance cannot exceed $999.00 CAD (99900 cents)',
        current_balance_cad: card.balance_cad,
        max_balance_cad: 99900,
      });
    }

    if (card.type === 'mall_open_loop' && newBal >= 100000) {
      // FINTRAC >= $1,000 reloadable gate: must be KYC-verified
      try {
        await requireKYCVerified(pool, card.recipient_email);
      } catch (kycErr) {
        await pool.query('ROLLBACK');
        return next(kycErr);
      }
    }

    await pool.query("UPDATE cards SET balance_cad=$1, status='issued' WHERE id=$2", [newBal, card.id]);
    await pool.query(
      `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key)
       VALUES ($1,$2,$3,'RELOAD',$4,$5,$6)`,
      [uuidv4(), card.id, card.merchant_id, data.amount_cad, newBal, req.idemKey || null]
    );
    await pool.query('COMMIT');

    const response = {
      id: card.id,
      merchant_id: card.merchant_id,
      reloaded_cad: data.amount_cad,
      balance_after: newBal,
      status: 'issued',
      reason: data.reason || null,
      compliance: {
        no_expiry: true,
        trust_account_id: 'trust_bc_001',
        disclosure: card.type === 'closed_loop' ? 'No fees. No expiry per BC BPCPA s.56' : 'Reloadable open-loop card - funds do not expire',
      },
    };

    if (req.idemKey && redis?.isReady) {
      await redis.set(`idem:${req.idemKey}`, JSON.stringify(response), { EX: 86400 }).catch(() => {});
    }
    emitMerchantEvent(pool, card.merchant_id, 'card.reloaded', response);
    return res.json(response);
  } catch (e) {
    await pool.query('ROLLBACK').catch(() => {});
    return next(e);
  }
});

// POST /:id/freeze - temporarily block redemptions/refunds on a card
router.post('/:id/freeze', async (req, res, next) => {
  const pool = req.app.locals.pool;
  let data;
  try {
    data = FreezeSchema.parse(req.body || {});
  } catch (e) {
    return res.status(400).json({ error: 'invalid body', issues: e.issues ? e.issues.map((i) => i.message) : [e.message] });
  }

  try {
    await pool.query('BEGIN');
    const { rows } = await pool.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [req.params.id]);
    const card = rows[0];
    if (!card) {
      await pool.query('ROLLBACK');
      return res.status(404).json({ error: 'card not found' });
    }
    if (card.status === 'frozen') {
      await pool.query('ROLLBACK');
      return res.status(200).json({
        id: card.id,
        merchant_id: card.merchant_id,
        status: 'frozen',
        already_frozen: true,
        balance_cad: card.balance_cad,
        frozen_reason: card.frozen_reason || null,
      });
    }
    if (card.status !== 'issued') {
      await pool.query('ROLLBACK');
      return res.status(400).json({ error: `cannot freeze card in status ${card.status}` });
    }

    const reason = data.reason || 'frozen by operator';
    await pool.query(
      "UPDATE cards SET status='frozen', frozen_reason=$2, frozen_at=NOW() WHERE id=$1",
      [card.id, reason]
    );
    await pool.query(
      `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after)
       VALUES ($1,$2,$3,'FREEZE',0,$4)`,
      [uuidv4(), card.id, card.merchant_id, card.balance_cad]
    );
    await pool.query('COMMIT');

    const response = {
      id: card.id,
      merchant_id: card.merchant_id,
      status: 'frozen',
      balance_cad: card.balance_cad,
      frozen_reason: reason,
    };
    emitMerchantEvent(pool, card.merchant_id, 'card.frozen', response);
    return res.json(response);
  } catch (e) {
    await pool.query('ROLLBACK').catch(() => {});
    return next(e);
  }
});

// POST /:id/unfreeze - restore a frozen card back to active status
router.post('/:id/unfreeze', async (req, res, next) => {
  const pool = req.app.locals.pool;
  try {
    await pool.query('BEGIN');
    const { rows } = await pool.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [req.params.id]);
    const card = rows[0];
    if (!card) {
      await pool.query('ROLLBACK');
      return res.status(404).json({ error: 'card not found' });
    }
    if (card.status !== 'frozen') {
      await pool.query('ROLLBACK');
      return res.status(400).json({ error: `card is not frozen (current status: ${card.status})` });
    }

    const restoredStatus = card.balance_cad > 0 ? 'issued' : 'redeemed';
    await pool.query(
      'UPDATE cards SET status=$1, frozen_reason=NULL, frozen_at=NULL WHERE id=$2',
      [restoredStatus, card.id]
    );
    await pool.query(
      `INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after)
       VALUES ($1,$2,$3,'UNFREEZE',0,$4)`,
      [uuidv4(), card.id, card.merchant_id, card.balance_cad]
    );
    await pool.query('COMMIT');

    const response = {
      id: card.id,
      merchant_id: card.merchant_id,
      status: restoredStatus,
      balance_cad: card.balance_cad,
    };
    emitMerchantEvent(pool, card.merchant_id, 'card.unfrozen', response);
    return res.json(response);
  } catch (e) {
    await pool.query('ROLLBACK').catch(() => {});
    return next(e);
  }
});

// Apple Wallet .pkpass (health endpoint has always advertised this route)
router.post('/:id/wallet', async (req,res) => {
  const { rows } = await req.app.locals.pool.query(
    'SELECT * FROM cards WHERE id=$1', [req.params.id]);
  const card = rows[0];
  if (!card) return res.status(404).json({error:'card not found'});
  const pass = await generateGiftCardPass({
    cardId: card.id, barcode: card.barcode, amount_cad: card.amount_cad,
    balance_cad: card.balance_cad, merchantName: req.body?.merchant_name || card.merchant_id,
    recipientEmail: card.recipient_email
  });
  if (pass.fallback) return res.status(503).json({ ...pass, error: 'Apple Wallet certificates not configured on this host' });
  res.type('application/vnd.apple.pkpass').send(pass.buffer);
});

// Barcode registration moved to routes/barcodes.js (mounted at /api/v1/barcodes)

router.post('/:id/redeem', async (req,res,next) => {
  const { amount_cad } = req.body; // amount to redeem in cents
  const pool = req.app.locals.pool;
  try {
    if (!Number.isInteger(amount_cad) || amount_cad <= 0) {
      return res.status(400).json({ error: 'amount_cad must be a positive integer in cents' });
    }
    // Replay guard when redis is down: same X-Idempotency-Key must not double-debit
    if (req.idemKey) {
      const seen = await pool.query("SELECT 1 FROM ledger_entries WHERE idempotency_key=$1 AND type='REDEEM'", [req.idemKey]);
      if (seen.rows[0]) return res.status(200).json({ idempotent_replay: true, id: req.params.id });
    }
    await pool.query('BEGIN');
    const { rows } = await pool.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [req.params.id]);
    const card = rows[0];
    if (!card) { await pool.query('ROLLBACK'); return res.status(404).json({error:'not found'}); }
    if (card.status !== 'issued') { await pool.query('ROLLBACK'); return res.status(400).json({error:`card ${card.status}`}); }
    if (card.balance_cad < amount_cad) { await pool.query('ROLLBACK'); return res.status(402).json({error:'insufficient balance'}); }
    const newBal = card.balance_cad - amount_cad;
    await pool.query("UPDATE cards SET balance_cad=$1, status=CASE WHEN $1::int=0 THEN 'redeemed' ELSE status END WHERE id=$2", [newBal, card.id]);
    await pool.query("INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after, idempotency_key) VALUES ($1,$2,$3,'REDEEM',$4,$5,$6)", [uuidv4(), card.id, card.merchant_id, -amount_cad, newBal, req.idemKey || null]);
    await pool.query('COMMIT');
    const response = { id: card.id, redeemed_cad: amount_cad, balance_after: newBal };
    if (req.idemKey && req.app.locals.redis?.isReady) {
      await req.app.locals.redis.set(`idem:${req.idemKey}`, JSON.stringify(response), { EX: 86400 }).catch(() => {});
    }
    emitMerchantEvent(pool, card.merchant_id, 'card.redeemed', { ...response, merchant_id: card.merchant_id });
    res.json(response);
  } catch(e) { await pool.query('ROLLBACK').catch(()=>{}); next(e); }
});

router.post('/:id/void', async (req,res,next) => {
  const pool = req.app.locals.pool;
  try {
    await pool.query('BEGIN');
    const { rows } = await pool.query('SELECT * FROM cards WHERE id=$1 FOR UPDATE', [req.params.id]);
    const card = rows[0];
    if (!card || card.status !== 'issued') { await pool.query('ROLLBACK'); return res.status(400).json({error:'cannot void'}); }
    await pool.query("UPDATE cards SET status='voided', balance_cad=0 WHERE id=$1", [card.id]);
    await pool.query("INSERT INTO ledger_entries (id, card_id, merchant_id, type, amount_cad, balance_after) VALUES ($1,$2,$3,'VOID',$4,0)", [uuidv4(), card.id, card.merchant_id, -card.balance_cad]);
    await pool.query('COMMIT');
    const response = { id: card.id, status:'voided' };
    emitMerchantEvent(pool, card.merchant_id, 'card.voided', { ...response, merchant_id: card.merchant_id, voided_cad: card.balance_cad });
    res.json(response);
  } catch(e) { await pool.query('ROLLBACK').catch(()=>{}); next(e); }
});

module.exports = router;
