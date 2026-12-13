import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import { base64url } from "../../../src/server/oidc/tokens.js";
import { COSE_ALG_ES256, fromBase64url } from "../../../src/server/local-auth/webauthn.js";
import { EmailChallengeStore } from "../../../src/server/repos/email-challenge.js";
import { HouseholdInviteRepo } from "../../../src/server/repos/invite.js";
import { PasskeyStore } from "../../../src/server/repos/passkey.js";
import { SessionStore } from "../../../src/server/repos/session.js";
import { SESSION_COOKIE } from "../../../src/server/oidc/cookies.js";
import {
  ORIGIN,
  cookieFrom,
  resetAccounts,
  ring,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const RP_ID = new URL(ORIGIN).hostname;

type SentMail = { to: string; subject: string; text: string; html: string };

function makeEnv(sent: SentMail[], extra: Partial<AppBindings> = {}): AppBindings {
  return {
    DB: env.DB,
    APP_ORIGIN: ORIGIN,
    GOOGLE_CLIENT_ID: "google-client-id",
    GOOGLE_CLIENT_SECRET: "google-client-secret",
    PASSWORD_SIGN_IN: "on",
    PASSWORD_BREACH_CHECK: "off",
    SIGNUP_MODE: "invite_only",
    EMAIL_FROM: "no-reply@example.com",
    INGEST_DOMAIN: "example.com",
    EMAIL: {
      send: async (msg: { to: string; subject: string; text?: string; html?: string }) => {
        sent.push({
          to: msg.to,
          subject: msg.subject,
          text: msg.text ?? "",
          html: msg.html ?? "",
        });
        return { messageId: "m" };
      },
    },
    ...extra,
  } as unknown as AppBindings;
}

function app() {
  return createApp({ ring });
}

function postJson(path: string, body: unknown, cookie?: string): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    origin: ORIGIN,
    "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15",
  };
  if (cookie) headers.cookie = cookie;
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function sessionCookieFrom(res: Response): string {
  const tok = cookieFrom(res, SESSION_COOKIE);
  if (!tok) throw new Error("No session cookie returned");
  return `${SESSION_COOKIE}=${tok}`;
}

function extractSixDigitCode(subject: string): string {
  const m = subject.match(/(\d{3})\s+(\d{3})/);
  if (!m) throw new Error(`No 6-digit code in subject: ${subject}`);
  return `${m[1]}${m[2]}`;
}

