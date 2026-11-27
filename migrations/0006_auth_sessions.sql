CREATE TABLE auth_session (
  token_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  expires_ts INTEGER NOT NULL
);

CREATE INDEX idx_auth_session_expiration ON auth_session(expires_ts);
