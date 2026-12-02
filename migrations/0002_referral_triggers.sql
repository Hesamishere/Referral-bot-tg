CREATE TABLE IF NOT EXISTS captcha_challenges (
  user_id INTEGER PRIMARY KEY,
  challenge_id TEXT NOT NULL UNIQUE,
  answer INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(user_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_invitee_status
  ON referrals(invitee_id, status);

CREATE TRIGGER IF NOT EXISTS referral_credit_points
AFTER UPDATE OF status ON referrals
WHEN OLD.status = 'pending' AND NEW.status = 'credited'
BEGIN
  UPDATE users SET points = points + NEW.reward WHERE user_id = NEW.referrer_id;
  INSERT INTO point_logs(user_id, amount, reason, invitee_id)
  VALUES (NEW.referrer_id, NEW.reward, 'referral_reward', NEW.invitee_id);
END;

CREATE TRIGGER IF NOT EXISTS referral_revoke_points
AFTER UPDATE OF status ON referrals
WHEN OLD.status = 'credited' AND NEW.status = 'revoked'
BEGIN
  UPDATE users SET points = MAX(0, points - NEW.reward) WHERE user_id = NEW.referrer_id;
  INSERT INTO point_logs(user_id, amount, reason, invitee_id)
  VALUES (NEW.referrer_id, -NEW.reward, 'referral_revoked_any_destination_left', NEW.invitee_id);
END;
