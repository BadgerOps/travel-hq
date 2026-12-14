import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JSONWebKeySet } from "jose";
import {
  createAccessAuthenticator,
  resolveAuthenticator,
  resolveIdentity,
  AuthError,
  HouseholdAccessError,
  NoHouseholdError,
} from "../../src/server/auth.js";
import { SessionStore } from "../../src/server/repos/session.js";
import { passesCsrfCheck } from "../../src/server/oidc/csrf.js";
import { safeNextPath } from "../../src/server/oidc/google.js";
import { isInstanceAdmin, signInMethods, signupMode } from "../../src/server/oidc/config.js";

const TEAM = "https://example.cloudflareaccess.com";
const AUD = "test-aud";
const HEADER = "Cf-Access-Jwt-Assertion";
const HOUSEHOLD_HEADER = "X-Travel-HQ-Household";

let privateKey: CryptoKey;
let jwks: JSONWebKeySet;

async function token(
  claims: Record<string, unknown>,
  opts: { key?: CryptoKey; audience?: string; expSeconds?: number } = {},
): Promise<string> {
  const builder = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(TEAM)
    .setAudience(opts.audience ?? AUD)
    .setExpirationTime(opts.expSeconds ?? "5m");
  return builder.sign(opts.key ?? privateKey);
}

function req(headers: Record<string, string>): Request {
  return new Request("http://x/api/me", { headers });
}

function accessAuthenticator() {
  return createAccessAuthenticator({
    teamDomain: TEAM,
    audience: AUD,
    db: env.DB,
    fetchJwks: async () => jwks,
  });
}

async function authenticateAndResolveAccess(request: Request) {
  const principal = await accessAuthenticator()(request);
  return resolveIdentity(env.DB, principal, request);
}

async function authenticateAndResolveDev(email: string, headers: Record<string, string> = {}) {
  const auth = resolveAuthenticator({
    DB: env.DB,
    TRAVEL_HQ_ENV: "development",
    TRAVEL_HQ_DEV_EMAIL: email,
  });
  const request = req(headers);
  const principal = await auth.authenticate(request);
  return resolveIdentity(env.DB, principal, request);
}

beforeEach(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const pub = await exportJWK(pair.publicKey);
  pub.kid = "k1";
  pub.alg = "RS256";
  jwks = { keys: [pub] };

  await env.DB.exec("DELETE FROM session");
  await env.DB.exec("DELETE FROM household_member");
  await env.DB.exec("DELETE FROM user");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(id, id, now)
      .run();
  }
  await env.DB.prepare("INSERT INTO user (id,email,created_at) VALUES (?,?,?)")
    .bind("u1", "ava@example.com", now)
    .run();
});

async function member(householdId: string, role: string) {
  await env.DB.prepare("INSERT INTO household_member (household_id,user_id,role) VALUES (?,?,?)")
    .bind(householdId, "u1", role)
    .run();
}

