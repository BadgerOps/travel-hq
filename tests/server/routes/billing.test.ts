import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { Identity } from "../../../src/server/auth.js";
import { BillingRepo } from "../../../src/server/repos/billing.js";
import { signStripePayload, type StripeClient } from "../../../src/server/billing/stripe.js";
import type { BillingSummary } from "../../../src/shared/billing.js";

const ring = new Keyring("server-v1", {
  "server-v1": crypto.getRandomValues(new Uint8Array(32)),
});
const WEBHOOK_SECRET = "whsec_test_secret_12345";
const now = "2026-12-07T00:00:00.000Z";

const ownerA: Identity = {
  userId: "u-owner-a",
  email: "owner-a@example.com",
  householdId: "hh-a",
  role: "owner",
};
const adminA: Identity = {
  ...ownerA,
  userId: "u-admin-a",
  email: "admin-a@example.com",
  role: "admin",
};
const ownerB: Identity = {
  userId: "u-owner-b",
  email: "owner-b@example.com",
  householdId: "hh-b",
  role: "owner",
};

function billingEnv(overrides: Partial<AppBindings> = {}): AppBindings {
  return {
    DB: env.DB,
    ENCRYPTION_KEY: "server-v1 Y2ktdGVzdC1rZXktMzItYnl0ZXMtMDAwMDAwMDAwMDA=",
    BILLING_ENFORCED: "true",
    STRIPE_SECRET_KEY: "sk_test_dummy",
    STRIPE_PRICE_ID_PRO_ANNUAL: "price_pro_annual_39",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    APP_ORIGIN: "https://app.thetravelhq.app",
    ...overrides,
  } as unknown as AppBindings;
}

function makeFakeStripe(): StripeClient & {
  createCustomer: ReturnType<typeof vi.fn>;
  createCheckoutSession: ReturnType<typeof vi.fn>;
  createPortalSession: ReturnType<typeof vi.fn>;
} {
  return {
    createCustomer: vi.fn(async () => ({ id: "cus_test_123" })),
    createCheckoutSession: vi.fn(async () => ({
      id: "cs_test_123",
      url: "https://checkout.stripe.com/c/pay/cs_test_123",
    })),
    createPortalSession: vi.fn(async () => ({
      url: "https://billing.stripe.com/p/session/bps_test_123",
    })),
  };
}

function jsonReq(_path: string, method: "POST" | "PUT", body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function signedWebhookRequest(
  app: ReturnType<typeof createApp>,
  payload: unknown,
  e: AppBindings,
  timestamp = Math.floor(Date.now() / 1000),
  secret = WEBHOOK_SECRET,
) {
  const raw = JSON.stringify(payload);
  const sig = await signStripePayload(raw, timestamp, secret);
  return app.request(
    "/api/webhooks/stripe",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Stripe-Signature": `t=${timestamp},v1=${sig}`,
      },
      body: raw,
    },
    e,
  );
}

