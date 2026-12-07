-- Household Freemium billing (Free Starter + Stripe Family Pro).
--
-- One optional row per household. Households with no row default to `free`.
-- `plan_override` lets an operator grant complimentary Pro access (e.g., family
-- or beta testers) without creating a Stripe subscription.

CREATE TABLE household_subscription (
  household_id            TEXT PRIMARY KEY REFERENCES household(id) ON DELETE CASCADE,
  stripe_customer_id      TEXT UNIQUE,
  stripe_subscription_id  TEXT UNIQUE,
  stripe_price_id         TEXT,
  plan                    TEXT NOT NULL DEFAULT 'free'
                          CHECK (plan IN ('free', 'pro')),
  status                  TEXT NOT NULL DEFAULT 'free'
                          CHECK (status IN ('free', 'active', 'trialing', 'past_due', 'canceled', 'incomplete', 'unpaid')),
  current_period_end      TEXT,
  cancel_at_period_end    INTEGER NOT NULL DEFAULT 0
                          CHECK (cancel_at_period_end IN (0, 1)),
  plan_override           TEXT
                          CHECK (plan_override IS NULL OR plan_override IN ('free', 'pro')),
  updated_at              TEXT NOT NULL
);

CREATE INDEX idx_household_subscription_customer
  ON household_subscription (stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;

CREATE INDEX idx_household_subscription_sub
  ON household_subscription (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

-- Deduplicates Stripe webhook deliveries so retries are idempotent.
CREATE TABLE stripe_webhook_event (
  event_id    TEXT PRIMARY KEY,
  event_type  TEXT NOT NULL,
  received_at TEXT NOT NULL
);
