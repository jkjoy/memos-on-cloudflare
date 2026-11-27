CREATE TABLE attachment_upload (
  id TEXT PRIMARY KEY,
  creator_id INTEGER NOT NULL,
  updated_ts INTEGER NOT NULL DEFAULT (unixepoch()),
  spec TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  committed_size INTEGER NOT NULL DEFAULT 0,
  chunks TEXT NOT NULL DEFAULT '[]',
  last_offset INTEGER,
  last_digest TEXT,
  result TEXT
);

CREATE INDEX idx_attachment_upload_creator ON attachment_upload(creator_id, updated_ts);
CREATE INDEX idx_attachment_upload_expiry ON attachment_upload(updated_ts);
