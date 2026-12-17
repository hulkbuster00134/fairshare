CREATE TABLE bills (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  uploaded_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  file_hash TEXT NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK(mime_type IN ('image/jpeg','image/png','application/pdf')),
  file_size INTEGER NOT NULL CHECK(file_size BETWEEN 1 AND 10485760),
  status TEXT NOT NULL CHECK(status IN ('uploaded','processing','draft','published','finalized','failed')),
  restaurant_name TEXT NOT NULL DEFAULT '',
  receipt_number TEXT NOT NULL DEFAULT '',
  bill_date TEXT,
  subtotal_paise INTEGER NOT NULL DEFAULT 0 CHECK(subtotal_paise >= 0),
  stated_total_paise INTEGER NOT NULL DEFAULT 0 CHECK(stated_total_paise >= 0),
  reason TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  ocr_status TEXT NOT NULL DEFAULT 'unavailable' CHECK(ocr_status IN ('pending','complete','empty','failed','unavailable')),
  ocr_engine TEXT NOT NULL DEFAULT '',
  ocr_error TEXT NOT NULL DEFAULT '',
  ocr_result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(group_id,file_hash)
);
CREATE TABLE bill_items (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  position INTEGER NOT NULL,
  item_type TEXT NOT NULL CHECK(item_type IN ('item','tax','charge','discount')),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 160),
  quantity_milli INTEGER NOT NULL DEFAULT 1000 CHECK(quantity_milli > 0),
  unit_price_paise INTEGER NOT NULL DEFAULT 0 CHECK(unit_price_paise >= 0),
  amount_paise INTEGER NOT NULL,
  confidence REAL CHECK(confidence IS NULL OR confidence BETWEEN 0 AND 1),
  uncertainty TEXT NOT NULL DEFAULT '',
  UNIQUE(bill_id,version,position)
);
CREATE TABLE bill_audit (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK(action IN ('uploaded','ocr_started','ocr_failed','draft_saved','published','updated')),
  from_version INTEGER,
  to_version INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX bills_group_status_idx ON bills(group_id,status,updated_at DESC);
CREATE INDEX bills_uploader_idx ON bills(uploaded_by,created_at DESC);
CREATE INDEX bill_items_bill_version_idx ON bill_items(bill_id,version,position);
CREATE INDEX bill_audit_bill_idx ON bill_audit(bill_id,created_at DESC);
