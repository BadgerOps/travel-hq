import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { InboundEmailRepo } from "../../../src/server/repos/inbound-email.js";
import { DraftBookingRepo } from "../../../src/server/repos/draft-booking.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { readCancellationFacts, localDateTimeIn } from "../../../src/server/ingest/cancellation.js";
import {
  EXTRACTED_JSON_SCHEMA,
  normalizeExtractedBooking,
  normalizeRefundability,
} from "../../../src/server/ingest/extracted.js";
import type { ExtractedBooking } from "../../../src/server/ingest/extracted.js";
import {
  buildExtractionPrompt,
  extractBookings,
  extractInboundEmail,
} from "../../../src/server/ingest/extract.js";
import type { ExtractionProvider } from "../../../src/server/ingest/providers.js";

/** #87: reading a confirmation's cancellation policy into draft facts. */

const DENVER = { startsAt: "2026-10-09T22:00:00.000Z", zone: "America/Denver" };

describe("readCancellationFacts", () => {
  it("reads an absolute deadline with a time, in the booking's zone", () => {
    const facts = readCancellationFacts(
      "Thank you for booking.\nFree cancellation until October 7, 2026 at 6:00 PM. After that the first night is charged.",
      DENVER,
    );
    // 6 PM MDT is midnight UTC.
    expect(facts).toMatchObject({
      cancelBy: "2026-10-08T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
    });
    expect(facts.cancellationTerms).toContain("Free cancellation until October 7, 2026");
  });

  it("never invents an end-of-day time for an until/by date with no time", () => {
    const facts = readCancellationFacts("Cancel by 2026-10-07 for a full refund.", DENVER);
    expect(facts.cancelBy).toBeNull();
    expect(facts.cancelByTz).toBeNull();
    // Still a fully refundable booking — only the exact moment is unknown.
    expect(facts.refundability).toBe("refundable");
  });

  // Review finding #1 (HIGH): each of these used to print a deadline AFTER
  // the real one, which is the one mistake this parser must not make.
  it("honors an explicitly stated zone over the booking's own", () => {
    const facts = readCancellationFacts(
      "Free cancellation until October 7, 2026 at 6 PM Eastern Time.",
      DENVER,
    );
    // 6 PM EDT is 22:00 UTC — not midnight, which 6 PM Denver would be.
    expect(facts).toMatchObject({
      cancelBy: "2026-10-07T22:00:00.000Z",
      cancelByTz: "America/New_York",
    });
  });

  it("reads a fixed abbreviation as an offset, not a region", () => {
    // MST is UTC-7 even in October (Arizona), never Denver's MDT.
    const facts = readCancellationFacts(
      "Free cancellation until Oct 7, 2026 6:00 PM MST.",
      { startsAt: null, zone: "America/New_York" },
    );
    expect(facts).toMatchObject({ cancelBy: "2026-10-08T01:00:00.000Z", cancelByTz: "Etc/GMT+7" });
  });

  it("leaves the deadline unset for a zone abbreviation it cannot place", () => {
    const facts = readCancellationFacts("Free cancellation until Oct 7, 2026 at 6 PM IST.", DENVER);
    expect(facts.cancelBy).toBeNull();
    expect(facts.refundability).toBe("refundable");
  });

  it("keeps 'before' exclusive: the window closes as that day begins", () => {
    const facts = readCancellationFacts("Free cancellation before October 7.", DENVER);
    // Year borrowed from the stay (Oct 9, 2026); 00:00 MDT on Oct 7.
    expect(facts.cancelBy).toBe("2026-10-07T06:00:00.000Z");
    const timed = readCancellationFacts("Free cancellation before Oct 7, 2026 at 3 PM.", DENVER);
    expect(timed.cancelBy).toBe("2026-10-07T21:00:00.000Z");
  });

  it("voids the deadline on an invalid explicit time instead of defaulting", () => {
    for (const text of [
      "Free cancellation until October 7, 2026 at 25:00.",
      "Free cancellation until October 7, 2026 at 13 PM.",
      "Free cancellation until October 7, 2026 at midnight.",
    ]) {
      expect(readCancellationFacts(text, DENVER).cancelBy).toBeNull();
    }
  });

  // Review finding #4: negated and partial-refund policies.
  it("does not read a negated policy as free cancellation", () => {
    const facts = readCancellationFacts(
      "No free cancellation. Cancel by 2026-10-07 at 18:00 to receive a 50% refund.",
      DENVER,
    );
    expect(facts.refundability).toBeNull();
    expect(facts.cancelBy).toBeNull();
    // The wording is kept so a human can read what the deadline buys.
    expect(facts.cancellationTerms).toContain("50% refund");
    expect(
      readCancellationFacts("Free cancellation is not available for this rate.", DENVER).refundability,
    ).toBeNull();
    expect(
      readCancellationFacts("This booking is not fully refundable after Oct 7, 2026 at 6 PM.", DENVER),
    ).toMatchObject({ cancelBy: null, refundability: null });
  });

  it("keeps a partial refund or a cancellation fee from advertising a free window", () => {
    expect(
      readCancellationFacts("Cancel by Oct 7, 2026 at 6 PM for a full refund minus a $25 fee.", DENVER),
    ).toMatchObject({ cancelBy: null, refundability: null });
    expect(
      readCancellationFacts("A cancellation fee of $50 applies until Oct 7, 2026 at 6 PM.", DENVER),
    ).toMatchObject({ cancelBy: null, refundability: null });
    expect(
      readCancellationFacts("Partial refund if cancelled before Oct 7, 2026 at 6 PM.", DENVER),
    ).toMatchObject({ cancelBy: null, refundability: null });
  });

  it("separates a free window from the fee that follows it", () => {
    const facts = readCancellationFacts(
      "Free cancellation until Oct 7, 2026 at 6 PM; after that a $50 fee applies.",
      DENVER,
    );
    expect(facts).toMatchObject({ cancelBy: "2026-10-08T00:00:00.000Z", refundability: "refundable" });
  });

  // Review finding #7: abbreviations are not sentence ends.
  it("survives month and meridiem abbreviations with periods", () => {
    const facts = readCancellationFacts(
      "Free cancellation until Oct. 7, 2026 at 6:00 p.m. Thereafter the deposit is kept.",
      DENVER,
    );
    expect(facts.cancelBy).toBe("2026-10-08T00:00:00.000Z");
    const am = readCancellationFacts("Free cancellation until Sept. 30, 2026, 9:30 a.m.", DENVER);
    expect(am.cancelBy).toBe("2026-09-30T15:30:00.000Z");
  });

  it("reads a relative deadline against the booking's start", () => {
    const facts = readCancellationFacts(
      "Free cancellation up to 48 hours before check-in.",
      DENVER,
    );
    expect(facts.cancelBy).toBe("2026-10-07T22:00:00.000Z");
    expect(facts.cancelByTz).toBe("America/Denver");
  });

  it("recognizes non-refundable and credit-only rates without inventing a deadline", () => {
    expect(readCancellationFacts("This rate is non-refundable.", DENVER)).toMatchObject({
      refundability: "non_refundable",
      cancelBy: null,
    });
    expect(
      readCancellationFacts("Cancellations receive a future credit valid for one year.", DENVER),
    ).toMatchObject({ refundability: "credit_only", cancelBy: null });
  });

  it("leaves everything null when there is no policy or no zone to anchor it", () => {
    expect(readCancellationFacts("See you soon!", DENVER)).toEqual({
      cancelBy: null,
      cancelByTz: null,
      refundability: null,
      cancellationTerms: null,
    });
    const noZone = readCancellationFacts("Free cancellation until Oct 7, 2026.", {
      startsAt: null,
      zone: null,
    });
    expect(noZone.cancelBy).toBeNull();
    expect(noZone.refundability).toBe("refundable");
  });

  it("refuses an impossible calendar date", () => {
    expect(localDateTimeIn("February 30, 2026")).toBeNull();
    expect(localDateTimeIn("7 Oct 2026 14:30")).toBe("2026-10-07T14:30:00");
  });
});