beforeEach(async () => {
  for (const table of [
    "stripe_webhook_event",
    "household_subscription",
    "trip_collaborator_invite",
    "trip_collaborator_household",
    "decision_group",
    "push_subscription",
    "trip",
    "person",
    "household_member",
    "user",
    "household",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }

  for (const [hh, name, uid, email] of [
    ["hh-a", "Alpha Family", ownerA.userId, ownerA.email],
    ["hh-b", "Beta Family", ownerB.userId, ownerB.email],
  ] as const) {
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind(hh, name, now)
      .run();
    await env.DB.prepare("INSERT INTO user (id, email, created_at) VALUES (?, ?, ?)")
      .bind(uid, email, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_member (household_id, user_id, role) VALUES (?, ?, 'owner')",
    )
      .bind(hh, uid)
      .run();
    await env.DB.prepare(
      "INSERT INTO person (id, household_id, user_id, display_name, email, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(`p-${uid}`, hh, uid, name, email, now)
      .run();
  }
  await env.DB.prepare("INSERT INTO user (id, email, created_at) VALUES (?, ?, ?)")
    .bind(adminA.userId, adminA.email, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO household_member (household_id, user_id, role) VALUES ('hh-a', ?, 'admin')",
  )
    .bind(adminA.userId)
    .run();
});

describe("billing and freemium tier gating", () => {
  it("stays unlocked when BILLING_ENFORCED is unset (self-hosted default)", async () => {
    const app = createApp({ verify: async () => ownerA, ring });
    const e = billingEnv({ BILLING_ENFORCED: undefined });

    const res = await app.request("/api/billing", undefined, e);
    expect(res.status).toBe(200);
    const summary = (await res.json()) as BillingSummary;
    expect(summary.billingEnforced).toBe(false);
    expect(summary.plan).toBe("pro");
    expect(summary.activeTripLimit).toBeNull();
    expect(summary.entitlements.unlimited_trips).toBe(true);

    // Creating 2 active trips succeeds without a subscription.
    expect(
      (await app.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Trip 1" }), e))
        .status,
    ).toBe(201);
    expect(
      (await app.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Trip 2" }), e))
        .status,
    ).toBe(201);
  });

  it("enforces the 1-active-trip limit and Pro-only gates for Free Starter households", async () => {
    const app = createApp({ verify: async () => ownerA, ring });
    const e = billingEnv();

    const summaryRes = await app.request("/api/billing", undefined, e);
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as BillingSummary;
    expect(summary.billingEnforced).toBe(true);
    expect(summary.plan).toBe("free");
    expect(summary.activeTripLimit).toBe(1);
    expect(summary.entitlements.email_import).toBe(false);

    // 1st active trip succeeds.
    const t1Res = await app.request(
      "/api/trips",
      jsonReq("/api/trips", "POST", { title: "Summer Roadtrip" }),
      e,
    );
    expect(t1Res.status).toBe(201);
    const t1 = (await t1Res.json()) as { id: string };

    // 2nd active trip is blocked with 402 upgrade_required.
    const t2Res = await app.request(
      "/api/trips",
      jsonReq("/api/trips", "POST", { title: "Winter Ski" }),
      e,
    );
    expect(t2Res.status).toBe(402);
    expect(await t2Res.json()).toMatchObject({
      code: "upgrade_required",
      feature: "unlimited_trips",
    });

    // Pro-only features return 402 on Free Starter.
    const calRes = await app.request(
      "/api/calendar-feeds",
      jsonReq("/api/calendar-feeds", "POST", { label: "Phone" }),
      e,
    );
    expect(calRes.status).toBe(402);
    expect(await calRes.json()).toMatchObject({
      code: "upgrade_required",
      feature: "calendar_feeds",
    });

    const pushRes = await app.request(
      "/api/notifications/subscriptions",
      jsonReq("/api/notifications/subscriptions", "POST", {
        endpoint: "https://push.example.com/sub/1",
        keys: { p256dh: "abc", auth: "def" },
      }),
      e,
    );
    expect(pushRes.status).toBe(402);
    expect(await pushRes.json()).toMatchObject({
      code: "upgrade_required",
      feature: "push_notifications",
    });

    const collabRes = await app.request(
      `/api/trips/${t1.id}/collaborator-invites`,
      jsonReq(`/api/trips/${t1.id}/collaborator-invites`, "POST", { role: "contributor" }),
      e,
    );
    expect(collabRes.status).toBe(402);
    expect(await collabRes.json()).toMatchObject({
      code: "upgrade_required",
      feature: "trip_collaboration_host",
    });

    const decRes = await app.request(
      `/api/trips/${t1.id}/decisions`,
      jsonReq(`/api/trips/${t1.id}/decisions`, "POST", { title: "Hotels" }),
      e,
    );
    expect(decRes.status).toBe(402);
    expect(await decRes.json()).toMatchObject({
      code: "upgrade_required",
      feature: "decision_board",
    });

    // Completing trip 1 frees the 1-active-trip slot.
    const doneRes = await app.request(
      `/api/trips/${t1.id}`,
      jsonReq(`/api/trips/${t1.id}`, "PUT", { status: "complete" }),
      e,
    );
    expect(doneRes.status).toBe(200);
    const t3Res = await app.request(
      "/api/trips",
      jsonReq("/api/trips", "POST", { title: "Fall Trip" }),
      e,
    );
    expect(t3Res.status).toBe(201);
  });

  it("lets a Free household accept and collaborate on a Pro household's shared trip for free", async () => {
    const e = billingEnv();
    await BillingRepo.setPlanOverride(env.DB, "hh-a", "pro");

    const appA = createApp({ verify: async () => ownerA, ring });
    const appB = createApp({ verify: async () => ownerB, ring });

    const trip = (await (
      await appA.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Shared Cabin" }), e)
    ).json()) as { id: string };

    // Pro host creates a collaborator invite.
    const inviteRes = await appA.request(
      `/api/trips/${trip.id}/collaborator-invites`,
      jsonReq(`/api/trips/${trip.id}/collaborator-invites`, "POST", { role: "contributor" }),
      e,
    );
    expect(inviteRes.status).toBe(201);
    const { url } = (await inviteRes.json()) as { url: string };
    const token = decodeURIComponent(url.split("#")[1]!);

    // Free household B redeems it for free — even if B already has its own 1 active trip.
    expect(
      (await appB.request("/api/trips", jsonReq("/api/trips", "POST", { title: "B Own Trip" }), e))
        .status,
    ).toBe(201);
    const redeemRes = await appB.request(
      "/api/trip-invites/redeem",
      jsonReq("/api/trip-invites/redeem", "POST", { token }),
      e,
    );
    expect(redeemRes.status).toBe(200);
  });

  it("restricts checkout and portal creation to household owners and persists Stripe customer", async () => {
    const stripe = makeFakeStripe();
    const e = billingEnv();

    const adminApp = createApp({ verify: async () => adminA, ring, stripe });
    expect(
      (
        await adminApp.request(
          "/api/billing/checkout",
          jsonReq("/api/billing/checkout", "POST", {}),
          e,
        )
      ).status,
    ).toBe(403);
    expect(
      (await adminApp.request("/api/billing/portal", jsonReq("/api/billing/portal", "POST", {}), e))
        .status,
    ).toBe(403);

    const ownerApp = createApp({ verify: async () => ownerA, ring, stripe });
    // First checkout creates a Stripe customer.
    const c1 = await ownerApp.request(
      "/api/billing/checkout",
      jsonReq("/api/billing/checkout", "POST", {}),
      e,
    );
    expect(c1.status).toBe(200);
    expect(await c1.json()).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_test_123" });
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);

    // Second checkout reuses the persisted customer.
    const c2 = await ownerApp.request(
      "/api/billing/checkout",
      jsonReq("/api/billing/checkout", "POST", {}),
      e,
    );
    expect(c2.status).toBe(200);
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);

    // Portal now succeeds for the saved customer.
    const portal = await ownerApp.request(
      "/api/billing/portal",
      jsonReq("/api/billing/portal", "POST", {}),
      e,
    );
    expect(portal.status).toBe(200);
    expect(await portal.json()).toEqual({
      url: "https://billing.stripe.com/p/session/bps_test_123",
    });
  });

  it("supports validated same-origin returnTo paths on checkout and rejects open redirects", async () => {
    const stripe = makeFakeStripe();
    const e = billingEnv();
    const ownerApp = createApp({ verify: async () => ownerA, ring, stripe });

    // Valid relative path with query and hash preserves them and strips ?upgrade=1.
    const okRes = await ownerApp.request(
      "/api/billing/checkout",
      jsonReq("/api/billing/checkout", "POST", { returnTo: "/trips?view=all&upgrade=1#active" }),
      e,
    );
    expect(okRes.status).toBe(200);
    expect(stripe.createCheckoutSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        successUrl: "https://app.thetravelhq.app/trips?view=all&billing=success#active",
        cancelUrl: "https://app.thetravelhq.app/trips?view=all&billing=canceled#active",
      }),
    );

    // Reject external, protocol-relative, backslash, and non-slash URLs.
    for (const badReturnTo of [
      "https://evil.example/phish",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "javascript:alert(1)",
      "/trips\r\nSet-Cookie: a=1",
    ]) {
      const badRes = await ownerApp.request(
        "/api/billing/checkout",
        jsonReq("/api/billing/checkout", "POST", { returnTo: badReturnTo }),
        e,
      );
      expect(badRes.status).toBe(400);
    }
  });

  it("verifies Stripe webhook signatures, activates Pro idempotently, and downgrades on deletion", async () => {
    const app = createApp({ verify: async () => ownerA, ring });
    const e = billingEnv();

    // Bad signature is refused.
    const bad = await app.request(
      "/api/webhooks/stripe",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Stripe-Signature": "t=123,v1=deadbeef" },
        body: JSON.stringify({ id: "evt_bad", type: "checkout.session.completed" }),
      },
      e,
    );
    expect(bad.status).toBe(400);

    // Expired timestamp is refused.
    const expired = await signedWebhookRequest(
      app,
      { id: "evt_old", type: "checkout.session.completed", data: { object: {} } },
      e,
      Math.floor(Date.now() / 1000) - 600,
    );
    expect(expired.status).toBe(400);

    // Valid checkout.session.completed activates Pro.
    const checkoutEvent = {
      id: "evt_checkout_1",
      type: "checkout.session.completed",
      data: {
        object: {
          mode: "subscription",
          payment_status: "paid",
          client_reference_id: "hh-a",
          customer: "cus_live_1",
          subscription: "sub_live_1",
        },
      },
    };
    const ok1 = await signedWebhookRequest(app, checkoutEvent, e);
    expect(ok1.status).toBe(200);
    expect(await ok1.json()).toEqual({ received: true });

    // Replay of the exact same event id is acknowledged as a duplicate without re-applying.
    const dup = await signedWebhookRequest(app, checkoutEvent, e);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ received: true, duplicate: true });

    // Household A is now Family Pro and can create 2 active trips + a calendar feed.
    const proSummary = (await (
      await app.request("/api/billing", undefined, e)
    ).json()) as BillingSummary;
    expect(proSummary.plan).toBe("pro");
    expect(proSummary.status).toBe("active");
    expect(proSummary.activeTripLimit).toBeNull();

    expect(
      (await app.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Trip 1" }), e))
        .status,
    ).toBe(201);
    expect(
      (await app.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Trip 2" }), e))
        .status,
    ).toBe(201);
    expect(
      (
        await app.request(
          "/api/calendar-feeds",
          jsonReq("/api/calendar-feeds", "POST", { label: "Family" }),
          e,
        )
      ).status,
    ).toBe(201);

    // Subscription update sets renewal date and cancel_at_period_end.
    const periodEnd = Math.floor(Date.parse("2027-12-07T00:00:00.000Z") / 1000);
    const upd = await signedWebhookRequest(
      app,
      {
        id: "evt_sub_upd_1",
        type: "customer.subscription.updated",
        data: {
          object: {
            id: "sub_live_1",
            customer: "cus_live_1",
            status: "active",
            cancel_at_period_end: true,
            current_period_end: periodEnd,
            items: { data: [{ price: { id: "price_pro_annual_39" } }] },
          },
        },
      },
      e,
    );
    expect(upd.status).toBe(200);
    const afterUpd = (await (
      await app.request("/api/billing", undefined, e)
    ).json()) as BillingSummary;
    expect(afterUpd.cancelAtPeriodEnd).toBe(true);
    expect(afterUpd.currentPeriodEnd).toBe("2027-12-07T00:00:00.000Z");

    // Subscription deletion downgrades cleanly back to free.
    const del = await signedWebhookRequest(
      app,
      {
        id: "evt_sub_del_1",
        type: "customer.subscription.deleted",
        data: {
          object: {
            id: "sub_live_1",
            customer: "cus_live_1",
            status: "canceled",
          },
        },
      },
      e,
    );
    expect(del.status).toBe(200);
    const afterDel = (await (
      await app.request("/api/billing", undefined, e)
    ).json()) as BillingSummary;
    expect(afterDel.plan).toBe("free");
    expect(afterDel.status).toBe("canceled");
    expect(
      (await app.request("/api/trips", jsonReq("/api/trips", "POST", { title: "Trip 3" }), e))
        .status,
    ).toBe(402);
  });
});
