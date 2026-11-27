CREATE TABLE space (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT
);

CREATE TABLE space_member (
  space_id INTEGER NOT NULL REFERENCES space(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'USER')),
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE space_invitation (
  space_id INTEGER NOT NULL REFERENCES space(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('ADMIN', 'USER')),
  PRIMARY KEY (space_id, user_id)
);

CREATE INDEX idx_space_member_user ON space_member(user_id, space_id);
CREATE INDEX idx_space_invitation_user ON space_invitation(user_id, space_id);

CREATE TABLE memo_with_spaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  creator_id INTEGER NOT NULL,
  created_ts BIGINT NOT NULL DEFAULT (strftime('%s', 'now')),
  updated_ts BIGINT NOT NULL DEFAULT (strftime('%s', 'now')),
  row_status TEXT NOT NULL CHECK (row_status IN ('NORMAL', 'ARCHIVED')) DEFAULT 'NORMAL',
  content TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL CHECK (visibility IN ('PUBLIC', 'PROTECTED', 'PRIVATE', 'SPACE')) DEFAULT 'PRIVATE',
  pinned INTEGER NOT NULL CHECK (pinned IN (0, 1)) DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}',
  space_id INTEGER REFERENCES space(id) ON DELETE CASCADE,
  CHECK (visibility != 'SPACE' OR space_id IS NOT NULL)
);

INSERT INTO memo_with_spaces (id, uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload)
SELECT id, uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload FROM memo;

CREATE TABLE memo_share_with_spaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  memo_id INTEGER NOT NULL REFERENCES memo_with_spaces(id) ON DELETE CASCADE,
  creator_id INTEGER NOT NULL,
  created_ts BIGINT NOT NULL DEFAULT (strftime('%s', 'now')),
  expires_ts BIGINT DEFAULT NULL
);

INSERT INTO memo_share_with_spaces (id, uid, memo_id, creator_id, created_ts, expires_ts)
SELECT id, uid, memo_id, creator_id, created_ts, expires_ts FROM memo_share;

-- Preserve AUTOINCREMENT high-water marks so deleted numeric IDs stay retired.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'memo_with_spaces', seq FROM sqlite_sequence WHERE name = 'memo'
  AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'memo_with_spaces');
INSERT INTO sqlite_sequence (name, seq)
SELECT 'memo_share_with_spaces', seq FROM sqlite_sequence WHERE name = 'memo_share'
  AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'memo_share_with_spaces');
UPDATE sqlite_sequence
SET seq = max(seq, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'memo'), 0))
WHERE name = 'memo_with_spaces';
UPDATE sqlite_sequence
SET seq = max(seq, coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'memo_share'), 0))
WHERE name = 'memo_share_with_spaces';

DROP TABLE memo_share;
DROP TABLE memo;
ALTER TABLE memo_with_spaces RENAME TO memo;
ALTER TABLE memo_share_with_spaces RENAME TO memo_share;

CREATE INDEX idx_memo_status_pinned_created ON memo(row_status, pinned, created_ts DESC);
CREATE INDEX idx_memo_creator_status_pinned_created ON memo(creator_id, row_status, pinned, created_ts DESC);
CREATE INDEX idx_memo_visibility_status_created ON memo(visibility, row_status, created_ts DESC);
CREATE INDEX idx_memo_space_status_created ON memo(space_id, row_status, created_ts DESC);
CREATE INDEX idx_memo_share_memo_id ON memo_share(memo_id);

CREATE TRIGGER space_delete_memo_dependents BEFORE DELETE ON space BEGIN
  DELETE FROM attachment WHERE memo_id IN (SELECT id FROM memo WHERE space_id = OLD.id);
  DELETE FROM memo_relation
    WHERE memo_id IN (SELECT id FROM memo WHERE space_id = OLD.id)
       OR related_memo_id IN (SELECT id FROM memo WHERE space_id = OLD.id);
  DELETE FROM reaction WHERE content_id IN (SELECT uid FROM memo WHERE space_id = OLD.id);
  DELETE FROM inbox WHERE json_valid(message)
    AND json_extract(message, '$.spaceInvitation.spaceId') = OLD.id;
END;