describe("normalizeExtractedBooking — cancellation fields", () => {
  const base = { kind: "other", title: "Tour", startsAt: null, startsAtTz: null };

  it("canonicalizes a local deadline to UTC, defaulting its zone to the start zone", () => {
    const value = normalizeExtractedBooking({
      ...base,
      startsAt: "2026-10-09T16:00:00",
      startsAtTz: "America/Denver",
      cancelBy: "2026-10-07T18:00:00",
      cancelByTz: null,
      refundability: "Fully refundable",
      cancellationTerms: "  Free   cancellation\nuntil Oct 7. ",
    });
    expect(value).toMatchObject({
      cancelBy: "2026-10-08T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
      cancellationTerms: "Free cancellation until Oct 7.",
    });
  });

  it("drops an unusable deadline as a pair, never half", () => {
    const value = normalizeExtractedBooking({ ...base, cancelBy: "next week", cancelByTz: "America/Denver" });
    expect(value).toMatchObject({ cancelBy: null, cancelByTz: null });
    const noZone = normalizeExtractedBooking({ ...base, cancelBy: "2026-10-07T18:00:00" });
    expect(noZone).toMatchObject({ cancelBy: null, cancelByTz: null });
  });

  it("maps paraphrases onto the three stored words", () => {
    expect(normalizeRefundability("Non-refundable")).toBe("non_refundable");
    expect(normalizeRefundability("non_refundable")).toBe("non_refundable");
    expect(normalizeRefundability("Refundable as travel credit")).toBe("credit_only");
    expect(normalizeRefundability("credit_only")).toBe("credit_only");
    expect(normalizeRefundability("free cancellation")).toBe("refundable");
    expect(normalizeRefundability("it depends")).toBeNull();
    expect(normalizeRefundability("No free cancellation")).toBeNull();
    expect(normalizeRefundability("50% refund")).toBeNull();
    expect(normalizeRefundability("refundable minus fee")).toBeNull();
    expect(normalizeRefundability("refundable")).toBe("refundable");
    expect(normalizeRefundability(null)).toBeNull();
  });

  it("asks the model for every cancellation field, nullable", () => {
    const item = EXTRACTED_JSON_SCHEMA.properties.bookings.items;
    expect(item.required).toEqual(
      expect.arrayContaining(["cancelBy", "cancelByTz", "refundability", "cancellationTerms"]),
    );
    expect(item.properties.cancelBy.type).toEqual(["string", "null"]);
    const prompt = buildExtractionPrompt({ from: null, subject: null, textBody: "x", calendars: [] });
    expect(prompt.system).toContain("cancelBy");
  });
});

