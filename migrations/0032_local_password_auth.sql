-- Local auth alongside Google: passwords, email magic links / 6-digit OTPs,
-- and WebAuthn passkeys.
--
--   user.password_hash         -- "pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>";
--                                 NULL for a passwordless / Google-only account.
--   user.password_updated_at   -- shown in You › Sign-in methods.
--   user.failed_login_count /
--   user.login_locked_until    -- per-account brute-force throttle.
--   session.method             -- 'google' | 'password' | 'email_code' | 'passkey'.
--   session.user_agent         -- a coarse label for "Signed-in devices".
--
--   email_challenge            -- single-use 6-digit code (+ optional magic link
--                                 token for 'signin') mailed to prove an address:
--                                 'signup', 'reset', or 'signin'. Only SHA-256
--                                 hashes are stored; never plaintext codes/tokens.
--
--   user_passkey               -- WebAuthn discoverable credentials (ES256 / RS256).
--   webauthn_challenge         -- short-lived single-use registration/auth challenges
--                                 stored only as SHA-256 hashes.

ALTER TABLE user ADD COLUMN password_hash TEXT;
ALTER TABLE user ADD COLUMN password_updated_at TEXT;
ALTER TABLE user ADD COLUMN failed_login_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user ADD COLUMN login_locked_until TEXT;

ALTER TABLE session ADD COLUMN method TEXT;
ALTER TABLE session ADD COLUMN user_agent TEXT;

CREATE TABLE email_challenge (
  id                 TEXT PRIMARY KEY,
  email              TEXT NOT NULL CHECK (email = lower(trim(email)) AND email <> ''),
  purpose            TEXT NOT NULL CHECK (purpose IN ('signup','reset','signin')),
  code_hash          TEXT NOT NULL,
  magic_token_hash   TEXT UNIQUE,
  display_name       TEXT,
  password_hash      TEXT,
  invite_token_hash  TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  expires_at         TEXT NOT NULL,
  consumed_at        TEXT,
  created_at         TEXT NOT NULL
);

CREATE INDEX idx_email_challenge_lookup ON email_challenge(email, purpose, created_at);
CREATE INDEX idx_email_challenge_expires ON email_challenge(expires_at);

CREATE TABLE user_passkey (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  credential_id      TEXT NOT NULL UNIQUE,
  public_key_cose    TEXT NOT NULL,
  algorithm          INTEGER NOT NULL,
  sign_count         INTEGER NOT NULL DEFAULT 0,
  transports         TEXT,
  backed_up          INTEGER NOT NULL DEFAULT 0,
  name               TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  last_used_at       TEXT
);

CREATE INDEX idx_user_passkey_user ON user_passkey(user_id);

CREATE TABLE webauthn_challenge (
  id                 TEXT PRIMARY KEY,
  challenge_hash     TEXT NOT NULL UNIQUE,
  purpose            TEXT NOT NULL CHECK (purpose IN ('register','authenticate')),
  user_id            TEXT REFERENCES user(id) ON DELETE CASCADE,
  invite_token_hash  TEXT,
  expires_at         TEXT NOT NULL,
  consumed_at        TEXT,
  created_at         TEXT NOT NULL
);

CREATE INDEX idx_webauthn_challenge_expires ON webauthn_challenge(expires_at);
