-- 按 rust-em 重建 user_data（item_id TEXT、playback_position_ticks、last_played_date）
CREATE TABLE IF NOT EXISTS user_data_new (
  user_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  is_favorite INTEGER DEFAULT 0,
  play_count INTEGER DEFAULT 0,
  playback_position_ticks INTEGER DEFAULT 0,
  last_played_date TEXT,
  PRIMARY KEY (user_id, item_id)
);
INSERT OR REPLACE INTO user_data_new (user_id, item_id, is_favorite, play_count, playback_position_ticks, last_played_date)
  SELECT user_id, CAST(item_id AS TEXT), COALESCE(is_favorite,0), COALESCE(play_count,0),
         COALESCE(position_ticks,0), CASE WHEN COALESCE(last_played,0) > 0 THEN CAST(last_played AS TEXT) ELSE NULL END
    FROM user_data;
DROP TABLE user_data;
ALTER TABLE user_data_new RENAME TO user_data;
CREATE INDEX IF NOT EXISTS idx_user_data_item ON user_data(item_id);
