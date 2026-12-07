import { RepoError, TenantRepo } from "./base.js";
import {
  ACTIVE_PRO_STATUSES,
  entitlementsForPlan,
  FREE_ACTIVE_TRIP_LIMIT,
  PRO_FEATURE_MESSAGES,
  type BillingSummary,
  type PlanTier,
  type ProFeature,
  type SubscriptionStatus,
} from "../../shared/billing.js";

export type BillingEnv = {
  BILLING_ENFORCED?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID_PRO_ANNUAL?: string;
};

/**
 * Thrown when a Free Starter household attempts an action gated to Family Pro.
 * Mapped in routes/errors.ts to HTTP 402 Payment Required with
 * `{ error, code: "upgrade_required", feature }`.
 */
export class UpgradeRequiredError extends RepoError {
  readonly feature: ProFeature;

  constructor(feature: ProFeature, message = PRO_FEATURE_MESSAGES[feature]) {
    super(message);
    this.feature = feature;
  }
}

type SubscriptionRow = {
  household_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  plan: PlanTier;
  status: SubscriptionStatus;
  current_period_end: string | null;
  cancel_at_period_end: number;
  plan_override: PlanTier | null;
  updated_at: string;
};

export type StripeSubscriptionSync = {
  householdId?: string | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripePriceId?: string | null;
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
};

/**
 * Billing enforcement is opt-in per deployment: local dev, self-hosted
 * deployments, and existing tests leave BILLING_ENFORCED unset and receive
 * full Pro access without needing Stripe credentials.
 */
export function isBillingEnforced(env: BillingEnv): boolean {
  return env.BILLING_ENFORCED === "true";
}

export function isCheckoutConfigured(env: BillingEnv): boolean {
  return Boolean(
    env.STRIPE_SECRET_KEY?.trim() && env.STRIPE_PRICE_ID_PRO_ANNUAL?.trim(),
  );
}

function resolveEffectivePlan(
  row: SubscriptionRow | undefined,
  enforced: boolean,
): { plan: PlanTier; isOverride: boolean } {
  if (!enforced) return { plan: "pro", isOverride: false };
  if (!row) return { plan: "free", isOverride: false };
  if (row.plan_override === "pro") return { plan: "pro", isOverride: true };
  if (row.plan_override === "free") return { plan: "free", isOverride: true };
  if (row.plan === "pro" && ACTIVE_PRO_STATUSES.has(row.status)) {
    return { plan: "pro", isOverride: false };
  }
  return { plan: "free", isOverride: false };
}

export class BillingRepo extends TenantRepo {
  private async readRow(): Promise<SubscriptionRow | undefined> {
    return this.get<SubscriptionRow>(
      `SELECT household_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
              plan, status, current_period_end, cancel_at_period_end, plan_override, updated_at
         FROM household_subscription
        WHERE {scope}`,
    );
  }

  private async countActiveTrips(): Promise<number> {
    const row = await this.get<{ count: number }>(
      `SELECT COUNT(*) AS count
         FROM trip
        WHERE {scope} AND status IN ('planning', 'active')`,
    );
    return Number(row?.count ?? 0);
  }

  async summary(env: BillingEnv): Promise<BillingSummary> {
    const enforced = isBillingEnforced(env);
    const [row, activeTripCount] = await Promise.all([
      this.readRow(),
      this.countActiveTrips(),
    ]);
    const { plan, isOverride } = resolveEffectivePlan(row, enforced);
    return {
      billingEnforced: enforced,
      checkoutConfigured: isCheckoutConfigured(env),
      plan,
      status: row?.status ?? "free",
      isOverride,
      cancelAtPeriodEnd: row?.cancel_at_period_end === 1,
      currentPeriodEnd: row?.current_period_end ?? null,
      hasStripeCustomer: Boolean(row?.stripe_customer_id),
      activeTripCount,
      activeTripLimit: plan === "pro" ? null : FREE_ACTIVE_TRIP_LIMIT,
      entitlements: entitlementsForPlan(plan),
    };
  }

  /**
   * Enforces a Family Pro feature gate for the active household. No-op when
   * BILLING_ENFORCED is not "true".
   */
  async requireFeature(
    env: BillingEnv,
    feature: ProFeature,
    message?: string,
  ): Promise<void> {
    if (!isBillingEnforced(env)) return;
    const row = await this.readRow();
    const { plan } = resolveEffectivePlan(row, true);
    if (plan !== "pro") {
      throw new UpgradeRequiredError(feature, message);
    }
  }

  /**
   * Enforces the Free Starter 1-active-trip cap. Completed and cancelled trips
   * do not count toward the cap, and trips shared by other households never
   * count against this household's cap.
   */
  async requireTripSlot(env: BillingEnv): Promise<void> {
    if (!isBillingEnforced(env)) return;
    const row = await this.readRow();
    const { plan } = resolveEffectivePlan(row, true);
    if (plan === "pro") return;
    const activeCount = await this.countActiveTrips();
    if (activeCount >= FREE_ACTIVE_TRIP_LIMIT) {
      throw new UpgradeRequiredError("unlimited_trips");
    }
  }

