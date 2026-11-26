CREATE TABLE IF NOT EXISTS user_library_access (
  user_id INTEGER NOT NULL,
  library_id INTEGER NOT NULL,
  PRIMARY KEY (user_id, library_id)
);
CREATE INDEX IF NOT EXISTS idx_ula_user ON user_library_access(user_id);
