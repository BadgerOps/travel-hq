import type { Keyring } from "../crypto/envelope.js";
import { AccountStore, defaultHouseholdName, normalizeDisplayName } from "../repos/account.js";
import type { NewUser, UserRecord } from "../repos/account.js";
import { InviteRedemptionError, InviteStore } from "../repos/invite.js";
import type { Invite } from "../repos/invite.js";
import { isInstanceAdmin, signupMode } from "./config.js";
import type { AuthConfigEnv } from "./config.js";
import type { GoogleIdentity } from "./google.js";

/**
 * Why a verified Google identity was NOT signed in. Each maps to a short page
 * in routes/auth.ts; none of them create a session.
 *
 *  - invite_only: no account, no invite, SIGNUP_MODE=invite_only, not an
 *    Instance Admin. Guaranteed ZERO D1 writes on this path -- an uninvited
 *    stranger leaves no trace in the user table.
 *  - invite_invalid: the link's token is unknown, revoked, expired or used.
 *  - email_mismatch: the link was issued to a different address. This is
 *    what makes a forwarded invite link worthless to whoever it was forwarded to.
 *  - subject_mismatch: the account for this email is already pinned to a
 *    DIFFERENT Google account (#91) -- e.g. the address was deleted and
 *    re-registered. Never silently re-pinned.
 *  - email_not_authoritative: the step needed to grant access BY EMAIL
 *    (first-time linking, invite redemption, open signup, Instance Admin
 *    bootstrap), but
 *    Google's email claim does not prove current mailbox ownership -- see
 *    GoogleIdentity.emailAuthoritative. Fails closed, no writes.
 */
export type SignInRefusal =
  | "invite_only"
  | "invite_invalid"
  | "email_mismatch"
  | "subject_mismatch"
  | "email_not_authoritative";

export type SignInResult =
  | { ok: true; userId: string; activeHouseholdId: string | null }
  | { ok: false; reason: SignInRefusal };

export async function signInWithGoogle(opts: {
  db: D1Database;
  ring: Keyring;
  env: AuthConfigEnv;
  google: GoogleIdentity;
  /** SHA-256 hex of the invite token, from the signed state cookie. */
  inviteTokenHash?: string;
  now?: Date;
}): Promise<SignInResult> {
  const { db, ring, env, google } = opts;
  const now = opts.now ?? new Date();
  const accounts = new AccountStore(db);
  const displayName = normalizeDisplayName(google.name);
  const refuse = (reason: SignInRefusal): SignInResult => ({ ok: false, reason });

  // 1. The account: by pinned subject first, then by (normalised) email.
  let user: UserRecord | undefined = await accounts.findBySubject(google.sub);
  if (!user) {
    // Everything past a pinned-subject login acts on the EMAIL: linking an
    // existing account, redeeming an invite, open signup (which pins a new
    // account to this address -- and a stored address is what
    // INSTANCE_ADMIN_EMAILS and add-by-email later trust), and Instance
    // Admin bootstrap. So the email must be authoritative before any of
    // them, checked once here, ahead of every write.
    if (!google.emailAuthoritative) return refuse("email_not_authoritative");
    const byEmail = await accounts.findByEmail(google.email);
    if (byEmail) {
      if (byEmail.authSubject !== null && byEmail.authSubject !== google.sub)
        return refuse("subject_mismatch");
      if (byEmail.authSubject === null && !(await accounts.bindSubject(byEmail.id, google.sub))) {
        // Lost a race to pin it; whoever won must be this same subject.
        const reread = await accounts.findById(byEmail.id);
        if (reread?.authSubject !== google.sub) return refuse("subject_mismatch");
      }
      user = { ...byEmail, authSubject: google.sub };
    }
  }

  return admitVerifiedEmail({
    db,
    ring,
    env,
    email: google.email,
    emailAuthoritative: google.emailAuthoritative,
    user,
    newUser: { email: google.email, authSubject: google.sub, displayName },
    ...(opts.inviteTokenHash ? { inviteTokenHash: opts.inviteTokenHash } : {}),
    now,
  });
}

/**
 * Steps 2-4 of every sign-in, shared by Google and by local (email + code
 * verified) sign-up so the two can never disagree about who gets in:
 *
 *  2. an invite -- an explicit link checked strictly, or for a brand-new
 *     account the newest pending invite for its address;
 *  3. an existing account signs in as itself;
 *  4. a stranger: open signup, Instance Admin bootstrap, or refused.
 *
 * The CALLER has already proven `email`: Google's authoritative claim, or a
 * code mailed to it. `newUser` is what a new account is created with.
 */
