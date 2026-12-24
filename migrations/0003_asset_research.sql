PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS asset_research_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  query TEXT NOT NULL,
  media_type TEXT NOT NULL DEFAULT 'both'
    CHECK (media_type IN ('image','video','both')),
  providers_json TEXT NOT NULL DEFAULT '[]',
  provider_status_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','completed','partial','failed')),
  result_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_asset_research_runs_job_created
  ON asset_research_runs(job_id, created_at);

CREATE TABLE IF NOT EXISTS asset_candidates (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  research_run_id TEXT NOT NULL REFERENCES asset_research_runs(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_asset_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  asset_type TEXT NOT NULL DEFAULT 'unknown'
    CHECK (asset_type IN ('image','video','unknown')),
  source_page_url TEXT NOT NULL,
  media_url TEXT,
  thumbnail_url TEXT,
  creator TEXT,
  source_date TEXT,
  license_name TEXT,
  license_url TEXT,
  rights_statement TEXT,
  attribution_text TEXT,
  rights_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (rights_status IN ('pending','verified','restricted','unknown')),
  rights_review_note TEXT,
  review_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending','approved','rejected')),
  review_note TEXT,
  width INTEGER,
  height INTEGER,
  file_size_bytes INTEGER,
  mime_type TEXT,
  duration_seconds REAL,
  provider_metadata_json TEXT NOT NULL DEFAULT '{}',
  downloaded_object_key TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(research_run_id, provider, provider_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_asset_candidates_job_review
  ON asset_candidates(job_id, review_status, created_at);

CREATE INDEX IF NOT EXISTS idx_asset_candidates_job_rights
  ON asset_candidates(job_id, rights_status, created_at);

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (3, 'Asset research runs and candidate catalog');
