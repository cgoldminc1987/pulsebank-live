const express = require('express');
const { v4: uuidv4 } = require('uuid');
const router = express.Router();
const { requireAdmin, generateApiKey, hashApiKey, isAuthEnforced } = require('../middleware/auth');

router.use(requireAdmin);

async function ensureApiKeysTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      key_hash TEXT UNIQUE NOT NULL,
      merchant_id TEXT,
      scopes TEXT[] DEFAULT ARRAY['*'],
      active BOOLEAN DEFAULT true,
      last_used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

router.get('/summary', async (req,res,next) => {
  try {
    const p=req.app.locals.pool;
    const [cards,ledger,merchants,customers,refunds,kyc] = await Promise.all([
      p.query("SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status IN ('issued','active'))::int active, COALESCE(SUM(balance_cad),0)::bigint balance_cents FROM cards"),
      p.query("SELECT COUNT(*)::int total, COALESCE(SUM(amount_cad) FILTER (WHERE type='ISSUE'),0)::bigint issued_cents, COALESCE(SUM(ABS(amount_cad)) FILTER (WHERE type='REDEEM'),0)::bigint redeemed_cents FROM ledger_entries"),
      p.query("SELECT COUNT(*)::int total FROM merchants"),
      p.query("SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE kyc_status='verified')::int verified FROM customers"),
      p.query("SELECT COUNT(*)::int total FROM refunds"),
      p.query("SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status='verified')::int verified FROM kyc_verifications")
    ]);
    res.json({cards:cards.rows[0],ledger:ledger.rows[0],merchants:merchants.rows[0],customers:customers.rows[0],refunds:refunds.rows[0],kyc:kyc.rows[0],currency:'CAD'});
  } catch(e){next(e);}
});
router.get('/cards', async (req,res,next) => {
  try {
    const limit=Math.min(200,Math.max(1,Number(req.query.limit)||100));
    const {rows}=await req.app.locals.pool.query(
      "SELECT id,merchant_id,amount_cad,balance_cad,type,status,barcode,recipient_email,network,issued_at FROM cards ORDER BY issued_at DESC NULLS LAST LIMIT $1",[limit]);
    res.json({items:rows});
  } catch(e){next(e);}
});
router.get('/ledger', async (req,res,next) => {
  try {
    const limit=Math.min(200,Math.max(1,Number(req.query.limit)||100));
    const {rows}=await req.app.locals.pool.query(
      "SELECT id,card_id,merchant_id,type,amount_cad,balance_after,created_at FROM ledger_entries ORDER BY created_at DESC LIMIT $1",[limit]);
    res.json({items:rows});
  } catch(e){next(e);}
});
router.get('/merchants', async (req,res,next) => {
  try {
    const {rows}=await req.app.locals.pool.query(
      "SELECT m.id,m.name,m.city,m.fee_bps,m.created_at,COUNT(c.id)::int cards,COALESCE(SUM(c.balance_cad),0)::bigint balance_cents FROM merchants m LEFT JOIN cards c ON c.merchant_id=m.id GROUP BY m.id ORDER BY m.name");
    res.json({items:rows});
  } catch(e){next(e);}
});
router.get('/customers', async (req,res,next) => {
  try {
    const {rows}=await req.app.locals.pool.query(
      "SELECT email,kyc_status,kyc_provider,kyc_verified_name,kyc_verified_country,kyc_verified_at,created_at FROM customers ORDER BY created_at DESC LIMIT 200");
    res.json({items:rows});
  } catch(e){next(e);}
});
router.get('/providers', (req,res) => res.json({
  stripe: Boolean(process.env.STRIPE_SECRET_KEY),
  plaid: Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET),
  paypal: Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET),
  lithic: Boolean(process.env.LITHIC_API_KEY),
  square: Boolean(process.env.SQUARE_ACCESS_TOKEN || (process.env.SQUARE_APP_ID && process.env.SQUARE_APP_SECRET)),
  shopify: true,
  redotpay: Boolean(process.env.REDOTPAY_APP_KEY),
  api_auth_enforced: isAuthEnforced(),
  admin: true
}));

// API Key management (stored as SHA-256 hashes; raw key returned once at creation)
router.post('/api-keys', async (req, res, next) => {
  try {
    const { name, merchant_id, scopes } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2 || name.length > 100) {
      return res.status(400).json({ error: 'name is required (2-100 characters)' });
    }
    const pool = req.app.locals.pool;
    await ensureApiKeysTable(pool);
    const id = uuidv4();
    const rawKey = generateApiKey();
    const keyHash = hashApiKey(rawKey);
    const keyPrefix = rawKey.slice(0, 14);
    const cleanScopes = Array.isArray(scopes) && scopes.length ? scopes.map(String) : ['*'];

    await pool.query(
      `INSERT INTO api_keys (id, name, key_prefix, key_hash, merchant_id, scopes, active)
       VALUES ($1,$2,$3,$4,$5,$6,true)`,
      [id, name.trim(), keyPrefix, keyHash, merchant_id || null, cleanScopes]
    );

    res.status(201).json({
      id,
      name: name.trim(),
      merchant_id: merchant_id || null,
      scopes: cleanScopes,
      key_prefix: keyPrefix,
      api_key: rawKey,
      note: 'Store this api_key now — it cannot be retrieved again.'
    });
  } catch (e) { next(e); }
});

router.get('/api-keys', async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureApiKeysTable(pool);
    const { rows } = await pool.query(
      `SELECT id, name, key_prefix, merchant_id, scopes, active, last_used_at, created_at
         FROM api_keys
        ORDER BY created_at DESC`
    );
    res.json({ items: rows, auth_enforced: isAuthEnforced() });
  } catch (e) { next(e); }
});

router.delete('/api-keys/:id', async (req, res, next) => {
  try {
    const pool = req.app.locals.pool;
    await ensureApiKeysTable(pool);
    const { rowCount } = await pool.query(
      'UPDATE api_keys SET active=false WHERE id=$1 AND active=true',
      [req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'api key not found or already revoked' });
    res.json({ ok: true, id: req.params.id, active: false });
  } catch (e) { next(e); }
});

module.exports=router;