export async function admitVerifiedEmail(opts: {
  db: D1Database;
  ring: Keyring;
  env: AuthConfigEnv;
  email: string;
  /** False only for a Google account whose email claim proves nothing (see GoogleIdentity). */
  emailAuthoritative: boolean;
  user: UserRecord | undefined;
  newUser: NewUser;
  inviteTokenHash?: string;
  now?: Date;
}): Promise<SignInResult> {
  const { db, ring, env, email, user, newUser } = opts;
  const now = opts.now ?? new Date();
  const accounts = new AccountStore(db);
  const invites = new InviteStore(db);
  const refuse = (reason: SignInRefusal): SignInResult => ({ ok: false, reason });

  // 2. The invite to redeem, if any. An explicit link is checked strictly;
  //    with no link, a brand-new account may still redeem the newest pending
  //    invite for its verified address -- the email match IS the authority,
  //    the token is only the delivery.
  let invite: Invite | undefined;
  if (opts.inviteTokenHash) {
    invite = await invites.findByTokenHash(opts.inviteTokenHash);
    if (!invite || invite.status !== "pending") return refuse("invite_invalid");
    if (invite.email !== email) return refuse("email_mismatch");
  } else if (!user) {
    invite = await invites.latestPendingForEmail(email, now);
  }

  if (invite) {
    // Redemption is authorized by the email match alone -- so a PINNED
    // account redeeming a link needs an authoritative email too.
    if (!opts.emailAuthoritative) return refuse("email_not_authoritative");
    try {
      const redeemed = await invites.redeem(
        invite,
        user ? { existing: user } : { newUser },
        email,
        ring,
        now,
        env.INGEST_DOMAIN,
      );
      if (user) await accounts.fillDisplayName(user.id, newUser.displayName);
      return { ok: true, userId: redeemed.userId, activeHouseholdId: redeemed.householdId };
    } catch (err) {
      if (err instanceof InviteRedemptionError) {
        return refuse(err.reason === "email_mismatch" ? "email_mismatch" : "invite_invalid");
      }
      throw err;
    }
  }

  // 3. An existing account signs in as itself.
  if (user) {
    await accounts.fillDisplayName(user.id, newUser.displayName);
    const memberships = await accounts.memberships(user.id);
    // A default for the switcher, not an authorization: every request
    // re-checks membership, and the client may select another.
    return { ok: true, userId: user.id, activeHouseholdId: memberships[0]?.id ?? null };
  }

  // 4. A stranger.
  if (signupMode(env) === "open") {
    const created = await accounts.createHousehold(
      { newUser },
      defaultHouseholdName(newUser.displayName, email),
      ring,
      now,
      env.INGEST_DOMAIN,
    );
    return { ok: true, userId: created.userId, activeHouseholdId: created.householdId };
  }
  if (isInstanceAdmin(env, email)) {
    // An operator needs an account to issue create_household invites from,
    // but gets no household until they found or join one.
    const created = await accounts.createUser(newUser, now);
    return { ok: true, userId: created.id, activeHouseholdId: null };
  }
  return refuse("invite_only");
}

export type NewAccountAdmissionRefusal = "invite_only" | "invite_invalid" | "email_mismatch";

export type NewAccountAdmission =
  | { admitted: true }
  | { admitted: false; reason: NewAccountAdmissionRefusal };

/**
 * Whether a NEW account for `email` (or an explicit invite link) would be let
 * in -- the same rules as admitVerifiedEmail's steps 2 and 4, without writing
 * anything. Local sign-up and email-code start use it to choose which email to
 * send, so a refusal is told to the mailbox owner and never to whoever typed
 * the address.
 */
export async function checkNewAccountAdmission(opts: {
  db: D1Database;
  env: AuthConfigEnv;
  email: string;
  inviteTokenHash?: string;
  now?: Date;
}): Promise<NewAccountAdmission> {
  const now = opts.now ?? new Date();
  const invites = new InviteStore(opts.db);
  if (opts.inviteTokenHash) {
    const invite = await invites.findByTokenHash(opts.inviteTokenHash, now);
    if (!invite || invite.status !== "pending") {
      return { admitted: false, reason: "invite_invalid" };
    }
    if (invite.email !== opts.email) {
      return { admitted: false, reason: "email_mismatch" };
    }
    return { admitted: true };
  }
  if (await invites.latestPendingForEmail(opts.email, now)) return { admitted: true };
  if (signupMode(opts.env) === "open" || isInstanceAdmin(opts.env, opts.email)) {
    return { admitted: true };
  }
  return { admitted: false, reason: "invite_only" };
}

/** Boolean convenience wrapper around checkNewAccountAdmission. */
export async function wouldAdmitNewAccount(opts: {
  db: D1Database;
  env: AuthConfigEnv;
  email: string;
  inviteTokenHash?: string;
  now?: Date;
}): Promise<boolean> {
  return (await checkNewAccountAdmission(opts)).admitted;
}
