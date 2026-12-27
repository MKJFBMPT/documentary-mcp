PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS asset_acquisition_batches (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  intended_use TEXT NOT NULL CHECK (intended_use IN ('commercial_video','noncommercial_video')),
  status TEXT NOT NULL CHECK (status IN ('running','completed','partial','failed')),
  requested_count INTEGER NOT NULL CHECK (requested_count BETWEEN 1 AND 5),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS asset_acquisition_batch_items (
  batch_id TEXT NOT NULL REFERENCES asset_acquisition_batches(id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL REFERENCES asset_candidates(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 4),
  status TEXT NOT NULL CHECK (status IN ('queued','running','stored','already_stored','blocked','failed','in_progress')),
  acquisition_id TEXT REFERENCES asset_acquisitions(id),
  result_json TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (batch_id, candidate_id),
  UNIQUE (batch_id, position)
);

CREATE INDEX IF NOT EXISTS idx_asset_acquisition_batches_job
  ON asset_acquisition_batches(job_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_acquisition_batch_items_status
  ON asset_acquisition_batch_items(batch_id, status, position);

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (8, 'Durable sequential asset acquisition batches');
