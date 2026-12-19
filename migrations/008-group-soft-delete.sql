ALTER TABLE groups ADD COLUMN deleted_at TEXT;
ALTER TABLE groups ADD COLUMN deleted_by TEXT REFERENCES users(id);
ALTER TABLE groups ADD COLUMN deletion_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE groups ADD COLUMN restored_at TEXT;

CREATE INDEX groups_deleted_idx ON groups(deleted_at);
