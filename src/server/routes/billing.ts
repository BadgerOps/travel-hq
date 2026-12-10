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

const DEFAULT_CHECKOUT_RETURN_TO = "/settings#billing";
const MAX_RETURN_TO_LENGTH = 512;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseCheckoutReturnTo(raw: unknown, origin: string): string {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_CHECKOUT_RETURN_TO;
  }
  if (typeof raw !== "string") {
    throw new ValidationError("returnTo must be a relative path starting with /");
  }
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_CHECKOUT_RETURN_TO;
  if (
    trimmed.length > MAX_RETURN_TO_LENGTH ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    hasControlCharacter(trimmed)
  ) {
    throw new ValidationError("returnTo must be a same-origin relative path starting with /");
  }

  let parsed: URL;
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(origin).origin;
    parsed = new URL(trimmed, expectedOrigin);
  } catch {
    throw new ValidationError("returnTo must be a valid relative path");
  }
  if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith("/")) {
    throw new ValidationError("returnTo must stay on the same origin");
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function buildCheckoutReturnUrl(
  origin: string,
  returnTo: string,
  result: "success" | "canceled",
): string {
  const target = new URL(returnTo, origin);
  target.searchParams.delete("upgrade");
  target.searchParams.set("billing", result);
  return target.toString();
}

/** Owner-only: starts a Stripe Checkout session for Family Pro (annual). */
billing.post("/checkout", async (c) => {
  const repo = new BillingRepo(c.get("db"), c.get("identity"));
  const ctx = await repo.ownerBillingContext();

  let returnToInput: unknown;
  const rawBody = await c.req.text();
  if (rawBody.trim() !== "") {
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      throw new ValidationError("Invalid JSON request body");
    }
    if (parsedBody !== null && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
      returnToInput = (parsedBody as { returnTo?: unknown }).returnTo;
    } else {
      throw new ValidationError("Checkout request body must be a JSON object");
    }
  }

  const origin = appOrigin(c.env, c.req.raw);
  const returnTo = parseCheckoutReturnTo(returnToInput, origin);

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

  const session = await stripe.createCheckoutSession({
    customerId,
    priceId,
    householdId: ctx.householdId,
    successUrl: buildCheckoutReturnUrl(origin, returnTo, "success"),
    cancelUrl: buildCheckoutReturnUrl(origin, returnTo, "canceled"),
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
