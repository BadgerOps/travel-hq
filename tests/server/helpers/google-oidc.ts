import { env } from "cloudflare:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { expect } from "vitest";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { sha256Base64url } from "../../../src/server/oidc/tokens.js";

/**
 * A fake Google for driving the real /auth/google/* routes end to end.
 *
 * The token endpoint is a fake fetch that CHECKS the PKCE verifier against
 * the challenge the start route sent, then mints an RS256 ID token with a
 * local key whose JWKS is injected into the verifier -- so signature,
 * issuer, audience, nonce and email_verified are all verified for real.
 */
export const CLIENT_ID = "test-client.apps.googleusercontent.com";
export const ORIGIN = "http://localhost";

export const ring = new Keyring("server-v1", {
  "server-v1": crypto.getRandomValues(new Uint8Array(32)),
});

export type GoogleClaims = {
  sub: string;
  email: string;
  email_verified?: unknown;
  name?: string;
  aud?: string;
  iss?: string;
  nonce?: string;
  /**
   * Workspace hosted domain. Defaults to the email's own domain, so fixtures
   * are authoritative unless a test opts out: pass `null` to omit the claim
   * entirely, or a different string for a mismatched domain.
   */
  hd?: string | null;
};

export async function createGoogleFake() {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = "g1";
  jwk.alg = "RS256";
  const jwks = createLocalJWKSet({ keys: [jwk] });

  let pending: { claims: GoogleClaims; challenge: string; nonce: string } | undefined;
  const tokenRequests: URLSearchParams[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url !== "https://oauth2.googleapis.com/token") throw new Error(`unexpected fetch ${url}`);
    const body = new URLSearchParams(String(init?.body ?? ""));
    tokenRequests.push(body);
    if (!pending) return new Response("{}", { status: 400 });
    if ((await sha256Base64url(body.get("code_verifier") ?? "")) !== pending.challenge) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const { aud, iss, nonce, hd, ...claims } = pending.claims;
    const domain = claims.email.slice(claims.email.lastIndexOf("@") + 1).toLowerCase();
    const hostedDomain = hd === undefined ? domain : hd;
    const idToken = await new SignJWT({
      email_verified: true,
      ...claims,
      ...(hostedDomain === null ? {} : { hd: hostedDomain }),
      nonce: nonce ?? pending.nonce,
    })
      .setProtectedHeader({ alg: "RS256", kid: "g1" })
      .setIssuer(iss ?? "https://accounts.google.com")
      .setAudience(aud ?? CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    return Response.json({ id_token: idToken });
  };

  return {
    deps: { fetch: fakeFetch, jwks },
    tokenRequests,
    /** Called with the start redirect, before the callback. */
    expect(claims: GoogleClaims, location: URL) {
      pending = {
        claims,
        challenge: location.searchParams.get("code_challenge") ?? "",
        nonce: location.searchParams.get("nonce") ?? "",
      };
    },
  };
}

export type Fake = Awaited<ReturnType<typeof createGoogleFake>>;

export function oidcEnv(extra: Partial<AppBindings> = {}): AppBindings {
  return {
    DB: env.DB,
    GOOGLE_CLIENT_ID: CLIENT_ID,
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    ...extra,
  } as unknown as AppBindings;
}

export function oidcApp(fake: Fake) {
  return createApp({ ring, google: fake.deps });
}

export function cookieFrom(res: Response, name: string): string | undefined {
  for (const header of res.headers.getSetCookie()) {
    const [pair] = header.split(";");
    const eq = pair!.indexOf("=");
    if (pair!.slice(0, eq) === name) return pair!.slice(eq + 1);
  }
  return undefined;
}

/** Runs /auth/google/start -> (fake Google) -> /auth/google/callback. */
export async function signIn(
  app: ReturnType<typeof createApp>,
  envBindings: AppBindings,
  fake: Fake,
  claims: GoogleClaims,
  opts: { startPath?: string; tamperState?: boolean; invite?: string; requestUrls?: string[] } = {},
): Promise<{ res: Response; session?: string }> {
  // An invite starts the way the /invite page does: a same-origin JSON POST
  // carrying the token in its body. Plain sign-in is the GET navigation.
  const startUrl = opts.startPath ?? "/auth/google/start";
  opts.requestUrls?.push(startUrl);
  const start = opts.invite
    ? await app.request(
        startUrl,
        {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ invite: opts.invite }),
        },
        envBindings,
      )
    : await app.request(startUrl, {}, envBindings);
  expect(start.status).toBe(opts.invite ? 200 : 302);
  const location = new URL(
    opts.invite ? ((await start.json()) as { url: string }).url : start.headers.get("location")!,
  );
  const stateCookie = cookieFrom(start, "__Host-thq_oidc");
  expect(stateCookie).toBeTruthy();
  fake.expect(claims, location);
  const state = opts.tamperState ? "forged-state" : location.searchParams.get("state")!;
  const callbackUrl = `/auth/google/callback?code=auth-code&state=${encodeURIComponent(state)}`;
  opts.requestUrls?.push(callbackUrl);
  const res = await app.request(
    callbackUrl,
    { headers: { cookie: `__Host-thq_oidc=${stateCookie}` } },
    envBindings,
  );
  const session = cookieFrom(res, "__Host-thq_session");
  return { res, session: session || undefined };
}

export async function countRows(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function resetAccounts(): Promise<void> {
  for (const table of [
    "email_challenge",
    "session",
    "invite",
    "household_key",
    "person",
    "household_member",
    "user",
    "household",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
}

export async function seedHousehold(id: string, name = id): Promise<void> {
  await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
    .bind(id, name, new Date().toISOString())
    .run();
}

export async function seedUser(
  id: string,
  email: string,
  authSubject: string | null = null,
): Promise<void> {
  await env.DB.prepare("INSERT INTO user (id, email, auth_subject, created_at) VALUES (?, ?, ?, ?)")
    .bind(id, email, authSubject, new Date().toISOString())
    .run();
}

export async function seedMember(householdId: string, userId: string, role: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO household_member (household_id, user_id, role) VALUES (?, ?, ?)",
  )
    .bind(householdId, userId, role)
    .run();
}
