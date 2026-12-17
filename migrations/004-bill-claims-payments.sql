ALTER TABLE bills ADD COLUMN selection_deadline TEXT;
ALTER TABLE bills ADD COLUMN finalized_at TEXT;
ALTER TABLE bills ADD COLUMN finalized_by TEXT REFERENCES users(id);
ALTER TABLE bills ADD COLUMN final_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE bill_items ADD COLUMN divisible INTEGER NOT NULL DEFAULT 1 CHECK(divisible IN (0,1));
ALTER TABLE bill_items ADD COLUMN tax_included INTEGER NOT NULL DEFAULT 0 CHECK(tax_included IN (0,1));

CREATE TABLE bill_selections (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('awaiting','submitted','none_consumed','disputed','admin_review_required')),
  none_reason TEXT NOT NULL DEFAULT '',
  explanation TEXT NOT NULL DEFAULT '',
  submitted_at TEXT,
  updated_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  UNIQUE(bill_id,bill_version,user_id),
  UNIQUE(user_id,idempotency_key)
);
CREATE TABLE bill_item_claims (
  id TEXT PRIMARY KEY,
  selection_id TEXT NOT NULL REFERENCES bill_selections(id) ON DELETE CASCADE,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  bill_item_id TEXT NOT NULL REFERENCES bill_items(id) ON DELETE RESTRICT,
  quantity_milli INTEGER NOT NULL DEFAULT 0 CHECK(quantity_milli >= 0),
  amount_paise INTEGER NOT NULL CHECK(amount_paise >= 0),
  allocation_method TEXT NOT NULL CHECK(allocation_method IN ('quantity','percentage','amount','equal')),
  UNIQUE(selection_id,bill_item_id)
);
CREATE TABLE bill_adjustment_policies (
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  bill_item_id TEXT NOT NULL REFERENCES bill_items(id) ON DELETE RESTRICT,
  policy TEXT NOT NULL CHECK(policy IN ('proportional','equal','custom','specific')),
  policy_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(bill_id,bill_version,bill_item_id)
);
CREATE TABLE bill_liabilities (
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  food_paise INTEGER NOT NULL CHECK(food_paise >= 0),
  tax_paise INTEGER NOT NULL CHECK(tax_paise >= 0),
  charges_paise INTEGER NOT NULL CHECK(charges_paise >= 0),
  discount_paise INTEGER NOT NULL CHECK(discount_paise >= 0),
  total_paise INTEGER NOT NULL CHECK(total_paise >= 0),
  breakdown_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(bill_id,bill_version,user_id)
);
CREATE TABLE bill_selection_audit (
  id TEXT PRIMARY KEY,
  selection_id TEXT NOT NULL REFERENCES bill_selections(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE bill_payments (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  bill_version INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  status TEXT NOT NULL CHECK(status IN ('submitted','confirmed','rejected','disputed')),
  reason_code TEXT NOT NULL DEFAULT '',
  explanation TEXT NOT NULL DEFAULT '',
  admin_response TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT REFERENCES users(id),
  updated_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  UNIQUE(user_id,idempotency_key)
);
CREATE TABLE bill_payment_audit (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES bill_payments(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE bill_reminders (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('selection','payment')),
  created_at TEXT NOT NULL
);
CREATE INDEX bill_selections_bill_idx ON bill_selections(bill_id,bill_version,status);
CREATE INDEX bill_claims_item_idx ON bill_item_claims(bill_item_id,bill_version);
CREATE INDEX bill_liabilities_user_idx ON bill_liabilities(bill_id,bill_version,user_id);
CREATE INDEX bill_payments_member_idx ON bill_payments(bill_id,bill_version,user_id,status);
CREATE INDEX bill_selection_audit_idx ON bill_selection_audit(selection_id,created_at DESC);
CREATE INDEX bill_payment_audit_idx ON bill_payment_audit(payment_id,created_at DESC);
