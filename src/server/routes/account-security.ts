import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { AccountStore } from "../repos/account.js";
import { ConflictError, ValidationError } from "../repos/base.js";
import { MAX_PASSKEY_NAME_CHARS, PasskeyStore, normalizePasskeyName } from "../repos/passkey.js";
import { SessionStore } from "../repos/session.js";
import {
  appOrigin,
  appSessionsEnabled,
  googleEnabled,
  outboundEmailConfigured,
  passwordSignInEnabled,
} from "../oidc/config.js";
import { base64url } from "../oidc/tokens.js";
import {
  MAX_PASSWORD_CHARS,
  PASSWORD_PROBLEM_MESSAGES,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../local-auth/password.js";
import {
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  WebAuthnError,
  defaultPasskeyName,
  rpIdFromOrigin,
  verifyRegistrationResponse,
} from "../local-auth/webauthn.js";
import { readJsonBody } from "./request.js";

/**
 * You › Sign-in methods: the caller's own credentials, passkeys, and active
 * sessions, and nobody else's. Mounted under /api/account (account-level:
 * authenticated, no household needed; JSON-only and origin-checked by index.ts).
 *
 *   GET    /api/account/sign-in-methods
 *   PUT    /api/account/password                 { currentPassword?, newPassword }
 *   DELETE /api/account/password                 (requires Google or a passkey)
 *   POST   /api/account/passkeys/options         {}
 *   POST   /api/account/passkeys/verify          { challengeId, name?, credential }
 *   PATCH  /api/account/passkeys/:id             { name }
 *   DELETE /api/account/passkeys/:id             (requires another way in)
 *   DELETE /api/account/sessions/:id
 *   POST   /api/account/sessions/sign-out-others
 */
export const accountSecurity = new Hono<AppEnv>();

const setPasswordSchema = z
  .object({
    currentPassword: z.string().max(MAX_PASSWORD_CHARS).optional(),
    newPassword: z.string().min(1).max(MAX_PASSWORD_CHARS),
  })
  .strict();

const verifyPasskeyRegSchema = z
  .object({
    challengeId: z.string().min(1).max(128),
    name: z.string().max(MAX_PASSKEY_NAME_CHARS).optional(),
    credential: z
      .object({
        id: z.string().min(1).max(1500),
        rawId: z.string().max(1500).optional(),
        type: z.literal("public-key"),
        response: z
          .object({
            clientDataJSON: z.string().min(1).max(4096),
            attestationObject: z.string().min(1).max(16_384),
            transports: z.array(z.string().max(32)).max(8).optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

const renamePasskeySchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_PASSKEY_NAME_CHARS),
  })
  .strict();

/** Credentials and sessions only exist for Travel HQ's own sign-in, not Access or the dev bypass. */
function sessionPrincipal(c: Context<AppEnv>) {
  const principal = c.get("principal");
  if (principal.via !== "session" || !principal.sessionId) {
    throw new ValidationError("Sign-in methods are managed by this deployment's identity provider");
  }
  return {
    userId: principal.userId,
    sessionId: principal.sessionId,
    email: principal.email,
    displayName: principal.displayName,
  };
}

accountSecurity.get("/sign-in-methods", async (c) => {
  const principal = c.get("principal");
  const db = c.get("db");
  const creds = await new AccountStore(db).credentialsById(principal.userId);
  const sessions =
    principal.via === "session" ? await new SessionStore(db).listForUser(principal.userId) : [];
  const passkeys =
    principal.via === "session" ? await new PasskeyStore(db).listForUser(principal.userId) : [];
  const passwordOn = passwordSignInEnabled(c.env);
  return c.json({
    email: principal.email,
    google: { available: googleEnabled(c.env), linked: creds?.authSubject != null },
    password: {
      available: passwordOn,
      set: creds?.passwordHash != null,
      updatedAt: creds?.passwordUpdatedAt ?? null,
    },
    emailCode: { available: passwordOn && outboundEmailConfigured(c.env) },
    passkeys: { available: appSessionsEnabled(c.env), items: passkeys },
    sessions: sessions.map((s) => ({ ...s, current: s.id === principal.sessionId })),
  });
});

accountSecurity.put("/password", async (c) => {
  const { userId, sessionId } = sessionPrincipal(c);
  if (!passwordSignInEnabled(c.env)) {
    throw new ValidationError("Password sign-in is turned off on this Travel HQ");
  }
  const input = setPasswordSchema.safeParse(await readJsonBody(c.req.raw));
  if (!input.success) return c.json({ error: "Invalid request", details: input.error.issues }, 400);
  const accounts = new AccountStore(c.get("db"));
  const creds = await accounts.credentialsById(userId);
  if (!creds) throw new ValidationError("Account not found");
  // Changing a password needs the old one: a session left open on a shared
  // computer must not be enough to lock its owner out. Adding a first
  // password to a Google-only / passwordless account needs only the session.
  if (
    creds.passwordHash &&
    !(await verifyPassword(input.data.currentPassword ?? "", creds.passwordHash))
  ) {
    return c.json(
      { error: "Your current password is incorrect.", code: "wrong_current_password" },
      400,
    );
  }
  const problem = await passwordProblem(input.data.newPassword, c.env, c.get("breachFetch"));
  if (problem) {
    return c.json({ error: PASSWORD_PROBLEM_MESSAGES[problem], code: `password_${problem}` }, 400);
  }
  await accounts.setPasswordHash(userId, await hashPassword(input.data.newPassword));
  // Everywhere else is signed out; this browser stays signed in.
  await new SessionStore(c.get("db")).revokeAllForUser(userId, sessionId);
  return c.body(null, 204);
});

accountSecurity.delete("/password", async (c) => {
  const { userId } = sessionPrincipal(c);
  const db = c.get("db");
  const accounts = new AccountStore(db);
  const creds = await accounts.credentialsById(userId);
  if (!creds?.passwordHash) return c.body(null, 204);
  const hasGoogle = Boolean(creds.authSubject && googleEnabled(c.env));
  const passkeyCount = await new PasskeyStore(db).countForUser(userId);
  // Never leave an account with no durable credential (Google or passkey).
  if (!hasGoogle && passkeyCount === 0) {
    throw new ConflictError(
      "Link Google or add a passkey before removing your password, so you can still sign in.",
    );
  }
  await accounts.clearPassword(userId);
  return c.body(null, 204);
});

// ------------------------------------------------------------------ passkeys

accountSecurity.post("/passkeys/options", async (c) => {
  const { userId, email, displayName } = sessionPrincipal(c);
  if (!appSessionsEnabled(c.env)) {
    throw new ValidationError("Passkeys are not enabled on this Travel HQ");
  }
  // Consume the JSON body (index.ts enforces application/json on POST).
  await readJsonBody(c.req.raw);

  const db = c.get("db");
  const store = new PasskeyStore(db);
  const existing = await store.listForUser(userId);
  const issued = await store.issueChallenge({ purpose: "register", userId });
  const origin = appOrigin(c.env, c.req.raw);
  const rpId = rpIdFromOrigin(origin);

  return c.json({
    challengeId: issued.id,
    options: {
      challenge: issued.challenge,
      rp: { id: rpId, name: "Travel HQ" },
      user: {
        id: base64url(new TextEncoder().encode(userId)),
        name: email,
        displayName: displayName ?? email,
      },
      pubKeyCredParams: [
        { type: "public-key", alg: COSE_ALG_ES256 },
        { type: "public-key", alg: COSE_ALG_RS256 },
      ],
      timeout: 60_000,
      attestation: "none",
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "preferred",
      },
      excludeCredentials: existing.map((p) => ({
        type: "public-key",
        id: p.credentialId,
        ...(p.transports.length > 0 ? { transports: p.transports } : {}),
      })),
    },
  });
});

accountSecurity.post("/passkeys/verify", async (c) => {
  const { userId } = sessionPrincipal(c);
  if (!appSessionsEnabled(c.env)) {
    throw new ValidationError("Passkeys are not enabled on this Travel HQ");
  }
  const input = verifyPasskeyRegSchema.safeParse(await readJsonBody(c.req.raw));
  if (!input.success) return c.json({ error: "Invalid request", details: input.error.issues }, 400);

  const db = c.get("db");
  const store = new PasskeyStore(db);
  const consumed = await store.consumeChallenge(input.data.challengeId, "register", userId);
  if (!consumed) {
    return c.json(
      { error: "That passkey setup expired. Try adding it again.", code: "invalid_challenge" },
      400,
    );
  }

  const origin = appOrigin(c.env, c.req.raw);
  let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verified = await verifyRegistrationResponse({
      credential: input.data.credential,
      expectedChallengeHash: consumed.challengeHash,
      expectedOrigin: origin,
      expectedRpId: rpIdFromOrigin(origin),
    });
  } catch (err) {
    if (err instanceof WebAuthnError) {
      return c.json(
        { error: "We couldn't verify this passkey. Try again.", code: "passkey_invalid" },
        400,
      );
    }
    throw err;
  }

  if (await store.findByCredentialId(verified.credentialId)) {
    throw new ConflictError("This passkey is already registered.");
  }

  const fallbackName = defaultPasskeyName(c.req.header("user-agent") ?? null);
  const name = normalizePasskeyName(input.data.name, fallbackName);
  const passkey = await store.create({
    userId,
    credentialId: verified.credentialId,
    publicKeyCose: verified.publicKeyCose,
    algorithm: verified.algorithm,
    signCount: verified.signCount,
    transports: verified.transports,
    backedUp: verified.backedUp,
    name,
  });
  return c.json({ passkey }, 201);
});

accountSecurity.patch("/passkeys/:id", async (c) => {
  const { userId } = sessionPrincipal(c);
  const input = renamePasskeySchema.safeParse(await readJsonBody(c.req.raw));
  if (!input.success) return c.json({ error: "Invalid request", details: input.error.issues }, 400);
  const name = normalizePasskeyName(input.data.name, "Passkey");
  const updated = await new PasskeyStore(c.get("db")).rename(userId, c.req.param("id"), name);
  return updated
    ? c.json({ id: c.req.param("id"), name })
    : c.json({ error: "Passkey not found" }, 404);
});

accountSecurity.delete("/passkeys/:id", async (c) => {
  const { userId } = sessionPrincipal(c);
  const db = c.get("db");
  const store = new PasskeyStore(db);
  const creds = await new AccountStore(db).credentialsById(userId);
  const hasGoogle = Boolean(creds?.authSubject && googleEnabled(c.env));
  const hasPassword = Boolean(creds?.passwordHash && passwordSignInEnabled(c.env));
  const count = await store.countForUser(userId);
  if (!hasGoogle && !hasPassword && count <= 1) {
    throw new ConflictError(
      "Set a password or link Google before removing your last passkey, so you can still sign in.",
    );
  }
  const removed = await store.remove(userId, c.req.param("id"));
  return removed ? c.body(null, 204) : c.json({ error: "Passkey not found" }, 404);
});

// ------------------------------------------------------------------ sessions

accountSecurity.delete("/sessions/:id", async (c) => {
  const { userId } = sessionPrincipal(c);
  const revoked = await new SessionStore(c.get("db")).revokeById(userId, c.req.param("id"));
  return revoked ? c.body(null, 204) : c.json({ error: "Session not found" }, 404);
});

accountSecurity.post("/sessions/sign-out-others", async (c) => {
  const { userId, sessionId } = sessionPrincipal(c);
  await new SessionStore(c.get("db")).revokeAllForUser(userId, sessionId);
  return c.body(null, 204);
});
