ALTER TABLE bills ADD COLUMN ocr_status_label TEXT NOT NULL DEFAULT 'ocr_unavailable';
ALTER TABLE bill_item_claims ADD COLUMN allocation_value INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bill_selections ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE bill_payments ADD COLUMN request_hash TEXT NOT NULL DEFAULT '';
CREATE TABLE bill_payment_explanations (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  reason_code TEXT NOT NULL CHECK(reason_code IN ('pay_later','app_failed','disagree','paid_outside','clarification','other')),
  explanation TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL,
  admin_response TEXT NOT NULL DEFAULT '',
  responded_by TEXT REFERENCES users(id),
  responded_at TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL DEFAULT '',
  UNIQUE(bill_id,bill_version,user_id),
  UNIQUE(user_id,idempotency_key)
);
CREATE TABLE bill_payment_explanation_audit (
  id TEXT PRIMARY KEY,
  explanation_id TEXT NOT NULL REFERENCES bill_payment_explanations(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE bill_admin_allocations (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  bill_item_id TEXT NOT NULL REFERENCES bill_items(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 3 AND 500),
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL
);
CREATE INDEX bill_admin_alloc_item_idx ON bill_admin_allocations(bill_id,bill_version,bill_item_id);
