/**
 * Transactional invite emails sent through Cloudflare's native `send_email`
 * binding (`env.EMAIL`). Never throws out of an HTTP invite route: creating
 * the invite in D1 is primary, and email delivery reports a structured status
 * (`sent` | `skipped` | `failed`) so the UI can confirm delivery or fall back
 * gracefully to copy-and-share links.
 */

export type OutboundEmailSender = {
  send(builder: {
    from: string | { name: string; email: string };
    to: string | { name: string; email: string };
    replyTo?: string | { name: string; email: string };
    subject: string;
    text: string;
    html: string;
  }): Promise<unknown>;
};

export type EmailDeliveryResult =
  | { status: "sent"; messageId?: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string };

export type InviteEmailEnv = {
  EMAIL?: OutboundEmailSender;
  EMAIL_FROM?: string;
  INGEST_DOMAIN?: string;
};

export type InviteEmailPayload =
  | {
      kind: "join_household";
      to: string;
      householdName: string;
      role: "admin" | "viewer" | "owner";
      inviterName: string | null;
      inviterEmail: string;
      inviteUrl: string;
      expiresAt: string;
    }
  | {
      kind: "direct_member";
      to: string;
      householdName: string;
      role: "admin" | "viewer" | "owner";
      inviterName: string | null;
      inviterEmail: string;
      appUrl: string;
    }
  | {
      kind: "create_household";
      to: string;
      householdName: string | null;
      inviterName: string | null;
      inviterEmail: string;
      inviteUrl: string;
      expiresAt: string;
    }
  | {
      kind: "trip_member";
      to: string;
      tripTitle: string;
      tripDestination: string | null;
      tripDates: string | null;
      role: "editor" | "viewer";
      inviterName: string | null;
      inviterEmail: string;
      tripUrl: string;
    };

export type RenderedEmail = {
  subject: string;
  text: string;
  html: string;
};

const FROM_NAME = "Travel HQ";

/** Resolve the sender address from EMAIL_FROM or invites@<INGEST_DOMAIN>. */
export function resolveFromEmail(
  env: Pick<InviteEmailEnv, "EMAIL_FROM" | "INGEST_DOMAIN">,
): string | null {
  const explicit = env.EMAIL_FROM?.trim();
  if (explicit) return explicit;
  const domain = env.INGEST_DOMAIN?.trim().replace(/^@+/, "");
  if (domain) return `invites@${domain}`;
  return null;
}

/**
 * Render an invite email into subject, plain text, and responsive HTML.
 * Exported directly so unit tests can inspect escaping and content without
 * needing a Cloudflare Email binding.
 */
