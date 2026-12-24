PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS upload_tokens (
  token_hash TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_upload_tokens_job
  ON upload_tokens(job_id);

CREATE TABLE IF NOT EXISTS job_assets (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL,
  object_key TEXT NOT NULL,
  source_url TEXT,
  source_title TEXT,
  creator TEXT,
  license_name TEXT,
  license_url TEXT,
  rights_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (rights_status IN ('pending','verified','restricted','unknown')),
  attribution TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_job_assets_job
  ON job_assets(job_id);

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (2, 'Voiceover upload tokens and asset metadata');
