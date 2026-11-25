CREATE TABLE IF NOT EXISTS persons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  sort_name TEXT,
  original_title TEXT,
  tmdb_id TEXT,
  imdb_id TEXT,
  overview TEXT,
  birthday TEXT,
  deathday TEXT,
  birthplace TEXT,
  thumb TEXT,
  date_created INTEGER DEFAULT 0,
  taglines TEXT,
  production_year INTEGER DEFAULT 0,
  known_for_department TEXT,
  gender TEXT,
  home_page_url TEXT,
  provider_ids TEXT,
  tags TEXT
);
CREATE INDEX IF NOT EXISTS idx_persons_name ON persons(name);
