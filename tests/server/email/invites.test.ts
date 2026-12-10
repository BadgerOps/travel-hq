import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import type { Identity } from "../../../src/server/auth.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import {
  renderInviteEmail,
  resolveFromEmail,
  sendInviteEmail,
} from "../../../src/server/email/invites.js";

const ring = new Keyring("test", { test: crypto.getRandomValues(new Uint8Array(32)) });

describe("invite email rendering and delivery", () => {
  it("renders escaped HTML and plain text for a join_household invite", () => {
    const email = renderInviteEmail({
      kind: "join_household",
      to: "guest@example.com",
      householdName: "The <Rivera> & Co",
      role: "admin",
      inviterName: 'Sid "Badger"',
      inviterEmail: "sid@example.com",
      inviteUrl: "https://app.thetravelhq.app/invite#tok123",
      expiresAt: "2026-12-20T00:00:00.000Z",
    });
    expect(email.subject).toBe("You're invited to join The <Rivera> & Co on Travel HQ");
    expect(email.html).toContain("The &lt;Rivera&gt; &amp; Co");
    expect(email.html).toContain("Sid &quot;Badger&quot; (sid@example.com)");
    expect(email.html).toContain('href="https://app.thetravelhq.app/invite#tok123"');
    expect(email.html).toContain("Accept invitation");
    expect(email.html).toContain("December 20, 2026");
    expect(email.html).not.toContain("<Rivera>");
    expect(email.text).toContain("Accept invitation: https://app.thetravelhq.app/invite#tok123");
    expect(email.text).toContain("Admin");
  });

  it("renders direct_member, create_household, and trip_member templates", () => {
    const direct = renderInviteEmail({
      kind: "direct_member",
      to: "alex@example.com",
      householdName: "The Rivera",
      role: "viewer",
      inviterName: null,
      inviterEmail: "sid@example.com",
      appUrl: "https://app.thetravelhq.app",
    });
    expect(direct.subject).toBe("You've been added to The Rivera on Travel HQ");
    expect(direct.html).toContain("Open Travel HQ");

    const found = renderInviteEmail({
      kind: "create_household",
      to: "friend@example.com",
      householdName: "The Smiths",
      inviterName: "Sid",
      inviterEmail: "sid@example.com",
      inviteUrl: "https://app.thetravelhq.app/invite#newfam",
      expiresAt: "2026-12-20T00:00:00.000Z",
    });
    expect(found.subject).toBe("You're invited to set up The Smiths on Travel HQ");
    expect(found.html).toContain("Set up The Smiths on Travel HQ");

    const trip = renderInviteEmail({
      kind: "trip_member",
      to: "cousin@example.com",
      tripTitle: "Japan Spring",
      tripDestination: "Tokyo & Kyoto",
      tripDates: "2027-04-01 to 2027-04-12",
      role: "editor",
      inviterName: "Sid",
      inviterEmail: "sid@example.com",
      tripUrl: "https://app.thetravelhq.app/trips/t-1",
    });
    expect(trip.subject).toBe('You\'re invited to "Japan Spring" on Travel HQ');
    expect(trip.html).toContain("Tokyo &amp; Kyoto");
    expect(trip.html).toContain("2027-04-01 to 2027-04-12");
    expect(trip.html).toContain("View trip");
  });

  it("resolves EMAIL_FROM with fallback to invites@INGEST_DOMAIN", () => {
    expect(
      resolveFromEmail({ EMAIL_FROM: "custom@thetravelhq.app", INGEST_DOMAIN: "thetravelhq.app" }),
    ).toBe("custom@thetravelhq.app");
    expect(resolveFromEmail({ INGEST_DOMAIN: "thetravelhq.app" })).toBe("invites@thetravelhq.app");
    expect(resolveFromEmail({})).toBeNull();
  });

  it("skips cleanly when EMAIL binding is absent and maps Cloudflare errors without throwing", async () => {
    const payload = {
      kind: "direct_member" as const,
      to: "alex@example.com",
      householdName: "Home",
      role: "viewer" as const,
      inviterName: "Sid",
      inviterEmail: "sid@example.com",
      appUrl: "https://app.thetravelhq.app",
    };

    expect(await sendInviteEmail({ INGEST_DOMAIN: "thetravelhq.app" }, payload)).toMatchObject({
      status: "skipped",
    });

    const send = vi.fn(async () => ({ messageId: "msg-123" }));
    expect(
      await sendInviteEmail({ EMAIL: { send }, EMAIL_FROM: "invites@thetravelhq.app" }, payload),
    ).toEqual({ status: "sent", messageId: "msg-123" });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: "Travel HQ", email: "invites@thetravelhq.app" },
        to: "alex@example.com",
        replyTo: { name: "Sid", email: "sid@example.com" },
      }),
    );

    const restricted = Object.assign(new Error("recipient restricted"), {
      code: "E_RECIPIENT_PLAN_RESTRICTED",
    });
    const failed = await sendInviteEmail(
      {
        EMAIL: {
          send: vi.fn(async () => {
            throw restricted;
          }),
        },
        EMAIL_FROM: "invites@thetravelhq.app",
      },
      payload,
    );
    expect(failed.status).toBe("failed");
    if (failed.status === "failed") {
      expect(failed.reason).toMatch(/verified destination addresses/i);
    }
  });
});

