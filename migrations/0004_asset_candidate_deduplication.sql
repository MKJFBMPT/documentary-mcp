PRAGMA foreign_keys = ON;

-- Keep the most complete/latest candidate for each provider item within a job.
-- This removes duplicate rows created by repeated research runs while preserving
-- the best available media metadata and any review/rights decisions on that row.
DELETE FROM asset_candidates
WHERE id IN (
  SELECT older.id
  FROM asset_candidates AS older
  WHERE EXISTS (
    SELECT 1
    FROM asset_candidates AS newer
    WHERE newer.job_id = older.job_id
      AND newer.provider = older.provider
      AND newer.provider_asset_id = older.provider_asset_id
      AND (
        (
          (CASE WHEN newer.media_url IS NOT NULL THEN 8 ELSE 0 END) +
          (CASE WHEN newer.thumbnail_url IS NOT NULL THEN 4 ELSE 0 END) +
          (CASE WHEN newer.width IS NOT NULL THEN 2 ELSE 0 END) +
          (CASE WHEN newer.height IS NOT NULL THEN 2 ELSE 0 END) +
          (CASE WHEN newer.mime_type IS NOT NULL THEN 1 ELSE 0 END)
        ) >
        (
          (CASE WHEN older.media_url IS NOT NULL THEN 8 ELSE 0 END) +
          (CASE WHEN older.thumbnail_url IS NOT NULL THEN 4 ELSE 0 END) +
          (CASE WHEN older.width IS NOT NULL THEN 2 ELSE 0 END) +
          (CASE WHEN older.height IS NOT NULL THEN 2 ELSE 0 END) +
          (CASE WHEN older.mime_type IS NOT NULL THEN 1 ELSE 0 END)
        )
        OR (
          (
            (CASE WHEN newer.media_url IS NOT NULL THEN 8 ELSE 0 END) +
            (CASE WHEN newer.thumbnail_url IS NOT NULL THEN 4 ELSE 0 END) +
            (CASE WHEN newer.width IS NOT NULL THEN 2 ELSE 0 END) +
            (CASE WHEN newer.height IS NOT NULL THEN 2 ELSE 0 END) +
            (CASE WHEN newer.mime_type IS NOT NULL THEN 1 ELSE 0 END)
          ) =
          (
            (CASE WHEN older.media_url IS NOT NULL THEN 8 ELSE 0 END) +
            (CASE WHEN older.thumbnail_url IS NOT NULL THEN 4 ELSE 0 END) +
            (CASE WHEN older.width IS NOT NULL THEN 2 ELSE 0 END) +
            (CASE WHEN older.height IS NOT NULL THEN 2 ELSE 0 END) +
            (CASE WHEN older.mime_type IS NOT NULL THEN 1 ELSE 0 END)
          )
          AND (
            newer.created_at > older.created_at
            OR (newer.created_at = older.created_at AND newer.id > older.id)
          )
        )
      )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_candidates_job_provider_asset
  ON asset_candidates(job_id, provider, provider_asset_id);

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (4, 'Deduplicate asset candidates across research runs');
