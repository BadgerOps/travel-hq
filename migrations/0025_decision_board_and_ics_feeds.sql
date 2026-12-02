CREATE TABLE decision_group (
 id TEXT PRIMARY KEY, household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 trip_id TEXT NOT NULL REFERENCES trip(id) ON DELETE CASCADE, title TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','decided')),
 booking_id TEXT REFERENCES booking(id) ON DELETE SET NULL, created_at TEXT NOT NULL
);
CREATE INDEX decision_group_trip ON decision_group(household_id,trip_id);
CREATE TABLE decision_option (
 id TEXT PRIMARY KEY, household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 group_id TEXT NOT NULL REFERENCES decision_group(id) ON DELETE CASCADE,
 title TEXT NOT NULL, kind TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', location TEXT, starts_at TEXT, starts_at_tz TEXT,
 ends_at TEXT, ends_at_tz TEXT, cost_cents INTEGER NOT NULL CHECK(cost_cents>=0),
 points_used INTEGER NOT NULL DEFAULT 0 CHECK(points_used>=0), points_program TEXT,
 cash_comparable_cents INTEGER CHECK(cash_comparable_cents>=0), credit_perk_id TEXT REFERENCES card_perk(id) ON DELETE SET NULL,
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','chosen','archived')),
 created_at TEXT NOT NULL
);
CREATE INDEX decision_option_group ON decision_option(household_id,group_id);
CREATE TABLE decision_vote (
 household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 option_id TEXT NOT NULL REFERENCES decision_option(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 vote TEXT NOT NULL CHECK(vote IN ('up','down','favorite')), note TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(option_id,user_id)
);
CREATE TABLE calendar_feed_token (
 id TEXT PRIMARY KEY, household_id TEXT NOT NULL REFERENCES household(id) ON DELETE CASCADE,
 user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
 person_id TEXT REFERENCES person(id) ON DELETE CASCADE, label TEXT NOT NULL,
 token_hash TEXT NOT NULL UNIQUE, include_confirmations INTEGER NOT NULL DEFAULT 0 CHECK(include_confirmations IN (0,1)),
 revoked_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX calendar_feed_owner ON calendar_feed_token(household_id,user_id);

-- Durable attribution for confirmation exports. Keep the opaque feed id even
-- after a feed is removed; never store its bearer token or label here.
ALTER TABLE audit_log ADD COLUMN calendar_feed_id TEXT;
