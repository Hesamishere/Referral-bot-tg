PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  username TEXT,
  first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  points INTEGER NOT NULL DEFAULT 0,
  captcha_passed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS referral_codes (
  token TEXT PRIMARY KEY,
  referrer_id INTEGER NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (referrer_id) REFERENCES users(user_id)
);

CREATE TABLE IF NOT EXISTS referrals (
  invitee_id INTEGER PRIMARY KEY,
  referrer_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'credited', 'revoked')),
  reward INTEGER NOT NULL,
  credited_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (invitee_id) REFERENCES users(user_id),
  FOREIGN KEY (referrer_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_referrer_status
  ON referrals(referrer_id, status);

CREATE TABLE IF NOT EXISTS destinations (
  chat_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  join_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS point_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  reason TEXT NOT NULL,
  invitee_id INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO settings(key, value) VALUES ('reward', '2');