describe("createAccessAuthenticator + resolveIdentity", () => {
  it("rejects a missing Access header", async () => {
    await expect(accessAuthenticator()(req({}))).rejects.toThrow(AuthError);
  });

  it("refuses a service-token JWT (common_name, no email) before the email check", async () => {
    await member("hh-a", "owner");
    const t = await token({ common_name: "svc" });
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(
      /Service tokens may not use the human API/,
    );
  });

  it("rejects a token with no email claim", async () => {
    const t = await token({ sub: "x" });
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(/no email claim/);
  });

  it("rejects a token signed by the wrong key", async () => {
    await member("hh-a", "owner");
    const attacker = await generateKeyPair("RS256", { extractable: true });
    const t = await token({ email: "ava@example.com" }, { key: attacker.privateKey });
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(AuthError);
  });

  it("rejects a token for the wrong audience", async () => {
    await member("hh-a", "owner");
    const t = await token({ email: "ava@example.com" }, { audience: "some-other-app" });
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(AuthError);
  });

  it("rejects an expired token", async () => {
    await member("hh-a", "owner");
    const t = await token(
      { email: "ava@example.com" },
      { expSeconds: Math.floor(Date.now() / 1000) - 60 },
    );
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(AuthError);
  });

  it("rejects a valid token for an unknown user", async () => {
    await member("hh-a", "owner");
    const t = await token({ email: "stranger@example.com" });
    await expect(accessAuthenticator()(req({ [HEADER]: t }))).rejects.toThrow(
      /No household membership/,
    );
  });

  it("rejects an email with no household membership", async () => {
    const t = await token({ email: "ava@example.com" });
    await expect(authenticateAndResolveAccess(req({ [HEADER]: t }))).rejects.toThrow(
      /No household membership/,
    );
  });

  it("resolves the sole membership when no header is given", async () => {
    await member("hh-a", "owner");
    const id = await authenticateAndResolveAccess(
      req({ [HEADER]: await token({ email: "ava@example.com" }) }),
    );
    expect(id).toMatchObject({ userId: "u1", householdId: "hh-a", role: "owner" });
  });

  it("matches the Access email case-insensitively", async () => {
    await member("hh-a", "owner");
    const id = await authenticateAndResolveAccess(
      req({
        [HEADER]: await token({ email: "AVA@EXAMPLE.COM" }),
      }),
    );
    expect(id).toMatchObject({ userId: "u1", householdId: "hh-a" });
  });

  it("selects the requested household via the header", async () => {
    await member("hh-a", "owner");
    await member("hh-b", "viewer");
    const id = await authenticateAndResolveAccess(
      req({ [HEADER]: await token({ email: "ava@example.com" }), [HOUSEHOLD_HEADER]: "hh-b" }),
    );
    expect(id).toMatchObject({ householdId: "hh-b", role: "viewer" });
  });

  it("throws HouseholdAccessError for a header naming a non-member household", async () => {
    await member("hh-a", "owner");
    await expect(
      authenticateAndResolveAccess(
        req({ [HEADER]: await token({ email: "ava@example.com" }), [HOUSEHOLD_HEADER]: "hh-b" }),
      ),
    ).rejects.toThrow(HouseholdAccessError);
  });

  it("throws AuthError for ambiguous membership with no header", async () => {
    await member("hh-a", "owner");
    await member("hh-b", "viewer");
    await expect(
      authenticateAndResolveAccess(req({ [HEADER]: await token({ email: "ava@example.com" }) })),
    ).rejects.toThrow(/Ambiguous household membership/);
  });

  // The membership oracle test: whether the header names a household the
  // caller genuinely isn't a member of, or one that does not exist at all,
  // the thrown error must be byte-identical. Otherwise a client could probe
  // household ids by diffing error messages.
  it("does not disclose whether a non-member household exists (byte-equal message)", async () => {
    await member("hh-a", "owner");
    const t = await token({ email: "ava@example.com" });

    const notMember = await authenticateAndResolveAccess(
      req({ [HEADER]: t, [HOUSEHOLD_HEADER]: "hh-b" }),
    ).catch((err) => err as AuthError);
    const doesNotExist = await authenticateAndResolveAccess(
      req({ [HEADER]: t, [HOUSEHOLD_HEADER]: "hh-does-not-exist" }),
    ).catch((err) => err as AuthError);

    expect(notMember).toBeInstanceOf(HouseholdAccessError);
    expect(doesNotExist).toBeInstanceOf(HouseholdAccessError);
    expect((doesNotExist as AuthError).message).toBe((notMember as AuthError).message);
  });
});

describe("resolveAuthenticator (dev bypass and Access)", () => {
  it("refuses to enable the dev bypass outside development", () => {
    expect(() =>
      resolveAuthenticator({ DB: env.DB, TRAVEL_HQ_DEV_EMAIL: "ava@example.com" }),
    ).toThrow(/TRAVEL_HQ_DEV_EMAIL must never be set outside development/);
  });

  it("refuses the dev bypass even when TRAVEL_HQ_ENV is set to something other than development", () => {
    expect(() =>
      resolveAuthenticator({
        DB: env.DB,
        TRAVEL_HQ_ENV: "production",
        TRAVEL_HQ_DEV_EMAIL: "ava@example.com",
      }),
    ).toThrow(/TRAVEL_HQ_DEV_EMAIL must never be set outside development/);
  });

  it("in development with a dev email, resolves an identity via confirmed membership", async () => {
    await member("hh-a", "owner");
    const auth = resolveAuthenticator({
      DB: env.DB,
      TRAVEL_HQ_ENV: "development",
      TRAVEL_HQ_DEV_EMAIL: "ava@example.com",
    });
    expect(auth.mode).toBe("dev");
    const request = req({});
    const id = await resolveIdentity(env.DB, await auth.authenticate(request), request);
    expect(id).toMatchObject({ userId: "u1", householdId: "hh-a", role: "owner" });
  });

  it("the dev bypass still enforces membership -- no membership row is still an AuthError", async () => {
    await expect(authenticateAndResolveDev("ava@example.com")).rejects.toThrow(AuthError);
  });

  it("without a dev email, requires CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD", () => {
    expect(() => resolveAuthenticator({ DB: env.DB })).toThrow(
      /CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set/,
    );
  });

  it("without a dev email, builds a real Access authenticator that rejects a missing token", async () => {
    const auth = resolveAuthenticator({
      DB: env.DB,
      CF_ACCESS_TEAM_DOMAIN: TEAM,
      CF_ACCESS_AUD: AUD,
    });
    expect(auth.mode).toBe("access");
    await expect(auth.authenticate(req({}))).rejects.toThrow(AuthError);
  });
});

