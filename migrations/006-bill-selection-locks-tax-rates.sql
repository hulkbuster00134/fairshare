ALTER TABLE bills ADD COLUMN selection_locked INTEGER NOT NULL DEFAULT 0 CHECK(selection_locked IN (0,1));
ALTER TABLE bill_items ADD COLUMN tax_rate_bps INTEGER CHECK(tax_rate_bps IS NULL OR tax_rate_bps BETWEEN 0 AND 10000);
