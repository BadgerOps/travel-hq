import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../index.js";
import { BillingRepo, isCheckoutConfigured } from "../repos/billing.js";
import { appOrigin } from "../oidc/config.js";
import {
  createStripeClient,
  translateStripeWebhookEvent,
  verifyStripeSignature,
  type StripeClient,
} from "../billing/stripe.js";
import { ValidationError } from "../repos/base.js";

function resolveStripe(c: Context<AppEnv>): StripeClient | null {
  const injected = c.get("stripe");
  if (injected) return injected;
  const secret = c.env.STRIPE_SECRET_KEY?.trim();
  if (!secret) return null;
  return createStripeClient(secret);
}

/**
 * Household billing routes, mounted at `/api/billing` behind auth, CSRF, and
 * JSON-only mutation checks.
 */
export const billing = new Hono<AppEnv>();

/** Readable by any member of the household so the UI reflects plan limits. */
billing.get("/", async (c) => {
  const repo = new BillingRepo(c.get("db"), c.get("identity"));
  return c.json(await repo.summary(c.env));
});

/** Owner-only: starts a Stripe Checkout session for Family Pro (annual). */
billing.post("/checkout", async (c) => {
  const repo = new BillingRepo(c.get("db"), c.get("identity"));
  const ctx = await repo.ownerBillingContext();

  const stripe = resolveStripe(c);
  const priceId = c.env.STRIPE_PRICE_ID_PRO_ANNUAL?.trim();
  if (!stripe || !priceId || !isCheckoutConfigured(c.env)) {
    return c.json({ error: "Online billing is not configured on this server" }, 503);
  }

  let customerId = ctx.stripeCustomerId;
  if (!customerId) {
    const created = await stripe.createCustomer({
      email: c.get("identity").email,
      name: ctx.householdName,
      householdId: ctx.householdId,
    });
    customerId = created.id;
    await repo.saveStripeCustomerId(customerId);
  }

  const origin = appOrigin(c.env, c.req.raw);
  const session = await stripe.createCheckoutSession({
    customerId,
    priceId,
    householdId: ctx.householdId,
    successUrl: `${origin}/settings?billing=success#billing`,
    cancelUrl: `${origin}/settings?billing=canceled#billing`,
  });

  return c.json({ url: session.url });
});

/** Owner-only: opens the Stripe Customer Portal for invoices & cancellation. */
billing.post("/portal", async (c) => {
  const repo = new BillingRepo(c.get("db"), c.get("identity"));
  const ctx = await repo.ownerBillingContext();

  const stripe = resolveStripe(c);
  if (!stripe) {
    return c.json({ error: "Online billing is not configured on this server" }, 503);
  }
  if (!ctx.stripeCustomerId) {
    throw new ValidationError("No Stripe billing account exists for this household yet");
  }

  const origin = appOrigin(c.env, c.req.raw);
  const session = await stripe.createPortalSession({
    customerId: ctx.stripeCustomerId,
    returnUrl: `${origin}/settings#billing`,
  });

  return c.json({ url: session.url });
});

/**
 * Stripe webhook endpoint: `POST /api/webhooks/stripe`.
 *
 * Registered BEFORE `/api/*` user auth middleware in `src/server/index.ts`.
 * Authenticated strictly via Stripe-Signature HMAC-SHA256 against
 * `STRIPE_WEBHOOK_SECRET`, and deduplicated via `stripe_webhook_event`.
 */
export async function handleStripeWebhook(c: Context<AppEnv>): Promise<Response> {
  const secret = c.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return c.json({ error: "Stripe webhook is not configured" }, 503);
  }

  const rawBody = await c.req.text();
  const signature = c.req.header("Stripe-Signature") ?? null;
  const valid = await verifyStripeSignature(rawBody, signature, secret);
  if (!valid) {
    return c.json({ error: "Invalid Stripe signature" }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Invalid JSON payload" }, 400);
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof (parsed as { id?: unknown }).id !== "string" ||
    typeof (parsed as { type?: unknown }).type !== "string"
  ) {
    return c.json({ error: "Malformed Stripe event" }, 400);
  }

  const event = parsed as { id: string; type: string; data?: { object?: Record<string, unknown> } };
  const firstDelivery = await BillingRepo.claimWebhookEvent(c.env.DB, event.id, event.type);
  if (!firstDelivery) {
    return c.json({ received: true, duplicate: true });
  }

  const sync = translateStripeWebhookEvent(event);
  if (sync) {
    const matched = await BillingRepo.syncFromStripe(c.env.DB, sync);
    c.get("logger").info("stripe_webhook_processed", {
      eventId: event.id,
      eventType: event.type,
      matched,
      status: sync.status,
      plan: sync.plan,
    });
  }

  return c.json({ received: true });
}