export function renderInviteEmail(payload: InviteEmailPayload): RenderedEmail {
  const inviter = formatInviter(payload.inviterName, payload.inviterEmail);

  switch (payload.kind) {
    case "join_household": {
      const role = householdRoleCopy(payload.role);
      const expires = formatExpiryDate(payload.expiresAt);
      const subject = `You're invited to join ${payload.householdName} on Travel HQ`;
      return buildEmail({
        subject,
        preheader: `${inviter} invited you to join ${payload.householdName} on Travel HQ.`,
        eyebrow: "Household invitation",
        heading: `Join ${payload.householdName} on Travel HQ`,
        intro: `${inviter} invited you to join the ${payload.householdName} family group on Travel HQ — one shared place for trips, confirmation emails, itineraries, and packing checklists.`,
        facts: [
          { label: "Family group", value: payload.householdName },
          { label: "Your role", value: `${role.label} — ${role.summary}` },
          { label: "Invited by", value: inviter },
          { label: "Link expires", value: expires },
        ],
        ctaLabel: "Accept invitation",
        ctaUrl: payload.inviteUrl,
        footnote: `Sign in with Google, or create a Travel HQ account, using ${payload.to} to accept this invitation. This link works once and expires on ${expires}.`,
      });
    }

    case "direct_member": {
      const role = householdRoleCopy(payload.role);
      const subject = `You've been added to ${payload.householdName} on Travel HQ`;
      return buildEmail({
        subject,
        preheader: `${inviter} added you to ${payload.householdName} on Travel HQ.`,
        eyebrow: "Welcome to Travel HQ",
        heading: `You're part of ${payload.householdName}`,
        intro: `${inviter} added you to the ${payload.householdName} family group on Travel HQ so you can follow upcoming trips, itineraries, confirmations, and checklists together.`,
        facts: [
          { label: "Family group", value: payload.householdName },
          { label: "Your role", value: `${role.label} — ${role.summary}` },
          { label: "Added by", value: inviter },
        ],
        ctaLabel: "Open Travel HQ",
        ctaUrl: payload.appUrl,
        footnote: `Sign in with Google, or with your email and a password, using ${payload.to} whenever you're ready.`,
      });
    }

    case "create_household": {
      const groupTitle = payload.householdName || "your family group";
      const expires = formatExpiryDate(payload.expiresAt);
      const subject = payload.householdName
        ? `You're invited to set up ${payload.householdName} on Travel HQ`
        : "You're invited to start your family Travel HQ";
      return buildEmail({
        subject,
        preheader: `${inviter} invited you to create ${groupTitle} on Travel HQ.`,
        eyebrow: "Travel HQ invitation",
        heading: payload.householdName
          ? `Set up ${payload.householdName} on Travel HQ`
          : "Start your family Travel HQ",
        intro: `${inviter} invited you to create your own family workspace on Travel HQ — keep flights, hotels, forwarded confirmations, day-by-day itineraries, and checklists organized in one place.`,
        facts: [
          ...(payload.householdName
            ? [{ label: "Family group", value: payload.householdName }]
            : []),
          { label: "Your role", value: "Owner — manage your household, trips, and family members" },
          { label: "Invited by", value: inviter },
          { label: "Link expires", value: expires },
        ],
        ctaLabel: "Accept invitation",
        ctaUrl: payload.inviteUrl,
        footnote: `Sign in with Google, or create a Travel HQ account, using ${payload.to} to create your household. This link works once and expires on ${expires}.`,
      });
    }

    case "trip_member": {
      const roleText =
        payload.role === "editor"
          ? "Editor — can view and edit bookings on this trip"
          : "Viewer — can view the trip itinerary and shared details";
      const subject = `You're invited to "${payload.tripTitle}" on Travel HQ`;
      return buildEmail({
        subject,
        preheader: `${inviter} shared "${payload.tripTitle}" with you on Travel HQ.`,
        eyebrow: "Trip invitation",
        heading: payload.tripTitle,
        intro: `${inviter} invited you to collaborate on "${payload.tripTitle}" in Travel HQ.`,
        facts: [
          { label: "Trip", value: payload.tripTitle },
          ...(payload.tripDestination
            ? [{ label: "Destination", value: payload.tripDestination }]
            : []),
          ...(payload.tripDates ? [{ label: "Dates", value: payload.tripDates }] : []),
          { label: "Access", value: roleText },
          { label: "Invited by", value: inviter },
        ],
        ctaLabel: "View trip",
        ctaUrl: payload.tripUrl,
        footnote: `Sign in with Google, or with your email and a password, using ${payload.to} to open this trip.`,
      });
    }
  }
}

/**
 * Send an invite email if `env.EMAIL` and a sender address are configured.
 * Catches provider failures so invite creation is never blocked by mail setup.
 */
