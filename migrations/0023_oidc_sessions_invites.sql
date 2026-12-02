-- App-native Google OIDC sign-in, D1-backed sessions, and invites
-- (issues #85, #90, #91, #92).
--
-- Until now Cloudflare Access sat in front of the whole app and decided who
-- could authenticate; the app only mapped a verified email to a household.
-- This migration adds what the app needs to do that job itself:
--
--   user.display_name  -- the Google profile name, so the UI stops guessing a
--                         greeting from the email's local part (#91).
--   session            -- one row per signed-in browser. The cookie carries a
--                         random token; only its SHA-256 lands here, so a
--                         leaked D1 backup cannot be replayed as a login.
--                         revoked_at makes logout (and "sign out everywhere")
--                         immediate rather than waiting for expiry.
--   invite             -- the only way a stranger gets in under
--                         SIGNUP_MODE=invite_only. Token stored hashed, same
--                         reason as session.
--
-- Cloudflare Access keeps working unchanged when GOOGLE_CLIENT_ID is unset;
-- nothing here is read on that path except the email normalisation below.

ALTER TABLE user ADD COLUMN display_name TEXT;

-- Emails are compared case-insensitively everywhere, so store them that way
-- (#91). Google returns lowercase; an owner who typed `Friend@Gmail.com` into
-- an older invite form must still match. Every writer already lowercases, so
-- on a real database this should touch nothing. Duplicates that differ only
-- by case are already impossible: 0014 added the unique idx_user_email_nocase
-- on lower(email), so this UPDATE cannot collide.
UPDATE user SET email = lower(trim(email)) WHERE email <> lower(trim(email));

CREATE TABLE session (
  id                   TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  -- A selection, never an authorization: every request re-checks
  -- household_member, so a stale value here (a removed member) grants nothing.
  active_household_id  TEXT REFERENCES household(id) ON DELETE SET NULL,
  token_hash           TEXT NOT NULL UNIQUE,
  expires_at           TEXT NOT NULL,
  revoked_at           TEXT,
  created_at           TEXT NOT NULL
);

CREATE INDEX idx_session_user ON session(user_id);

CREATE TABLE invite (
  id                  TEXT PRIMARY KEY,
  -- Normalised at write time; the CHECK makes a forgotten lower() in some
  -- future writer fail loudly instead of producing an invite nobody can
  -- redeem.
  email               TEXT NOT NULL CHECK (email = lower(trim(email)) AND email <> ''),
  kind                TEXT NOT NULL CHECK (kind IN ('join_household','create_household')),
  household_id        TEXT REFERENCES household(id) ON DELETE CASCADE,
  household_name      TEXT,
  role                TEXT NOT NULL CHECK (role IN ('owner','admin','viewer')),
  token_hash          TEXT NOT NULL UNIQUE,
  invited_by_user_id  TEXT REFERENCES user(id) ON DELETE SET NULL,
  expires_at          TEXT NOT NULL,
  accepted_at         TEXT,
  -- Random per-attempt id written by the ONE redemption whose claim UPDATE
  -- won. Every later statement in that redemption batch is conditioned on
  -- it, so a losing attempt -- even one in the same millisecond -- writes
  -- nothing (a timestamp cannot tell two attempts apart; this can).
  claim_id            TEXT,
  revoked_at          TEXT,
  created_at          TEXT NOT NULL,
  -- The two kinds are different shapes, and the schema says so: a join
  -- invite names an existing household and can never hand out `owner`
  -- (that is a transfer, see HouseholdMemberRepo.setRole); a create invite
  -- names no household -- redeeming it makes one -- and always makes its
  -- redeemer that household's owner.
  CHECK (
    (kind = 'join_household' AND household_id IS NOT NULL AND role IN ('admin','viewer'))
    OR
    (kind = 'create_household' AND household_id IS NULL AND role = 'owner')
  )
);

CREATE INDEX idx_invite_household ON invite(household_id);

-- At most ONE live link per (kind, household, address). Re-inviting revokes
-- the old link and inserts the new one in a single batch; this index is the
-- backstop that makes "two valid links with different roles" unrepresentable
-- even if a future writer forgets to.
CREATE UNIQUE INDEX idx_invite_one_pending
  ON invite(kind, ifnull(household_id, ''), email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX idx_invite_email ON invite(email);
