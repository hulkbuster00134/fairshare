CREATE TABLE expenses (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 2 AND 100),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 500),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 500),
  expense_date TEXT NOT NULL CHECK(length(expense_date) = 10),
  category TEXT NOT NULL CHECK(category IN ('food','groceries','travel','accommodation','shopping','transportation','entertainment','other')),
  total_paise INTEGER NOT NULL CHECK(total_paise > 0 AND total_paise <= 100000000000),
  allocation_method TEXT NOT NULL CHECK(allocation_method IN ('equal','custom','individual')),
  status TEXT NOT NULL CHECK(status IN ('complete','incomplete')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(group_id, created_by, idempotency_key)
);

CREATE TABLE expense_lines (
  id TEXT PRIMARY KEY,
  expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 120),
  line_type TEXT NOT NULL CHECK(line_type IN ('manual','bill_item','tax','discount','fee')),
  quantity_milli INTEGER CHECK(quantity_milli IS NULL OR quantity_milli > 0),
  unit_amount_paise INTEGER CHECK(unit_amount_paise IS NULL OR unit_amount_paise >= 0),
  amount_paise INTEGER NOT NULL CHECK(amount_paise != 0),
  position INTEGER NOT NULL DEFAULT 0 CHECK(position >= 0),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(expense_id, position)
);

CREATE TABLE expense_payers (
  expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  PRIMARY KEY(expense_id, user_id)
);

CREATE TABLE expense_allocations (
  id TEXT PRIMARY KEY,
  expense_line_id TEXT NOT NULL REFERENCES expense_lines(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  quantity_milli INTEGER CHECK(quantity_milli IS NULL OR quantity_milli > 0),
  share_basis_points INTEGER CHECK(share_basis_points IS NULL OR share_basis_points BETWEEN 1 AND 10000),
  allocation_method TEXT NOT NULL CHECK(allocation_method IN ('equal','custom','individual')),
  created_at TEXT NOT NULL,
  UNIQUE(expense_line_id, user_id)
);

CREATE TABLE expense_audit (
  id TEXT PRIMARY KEY,
  expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE RESTRICT,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK(action IN ('created','updated')),
  from_version INTEGER,
  to_version INTEGER NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX expenses_group_date_idx ON expenses(group_id, expense_date DESC, created_at DESC);
CREATE INDEX expenses_creator_idx ON expenses(created_by, created_at DESC);
CREATE INDEX expense_lines_expense_idx ON expense_lines(expense_id, position);
CREATE INDEX expense_payers_user_idx ON expense_payers(user_id, expense_id);
CREATE INDEX expense_allocations_user_idx ON expense_allocations(user_id, expense_line_id);
CREATE INDEX expense_audit_expense_idx ON expense_audit(expense_id, created_at DESC);
