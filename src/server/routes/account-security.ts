import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { AccountStore } from "../repos/account.js";
import { ConflictError, ValidationError } from "../repos/base.js";
import { SessionStore } from "../repos/session.js";
import { googleEnabled, passwordSignInEnabled } from "../oidc/config.js";
import {
  MAX_PASSWORD_CHARS,
  PASSWORD_PROBLEM_MESSAGES,
  hashPassword,
  passwordProblem,
  verifyPassword,
} from "../local-auth/password.js";
import { readJsonBody } from "./request.js";

/**
 * Settings › Sign-in methods: the caller's own credentials and sessions, and
 * nobody else's. Mounted under /api/account (account-level: authenticated, no
 * household needed; JSON-only and origin-checked by index.ts).
 *
 *   GET    /api/account/sign-in-methods
 *   PUT    /api/account/password                 { currentPassword?, newPassword }
 *   DELETE /api/account/password                 (only while Google is linked)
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

/** Credentials and sessions only exist for Travel HQ's own sign-in, not Access or the dev bypass. */
function sessionPrincipal(c: Context<AppEnv>) {
  const principal = c.get("principal");
  if (principal.via !== "session" || !principal.sessionId) {
    throw new ValidationError("Sign-in methods are managed by this deployment's identity provider");
  }
  return { userId: principal.userId, sessionId: principal.sessionId };
}

accountSecurity.get("/sign-in-methods", async (c) => {
  const principal = c.get("principal");
  const db = c.get("db");
  const creds = await new AccountStore(db).credentialsById(principal.userId);
  const sessions =
    principal.via === "session" ? await new SessionStore(db).listForUser(principal.userId) : [];
  return c.json({
    email: principal.email,
    google: { available: googleEnabled(c.env), linked: creds?.authSubject != null },
    password: {
      available: passwordSignInEnabled(c.env),
      set: creds?.passwordHash != null,
      updatedAt: creds?.passwordUpdatedAt ?? null,
    },
    sessions: sessions.map((s) => ({ ...s, current: s.id === principal.sessionId })),
  });
});

accountSecurity.put("/password", async (c) => {
  const { userId, sessionId } = sessionPrincipal(c);
  if (!passwordSignInEnabled(c.env)) throw new ValidationError("Password sign-in is turned off on this Travel HQ");
  const input = setPasswordSchema.safeParse(await readJsonBody(c.req.raw));
  if (!input.success) return c.json({ error: "Invalid request", details: input.error.issues }, 400);
  const accounts = new AccountStore(c.get("db"));
  const creds = await accounts.credentialsById(userId);
  if (!creds) throw new ValidationError("Account not found");
  // Changing a password needs the old one: a session left open on a shared
  // computer must not be enough to lock its owner out. Adding a first
  // password to a Google-only account needs only the session.
  if (creds.passwordHash && !(await verifyPassword(input.data.currentPassword ?? "", creds.passwordHash))) {
    return c.json({ error: "Your current password is incorrect.", code: "wrong_current_password" }, 400);
  }
  const problem = await passwordProblem(input.data.newPassword, c.env, c.get("breachFetch"));
  if (problem) return c.json({ error: PASSWORD_PROBLEM_MESSAGES[problem], code: `password_${problem}` }, 400);
  await accounts.setPasswordHash(userId, await hashPassword(input.data.newPassword));
  // Everywhere else is signed out; this browser stays signed in.
  await new SessionStore(c.get("db")).revokeAllForUser(userId, sessionId);
  return c.body(null, 204);
});

accountSecurity.delete("/password", async (c) => {
  const { userId } = sessionPrincipal(c);
  const accounts = new AccountStore(c.get("db"));
  const creds = await accounts.credentialsById(userId);
  if (!creds?.passwordHash) return c.body(null, 204);
  // Never leave an account with no way in.
  if (!creds.authSubject || !googleEnabled(c.env)) {
    throw new ConflictError("Link Google before removing your password, so you can still sign in.");
  }
  await accounts.clearPassword(userId);
  return c.body(null, 204);
});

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
