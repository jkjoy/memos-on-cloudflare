CREATE TABLE memo_import (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  total_size INTEGER NOT NULL,
  committed_size INTEGER NOT NULL DEFAULT 0,
  expires_ts INTEGER NOT NULL,
  lock_until INTEGER NOT NULL DEFAULT 0,
  report TEXT
);

CREATE INDEX idx_memo_import_user_expiry ON memo_import(user_id, expires_ts);
