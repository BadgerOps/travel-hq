import { buildEmail, friendlyDeliveryError, resolveFromEmail } from "./invites.js";
import type { EmailDeliveryResult, InviteEmailEnv, RenderedEmail } from "./invites.js";

/**
 * Account emails for local (email + password) sign-in. Sign-up always answers
 * "check your email", whoever typed the address; WHICH email arrives is how
 * the mailbox owner -- and only they -- learns whether a code was needed, an
 * account already exists, or an invite is required. That keeps the sign-up
 * form from being an account-existence oracle.
 */
export type AuthEmailPayload =
  | { kind: "signup_code"; to: string; code: string; appUrl: string }
  | { kind: "add_password_code"; to: string; code: string; appUrl: string }
  | { kind: "already_registered"; to: string; appUrl: string }
  | { kind: "invite_required"; to: string; appUrl: string }
  | { kind: "invite_invalid"; to: string; appUrl: string }
  | { kind: "email_mismatch"; to: string; appUrl: string }
  | { kind: "reset_code"; to: string; code: string; appUrl: string }
  | { kind: "signin_code"; to: string; code: string; magicUrl: string; appUrl: string };

const IGNORE = "If you didn't ask for this, you can safely ignore this email.";

function spaced(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function renderAuthEmail(payload: AuthEmailPayload): RenderedEmail {
  switch (payload.kind) {
    case "signup_code":
      return buildEmail({
        subject: `${spaced(payload.code)} is your Travel HQ verification code`,
        preheader: `Enter ${spaced(payload.code)} to finish creating your Travel HQ account.`,
        eyebrow: "Verify your email",
        heading: "Finish creating your account",
        intro:
          "Enter this code on the Travel HQ sign-up screen to confirm your email address. It expires in 15 minutes.",
        facts: [{ label: "Verification code", value: spaced(payload.code) }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `This code works once. ${IGNORE}`,
        footer: IGNORE,
      });
    case "add_password_code":
      return buildEmail({
        subject: `${spaced(payload.code)} is your Travel HQ verification code`,
        preheader: `Enter ${spaced(payload.code)} to add a password to your Travel HQ account.`,
        eyebrow: "Verify your email",
        heading: "Add a password to your account",
        intro:
          "Someone asked to add a password to the Travel HQ account for this address, which has none yet. Enter this code to confirm. It expires in 15 minutes.",
        facts: [{ label: "Verification code", value: spaced(payload.code) }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `This code works once. If this wasn't you, ignore this email: your account is unchanged.`,
        footer: IGNORE,
      });
    case "already_registered":
      return buildEmail({
        subject: "You already have a Travel HQ account",
        preheader: "Someone tried to create a Travel HQ account with this address.",
        eyebrow: "Account notice",
        heading: "You already have an account",
        intro:
          "Someone tried to create a new Travel HQ account with this email address, but it already has one with a password. Sign in instead, or reset your password if you've forgotten it.",
        facts: [{ label: "Account", value: payload.to }],
        ctaLabel: "Sign in to Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `No new account was created. ${IGNORE}`,
        footer: IGNORE,
      });
    case "invite_required":
      return buildEmail({
        subject: "Travel HQ needs an invite to sign up",
        preheader: "This Travel HQ only lets invited people create accounts.",
        eyebrow: "Invite needed",
        heading: "Sign-up needs an invite",
        intro:
          "Someone tried to create a Travel HQ account with this email address, but this Travel HQ is invite-only. Ask a household owner to invite this address, then open the link in their invite email.",
        facts: [{ label: "Email", value: payload.to }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `No account was created. ${IGNORE}`,
        footer: IGNORE,
      });
    case "invite_invalid":
      return buildEmail({
        subject: "That Travel HQ invite link is no longer valid",
        preheader:
          "The invite link used to sign up has expired, been revoked, or already been used.",
        eyebrow: "Invite link expired",
        heading: "This invite link can't be used",
        intro:
          "Someone tried to sign up for Travel HQ with this email address using an invite link that has expired, been revoked, or already been used. Ask whoever sent the invite for a new link.",
        facts: [{ label: "Email", value: payload.to }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `No account was created. ${IGNORE}`,
        footer: IGNORE,
      });
    case "email_mismatch":
      return buildEmail({
        subject: "That Travel HQ invite was sent to a different email",
        preheader: "The invite link used to sign up was issued to another email address.",
        eyebrow: "Email didn't match",
        heading: "Invite sent to another email",
        intro:
          "Someone tried to sign up for Travel HQ with this email address using an invite link issued to a different address. Open the invite link and sign up with the email address the invite was sent to, or ask for a new invite to this address.",
        facts: [{ label: "Email", value: payload.to }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `No account was created. ${IGNORE}`,
        footer: IGNORE,
      });
    case "reset_code":
      return buildEmail({
        subject: `${spaced(payload.code)} is your Travel HQ password reset code`,
        preheader: `Enter ${spaced(payload.code)} to choose a new Travel HQ password.`,
        eyebrow: "Password reset",
        heading: "Reset your password",
        intro:
          "Enter this code on the Travel HQ password reset screen to choose a new password. It expires in 15 minutes. Resetting signs you out on every other device.",
        facts: [{ label: "Reset code", value: spaced(payload.code) }],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `This code works once. If you didn't ask to reset your password, ignore this email: your password is unchanged.`,
        footer: IGNORE,
      });
    case "signin_code":
      return buildEmail({
        subject: `${spaced(payload.code)} is your Travel HQ sign-in code`,
        preheader: `Click to sign in to Travel HQ, or enter ${spaced(payload.code)}.`,
        eyebrow: "One-time sign-in",
        heading: "Sign in to Travel HQ",
        intro:
          "Use the button below to sign in right away, or enter this 6-digit code in the browser tab you already have open. It expires in 15 minutes.",
        facts: [{ label: "Sign-in code", value: spaced(payload.code) }],
        ctaLabel: "Sign in to Travel HQ",
        ctaUrl: payload.magicUrl,
        footnote: `This link and code work once. ${IGNORE}`,
        footer: IGNORE,
      });
  }
}

/** Sends an account email; never throws (delivery is reported, not raised). */
export async function sendAuthEmail(
  env: InviteEmailEnv,
  payload: AuthEmailPayload,
): Promise<EmailDeliveryResult> {
  if (!env.EMAIL) return { status: "skipped", reason: "Outbound email binding is not configured" };
  const fromEmail = resolveFromEmail(env);
  if (!fromEmail) return { status: "skipped", reason: "Sender email address is not configured" };
  const rendered = renderAuthEmail(payload);
  try {
    await env.EMAIL.send({
      from: { name: "Travel HQ", email: fromEmail },
      to: payload.to,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    return { status: "sent" };
  } catch (err) {
    const reason = friendlyDeliveryError(err);
    // Recipient and code deliberately omitted from the log.
    console.warn(`[email] failed to send ${payload.kind} email: ${reason}`);
    return { status: "failed", reason };
  }
}
