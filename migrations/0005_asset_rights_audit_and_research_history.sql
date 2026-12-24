PRAGMA foreign_keys = ON;

-- Preserve candidate discovery history even though asset_candidates.research_run_id
-- remains a convenient pointer to the latest run.
CREATE TABLE IF NOT EXISTS asset_candidate_research_runs (
  candidate_id TEXT NOT NULL REFERENCES asset_candidates(id) ON DELETE CASCADE,
  research_run_id TEXT NOT NULL REFERENCES asset_research_runs(id) ON DELETE CASCADE,
  first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (candidate_id, research_run_id)
);

INSERT OR IGNORE INTO asset_candidate_research_runs (
  candidate_id, research_run_id, first_seen_at, last_seen_at
)
SELECT id, research_run_id, created_at, updated_at
FROM asset_candidates;

CREATE INDEX IF NOT EXISTS idx_candidate_research_runs_run
  ON asset_candidate_research_runs(research_run_id, candidate_id);

-- Append-only item-level rights evidence. The active row is the one with
-- superseded_at IS NULL. A new review supersedes, but never deletes, old evidence.
CREATE TABLE IF NOT EXISTS asset_rights_reviews (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES asset_candidates(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('verified','restricted','unknown')),
  intended_use TEXT NOT NULL CHECK (intended_use IN ('commercial_video','noncommercial_video','research_only')),
  evidence_url TEXT NOT NULL,
  evidence_summary TEXT NOT NULL,
  user_confirmation_note TEXT NOT NULL,
  user_confirmed INTEGER NOT NULL DEFAULT 1 CHECK (user_confirmed = 1),
  source_page_url_snapshot TEXT NOT NULL,
  license_name_snapshot TEXT,
  license_url_snapshot TEXT,
  rights_statement_snapshot TEXT,
  creator_snapshot TEXT,
  attribution_snapshot TEXT,
  reviewed_at TEXT NOT NULL,
  superseded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_asset_rights_reviews_candidate
  ON asset_rights_reviews(candidate_id, reviewed_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_rights_reviews_one_current
  ON asset_rights_reviews(candidate_id)
  WHERE superseded_at IS NULL;

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (5, 'Candidate research history and append-only rights evidence');
