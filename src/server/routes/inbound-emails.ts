import { Hono } from "hono";
import type { AppEnv } from "../index.js";
import { InboundEmailRepo, rawUnavailableReason } from "../repos/inbound-email.js";
import type { InboundEmailMetadata, RawRetentionState } from "../repos/inbound-email.js";
import { DraftBookingRepo } from "../repos/draft-booking.js";
import type { DraftBooking } from "../repos/draft-booking.js";
import { ForbiddenError, NotFoundError } from "../repos/base.js";
import { parseMime } from "../ingest/mime.js";

/**
 * What the activity feed's click-through shows: the email's envelope metadata,
 * the readable parts of the stored message, and every draft booking the
 * extractor parsed out of it. Never the raw RFC 5322 message or Message-ID.
 */
export type InboundEmailDetail = InboundEmailMetadata & {
  textBody: string | null;
  calendars: string[];
  drafts: DraftBooking[];
  /**
   * Whether the stored message is still there, and if not, why. Sent even
   * when everything is fine so the dialog can state the retention promise
   * ("kept until …") rather than only apologising after the fact.
   */
  rawState: RawRetentionState;
  /** When the message text is due to be purged (ISO 8601); null once it is gone. */
  rawExpiresAt: string | null;
  /** One sentence for the reader when there is no message text; null when there is. */
  rawUnavailableReason: string | null;
};

export const inboundEmails = new Hono<AppEnv>();

inboundEmails.get("/", async (c) => {
  const repo = new InboundEmailRepo(c.get("db"), c.get("identity"), c.get("ring"), c.env.BLOBS);
  return c.json(await repo.listMetadata());
});

inboundEmails.get("/:id", async (c) => {
  const identity = c.get("identity");
  // Same audience as listMetadata(): the feed and its detail view move
  // together. findById has no viewer gate of its own, so the route holds it.
  if (identity.role === "viewer") {
    throw new ForbiddenError("Viewers may not access inbound email activity");
  }
  const email = await new InboundEmailRepo(
    c.get("db"),
    identity,
    c.get("ring"),
    c.env.BLOBS,
  ).findById(c.req.param("id"));
  if (!email) throw new NotFoundError("Inbound email not found in this household");
  const drafts = await new DraftBookingRepo(c.get("db"), identity).listByEmail(email.id);

  let subject = email.subject;
  let textBody: string | null = null;
  let calendars: string[] = [];
  try {
    const parsed = parseMime(email.raw);
    subject = parsed.subject ?? email.subject;
    textBody = parsed.textBody;
    calendars = parsed.calendars;
  } catch {
    // Failed/rejected rows keep their raw best-effort and it may be
    // unparseable; the envelope metadata and drafts still render.
  }

  const detail: InboundEmailDetail = {
    id: email.id,
    from: email.from,
    to: email.to,
    subject,
    status: email.status,
    error: email.error,
    receivedAt: email.receivedAt,
    textBody,
    calendars,
    drafts,
    rawState: email.rawState,
    rawExpiresAt: email.rawExpiresAt,
    // A purged message and a message that was never stored both arrive here
    // as an empty body. Saying which is the difference between "we deleted it
    // on schedule" and "something went wrong", and the reader deserves to
    // know which one they are looking at.
    rawUnavailableReason: rawUnavailableReason(email),
  };
  return c.json(detail);
});
