PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS asset_acquisitions (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES asset_candidates(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  rights_review_id TEXT REFERENCES asset_rights_reviews(id),
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  intended_use TEXT NOT NULL CHECK (intended_use IN ('commercial_video','noncommercial_video')),
  status TEXT NOT NULL CHECK (status IN ('requested','fetching','validating','stored','blocked','failed','cancelled')),
  provider TEXT NOT NULL,
  media_url_snapshot TEXT,
  final_media_url TEXT,
  object_key TEXT NOT NULL UNIQUE,
  content_type TEXT,
  byte_count INTEGER,
  r2_etag TEXT,
  failure_code TEXT,
  failure_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(candidate_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_asset_acquisitions_job
  ON asset_acquisitions(job_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_asset_acquisitions_candidate
  ON asset_acquisitions(candidate_id, created_at DESC);

-- Prevent concurrent duplicate active/stored acquisitions for the same exact
-- media source and rights review. Failed/blocked attempts remain retryable.
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_acquisitions_idempotent
  ON asset_acquisitions(candidate_id, media_url_snapshot, rights_review_id)
  WHERE status IN ('requested','fetching','validating','stored')
    AND media_url_snapshot IS NOT NULL
    AND rights_review_id IS NOT NULL;

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (6, 'Controlled asset acquisition attempts and R2 provenance');
