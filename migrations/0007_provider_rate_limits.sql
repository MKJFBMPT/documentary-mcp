PRAGMA foreign_keys = ON;

-- Persistent provider cooldowns survive Worker isolate restarts and separate requests.
CREATE TABLE IF NOT EXISTS provider_rate_limits (
  provider TEXT PRIMARY KEY,
  cooldown_until_ms INTEGER NOT NULL,
  retry_after_seconds INTEGER,
  last_status_code INTEGER NOT NULL DEFAULT 429,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO schema_migrations(version, description)
VALUES (7, 'Persistent third-party provider Retry-After cooldowns');