function fakeProvider(bookings: Array<Record<string, unknown>>): ExtractionProvider {
  return {
    name: "workers-ai",
    extract: async () => bookings.map((b) => normalizeExtractedBooking(b)) as ExtractedBooking[],
  };
}

const STAY = {
  kind: "lodging",
  title: "Lake McDonald Lodge",
  startsAt: "2026-10-09T16:00:00",
  startsAtTz: "America/Denver",
  details: { propertyName: "Lake McDonald Lodge" },
};

describe("extractBookings — deterministic cancellation backfill", () => {
  const email = (textBody: string) => ({ from: null, subject: "Your stay", textBody, calendars: [] });

  it("fills a deadline the model left blank on a single-booking email", async () => {
    const [booking] = await extractBookings(
      fakeProvider([{ ...STAY, cancelBy: null, refundability: null }]),
      email("Free cancellation until October 7, 2026 at 6:00 PM."),
    );
    expect(booking).toMatchObject({
      cancelBy: "2026-10-08T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
    });
  });

  it("never overwrites what the model extracted", async () => {
    const [booking] = await extractBookings(
      fakeProvider([
        { ...STAY, cancelBy: "2026-10-05T12:00:00", cancelByTz: "America/Denver", refundability: "credit_only" },
      ]),
      email("Free cancellation until October 7, 2026 at 6:00 PM."),
    );
    expect(booking).toMatchObject({
      cancelBy: "2026-10-05T18:00:00.000Z",
      refundability: "credit_only",
    });
  });

  it("does not guess which of several bookings a shared policy belongs to", async () => {
    const bookings = await extractBookings(
      fakeProvider([STAY, { ...STAY, title: "Second room" }]),
      email("Free cancellation until October 7, 2026 at 6:00 PM."),
    );
    for (const b of bookings) expect(b.cancelBy ?? null).toBeNull();
  });
});

describe("extractInboundEmail — cancellation facts reach the draft", () => {
  it("writes the deadline, refundability and terms onto the staged draft", async () => {
    const ring = new Keyring("test-seed", { "test-seed": crypto.getRandomValues(new Uint8Array(32)) });
    const household = "cancel-ingest";
    await env.DB.exec("DELETE FROM draft_booking");
    await env.DB.exec("DELETE FROM inbound_email");
    await env.DB.prepare("DELETE FROM household WHERE id = ?").bind(household).run();
    await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
      .bind(household, "Cancel", new Date().toISOString())
      .run();
    const email = await InboundEmailRepo.forIngest(env.DB, household, ring).create({
      from: "hotel@example.com",
      to: "trips@example.com",
      subject: "Your stay",
      raw: [
        "Content-Type: text/plain",
        "",
        "Lake McDonald Lodge, check-in October 9, 2026.",
        "This rate is non-refundable.",
      ].join("\r\n"),
    });
    await extractInboundEmail(
      { db: env.DB, householdId: household, provider: fakeProvider([STAY]) },
      email,
    );
    const [draft] = await DraftBookingRepo.forIngest(env.DB, household).listByEmail(email.id);
    expect(draft).toMatchObject({
      refundability: "non_refundable",
      cancelBy: null,
      cancellationTerms: "This rate is non-refundable.",
    });
  });
});
