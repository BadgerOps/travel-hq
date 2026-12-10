-- Local email + password sign-in alongside Google (Option A).
--
--   user.password_hash         -- "pbkdf2-sha256$<iterations>$<salt b64url>$<hash b64url>";
--                                 NULL for a Google-only account. Never the
--                                 password, never reversible.
--   user.password_updated_at   -- shown in Settings › Sign-in methods.
--   user.failed_login_count /
--   user.login_locked_until    -- per-account brute-force throttle: after
--                                 too many wrong passwords the account refuses
--                                 password sign-in until the lock expires.
--   session.method             -- how the session was created ('google' |
--                                 'password'); informational only.
--   session.user_agent         -- a short label for "Signed-in devices".
--
--   email_challenge            -- a 6-digit code mailed to prove an address:
--                                 'signup' (new account or adding a password
--                                 to a Google-only account) or 'reset'
--                                 (forgot password). Only a SHA-256 of the
--                                 code is stored; attempts are capped and
--                                 each code is single-use. A signup challenge
--                                 also carries what the account will be
--                                 created with once the code is confirmed --
--                                 the password already HASHED, never plain.

ALTER TABLE user ADD COLUMN password_hash TEXT;
ALTER TABLE user ADD COLUMN password_updated_at TEXT;
ALTER TABLE user ADD COLUMN failed_login_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user ADD COLUMN login_locked_until TEXT;

ALTER TABLE session ADD COLUMN method TEXT;
ALTER TABLE session ADD COLUMN user_agent TEXT;

CREATE TABLE email_challenge (
  id                 TEXT PRIMARY KEY,
  email              TEXT NOT NULL CHECK (email = lower(trim(email)) AND email <> ''),
  purpose            TEXT NOT NULL CHECK (purpose IN ('signup','reset')),
  code_hash          TEXT NOT NULL,
  display_name       TEXT,
  password_hash      TEXT,
  invite_token_hash  TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  expires_at         TEXT NOT NULL,
  consumed_at        TEXT,
  created_at         TEXT NOT NULL
);

CREATE INDEX idx_email_challenge_lookup ON email_challenge(email, purpose, created_at);