function extractMagicToken(text: string): string {
  const m = text.match(/\/magic-signin(?:\?[^#\s]*)?#([A-Za-z0-9_-]+)/);
  if (!m) throw new Error(`No magic link token in text: ${text}`);
  return m[1]!;
}

async function seedOwner() {
  await seedHousehold("hh-a", "Badgers");
  await seedUser("u-owner", "owner@example.com");
  await seedMember("hh-a", "u-owner", "owner");
  return { householdId: "hh-a", userId: "u-owner" };
}

// ------------------------------------------------ WebAuthn test helpers

function cborHead(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
  return new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(new ArrayBuffer(len));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeCbor(val: unknown): Uint8Array {
  if (typeof val === "number") return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  if (typeof val === "string") {
    const bytes = new TextEncoder().encode(val);
    return concat(cborHead(3, bytes.length), bytes);
  }
  if (val instanceof Uint8Array) return concat(cborHead(2, val.length), val);
  if (val instanceof Map) {
    const parts: Uint8Array[] = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) parts.push(encodeCbor(k), encodeCbor(v));
    return concat(...parts);
  }
  throw new Error("Unsupported CBOR");
}

function p1363ToDer(sig: Uint8Array): Uint8Array {
  const enc = (raw: Uint8Array) => {
    let i = 0;
    while (i < raw.length - 1 && raw[i] === 0) i++;
    let s = raw.subarray(i);
    if (s[0]! & 0x80) s = concat(new Uint8Array([0x00]), s);
    return concat(new Uint8Array([0x02, s.length]), s);
  };
  const r = enc(sig.subarray(0, 32));
  const s = enc(sig.subarray(32, 64));
  return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
}

async function createPasskeyCredential(challenge: string) {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const coseKey = encodeCbor(
    new Map<number, unknown>([
      [1, 2],
      [3, COSE_ALG_ES256],
      [-1, 1],
      [-2, fromBase64url(jwk.x!)],
      [-3, fromBase64url(jwk.y!)],
    ]),
  );
  const credBytes = crypto.getRandomValues(new Uint8Array(16));
  const credId = base64url(credBytes);
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RP_ID)),
  );
  const authData = concat(
    rpIdHash,
    new Uint8Array([0x01 | 0x04 | 0x08 | 0x10 | 0x40, 0, 0, 0, 0]),
    new Uint8Array(16),
    new Uint8Array([0, credBytes.length]),
    credBytes,
    coseKey,
  );
  const attObj = encodeCbor(
    new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  return {
    keyPair,
    credId,
    credential: {
      id: credId,
      rawId: credId,
      type: "public-key" as const,
      response: {
        clientDataJSON: base64url(
          new TextEncoder().encode(
            JSON.stringify({ type: "webauthn.create", challenge, origin: ORIGIN }),
          ),
        ),
        attestationObject: base64url(attObj),
        transports: ["internal", "hybrid"],
      },
    },
  };
}

async function signPasskeyAssertion(
  keyPair: CryptoKeyPair,
  credId: string,
  challenge: string,
  signCount = 0,
) {
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RP_ID)),
  );
  const authData = concat(
    rpIdHash,
    new Uint8Array([
      0x01 | 0x04 | 0x10,
      (signCount >>> 24) & 0xff,
      (signCount >>> 16) & 0xff,
      (signCount >>> 8) & 0xff,
      signCount & 0xff,
    ]),
  );
  const clientDataBytes = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN }),
  );
  const signedData = concat(
    authData,
    new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes)),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keyPair.privateKey, signedData),
  );
  return {
    id: credId,
    rawId: credId,
    type: "public-key" as const,
    response: {
      clientDataJSON: base64url(clientDataBytes),
      authenticatorData: base64url(authData),
      signature: base64url(p1363ToDer(sig)),
      userHandle: null,
    },
  };
}