describe("dev bypass header parity (#90)", () => {
  it("honors X-Travel-HQ-Household exactly like production", async () => {
    await member("hh-a", "owner");
    await member("hh-b", "viewer");
    expect(
      await authenticateAndResolveDev("ava@example.com", { [HOUSEHOLD_HEADER]: "hh-b" }),
    ).toMatchObject({
      householdId: "hh-b",
      role: "viewer",
    });
  });

  it("fails closed on a non-member household with the same HouseholdAccessError", async () => {
    await member("hh-a", "owner");
    await expect(
      authenticateAndResolveDev("ava@example.com", { [HOUSEHOLD_HEADER]: "hh-b" }),
    ).rejects.toThrow(HouseholdAccessError);
  });

  it("fails closed on ambiguous membership with no header instead of picking one", async () => {
    await member("hh-a", "owner");
    await member("hh-b", "viewer");
    await expect(authenticateAndResolveDev("ava@example.com")).rejects.toThrow(
      /Ambiguous household membership/,
    );
  });

  it("matches the dev email case-insensitively", async () => {
    await member("hh-a", "owner");
    expect(await authenticateAndResolveDev("AVA@Example.COM")).toMatchObject({ userId: "u1" });
  });

  it("the dev authenticator + resolveIdentity passes the request header through", async () => {
    await member("hh-a", "owner");
    await member("hh-b", "viewer");
    const auth = resolveAuthenticator({
      DB: env.DB,
      TRAVEL_HQ_ENV: "development",
      TRAVEL_HQ_DEV_EMAIL: "ava@example.com",
    });
    const resolve = async (request: Request) =>
      resolveIdentity(env.DB, await auth.authenticate(request), request);
    expect(await resolve(req({ [HOUSEHOLD_HEADER]: "hh-b" }))).toMatchObject({
      householdId: "hh-b",
    });
    await expect(resolve(req({}))).rejects.toThrow(/Ambiguous/);
    await expect(resolve(req({ [HOUSEHOLD_HEADER]: "hh-nope" }))).rejects.toThrow(
      HouseholdAccessError,
    );
  });
});

describe("resolveAuthenticator", () => {
  it("prefers Google sessions when GOOGLE_CLIENT_ID is set, without needing Access config", () => {
    const auth = resolveAuthenticator({
      DB: env.DB,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "s",
    });
    expect(auth.mode).toBe("google");
  });

  it("fails closed when GOOGLE_CLIENT_ID is set without its secret", () => {
    expect(() => resolveAuthenticator({ DB: env.DB, GOOGLE_CLIENT_ID: "cid" })).toThrow(
      /GOOGLE_CLIENT_SECRET/,
    );
  });

  it("keeps Cloudflare Access when GOOGLE_CLIENT_ID is unset or blank", () => {
    expect(
      resolveAuthenticator({
        DB: env.DB,
        GOOGLE_CLIENT_ID: "  ",
        CF_ACCESS_TEAM_DOMAIN: TEAM,
        CF_ACCESS_AUD: AUD,
      }).mode,
    ).toBe("access");
  });

  it("the Google session authenticator rejects a missing or unknown cookie and accepts a live session", async () => {
    await member("hh-a", "owner");
    const auth = resolveAuthenticator({
      DB: env.DB,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "s",
    });
    await expect(auth.authenticate(req({}))).rejects.toThrow(AuthError);
    await expect(auth.authenticate(req({ cookie: "__Host-thq_session=bogus" }))).rejects.toThrow(
      AuthError,
    );
    const { token } = await new SessionStore(env.DB).create("u1", "hh-a");
    const principal = await auth.authenticate(
      req({ cookie: `other=1; __Host-thq_session=${token}` }),
    );
    expect(principal).toMatchObject({ userId: "u1", via: "session", activeHouseholdId: "hh-a" });
    // A session for a user with no membership is a NoHouseholdError (403), not a 401 loop.
    await env.DB.exec("DELETE FROM household_member");
    await expect(resolveIdentity(env.DB, principal, req({}))).rejects.toThrow(NoHouseholdError);
  });
});