export async function sendInviteEmail(
  env: InviteEmailEnv,
  payload: InviteEmailPayload,
): Promise<EmailDeliveryResult> {
  if (!env.EMAIL) {
    return { status: "skipped", reason: "Outbound email binding is not configured" };
  }
  const fromEmail = resolveFromEmail(env);
  if (!fromEmail) {
    return { status: "skipped", reason: "Sender email address is not configured" };
  }
  const rendered = renderInviteEmail(payload);
  try {
    const result = await env.EMAIL.send({
      from: { name: FROM_NAME, email: fromEmail },
      to: payload.to,
      replyTo: {
        name: payload.inviterName?.trim() || FROM_NAME,
        email: payload.inviterEmail,
      },
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    const messageId =
      result &&
      typeof result === "object" &&
      "messageId" in result &&
      typeof (result as { messageId?: unknown }).messageId === "string"
        ? (result as { messageId: string }).messageId
        : undefined;
    return messageId ? { status: "sent", messageId } : { status: "sent" };
  } catch (err) {
    const reason = friendlyDeliveryError(err);
    // Recipient deliberately omitted: production logs are fully sampled and
    // an invitee's address is personal data. The kind + reason is enough to
    // diagnose provider/setup failures.
    console.warn(`[email] failed to send ${payload.kind} invite: ${reason}`);
    return { status: "failed", reason };
  }
}

function householdRoleCopy(role: "admin" | "viewer" | "owner"): { label: string; summary: string } {
  switch (role) {
    case "owner":
      return { label: "Owner", summary: "full control of the household" };
    case "admin":
      return { label: "Admin", summary: "can view and edit trips, bookings, and checklists" };
    case "viewer":
      return { label: "Viewer", summary: "can view household trips and manage their own profile" };
  }
}

function formatInviter(name: string | null, email: string): string {
  const trimmed = name?.trim();
  return trimmed && trimmed.toLowerCase() !== email.toLowerCase() ? `${trimmed} (${email})` : email;
}

function formatExpiryDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

export function friendlyDeliveryError(err: unknown): string {
  const code =
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const raw = err instanceof Error ? err.message : String(err);
  if (
    code === "E_RECIPIENT_PLAN_RESTRICTED" ||
    /E_RECIPIENT_PLAN_RESTRICTED|verified destination/i.test(raw)
  ) {
    return "Cloudflare Email Sending on the Free plan only delivers to verified destination addresses";
  }
  if (/not onboarded|domain.*not.*verified|sender.*not.*allowed/i.test(raw)) {
    return "the sending domain is not yet verified in Cloudflare Email Sending";
  }
  return raw.slice(0, 200) || "email provider rejected the message";
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildEmail(spec: {
  subject: string;
  preheader: string;
  eyebrow: string;
  heading: string;
  intro: string;
  facts: Array<{ label: string; value: string }>;
  ctaLabel: string;
  ctaUrl: string;
  footnote: string;
  /** Small print under the card; defaults to the invitation wording. */
  footer?: string;
}): RenderedEmail {
  const factLines = spec.facts.map((f) => `${f.label}: ${f.value}`).join("\n");
  const text = [
    `${spec.heading}`,
    "",
    spec.intro,
    "",
    factLines,
    "",
    `${spec.ctaLabel}: ${spec.ctaUrl}`,
    "",
    spec.footnote,
    "",
    "— Travel HQ",
  ].join("\n");

  const factsHtml = spec.facts
    .map(
      (fact) => `
        <tr>
          <td style="padding:7px 0;font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#5B6B73;width:130px;vertical-align:top;">
            ${escapeHtml(fact.label)}
          </td>
          <td style="padding:7px 0;font-size:14px;color:#111B21;vertical-align:top;">
            ${escapeHtml(fact.value)}
          </td>
        </tr>`,
    )
    .join("");

  const safeUrl = escapeHtml(spec.ctaUrl);

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(spec.subject)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#F3F6F7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,Helvetica,Arial,sans-serif;color:#111B21;-webkit-font-smoothing:antialiased;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
      ${escapeHtml(spec.preheader)}
    </div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F3F6F7;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #DDE5E8;border-radius:14px;overflow:hidden;">
            <tr>
              <td style="height:4px;background-color:#0E7C7B;font-size:0;line-height:0;">&nbsp;</td>
            </tr>
            <tr>
              <td style="padding:28px 32px 12px 32px;">
                <div style="font-size:15px;font-weight:700;letter-spacing:-0.01em;color:#0E7C7B;">
                  &#9992;&nbsp;&nbsp;Travel HQ
                </div>
                <div style="margin-top:20px;font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#0E7C7B;">
                  ${escapeHtml(spec.eyebrow)}
                </div>
                <h1 style="margin:8px 0 0 0;font-size:24px;line-height:1.25;font-weight:600;color:#111B21;letter-spacing:-0.02em;">
                  ${escapeHtml(spec.heading)}
                </h1>
                <p style="margin:14px 0 0 0;font-size:15px;line-height:1.6;color:#394952;">
                  ${escapeHtml(spec.intro)}
                </p>
              </td>
            </tr>
            <tr>
              <td style="padding:12px 32px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#F7FAFA;border:1px solid #E3ECEE;border-radius:10px;padding:12px 16px;">
                  ${factsHtml}
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:18px 32px 8px 32px;">
                <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                  <tr>
                    <td align="center" style="border-radius:8px;background-color:#0E7C7B;">
                      <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 24px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:8px;">
                        ${escapeHtml(spec.ctaLabel)}
                      </a>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding:14px 32px 28px 32px;">
                <p style="margin:0;font-size:13px;line-height:1.55;color:#5B6B73;">
                  ${escapeHtml(spec.footnote)}
                </p>
                <p style="margin:14px 0 0 0;font-size:12px;line-height:1.5;color:#7A8A93;word-break:break-all;">
                  If the button doesn&rsquo;t open, copy and paste this link into your browser:<br />
                  <a href="${safeUrl}" style="color:#0E7C7B;text-decoration:underline;">${safeUrl}</a>
                </p>
              </td>
            </tr>
          </table>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin-top:14px;">
            <tr>
              <td align="center" style="font-size:12px;color:#7A8A93;padding:0 16px;">
                ${spec.footer ? `Sent by Travel HQ &middot; ${escapeHtml(spec.footer)}` : "Sent by Travel HQ &middot; If you weren&rsquo;t expecting this invitation, you can safely ignore this email."}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject: spec.subject, text, html };
}