describe("invite routes send transactional emails when EMAIL binding is present", () => {
  async function seedHousehold() {
    const at = "2026-12-06T00:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO household (id, name, created_at) VALUES (?, ?, ?)",
      ).bind("hh-mail", "The Rivera", at),
      env.DB.prepare(
        "INSERT OR IGNORE INTO user (id, email, display_name, created_at) VALUES (?, ?, ?, ?)",
      ).bind("u-owner", "owner@example.com", "Sid Rivera", at),
      env.DB.prepare(
        "INSERT OR IGNORE INTO household_member (household_id, user_id, role) VALUES (?, ?, ?)",
      ).bind("hh-mail", "u-owner", "owner"),
    ]);
  }

  it("emails on household invite link, direct add, admin household invite, and trip invite", async () => {
    await seedHousehold();
    const identity: Identity = {
      userId: "u-owner",
      email: "owner@example.com",
      householdId: "hh-mail",
      role: "owner",
    };
    const send = vi.fn(async () => ({ messageId: "cf-msg-1" }));
    const app = createApp({
      verify: async () => identity,
      authenticate: async () => ({
        userId: "u-owner",
        email: "owner@example.com",
        displayName: "Sid Rivera",
        activeHouseholdId: "hh-mail",
        via: "session",
      }),
      ring,
    });
    const bindings = {
      DB: env.DB,
      EMAIL: { send },
      EMAIL_FROM: "invites@thetravelhq.app",
      APP_ORIGIN: "https://app.thetravelhq.app",
      INSTANCE_ADMIN_EMAILS: "owner@example.com",
    } as unknown as AppBindings;

    const jsonPost = (body: unknown): RequestInit => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    // 1. Household invite link
    const invRes = await app.request(
      "/api/household/invites",
      jsonPost({ email: "partner@example.com", role: "admin" }),
      bindings,
    );
    expect(invRes.status).toBe(201);
    const invBody = (await invRes.json()) as { url: string; emailDelivery: { status: string } };
    expect(invBody.emailDelivery).toEqual({ status: "sent", messageId: "cf-msg-1" });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "partner@example.com",
        subject: "You're invited to join The Rivera on Travel HQ",
        html: expect.stringContaining(invBody.url),
      }),
    );

    // 2. Direct household member add
    const memRes = await app.request(
      "/api/household/members",
      jsonPost({ email: "teen@example.com", role: "viewer", displayName: "Alex" }),
      bindings,
    );
    expect(memRes.status).toBe(201);
    const memBody = (await memRes.json()) as { emailDelivery: { status: string } };
    expect(memBody.emailDelivery).toEqual({ status: "sent", messageId: "cf-msg-1" });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "teen@example.com",
        subject: "You've been added to The Rivera on Travel HQ",
      }),
    );

    // 3. Instance admin create_household invite
    const adminRes = await app.request(
      "/api/admin/invites",
      jsonPost({ email: "friend@example.com", householdName: "The Smiths" }),
      bindings,
    );
    expect(adminRes.status).toBe(201);
    const adminBody = (await adminRes.json()) as { url: string; emailDelivery: { status: string } };
    expect(adminBody.emailDelivery).toEqual({ status: "sent", messageId: "cf-msg-1" });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "friend@example.com",
        subject: "You're invited to set up The Smiths on Travel HQ",
        html: expect.stringContaining(adminBody.url),
      }),
    );

    // 4. Trip member invite
    const createdTripRes = await app.request(
      "/api/trips",
      jsonPost({
        title: "Summer Trip 2030",
        destination: "Example City, ID",
        startsOn: "2030-06-01",
        endsOn: "2030-06-08",
      }),
      bindings,
    );
    expect(createdTripRes.status).toBe(201);
    const createdTrip = (await createdTripRes.json()) as { id: string };

    const tripRes = await app.request(
      `/api/trips/${createdTrip.id}/members`,
      jsonPost({ email: "cousin@example.com", role: "viewer" }),
      bindings,
    );
    expect(tripRes.status).toBe(201);
    const tripBody = (await tripRes.json()) as { emailDelivery: { status: string } };
    expect(tripBody.emailDelivery).toEqual({ status: "sent", messageId: "cf-msg-1" });
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        to: "cousin@example.com",
        subject: 'You\'re invited to "Summer Trip 2030" on Travel HQ',
        html: expect.stringContaining(`https://app.thetravelhq.app/trips/${createdTrip.id}`),
      }),
    );
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("still creates the invite (201) when the email provider throws, and keeps the recipient out of logs", async () => {
    await seedHousehold();
    const identity: Identity = {
      userId: "u-owner",
      email: "owner@example.com",
      householdId: "hh-mail",
      role: "owner",
    };
    const send = vi.fn(async () => {
      throw new Error("provider exploded");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const app = createApp({ verify: async () => identity, ring });
      const bindings = {
        DB: env.DB,
        EMAIL: { send },
        EMAIL_FROM: "hello@thetravelhq.app",
        APP_ORIGIN: "https://app.thetravelhq.app",
      } as unknown as AppBindings;

      const res = await app.request(
        "/api/household/invites",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "unlucky@example.com", role: "viewer" }),
        },
        bindings,
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        url: string;
        emailDelivery: { status: string; reason: string };
      };
      expect(body.url).toMatch(/^https:\/\/app\.thetravelhq\.app\//);
      expect(body.emailDelivery).toEqual({ status: "failed", reason: "provider exploded" });

      // The invite row exists and is redeemable even though mail failed.
      const row = await env.DB.prepare(
        "SELECT kind, accepted_at FROM invite WHERE email = ? AND household_id = ?",
      )
        .bind("unlucky@example.com", "hh-mail")
        .first<{ kind: string; accepted_at: string | null }>();
      expect(row).toEqual({ kind: "join_household", accepted_at: null });

      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("unlucky@example.com");
    } finally {
      warn.mockRestore();
    }
  });
});
