-- Cloud backup metadata, lease locks, and per-user backup status.
-- Backup ZIP blobs live in R2 under `backups/<uid>/<id>.zip`, isolated from
-- user media under `users/<uid>/...` and separate from the `/v1/files` quota.

CREATE TABLE IF NOT EXISTS backups (
  id           TEXT    NOT NULL PRIMARY KEY,
  uid          TEXT    NOT NULL,
  trigger      TEXT    NOT NULL CHECK (trigger IN ('manual', 'auto')),
  created_at   TEXT    NOT NULL,
  size_bytes       INTEGER NOT NULL,
  sha256           TEXT    NOT NULL,
  workspace_sha256 TEXT    NOT NULL DEFAULT '',
  note_count       INTEGER NOT NULL DEFAULT 0,
  folder_count INTEGER NOT NULL DEFAULT 0,
  data_count   INTEGER NOT NULL DEFAULT 0,
  r2_key       TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backups_uid_created ON backups (uid, created_at DESC);

CREATE TABLE IF NOT EXISTS backup_locks (
  uid        TEXT NOT NULL PRIMARY KEY,
  holder_id  TEXT NOT NULL,
  trigger    TEXT NOT NULL CHECK (trigger IN ('manual', 'auto')),
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_status (
  uid             TEXT NOT NULL PRIMARY KEY,
  last_attempt_at TEXT,
  last_success_at       TEXT,
  last_sha256           TEXT,
  last_workspace_sha256 TEXT,
  last_status           TEXT CHECK (last_status IN ('ok', 'failed')),
  last_error      TEXT
);
