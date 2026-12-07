/**
 * Minimal, zero-dependency Stripe REST + Webhook client for Cloudflare Workers.
 *
 * Uses `fetch()` with form-encoded POSTs and Web Crypto HMAC-SHA256 for
 * webhook verification so we avoid Node-specific SDK shims in `workerd`.
 */

import type { PlanTier, SubscriptionStatus } from "../../shared/billing.js";
import type { StripeSubscriptionSync } from "../repos/billing.js";

const STRIPE_API_BASE = "https://api.stripe.com/v1";
const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

export interface StripeClient {
  createCustomer(input: {
    email: string;
    name: string;
    householdId: string;
  }): Promise<{ id: string }>;
  createCheckoutSession(input: {
    customerId: string;
    priceId: string;
    householdId: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }>;
  createPortalSession(input: {
    customerId: string;
    returnUrl: string;
  }): Promise<{ url: string }>;
}

export class StripeApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function stripePost<T>(
  secretKey: string,
  path: string,
  params: Record<string, string>,
  fetcher: typeof fetch,
): Promise<T> {
  const body = new URLSearchParams(params);
  const res = await fetcher(`${STRIPE_API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });
  const json = (await res.json().catch(() => null)) as
    | { error?: { message?: string } }
    | null;
  if (!res.ok) {
    throw new StripeApiError(
      json?.error?.message ?? `Stripe API error (${res.status})`,
      res.status,
    );
  }
  return json as T;
}

export function createStripeClient(
  secretKey: string,
  fetcher: typeof fetch = fetch,
): StripeClient {
  return {
    async createCustomer({ email, name, householdId }) {
      const data = await stripePost<{ id: string }>(
        secretKey,
        "/customers",
        {
          email,
          name,
          "metadata[household_id]": householdId,
        },
        fetcher,
      );
      if (!data?.id) throw new StripeApiError("Stripe customer response missing id", 502);
      return { id: data.id };
    },

    async createCheckoutSession({
      customerId,
      priceId,
      householdId,
      successUrl,
      cancelUrl,
    }) {
      const data = await stripePost<{ id: string; url?: string | null }>(
        secretKey,
        "/checkout/sessions",
        {
          mode: "subscription",
          customer: customerId,
          client_reference_id: householdId,
          "line_items[0][price]": priceId,
          "line_items[0][quantity]": "1",
          allow_promotion_codes: "true",
          success_url: successUrl,
          cancel_url: cancelUrl,
          "metadata[household_id]": householdId,
          "subscription_data[metadata][household_id]": householdId,
        },
        fetcher,
      );
      if (!data?.id || !data.url) {
        throw new StripeApiError("Stripe checkout session missing url", 502);
      }
      return { id: data.id, url: data.url };
    },

    async createPortalSession({ customerId, returnUrl }) {
      const data = await stripePost<{ url?: string | null }>(
        secretKey,
        "/billing_portal/sessions",
        {
          customer: customerId,
          return_url: returnUrl,
        },
        fetcher,
      );
      if (!data?.url) {
        throw new StripeApiError("Stripe billing portal session missing url", 502);
      }
      return { url: data.url };
    },
  };
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signStripePayload(
  rawBody: string,
  timestampSeconds: number,
  secret: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${timestampSeconds}.${rawBody}`),
  );
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Verifies a `Stripe-Signature` header (`t=<unix>,v1=<hex>[,v1=<hex>...]`).
 * Rejects missing/malformed headers, expired timestamps (outside tolerance),
 * and mismatched HMAC-SHA256 digests.
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
): Promise<boolean> {
  if (!header || !secret) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t" && /^\d+$/.test(val)) {
      timestamp = Number(val);
    } else if (key === "v1" && /^[0-9a-f]{64}$/i.test(val)) {
      signatures.push(val.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;

  const expected = await signStripePayload(rawBody, timestamp, secret);
  return signatures.some((sig) => constantTimeEqualHex(sig, expected));
}

type StripeWebhookEvent = {
  id: string;
  type: string;
  data?: { object?: Record<string, unknown> };
};

function stringOrNull(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (value && typeof value === "object" && "id" in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
  }
  return null;
}

function unixToIsoOrNull(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

function normalizeStripeStatus(raw: unknown): SubscriptionStatus {
  switch (raw) {
    case "active":
    case "trialing":
    case "past_due":
    case "canceled":
    case "incomplete":
    case "unpaid":
      return raw;
    case "incomplete_expired":
    case "paused":
      return "canceled";
    default:
      return "free";
  }
}

function planForStatus(status: SubscriptionStatus): PlanTier {
  return status === "active" || status === "trialing" || status === "past_due"
    ? "pro"
    : "free";
}

function extractPriceId(obj: Record<string, unknown>): string | null {
  const items = obj.items as { data?: Array<{ price?: { id?: unknown } }> } | undefined;
  return stringOrNull(items?.data?.[0]?.price?.id);
}

function extractHouseholdId(obj: Record<string, unknown>): string | null {
  const meta = obj.metadata as Record<string, unknown> | undefined;
  return stringOrNull(meta?.household_id) ?? stringOrNull(obj.client_reference_id);
}

/**
 * Translates supported Stripe subscription lifecycle events into a normalized
 * `StripeSubscriptionSync` update. Returns `null` for event types we accept
 * and ignore (e.g., `payment_intent.created`).
 */
export function translateStripeWebhookEvent(
  event: StripeWebhookEvent,
): StripeSubscriptionSync | null {
  const obj = event.data?.object;
  if (!obj || typeof obj !== "object") return null;

  switch (event.type) {
    case "checkout.session.completed": {
      if (obj.mode !== "subscription") return null;
      const paymentStatus = stringOrNull(obj.payment_status);
      // Wait for subscription activation if unpaid (e.g. async bank payment);
      // paid or no_payment_required (100% promo / trial) activates Pro right away.
      const status: SubscriptionStatus =
        paymentStatus === "paid" || paymentStatus === "no_payment_required"
          ? "active"
          : "incomplete";
      return {
        householdId: extractHouseholdId(obj),
        stripeCustomerId: stringOrNull(obj.customer),
        stripeSubscriptionId: stringOrNull(obj.subscription),
        plan: planForStatus(status),
        status,
        cancelAtPeriodEnd: false,
      };
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const status = normalizeStripeStatus(obj.status);
      return {
        householdId: extractHouseholdId(obj),
        stripeCustomerId: stringOrNull(obj.customer),
        stripeSubscriptionId: stringOrNull(obj.id),
        stripePriceId: extractPriceId(obj),
        plan: planForStatus(status),
        status,
        currentPeriodEnd: unixToIsoOrNull(obj.current_period_end),
        cancelAtPeriodEnd: Boolean(obj.cancel_at_period_end),
      };
    }

    case "customer.subscription.deleted": {
      return {
        householdId: extractHouseholdId(obj),
        stripeCustomerId: stringOrNull(obj.customer),
        stripeSubscriptionId: stringOrNull(obj.id),
        stripePriceId: extractPriceId(obj),
        plan: "free",
        status: "canceled",
        currentPeriodEnd: unixToIsoOrNull(obj.current_period_end),
        cancelAtPeriodEnd: false,
      };
    }

    case "invoice.payment_failed": {
      const subId = stringOrNull(obj.subscription);
      if (!subId) return null;
      return {
        householdId: extractHouseholdId(obj),
        stripeCustomerId: stringOrNull(obj.customer),
        stripeSubscriptionId: subId,
        plan: "pro",
        status: "past_due",
        cancelAtPeriodEnd: false,
      };
    }

    default:
      return null;
  }
}