describe("passesCsrfCheck", () => {
  const post = (headers: Record<string, string>) =>
    new Request("http://app.example/api/x", { method: "POST", headers });
  it("accepts safe methods regardless of origin", () => {
    expect(
      passesCsrfCheck(
        new Request("http://app.example/api/x", { headers: { origin: "https://evil.example" } }),
        "http://app.example",
      ),
    ).toBe(true);
  });
  it("requires an exact Origin match when Origin is present", () => {
    expect(passesCsrfCheck(post({ origin: "http://app.example" }), "http://app.example")).toBe(
      true,
    );
    expect(
      passesCsrfCheck(post({ origin: "http://app.example.evil.example" }), "http://app.example"),
    ).toBe(false);
    expect(passesCsrfCheck(post({ origin: "null" }), "http://app.example")).toBe(false);
  });
  it("without Origin, requires same-origin fetch metadata AND a JSON body", () => {
    expect(passesCsrfCheck(post({}), "http://app.example")).toBe(false);
    expect(
      passesCsrfCheck(post({ "content-type": "application/json" }), "http://app.example"),
    ).toBe(false);
    expect(
      passesCsrfCheck(
        post({ "sec-fetch-site": "same-origin", "content-type": "multipart/form-data" }),
        "http://app.example",
      ),
    ).toBe(false);
    expect(
      passesCsrfCheck(
        post({ "sec-fetch-site": "same-origin", "content-type": "application/json" }),
        "http://app.example",
      ),
    ).toBe(true);
  });
});

describe("safeNextPath", () => {
  it("keeps same-origin paths and rejects everything that could leave the origin", () => {
    expect(safeNextPath("/trips/1?x=y#days")).toBe("/trips/1?x=y#days");
    for (const bad of [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "/\t/evil.example",
      "/.//evil.example/x",
      "/a/../..//x",
      "/%2e//x",
      "/%2E//evil.example/x",
      "/./auth/google/start",
      "/a/../invite/x",
      "evil",
      "",
      null,
      "/auth/google/start",
      "/invite/x",
    ]) {
      expect(safeNextPath(bad)).toBe("/");
    }
  });
});

describe("signupMode / instance admins", () => {
  it("defaults to invite_only and only an exact 'open' opens signup", () => {
    expect(signupMode({})).toBe("invite_only");
    expect(signupMode({ SIGNUP_MODE: "open" })).toBe("open");
    expect(signupMode({ SIGNUP_MODE: "Open" })).toBe("invite_only");
    expect(signupMode({ SIGNUP_MODE: "invite_only" })).toBe("invite_only");
  });
  it("parses INSTANCE_ADMIN_EMAILS case-insensitively", () => {
    expect(
      isInstanceAdmin({ INSTANCE_ADMIN_EMAILS: " Ops@Example.com,b@x.io " }, "ops@example.com"),
    ).toBe(true);
    expect(
      isInstanceAdmin({ INSTANCE_ADMIN_EMAILS: "ops@example.com" }, "notops@example.com"),
    ).toBe(false);
    expect(isInstanceAdmin({}, "ops@example.com")).toBe(false);
  });

  it("includes signupMode in signInMethods for both invite_only and open deployments", () => {
    expect(signInMethods({ GOOGLE_CLIENT_ID: "cid" })).toEqual({
      google: true,
      password: true,
      emailCode: false,
      passkey: true,
      signupMode: "invite_only",
    });
    expect(signInMethods({ GOOGLE_CLIENT_ID: "cid", SIGNUP_MODE: "open" })).toEqual({
      google: true,
      password: true,
      emailCode: false,
      passkey: true,
      signupMode: "open",
    });
    expect(signInMethods({ SIGNUP_MODE: "OPEN" }).signupMode).toBe("invite_only");
  });
});
