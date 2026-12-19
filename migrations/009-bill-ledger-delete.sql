ALTER TABLE bills ADD COLUMN deleted_at TEXT;
ALTER TABLE expenses ADD COLUMN source_bill_id TEXT REFERENCES bills(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX expenses_source_bill_unique_idx ON expenses(source_bill_id) WHERE source_bill_id IS NOT NULL;
ALTER TABLE expenses ADD COLUMN voided_at TEXT;
