import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  CLIENT_ID,
  ORIGIN,
  countRows,
  cookieFrom,
  createGoogleFake,
  oidcApp,
  oidcEnv,
  resetAccounts,
  seedHousehold,
  seedMember,
  seedUser,
  signIn,
  type Fake,
} from "../helpers/google-oidc.js";
import type { AppBindings } from "../../../src/server/index.js";

let fake: Fake;

beforeEach(async () => {
  await resetAccounts();
  fake = await createGoogleFake();
});

async function snapshot() {
  return {
    user: await countRows("user"),
    session: await countRows("session"),
    household: await countRows("household"),
    household_member: await countRows("household_member"),
    household_key: await countRows("household_key"),
    person: await countRows("person"),
    invite: await countRows("invite"),
  };
}

async function me(
  app: ReturnType<typeof oidcApp>,
  bindings: AppBindings,
  session: string | undefined,
) {
  return app.request(
    "/api/me",
    { headers: session ? { cookie: `__Host-thq_session=${session}` } : {} },
    bindings,
  );
}

/** The invite token from a copy link: it lives only in the #fragment. */
function tokenOf(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice(1));
}

describe("/auth/google/start", () => {
  it("redirects to Google with PKCE (S256), state, nonce and a signed HttpOnly state cookie", async () => {
    const bindings = oidcEnv();
    const res = await oidcApp(fake).request("/auth/google/start", {}, bindings);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(location.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-thq_oidc="))!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect(setCookie).toMatch(/Path=\//);
    // The verifier never leaves in the URL.
    expect(res.headers.get("location")).not.toContain("code_verifier");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is a 404 when GOOGLE_CLIENT_ID is unset (Cloudflare Access deployments)", async () => {
    const bindings = { DB: env.DB } as unknown as AppBindings;
    const app = oidcApp(fake);
    expect((await app.request("/auth/google/start", {}, bindings)).status).toBe(404);
    expect((await app.request("/auth/google/callback?code=x&state=y", {}, bindings)).status).toBe(
      404,
    );
    expect((await app.request("/invite/abc", {}, bindings)).status).toBe(404);
    expect((await app.request("/auth/logout", { method: "POST" }, bindings)).status).toBe(404);
  });
});

describe("/auth/google/callback", () => {
  it("signs in a pre-loaded mixed-case account, pins auth_subject, fills display_name, and issues a hardened session cookie", async () => {
    await seedHousehold("hh-a", "Badgers");
    await seedUser("u1", "ava@example.com");
    await seedMember("hh-a", "u1", "owner");
    const bindings = oidcEnv();
    const app = oidcApp(fake);

    const { res, session } = await signIn(app, bindings, fake, {
      sub: "google-sub-1",
      email: "Ava@Example.com",
      name: "Ava Badger",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(session).toBeTruthy();
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-thq_session="))!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    // The state cookie is consumed.
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(true);

    const user = await env.DB.prepare(
      "SELECT auth_subject, display_name FROM user WHERE id = 'u1'",
    ).first();
    expect(user).toEqual({ auth_subject: "google-sub-1", display_name: "Ava Badger" });

    // Only the hash is stored.
    const stored = await env.DB.prepare(
      "SELECT token_hash, active_household_id FROM session",
    ).first<{
      token_hash: string;
      active_household_id: string;
    }>();
    expect(stored!.token_hash).not.toBe(session);
    expect(stored!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored!.active_household_id).toBe("hh-a");

    const meRes = await me(app, bindings, session);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      userId: "u1",
      email: "ava@example.com",
      householdId: "hh-a",
      role: "owner",
      displayName: "Ava Badger",
      authMode: "google",
    });
  });

  it("resolves later logins by pinned subject, and refuses a different Google account claiming the same email", async () => {
    await seedHousehold("hh-a");
    await seedUser("u1", "ava@example.com", "google-sub-1");
    await seedMember("hh-a", "u1", "owner");
    const bindings = oidcEnv();
    const app = oidcApp(fake);

    const ok = await signIn(app, bindings, fake, { sub: "google-sub-1", email: "ava@example.com" });
    expect(ok.res.status).toBe(302);

    const before = await snapshot();
    const hijack = await signIn(app, bindings, fake, {
      sub: "someone-else",
      email: "ava@example.com",
    });
    expect(hijack.res.status).toBe(302);
    expect(hijack.res.headers.get("location")).toBe("/?auth_error=subject_mismatch");
    expect(hijack.res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(
      true,
    );
    expect(hijack.session).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  it("under invite_only, an uninvited Google account redirects to /?auth_error=invite_only with ZERO D1 writes", async () => {
    await seedHousehold("hh-a");
    const bindings = oidcEnv();
    const before = await snapshot();
    const { res, session } = await signIn(oidcApp(fake), bindings, fake, {
      sub: "stranger",
      email: "stranger@example.com",
      name: "Stranger",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?auth_error=invite_only");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(true);
    expect(session).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  it("an unrecognised SIGNUP_MODE fails closed to invite_only", async () => {
    const bindings = oidcEnv({ SIGNUP_MODE: "OPEN " } as Partial<AppBindings>);
    const before = await snapshot();
    const { res } = await signIn(oidcApp(fake), bindings, fake, {
      sub: "s",
      email: "s@example.com",
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/?auth_error=invite_only");
    expect(await snapshot()).toEqual(before);
  });

  it("rejects an ID token whose email_verified is not literally true, with no writes", async () => {
    for (const emailVerified of [false, "true", undefined]) {
      const bindings = oidcEnv({ SIGNUP_MODE: "open" } as Partial<AppBindings>);
      const before = await snapshot();
      const { res, session } = await signIn(oidcApp(fake), bindings, fake, {
        sub: "s1",
        email: "new@example.com",
        email_verified: emailVerified,
      });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/?auth_error=failed");
      expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(true);
      expect(session).toBeUndefined();
      expect(await snapshot()).toEqual(before);
    }
  });

  it("rejects a forged state, a wrong audience, a wrong issuer and a replayed nonce", async () => {
    await seedHousehold("hh-a");
    await seedUser("u1", "ava@example.com");
    await seedMember("hh-a", "u1", "owner");
    const bindings = oidcEnv();
    const app = oidcApp(fake);

    const forgedState = await signIn(
      app,
      bindings,
      fake,
      { sub: "g", email: "ava@example.com" },
      { tamperState: true },
    );
    expect(forgedState.res.status).toBe(302);
    expect(forgedState.res.headers.get("location")).toBe("/?auth_error=expired");

    const wrongAud = await signIn(app, bindings, fake, {
      sub: "g",
      email: "ava@example.com",
      aud: "other-client",
    });
    expect(wrongAud.res.status).toBe(302);
    expect(wrongAud.res.headers.get("location")).toBe("/?auth_error=failed");

    const wrongIss = await signIn(app, bindings, fake, {
      sub: "g",
      email: "ava@example.com",
      iss: "https://evil.example",
    });
    expect(wrongIss.res.status).toBe(302);
    expect(wrongIss.res.headers.get("location")).toBe("/?auth_error=failed");

    const replayedNonce = await signIn(app, bindings, fake, {
      sub: "g",
      email: "ava@example.com",
      nonce: "stale-nonce",
    });
    expect(replayedNonce.res.status).toBe(302);
    expect(replayedNonce.res.headers.get("location")).toBe("/?auth_error=failed");
    expect(await countRows("session")).toBe(0);
  });

  it("rejects a callback with no state cookie, or a state cookie signed with another key", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const noCookie = await app.request("/auth/google/callback?code=c&state=s", {}, bindings);
    expect(noCookie.status).toBe(302);
    expect(noCookie.headers.get("location")).toBe("/?auth_error=expired");
    expect(noCookie.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(
      true,
    );

    const start = await app.request(
      "/auth/google/start",
      {},
      oidcEnv({ GOOGLE_CLIENT_SECRET: "a-different-secret" } as Partial<AppBindings>),
    );
    const forgedCookie = cookieFrom(start, "__Host-thq_oidc");
    const state = new URL(start.headers.get("location")!).searchParams.get("state");
    const forged = await app.request(
      `/auth/google/callback?code=c&state=${state}`,
      { headers: { cookie: `__Host-thq_oidc=${forgedCookie}` } },
      bindings,
    );
    expect(forged.status).toBe(302);
    expect(forged.headers.get("location")).toBe("/?auth_error=expired");
    expect(forged.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(true);
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("redirects cancelled and missing-code callbacks back to safeNextPath or /invite and clears the state cookie", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);

    // Non-invite flow preserves safe next path with existing query params and fragment
    const startNext = await app.request(
      `/auth/google/start?next=${encodeURIComponent("/trips/t1?tab=days#day2")}`,
      {},
      bindings,
    );
    const nextCookie = cookieFrom(startNext, "__Host-thq_oidc");
    const nextState = new URL(startNext.headers.get("location")!).searchParams.get("state")!;
    const cancelled = await app.request(
      `/auth/google/callback?error=access_denied&state=${encodeURIComponent(nextState)}`,
      { headers: { cookie: `__Host-thq_oidc=${nextCookie}` } },
      bindings,
    );
    expect(cancelled.status).toBe(302);
    expect(cancelled.headers.get("location")).toBe("/trips/t1?tab=days&auth_error=cancelled#day2");
    expect(cancelled.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(
      true,
    );

    // Dot-segment next payloads never produce protocol-relative redirects on error
    for (const badNext of ["/.//evil.example/x", "/a/../..//x", "/%2e//x"]) {
      const startBad = await app.request(
        `/auth/google/start?next=${encodeURIComponent(badNext)}`,
        {},
        bindings,
      );
      const badCookie = cookieFrom(startBad, "__Host-thq_oidc");
      const cancelledBad = await app.request(
        "/auth/google/callback?error=access_denied",
        { headers: { cookie: `__Host-thq_oidc=${badCookie}` } },
        bindings,
      );
      expect(cancelledBad.status).toBe(302);
      expect(cancelledBad.headers.get("location")).toBe("/?auth_error=cancelled");
      expect(
        cancelledBad.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;")),
      ).toBe(true);
    }

    // Invite flow redirects back to /invite with auth_error
    const startInvite = await app.request(
      "/auth/google/start",
      {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ invite: "tok-cancel", next: "/trips/t1" }),
      },
      bindings,
    );
    const inviteCookie = cookieFrom(startInvite, "__Host-thq_oidc");
    const inviteState = new URL(
      ((await startInvite.json()) as { url: string }).url,
    ).searchParams.get("state")!;
    const missingCode = await app.request(
      `/auth/google/callback?state=${encodeURIComponent(inviteState)}`,
      { headers: { cookie: `__Host-thq_oidc=${inviteCookie}` } },
      bindings,
    );
    expect(missingCode.status).toBe(302);
    expect(missingCode.headers.get("location")).toBe("/invite?auth_error=failed");
    expect(missingCode.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(
      true,
    );
  });

  it("never redirects off-origin after sign-in", async () => {
    await seedHousehold("hh-a");
    await seedUser("u1", "ava@example.com");
    await seedMember("hh-a", "u1", "owner");
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    for (const next of [
      "//evil.example/x",
      "https://evil.example",
      "/\\evil.example",
      "/%09/evil.example",
    ]) {
      const decoded = decodeURIComponent(next);
      const { res } = await signIn(
        app,
        bindings,
        fake,
        { sub: "g1", email: "ava@example.com" },
        {
          startPath: `/auth/google/start?next=${encodeURIComponent(decoded)}`,
        },
      );
      expect(res.headers.get("location")).toBe("/");
    }
    const { res } = await signIn(
      app,
      bindings,
      fake,
      { sub: "g1", email: "ava@example.com" },
      {
        startPath: `/auth/google/start?next=${encodeURIComponent("/trips/t1")}`,
      },
    );
    expect(res.headers.get("location")).toBe("/trips/t1");
  });

  it("percent-encodes non-ASCII next paths on both error and success redirects without double-encoding", async () => {
    await seedHousehold("hh-a");
    await seedUser("u1", "ava@example.com");
    await seedMember("hh-a", "u1", "owner");
    const bindings = oidcEnv();
    const app = oidcApp(fake);

    // Non-ASCII characters above U+00FF on the error path return 302 instead of 500
    const unicodeNext = "/trips/東京?tab=予定#メモ";
    const startErr = await app.request(
      `/auth/google/start?next=${encodeURIComponent(unicodeNext)}`,
      {},
      bindings,
    );
    const errCookie = cookieFrom(startErr, "__Host-thq_oidc");
    const errLocation = startErr.headers.get("location");
    expect(errLocation).toBeTruthy();
    const errState = new URL(errLocation ?? "").searchParams.get("state") ?? "";
    const cancelled = await app.request(
      `/auth/google/callback?error=access_denied&state=${encodeURIComponent(errState)}`,
      { headers: { cookie: `__Host-thq_oidc=${errCookie}` } },
      bindings,
    );
    expect(cancelled.status).toBe(302);
    expect(cancelled.headers.get("location")).toBe(
      "/trips/%E6%9D%B1%E4%BA%AC?tab=%E4%BA%88%E5%AE%9A&auth_error=cancelled#%E3%83%A1%E3%83%A2",
    );

    // Non-ASCII characters above U+00FF on the success path also return 302
    const ok = await signIn(
      app,
      bindings,
      fake,
      { sub: "g1", email: "ava@example.com" },
      { startPath: `/auth/google/start?next=${encodeURIComponent(unicodeNext)}` },
    );
    expect(ok.res.status).toBe(302);
    expect(ok.res.headers.get("location")).toBe(
      "/trips/%E6%9D%B1%E4%BA%AC?tab=%E4%BA%88%E5%AE%9A#%E3%83%A1%E3%83%A2",
    );

    // Already percent-encoded paths are not double-encoded
    const encodedNext = "/trips/%E6%9D%B1%E4%BA%AC?tab=days";
    const okEncoded = await signIn(
      app,
      bindings,
      fake,
      { sub: "g1", email: "ava@example.com" },
      { startPath: `/auth/google/start?next=${encodeURIComponent(encodedNext)}` },
    );
    expect(okEncoded.res.status).toBe(302);
    expect(okEncoded.res.headers.get("location")).toBe(encodedNext);
  });

  it("under SIGNUP_MODE=open, a stranger founds a household atomically: user, household, owner membership, person and DEK", async () => {
    const bindings = oidcEnv({ SIGNUP_MODE: "open" } as Partial<AppBindings>);
    const app = oidcApp(fake);
    const { res, session } = await signIn(app, bindings, fake, {
      sub: "new-sub",
      email: "New.Person@Example.com",
      name: "New Person",
    });
    expect(res.status).toBe(302);
    const meBody = (await (await me(app, bindings, session)).json()) as {
      householdId: string;
      role: string;
      email: string;
    };
    expect(meBody).toMatchObject({ role: "owner", email: "new.person@example.com" });
    const hh = await env.DB.prepare("SELECT name FROM household WHERE id = ?")
      .bind(meBody.householdId)
      .first();
    expect(hh).toEqual({ name: "New Person's household" });
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM household_key WHERE household_id = ?")
        .bind(meBody.householdId)
        .first(),
    ).toEqual({ n: 1 });
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM person WHERE household_id = ?")
        .bind(meBody.householdId)
        .first(),
    ).toEqual({ n: 1 });
  });

  it("an Instance Admin with no invite gets an account but no household: /api/me is 403 no_household, /api/admin works", async () => {
    const bindings = oidcEnv({
      INSTANCE_ADMIN_EMAILS: "ops@example.com, other@example.com",
    } as Partial<AppBindings>);
    const app = oidcApp(fake);
    const { res, session } = await signIn(app, bindings, fake, {
      sub: "ops-sub",
      email: "OPS@example.com",
    });
    expect(res.status).toBe(302);
    expect(await countRows("household")).toBe(0);
    const meRes = await me(app, bindings, session);
    expect(meRes.status).toBe(403);
    expect(await meRes.json()).toEqual({ error: "No household", code: "no_household" });
    const invites = await app.request(
      "/api/admin/invites",
      { headers: { cookie: `__Host-thq_session=${session}` } },
      bindings,
    );
    expect(invites.status).toBe(200);
  });
});

describe("invite redemption", () => {
  async function ownerSession(bindings: AppBindings, app: ReturnType<typeof oidcApp>) {
    await seedHousehold("hh-a", "Badgers");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");
    const { session } = await signIn(app, bindings, fake, {
      sub: "owner-sub",
      email: "owner@example.com",
    });
    return session!;
  }

  async function createJoinInvite(
    app: ReturnType<typeof oidcApp>,
    bindings: AppBindings,
    session: string,
    email: string,
  ) {
    const res = await app.request(
      "/api/household/invites",
      {
        method: "POST",
        headers: {
          cookie: `__Host-thq_session=${session}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email, role: "admin" }),
      },
      bindings,
    );
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; url: string; status: string };
  }

  it("a join_household copy-link redeemed by the matching Google email adds the member, atomically", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const owner = await ownerSession(bindings, app);
    const invite = await createJoinInvite(app, bindings, owner, "Friend@Example.com");
    // The token rides ONLY in the fragment: no path or query carries it.
    const url = new URL(invite.url);
    expect(url.pathname).toBe("/invite");
    expect(url.search).toBe("");
    expect(url.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/);
    // The plaintext token is never stored.
    const token = tokenOf(invite.url);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM invite WHERE token_hash = ?")
        .bind(token)
        .first(),
    ).toEqual({ n: 0 });

    const requestUrls: string[] = [];
    const { res, session } = await signIn(
      app,
      bindings,
      fake,
      { sub: "friend-sub", email: "friend@example.com", name: "Friend" },
      { invite: token, requestUrls },
    );
    for (const requested of requestUrls) expect(requested).not.toContain(token);
    expect(res.status).toBe(302);
    const meBody = await (await me(app, bindings, session)).json();
    expect(meBody).toMatchObject({
      householdId: "hh-a",
      role: "admin",
      email: "friend@example.com",
    });
    const row = await env.DB.prepare("SELECT accepted_at FROM invite WHERE id = ?")
      .bind(invite.id)
      .first<{ accepted_at: string | null }>();
    expect(row!.accepted_at).not.toBeNull();

    // Single use.
    const again = await signIn(
      app,
      bindings,
      fake,
      { sub: "friend-sub", email: "friend@example.com" },
      { invite: token },
    );
    expect(again.res.status).toBe(302);
    expect(again.res.headers.get("location")).toBe("/invite?auth_error=invite_invalid");
    expect(again.res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(
      true,
    );
  });

  it("a forwarded invite link is useless: a different Google email is refused and nothing is written", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const owner = await ownerSession(bindings, app);
    const invite = await createJoinInvite(app, bindings, owner, "friend@example.com");
    const token = tokenOf(invite.url);
    const before = await snapshot();
    const { res, session } = await signIn(
      app,
      bindings,
      fake,
      { sub: "mallory", email: "mallory@example.com" },
      {
        invite: token,
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/invite?auth_error=email_mismatch");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-thq_oidc=;"))).toBe(true);
    expect(session).toBeUndefined();
    expect(await snapshot()).toEqual(before);
    const row = await env.DB.prepare("SELECT accepted_at FROM invite WHERE id = ?")
      .bind(invite.id)
      .first();
    expect(row).toEqual({ accepted_at: null });
  });

  it("an existing user who hits email_mismatch can retry with the invited Google account and redeem the invite", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const owner = await ownerSession(bindings, app);
    // Existing user already has a separate household and pinned Google subject.
    await seedHousehold("hh-existing", "Existing");
    await seedUser("u-existing", "friend@example.com", "friend-sub");
    await seedMember("hh-existing", "u-existing", "owner");

    const invite = await createJoinInvite(app, bindings, owner, "friend@example.com");
    const token = tokenOf(invite.url);

    // First attempt: wrong Google account -> redirected to /invite?auth_error=email_mismatch.
    const wrong = await signIn(
      app,
      bindings,
      fake,
      { sub: "other-sub", email: "other@example.com" },
      { invite: token },
    );
    expect(wrong.res.status).toBe(302);
    expect(wrong.res.headers.get("location")).toBe("/invite?auth_error=email_mismatch");
    expect(wrong.session).toBeUndefined();

    // Retry from /invite posting the tab-scoped invite token with the invited Google account.
    const retry = await signIn(
      app,
      bindings,
      fake,
      { sub: "friend-sub", email: "friend@example.com" },
      { invite: token },
    );
    expect(retry.res.status).toBe(302);
    expect(retry.res.headers.get("location")).toBe("/");
    expect(retry.session).toBeTruthy();

    const meBody = await (await me(app, bindings, retry.session)).json();
    expect(meBody).toMatchObject({
      userId: "u-existing",
      householdId: "hh-a",
      role: "admin",
    });
  });

  it("a revoked or expired invite cannot be redeemed", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const owner = await ownerSession(bindings, app);
    const invite = await createJoinInvite(app, bindings, owner, "friend@example.com");
    const token = tokenOf(invite.url);
    const revoke = await app.request(
      `/api/household/invites/${invite.id}`,
      { method: "DELETE", headers: { cookie: `__Host-thq_session=${owner}`, origin: ORIGIN } },
      bindings,
    );
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as { status: string }).status).toBe("revoked");
    const before = await snapshot();
    const { res } = await signIn(
      app,
      bindings,
      fake,
      { sub: "f", email: "friend@example.com" },
      {
        invite: token,
      },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/invite?auth_error=invite_invalid");
    expect(await snapshot()).toEqual(before);

    const second = await createJoinInvite(app, bindings, owner, "late@example.com");
    await env.DB.prepare("UPDATE invite SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .bind(second.id)
      .run();
    const late = await signIn(
      app,
      bindings,
      fake,
      { sub: "l", email: "late@example.com" },
      {
        invite: tokenOf(second.url),
      },
    );
    expect(late.res.status).toBe(302);
    expect(late.res.headers.get("location")).toBe("/invite?auth_error=invite_invalid");
  });

  it("an Instance Admin's create_household invite lets an uninvited-mode stranger found a household with its DEK", async () => {
    const bindings = oidcEnv({ INSTANCE_ADMIN_EMAILS: "ops@example.com" } as Partial<AppBindings>);
    const app = oidcApp(fake);
    const { session: ops } = await signIn(app, bindings, fake, {
      sub: "ops",
      email: "ops@example.com",
    });
    const created = await app.request(
      "/api/admin/invites",
      {
        method: "POST",
        headers: {
          cookie: `__Host-thq_session=${ops}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "Founder@Example.com", householdName: "The Founders" }),
      },
      bindings,
    );
    expect(created.status).toBe(201);
    const invite = (await created.json()) as {
      id: string;
      url: string;
      kind: string;
      role: string;
    };
    expect(invite).toMatchObject({ kind: "create_household", role: "owner" });

    // Signing in WITHOUT the link still redeems the pending invite for a
    // brand-new account: the verified email is the authority.
    const { res, session } = await signIn(app, bindings, fake, {
      sub: "founder",
      email: "founder@example.com",
    });
    expect(res.status).toBe(302);
    const meBody = (await (await me(app, bindings, session)).json()) as {
      householdId: string;
      role: string;
    };
    expect(meBody).toMatchObject({ householdId: invite.id, role: "owner" });
    expect(
      await env.DB.prepare("SELECT name FROM household WHERE id = ?").bind(invite.id).first(),
    ).toEqual({ name: "The Founders" });
    expect(
      await env.DB.prepare("SELECT version FROM household_key WHERE household_id = ?")
        .bind(invite.id)
        .first(),
    ).toEqual({ version: 1 });
  });

  it("only Instance Admins reach /api/admin", async () => {
    const bindings = oidcEnv({ INSTANCE_ADMIN_EMAILS: "ops@example.com" } as Partial<AppBindings>);
    const app = oidcApp(fake);
    const owner = await ownerSession(bindings, app);
    const res = await app.request(
      "/api/admin/invites",
      {
        method: "POST",
        headers: {
          cookie: `__Host-thq_session=${owner}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "x@example.com" }),
      },
      bindings,
    );
    expect(res.status).toBe(403);
    expect(await countRows("invite")).toBe(0);
  });
});

describe("session lifecycle and CSRF", () => {
  async function session(bindings: AppBindings, app: ReturnType<typeof oidcApp>) {
    await seedHousehold("hh-a", "Badgers");
    await seedUser("u1", "ava@example.com");
    await seedMember("hh-a", "u1", "owner");
    return (await signIn(app, bindings, fake, { sub: "g", email: "ava@example.com" })).session!;
  }

  it("requires a session: no cookie, a garbage cookie, and an expired session are all 401", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const s = await session(bindings, app);
    expect((await me(app, bindings, undefined)).status).toBe(401);
    expect((await me(app, bindings, "not-a-real-token")).status).toBe(401);
    await env.DB.exec("UPDATE session SET expires_at = '2000-01-01T00:00:00.000Z'");
    expect((await me(app, bindings, s)).status).toBe(401);
  });

  it("logout revokes the session server-side immediately", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const s = await session(bindings, app);
    expect((await me(app, bindings, s)).status).toBe(200);
    const out = await app.request(
      "/auth/logout",
      { method: "POST", headers: { cookie: `__Host-thq_session=${s}`, origin: ORIGIN } },
      bindings,
    );
    expect(out.status).toBe(204);
    expect(
      out.headers
        .getSetCookie()
        .some((c) => c.startsWith("__Host-thq_session=;") && /Max-Age=0/.test(c)),
    ).toBe(true);
    expect((await me(app, bindings, s)).status).toBe(401);
  });

  it("refuses a cross-site logout", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const s = await session(bindings, app);
    const out = await app.request(
      "/auth/logout",
      {
        method: "POST",
        headers: { cookie: `__Host-thq_session=${s}`, origin: "https://evil.example" },
      },
      bindings,
    );
    expect(out.status).toBe(403);
    expect((await me(app, bindings, s)).status).toBe(200);
  });

  it("refuses mutating cookie requests from another origin, or with no Origin and a form-encodable body", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const s = await session(bindings, app);
    const attempt = (headers: Record<string, string>, body: string) =>
      app.request(
        "/api/household",
        { method: "PATCH", headers: { cookie: `__Host-thq_session=${s}`, ...headers }, body },
        bindings,
      );
    const json = JSON.stringify({ name: "Pwned" });

    expect(
      (await attempt({ origin: "https://evil.example", "content-type": "application/json" }, json))
        .status,
    ).toBe(403);
    expect(
      (await attempt({ origin: "null", "content-type": "application/json" }, json)).status,
    ).toBe(403);
    expect((await attempt({ "content-type": "text/plain" }, json)).status).toBe(403);
    expect(
      (await attempt({ "sec-fetch-site": "cross-site", "content-type": "application/json" }, json))
        .status,
    ).toBe(403);
    expect(
      (await attempt({ "sec-fetch-site": "same-origin", "content-type": "text/plain" }, json))
        .status,
    ).toBe(403);
    expect(await env.DB.prepare("SELECT name FROM household WHERE id = 'hh-a'").first()).toEqual({
      name: "Badgers",
    });

    // The legitimate shapes pass.
    expect(
      (await attempt({ origin: ORIGIN, "content-type": "application/json" }, json)).status,
    ).toBe(200);
    expect(
      (
        await attempt(
          { "sec-fetch-site": "same-origin", "content-type": "application/json" },
          JSON.stringify({ name: "Badgers" }),
        )
      ).status,
    ).toBe(200);
  });

  it("does not apply the cookie CSRF rule to safe methods", async () => {
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    const s = await session(bindings, app);
    const res = await app.request(
      "/api/household",
      { headers: { cookie: `__Host-thq_session=${s}`, origin: "https://evil.example" } },
      bindings,
    );
    expect(res.status).toBe(200);
  });
});
