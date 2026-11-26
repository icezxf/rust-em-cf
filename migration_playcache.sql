CREATE TABLE IF NOT EXISTS play_cache (
  cache_key TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_play_cache_exp ON play_cache(expires);