describe("email magic link / OTP and WebAuthn passkeys", () => {
  beforeEach(async () => {
    await resetAccounts();
    await env.DB.exec("DELETE FROM webauthn_challenge");
    await env.DB.exec("DELETE FROM user_passkey");
  });

  it("signs in via 6-digit email code and invalidates the paired magic link", async () => {
    const sent: SentMail[] = [];
    const bindings = makeEnv(sent);
    await seedOwner();

    const startRes = await app().fetch(
      postJson("/auth/email/start", { email: "owner@example.com", next: "/trips" }),
      bindings,
    );
    expect(startRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    const code = extractSixDigitCode(sent[0]!.subject);
    const magicToken = extractMagicToken(sent[0]!.text);

    const verifyRes = await app().fetch(
      postJson("/auth/email/verify", { email: "owner@example.com", code, next: "/trips" }),
      bindings,
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toEqual({ ok: true, next: "/trips" });
    const cookie = sessionCookieFrom(verifyRes);

    // Paired magic token from the same email is now consumed.
    const replayRes = await app().fetch(
      postJson("/auth/email/magic", { token: magicToken }),
      bindings,
    );
    expect(replayRes.status).toBe(400);

    // Session reports method = "email_code".
    const methodsRes = await app().fetch(
      new Request(`${ORIGIN}/api/account/sign-in-methods`, { headers: { cookie } }),
      bindings,
    );
    const info = (await methodsRes.json()) as {
      emailCode: { available: boolean };
      sessions: Array<{ method: string }>;
    };
    expect(info.emailCode.available).toBe(true);
    expect(info.sessions[0]?.method).toBe("email_code");
  });

  it("signs in via one-click magic link and redeems a pending invite without leaking to strangers", async () => {
    const sent: SentMail[] = [];
    const bindings = makeEnv(sent);
    const { householdId, userId } = await seedOwner();

    // 1. Uninvited stranger gets uniform 200, receives invite_required email (no magic link).
    const strangerRes = await app().fetch(
      postJson("/auth/email/start", { email: "stranger@example.com" }),
      bindings,
    );
    expect(strangerRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toMatch(/invite/i);
    expect(sent[0]!.text).not.toContain("/magic-signin#");

    // 2. Invited guest redeems via one-click magic link.
    const inviteRepo = new HouseholdInviteRepo(env.DB, {
      householdId,
      userId,
      role: "owner",
    });
    const created = await inviteRepo.create({ email: "guest@example.com", role: "admin" });
    const guestStart = await app().fetch(
      postJson("/auth/email/start", {
        email: "guest@example.com",
        name: "Guest",
        invite: created.token,
        next: "/checklist",
      }),
      bindings,
    );
    expect(guestStart.status).toBe(200);
    expect(sent).toHaveLength(2);
    const magicToken = extractMagicToken(sent[1]!.text);

    const magicRes = await app().fetch(
      postJson("/auth/email/magic", { token: magicToken, next: "/checklist" }),
      bindings,
    );
    expect(magicRes.status).toBe(200);
    expect(await magicRes.json()).toEqual({ ok: true, next: "/checklist" });
    const guestCookie = sessionCookieFrom(magicRes);

    // Guest is now a confirmed member of the household.
    const meRes = await app().fetch(
      new Request(`${ORIGIN}/api/me`, { headers: { cookie: guestCookie } }),
      bindings,
    );
    expect(meRes.status).toBe(200);
    expect((await meRes.json()) as { email: string; role: string }).toMatchObject({
      email: "guest@example.com",
      role: "admin",
    });
  });

  it("mails distinct refusal notices from /auth/email/start for revoked or mismatched invites", async () => {
    const sent: SentMail[] = [];
    const bindings = makeEnv(sent);
    const { householdId, userId } = await seedOwner();
    const inviteRepo = new HouseholdInviteRepo(env.DB, {
      householdId,
      userId,
      role: "owner",
    });

    const invite = await inviteRepo.create({ email: "guest@example.com", role: "viewer" });

    // Mismatched email
    const mismatchRes = await app().fetch(
      postJson("/auth/email/start", { email: "wrong@example.com", invite: invite.token }),
      bindings,
    );
    expect(mismatchRes.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("That Travel HQ invite was sent to a different email");
    expect(sent[0]!.text).not.toContain("/magic-signin#");

    // Revoked invite
    await inviteRepo.revoke(invite.id);
    const invalidRes = await app().fetch(
      postJson("/auth/email/start", { email: "guest@example.com", invite: invite.token }),
      bindings,
    );
    expect(invalidRes.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toBe("That Travel HQ invite link is no longer valid");
    expect(sent[1]!.text).not.toContain("/magic-signin#");
  });

  it("registers, renames, authenticates with, and guards removal of WebAuthn passkeys", async () => {
    const sent: SentMail[] = [];
    const bindings = makeEnv(sent);
    const { householdId, userId } = await seedOwner();
    const session = await new SessionStore(env.DB).create(userId, householdId, new Date(), {
      method: "email_code",
    });
    const cookie = `${SESSION_COOKIE}=${session.token}`;

    // 1. Request registration options
    const optRes = await app().fetch(
      postJson("/api/account/passkeys/options", {}, cookie),
      bindings,
    );
    expect(optRes.status).toBe(200);
    const { challengeId, options } = (await optRes.json()) as {
      challengeId: string;
      options: { challenge: string; rp: { id: string } };
    };
    expect(options.rp.id).toBe(RP_ID);

    // 2. Register a real P-256 passkey
    const built = await createPasskeyCredential(options.challenge);
    const verifyReg = await app().fetch(
      postJson(
        "/api/account/passkeys/verify",
        { challengeId, credential: built.credential },
        cookie,
      ),
      bindings,
    );
    expect(verifyReg.status).toBe(201);
    const { passkey } = (await verifyReg.json()) as { passkey: { id: string; name: string } };
    expect(passkey.name).toBe("Mac passkey");

    // 3. Rename passkey
    const renameRes = await app().fetch(
      new Request(`${ORIGIN}/api/account/passkeys/${passkey.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: ORIGIN, cookie },
        body: JSON.stringify({ name: "MacBook Touch ID" }),
      }),
      bindings,
    );
    expect(renameRes.status).toBe(200);

    // 4. Removing the ONLY durable method (no Google subject, no password) is refused with 409.
    const delRefused = await app().fetch(
      new Request(`${ORIGIN}/api/account/passkeys/${passkey.id}`, {
        method: "DELETE",
        headers: { origin: ORIGIN, cookie },
      }),
      bindings,
    );
    expect(delRefused.status).toBe(409);

    // 5. Sign in while signed out using the registered passkey!
    const authOptRes = await app().fetch(postJson("/auth/passkey/options", {}), bindings);
    expect(authOptRes.status).toBe(200);
    const authOpts = (await authOptRes.json()) as {
      challengeId: string;
      options: { challenge: string };
    };
    const assertion = await signPasskeyAssertion(
      built.keyPair,
      built.credId,
      authOpts.options.challenge,
      1,
    );
    const authVerifyRes = await app().fetch(
      postJson("/auth/passkey/verify", {
        challengeId: authOpts.challengeId,
        credential: assertion,
        next: "/trips",
      }),
      bindings,
    );
    expect(authVerifyRes.status).toBe(200);
    expect(await authVerifyRes.json()).toEqual({ ok: true, next: "/trips" });
    const passkeyCookie = sessionCookieFrom(authVerifyRes);

    // 6. Replaying the same challenge fails (400).
    const replay = await app().fetch(
      postJson("/auth/passkey/verify", {
        challengeId: authOpts.challengeId,
        credential: assertion,
      }),
      bindings,
    );
    expect(replay.status).toBe(400);

    // 7. Sign-in methods lists the renamed passkey with lastUsedAt + session method = "passkey".
    const listRes = await app().fetch(
      new Request(`${ORIGIN}/api/account/sign-in-methods`, {
        headers: { cookie: passkeyCookie },
      }),
      bindings,
    );
    const info = (await listRes.json()) as {
      passkeys: { items: Array<{ name: string; lastUsedAt: string | null }> };
      sessions: Array<{ method: string }>;
    };
    expect(info.passkeys.items[0]?.name).toBe("MacBook Touch ID");
    expect(info.passkeys.items[0]?.lastUsedAt).not.toBeNull();
    expect(info.sessions.some((s) => s.method === "passkey")).toBe(true);
  });

  it("purges expired email and WebAuthn challenges while preserving recent rate-limit history", async () => {
    const emailStore = new EmailChallengeStore(env.DB);
    const passkeyStore = new PasskeyStore(env.DB);
    const oldTime = new Date("2026-01-01T00:00:00.000Z");
    const recentTime = new Date("2026-01-03T11:30:00.000Z");
    const now = new Date("2026-01-03T12:00:00.000Z");

    await emailStore.issue({ email: "a@example.com", purpose: "signin", code: "111111" }, oldTime);
    await emailStore.issue(
      { email: "a@example.com", purpose: "signin", code: "222222" },
      recentTime,
    );
    await passkeyStore.issueChallenge({ purpose: "authenticate" }, oldTime);
    await passkeyStore.issueChallenge({ purpose: "authenticate" }, now);

    expect(await EmailChallengeStore.purgeExpired(env.DB, now)).toBe(1);
    expect(await PasskeyStore.purgeExpiredChallenges(env.DB, now)).toBe(1);
  });

  it("returns 503 from /auth/email/start when outbound email delivery fails", async () => {
    const sent: SentMail[] = [];
    const bindings = makeEnv(sent, {
      EMAIL: {
        send: async () => {
          const err = new Error("verified destination required") as Error & { code: string };
          err.code = "E_RECIPIENT_PLAN_RESTRICTED";
          throw err;
        },
      } as unknown as AppBindings["EMAIL"],
    });
    await seedOwner();

    const startRes = await app().fetch(
      postJson("/auth/email/start", { email: "owner@example.com", next: "/trips" }),
      bindings,
    );
    expect(startRes.status).toBe(503);
    expect(await startRes.json()).toMatchObject({ code: "email_delivery_failed" });
  });
});
