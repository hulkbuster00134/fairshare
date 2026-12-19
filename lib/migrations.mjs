import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const migrations = [
  { version: 1, name: 'expense-ledger', file: '001-expense-ledger.sql' },
  { version: 2, name: 'smart-bills', file: '002-smart-bills.sql' },
  { version: 3, name: 'bill-ocr-jobs', file: '003-bill-ocr-jobs.sql' },
  { version: 4, name: 'bill-claims-payments', file: '004-bill-claims-payments.sql' },
  { version: 5, name: 'ocr-labels-and-admin-allocations', file: '005-ocr-labels-and-admin-allocations.sql' },
  { version: 6, name: 'bill-selection-locks-tax-rates', file: '006-bill-selection-locks-tax-rates.sql' },
  { version: 7, name: 'bill-receipt-metadata', file: '007-bill-receipt-metadata.sql' },
  { version: 8, name: 'group-soft-delete', file: '008-group-soft-delete.sql' },
  { version: 9, name: 'bill-ledger-link-and-safe-delete', file: '009-bill-ledger-delete.sql' },
  { version: 10, name: 'backfill-published-bill-expenses', file: '010-backfill-published-bill-expenses.sql' },
];

export function applyMigrations(db, timestamp = new Date().toISOString()) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  for (const migration of migrations) {
    const applied = db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(migration.version);
    if (applied) continue;
    const sql = readFileSync(resolve(root, 'migrations', migration.file), 'utf8');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)')
        .run(migration.version, migration.name, timestamp);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
