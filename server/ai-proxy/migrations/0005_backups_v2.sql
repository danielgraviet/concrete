-- Vault Backups v2: content-addressed blob storage (CAS) + dedup metrics.
-- Existing v1 rows default to format = 'zip' and remain downloadable/restorable.

ALTER TABLE backups ADD COLUMN format TEXT NOT NULL DEFAULT 'zip' CHECK (format IN ('zip', 'cas'));
ALTER TABLE backups ADD COLUMN logical_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE backups ADD COLUMN manifest_key TEXT;

CREATE TABLE IF NOT EXISTS backup_blobs (
  uid          TEXT    NOT NULL,
  sha256       TEXT    NOT NULL,
  size_bytes   INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  encoding     TEXT    NOT NULL DEFAULT 'gzip' CHECK (encoding IN ('gzip', 'identity')),
  r2_key       TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  PRIMARY KEY (uid, sha256)
);

CREATE INDEX IF NOT EXISTS idx_backup_blobs_uid ON backup_blobs (uid);
