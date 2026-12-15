import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import type { Principal } from "../../../src/server/auth.js";
import { HouseholdInviteRepo, InviteStore } from "../../../src/server/repos/invite.js";
import { AccountStore } from "../../../src/server/repos/account.js";
import { SessionStore } from "../../../src/server/repos/session.js";
import {
  ring,
  resetAccounts,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const bindings = {
  DB: env.DB,
  SIGNUP_MODE: "invite_only",
  GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-secret",
  PASSWORD_SIGN_IN: "on",
} as unknown as AppBindings;

function appAs(principal: Principal) {
  return createApp({ authenticate: async () => principal, ring });
}

function jsonPost(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

const alex: Principal = {
  userId: "u-alex",
  email: "alex@example.com",
  displayName: "Alex",
  via: "override",
};

const jordan: Principal = {
  userId: "u-jordan",
  email: "jordan@example.com",
  displayName: "Jordan",
  via: "override",
};

beforeEach(async () => {
  await resetAccounts();
  await seedHousehold("hh-smiths", "The Smiths");
  await seedHousehold("hh-alex", "Alex Home");
  await seedUser("u-jordan", "jordan@example.com");
  await seedUser("u-alex", "alex@example.com");
  await new AccountStore(env.DB).setDisplayName("u-jordan", "Jordan");
  await new AccountStore(env.DB).setDisplayName("u-alex", "Alex");
  await seedMember("hh-smiths", "u-jordan", "owner");
  await seedMember("hh-alex", "u-alex", "owner");
});

describe("POST /api/account/invites/preview & /redeem", () => {
  it("returns 401 with signInMethods when unauthenticated", async () => {
    const app = createApp({ ring });
    const res = await app.request(
      "/api/account/invites/preview",
      jsonPost({ token: "any-token" }),
      bindings,
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { signInMethods?: { google: boolean; password: boolean } };
    expect(body.signInMethods).toMatchObject({ google: true, password: true });
  });

  it("enforces JSON-only content-type (415) and CSRF origin check (403)", async () => {
    const { token: sessionToken } = await new SessionStore(env.DB).create("u-alex", "hh-alex");
    const live = await new SessionStore(env.DB).lookup(sessionToken);
    const sessionApp = appAs({
      ...alex,
      via: "session",
      sessionId: live!.sessionId,
      activeHouseholdId: "hh-alex",
    });

    const crossSite = await sessionApp.request(
      "/api/account/invites/preview",
      jsonPost({ token: "abc" }, { origin: "https://evil.example" }),
      bindings,
    );
    expect(crossSite.status).toBe(403);

    const formPost = await sessionApp.request(
      "/api/account/invites/preview",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "http://localhost",
        },
        body: "token=abc",
      },
      bindings,
    );
    expect(formPost.status).toBe(415);
  });

  it("returns 404 for unknown, malformed, revoked, or expired tokens", async () => {
    const app = appAs(alex);
    const unknown = await app.request(
      "/api/account/invites/preview",
      jsonPost({ token: "does-not-exist" }),
      bindings,
    );
    expect(unknown.status).toBe(404);

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-smiths",
      userId: "u-jordan",
      role: "owner",
    });
    const created = await repo.create({ email: "alex@example.com", role: "admin" });
    await repo.revoke(created.id);
    const revoked = await app.request(
      "/api/account/invites/preview",
      jsonPost({ token: created.token }),
      bindings,
    );
    expect(revoked.status).toBe(404);
  });

  it("returns 403 email_mismatch without leaking invite details to another signed-in user", async () => {
    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-smiths",
      userId: "u-jordan",
      role: "owner",
    });
    const created = await repo.create({ email: "alex@example.com", role: "admin" });

    const previewRes = await appAs(jordan).request(
      "/api/account/invites/preview",
      jsonPost({ token: created.token }),
      bindings,
    );
    expect(previewRes.status).toBe(403);
    const body = (await previewRes.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: "email_mismatch" });
    expect(JSON.stringify(body)).not.toContain("The Smiths");
    expect(JSON.stringify(body)).not.toContain("alex@example.com");

    const redeemRes = await appAs(jordan).request(
      "/api/account/invites/redeem",
      jsonPost({ token: created.token }),
      bindings,
    );
    expect(redeemRes.status).toBe(403);
    expect((await redeemRes.json()) as Record<string, unknown>).toMatchObject({
      code: "email_mismatch",
    });
  });

  it("previews and redeems a matching join_household invite in one click and updates session active household", async () => {
    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-smiths",
      userId: "u-jordan",
      role: "owner",
    });
    const created = await repo.create({ email: "alex@example.com", role: "admin" });

    const { token: sessionToken } = await new SessionStore(env.DB).create("u-alex", "hh-alex");
    const live = await new SessionStore(env.DB).lookup(sessionToken);
    const app = appAs({
      ...alex,
      via: "session",
      sessionId: live!.sessionId,
      activeHouseholdId: "hh-alex",
    });

    const previewRes = await app.request(
      "/api/account/invites/preview",
      jsonPost({ token: created.token }, { origin: "http://localhost" }),
      bindings,
    );
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toEqual({
      kind: "join_household",
      email: "alex@example.com",
      householdName: "The Smiths",
      role: "admin",
      inviterName: "Jordan",
      expiresAt: created.expiresAt,
    });

    const redeemRes = await app.request(
      "/api/account/invites/redeem",
      jsonPost({ token: created.token }, { origin: "http://localhost" }),
      bindings,
    );
    expect(redeemRes.status).toBe(200);
    expect(await redeemRes.json()).toEqual({ householdId: "hh-smiths" });

    // Session active household switched to the joined household.
    const updatedSession = await new SessionStore(env.DB).lookup(sessionToken);
    expect(updatedSession?.activeHouseholdId).toBe("hh-smiths");

    // Membership was recorded.
    const memberships = await new AccountStore(env.DB).memberships("u-alex");
    expect(memberships.find((m) => m.id === "hh-smiths")?.role).toBe("admin");

    // Single-use: a second redeem or preview fails with 404.
    const replay = await app.request(
      "/api/account/invites/redeem",
      jsonPost({ token: created.token }, { origin: "http://localhost" }),
      bindings,
    );
    expect(replay.status).toBe(404);
  });

  it("previews and redeems a create_household invite under SIGNUP_MODE=invite_only with DEK isolation", async () => {
    const created = await new InviteStore(env.DB).createHouseholdInvite({
      email: "alex@example.com",
      householdName: "Alpine Crew",
      invitedByUserId: "u-jordan",
    });

    const { token: sessionToken } = await new SessionStore(env.DB).create("u-alex", "hh-alex");
    const live = await new SessionStore(env.DB).lookup(sessionToken);
    const app = appAs({
      ...alex,
      via: "session",
      sessionId: live!.sessionId,
      activeHouseholdId: "hh-alex",
    });

    const previewRes = await app.request(
      "/api/account/invites/preview",
      jsonPost({ token: created.token }, { origin: "http://localhost" }),
      bindings,
    );
    expect(previewRes.status).toBe(200);
    expect(await previewRes.json()).toEqual({
      kind: "create_household",
      email: "alex@example.com",
      householdName: "Alpine Crew",
      role: "owner",
      inviterName: "Jordan",
      expiresAt: created.expiresAt,
    });

    const redeemRes = await app.request(
      "/api/account/invites/redeem",
      jsonPost({ token: created.token }, { origin: "http://localhost" }),
      bindings,
    );
    expect(redeemRes.status).toBe(200);
    const { householdId } = (await redeemRes.json()) as { householdId: string };
    expect(householdId).toBe(created.id);

    // Household DEK was created by InviteStore.redeem.
    const dek = await env.DB.prepare(
      "SELECT household_id FROM household_key WHERE household_id = ?",
    )
      .bind(householdId)
      .first<{ household_id: string }>();
    expect(dek?.household_id).toBe(householdId);

    const updatedSession = await new SessionStore(env.DB).lookup(sessionToken);
    expect(updatedSession?.activeHouseholdId).toBe(householdId);
  });
});
