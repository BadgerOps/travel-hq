/**
 * Shared Freemium plan definitions (Free Starter vs Family Pro).
 *
 * Kept in `src/shared/` so client UI and server enforcement share the exact
 * same tier names, feature keys, and limits.
 */

export const PLAN_TIERS = ["free", "pro"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export const SUBSCRIPTION_STATUSES = [
  "free",
  "active",
  "trialing",
  "past_due",
  "canceled",
  "incomplete",
  "unpaid",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const PRO_FEATURES = [
  "unlimited_trips",
  "email_import",
  "calendar_feeds",
  "push_notifications",
  "trip_collaboration_host",
  "decision_board",
  "cancellation_radar",
  "trip_linter",
] as const;
export type ProFeature = (typeof PRO_FEATURES)[number];

/** Maximum planning/active trips a Free Starter household may own at once. */
export const FREE_ACTIVE_TRIP_LIMIT = 1;

/** Standard list price shown in upgrade UI (actual charge comes from Stripe Price). */
export const FAMILY_PRO_PRICE_LABEL = "$39/year";

export type BillingEntitlements = Record<ProFeature, boolean>;

export type BillingSummary = {
  /** True when BILLING_ENFORCED="true" on this deployment. */
  billingEnforced: boolean;
  /** True when Stripe secret + annual price ID are configured for Checkout. */
  checkoutConfigured: boolean;
  /** Effective plan after considering enforcement, Stripe status, and overrides. */
  plan: PlanTier;
  /** Stored subscription status ("free" when unsubscribed). */
  status: SubscriptionStatus;
  /** True when Pro access comes from a manual comp/override rather than Stripe. */
  isOverride: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null;
  hasStripeCustomer: boolean;
  /** Count of planning/active trips owned by this household. */
  activeTripCount: number;
  /** Active trip cap for the current plan (null = unlimited). */
  activeTripLimit: number | null;
  entitlements: BillingEntitlements;
};

/** Statuses that retain Family Pro entitlements (past_due grants a grace period while Stripe retries). */
export const ACTIVE_PRO_STATUSES: ReadonlySet<SubscriptionStatus> = new Set([
  "active",
  "trialing",
  "past_due",
]);

export function entitlementsForPlan(plan: PlanTier): BillingEntitlements {
  const pro = plan === "pro";
  return {
    unlimited_trips: pro,
    email_import: pro,
    calendar_feeds: pro,
    push_notifications: pro,
    trip_collaboration_host: pro,
    decision_board: pro,
    cancellation_radar: pro,
    trip_linter: pro,
  };
}

export const PRO_FEATURE_MESSAGES: Record<ProFeature, string> = {
  unlimited_trips:
    "Free Starter includes 1 active trip. Upgrade to Family Pro for unlimited trips.",
  email_import:
    "Automatic email forwarding and AI booking imports require Family Pro.",
  calendar_feeds:
    "Private calendar (.ics) feeds require Family Pro.",
  push_notifications:
    "Daily trip digests and pre-event push reminders require Family Pro.",
  trip_collaboration_host:
    "Inviting another household onto a trip you host requires Family Pro.",
  decision_board:
    "Creating trip Decision Boards requires Family Pro.",
  cancellation_radar:
    "Free-Cancellation Radar requires Family Pro.",
  trip_linter:
    "Automated Trip Check warnings require Family Pro.",
};
