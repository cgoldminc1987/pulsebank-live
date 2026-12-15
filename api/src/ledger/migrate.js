
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
async function migrate(){
  await pool.query(`
  CREATE TABLE IF NOT EXISTS merchants (id TEXT PRIMARY KEY, name TEXT, city TEXT, trust_account_id TEXT DEFAULT 'trust_bc_001', fee_bps INT DEFAULT 700, square_location_id TEXT, givex_location_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, merchant_id TEXT REFERENCES merchants(id), amount_cad INT, balance_cad INT, type TEXT CHECK (type IN ('closed_loop','mall_open_loop')), status TEXT, barcode TEXT UNIQUE, no_expiry BOOLEAN DEFAULT true, recipient_email TEXT, aggregator TEXT, external_reference TEXT, issued_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS ledger_entries (id UUID PRIMARY KEY, card_id TEXT REFERENCES cards(id), merchant_id TEXT, type TEXT CHECK (type IN ('ISSUE','REDEEM','VOID','SETTLEMENT','FLOAT_INTEREST','BREAKAGE')), amount_cad INT, balance_after INT, idempotency_key TEXT UNIQUE, created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS settlements (id UUID PRIMARY KEY, merchant_id TEXT REFERENCES merchants(id), period_start DATE, period_end DATE, gross_redeemed_cad INT, fees_cad INT, net_payout_cad INT, payout_status TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS offline_queue (id UUID PRIMARY KEY, merchant_id TEXT, barcode TEXT, action TEXT, amount_cad INT, queued_at TIMESTAMPTZ DEFAULT NOW(), synced_at TIMESTAMPTZ);
  INSERT INTO merchants (id, name, city) VALUES ('mer_cumberland_coffee','Cumberland Village Coffee','Cumberland') ON CONFLICT DO NOTHING;
  INSERT INTO merchants (id, name, city) VALUES ('mer_comox_boutique','Comox Boutique Collective','Comox') ON CONFLICT DO NOTHING;
  INSERT INTO merchants (id, name, city) VALUES ('mer_courtenay_bikes','Courtenay Bike Co','Courtenay') ON CONFLICT DO NOTHING;
  `);
  // Open-loop (Visa / Mastercard) columns + customers table - needed on a fresh host
  await pool.query(`
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS network TEXT;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS processor_id TEXT;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS bin TEXT;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS is_reloadable BOOLEAN DEFAULT false;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS cdic_eligible BOOLEAN DEFAULT true;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS kyc_status TEXT;
  CREATE TABLE IF NOT EXISTS customers (email TEXT PRIMARY KEY, kyc_status TEXT DEFAULT 'pending', kyc_provider TEXT, created_at TIMESTAMPTZ DEFAULT NOW());
  `);
  // Refunds: return unredeemed store credit to the original payment method
  // (Stripe refund to the funding credit card, or Stripe Connect transfer for a bank-account payout)
  await pool.query(`
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS payment_rail TEXT;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS stripe_payment_intent_id TEXT;
  CREATE TABLE IF NOT EXISTS refunds (id UUID PRIMARY KEY, card_id TEXT REFERENCES cards(id), merchant_id TEXT, amount_cad INT, destination TEXT CHECK (destination IN ('credit_card','bank_account')), status TEXT CHECK (status IN ('pending','pending_payout','succeeded','failed','blocked')), processor_reference TEXT, stripe_payment_intent_id TEXT, idempotency_key TEXT UNIQUE, reason TEXT, error TEXT, completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT NOW());
  ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_type_check;
  ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_type_check CHECK (type IN ('ISSUE','REDEEM','VOID','SETTLEMENT','FLOAT_INTEREST','BREAKAGE','REFUND'));
  `);
  // KYC (identity verification) via Stripe Identity.
  // The webhook is the source of truth; GET /refresh covers missed deliveries.
  await pool.query(`
  CREATE TABLE IF NOT EXISTS kyc_verifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id TEXT UNIQUE NOT NULL,
    reference TEXT NOT NULL,
    email TEXT,
    status TEXT NOT NULL DEFAULT 'requires_input',
    livemode BOOLEAN DEFAULT false,
    client_secret TEXT,
    account_type TEXT,
    verified_name TEXT,
    verified_country TEXT,
    verified_at TIMESTAMPTZ,
    last_error JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS kyc_verifications_reference_idx ON kyc_verifications (reference, created_at DESC);
  `);
  // Gate-table enrichment: verified name/country for audit, stripe_session_id
  // so issuance can re-confirm the vendor decision at issue time.
  await pool.query(`
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS stripe_session_id TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS kyc_verified_name TEXT;
  -- 'manual_review' rows have no Stripe session; NULL not allowed otherwise
  ALTER TABLE kyc_verifications ALTER COLUMN session_id DROP NOT NULL;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS kyc_verified_country TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS kyc_verified_at TIMESTAMPTZ;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
  `);
  // Consumer storefront fulfillment: buy.stripe.com Payment Links -> cards.
  // POST /api/v1/stripe/webhook issues the closed-loop card when the signed
  // checkout.session.completed event lands (one card per Stripe event id).
  await pool.query(`
  CREATE TABLE IF NOT EXISTS stripe_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stripe_event_id TEXT UNIQUE NOT NULL,
    stripe_session_id TEXT UNIQUE NOT NULL,
    payment_intent TEXT,
    amount_cad INT NOT NULL,
    currency TEXT DEFAULT 'cad',
    customer_email TEXT,
    card_id TEXT,
    barcode TEXT,
    status TEXT NOT NULL DEFAULT 'processing',
    fulfilled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS stripe_orders_session_idx ON stripe_orders (stripe_session_id);
  INSERT INTO merchants (id, name, city) VALUES ('mer_pulsebank_online','PulseBank Online','Courtenay') ON CONFLICT DO NOTHING;
  `);
  // Card lifecycle (reload, freeze/unfreeze), barcode aliases, API keys, merchant webhooks & provider event log
  await pool.query(`
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS frozen_reason TEXT;
  ALTER TABLE cards ADD COLUMN IF NOT EXISTS frozen_at TIMESTAMPTZ;
  ALTER TABLE merchants ADD COLUMN IF NOT EXISTS square_access_token TEXT;
  ALTER TABLE ledger_entries DROP CONSTRAINT IF EXISTS ledger_entries_type_check;
  ALTER TABLE ledger_entries ADD CONSTRAINT ledger_entries_type_check
    CHECK (type IN ('ISSUE','REDEEM','RELOAD','VOID','FREEZE','UNFREEZE','SETTLEMENT','FLOAT_INTEREST','BREAKAGE','REFUND','LITHIC_ISSUE'));

  CREATE TABLE IF NOT EXISTS barcode_aliases (
    barcode TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id),
    merchant_id TEXT,
    registered_by TEXT,
    note TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS barcode_aliases_card_idx ON barcode_aliases (card_id);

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
  );

  CREATE TABLE IF NOT EXISTS merchant_webhooks (
    id UUID PRIMARY KEY,
    merchant_id TEXT NOT NULL,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    events TEXT[] NOT NULL DEFAULT ARRAY['*'],
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS merchant_webhooks_merchant_idx ON merchant_webhooks (merchant_id);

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
  );
  CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx ON webhook_deliveries (webhook_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS provider_webhook_events (
    id UUID PRIMARY KEY,
    provider TEXT NOT NULL,
    event_id TEXT NOT NULL,
    event_type TEXT,
    merchant_id TEXT,
    payload JSONB NOT NULL,
    received_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (provider, event_id)
  );
  `);
  console.log('Migrated - BC compliant tables ready');
}

if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Migration failed:', err.message);
      process.exit(1);
    });
}

module.exports = { migrate };