  /**
   * Owner-only gate for Stripe Checkout / Customer Portal creation. Returns
   * the household's name and any existing Stripe customer id.
   */
  async ownerBillingContext(): Promise<{
    householdId: string;
    householdName: string;
    stripeCustomerId: string | null;
  }> {
    this.requireOwner("Only household owners may manage billing");
    const [household] = await this.unscoped<{ id: string; name: string }>(
      "reading the caller's own household name for Stripe customer metadata",
      "SELECT id, name FROM household WHERE id = ?",
      this.ctx.householdId,
    );
    const sub = await this.readRow();
    return {
      householdId: this.ctx.householdId,
      householdName: household?.name ?? "Travel HQ Household",
      stripeCustomerId: sub?.stripe_customer_id ?? null,
    };
  }

  async saveStripeCustomerId(customerId: string): Promise<void> {
    this.requireOwner("Only household owners may manage billing");
    const now = new Date().toISOString();
    await this.unscopedRun(
      "upserting the caller household's Stripe customer id keyed by ctx.householdId",
      `INSERT INTO household_subscription (household_id, stripe_customer_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(household_id) DO UPDATE SET
         stripe_customer_id = excluded.stripe_customer_id,
         updated_at = excluded.updated_at`,
      this.ctx.householdId,
      customerId,
      now,
    );
  }

  /**
   * Non-HTTP lookup for background paths (such as inbound email ingest) that
   * already resolved a household_id and do not have a user session.
   */
  static async isProForHousehold(
    db: D1Database,
    householdId: string,
    env: BillingEnv,
  ): Promise<boolean> {
    if (!isBillingEnforced(env)) return true;
    const row = await db
      .prepare(
        `SELECT household_id, stripe_customer_id, stripe_subscription_id, stripe_price_id,
                plan, status, current_period_end, cancel_at_period_end, plan_override, updated_at
           FROM household_subscription
          WHERE household_id = ?`,
      )
      .bind(householdId)
      .first<SubscriptionRow>();
    return resolveEffectivePlan(row ?? undefined, true).plan === "pro";
  }

  /**
   * Atomically claims a Stripe webhook event id. Returns true on first
   * delivery and false on retries so webhook handling is idempotent.
   */
  static async claimWebhookEvent(
    db: D1Database,
    eventId: string,
    eventType: string,
  ): Promise<boolean> {
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO stripe_webhook_event (event_id, event_type, received_at)
         VALUES (?, ?, ?)`,
      )
      .bind(eventId, eventType, new Date().toISOString())
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  /**
   * Reconciles a Stripe webhook payload into `household_subscription`.
   * Resolves the target household via explicit householdId first, then by
   * stripe_subscription_id, then by stripe_customer_id. Returns true if a
   * household was matched and updated.
   */
  static async syncFromStripe(
    db: D1Database,
    update: StripeSubscriptionSync,
  ): Promise<boolean> {
    let householdId = update.householdId?.trim() || null;

    if (!householdId && update.stripeSubscriptionId) {
      const bySub = await db
        .prepare(
          "SELECT household_id FROM household_subscription WHERE stripe_subscription_id = ?",
        )
        .bind(update.stripeSubscriptionId)
        .first<{ household_id: string }>();
      householdId = bySub?.household_id ?? null;
    }

    if (!householdId && update.stripeCustomerId) {
      const byCust = await db
        .prepare(
          "SELECT household_id FROM household_subscription WHERE stripe_customer_id = ?",
        )
        .bind(update.stripeCustomerId)
        .first<{ household_id: string }>();
      householdId = byCust?.household_id ?? null;
    }

    if (!householdId) return false;

    const exists = await db
      .prepare("SELECT id FROM household WHERE id = ?")
      .bind(householdId)
      .first<{ id: string }>();
    if (!exists) return false;

    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO household_subscription (
           household_id,
           stripe_customer_id,
           stripe_subscription_id,
           stripe_price_id,
           plan,
           status,
           current_period_end,
           cancel_at_period_end,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(household_id) DO UPDATE SET
           stripe_customer_id = COALESCE(excluded.stripe_customer_id, household_subscription.stripe_customer_id),
           stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, household_subscription.stripe_subscription_id),
           stripe_price_id = COALESCE(excluded.stripe_price_id, household_subscription.stripe_price_id),
           plan = excluded.plan,
           status = excluded.status,
           current_period_end = COALESCE(excluded.current_period_end, household_subscription.current_period_end),
           cancel_at_period_end = excluded.cancel_at_period_end,
           updated_at = excluded.updated_at`,
      )
      .bind(
        householdId,
        update.stripeCustomerId ?? null,
        update.stripeSubscriptionId ?? null,
        update.stripePriceId ?? null,
        update.plan,
        update.status,
        update.currentPeriodEnd ?? null,
        update.cancelAtPeriodEnd ? 1 : 0,
        now,
      )
      .run();
    return true;
  }

  /** Grants or clears a manual plan override (e.g., complimentary family access). */
  static async setPlanOverride(
    db: D1Database,
    householdId: string,
    override: PlanTier | null,
  ): Promise<void> {
    const now = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO household_subscription (household_id, plan_override, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(household_id) DO UPDATE SET
           plan_override = excluded.plan_override,
           updated_at = excluded.updated_at`,
      )
      .bind(householdId, override, now)
      .run();
  }
}
