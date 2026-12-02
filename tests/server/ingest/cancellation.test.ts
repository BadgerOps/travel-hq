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

  it("treats a date with no time as the end of that local day", () => {
    const facts = readCancellationFacts("Cancel by 2026-10-07 for a full refund.", DENVER);
    expect(facts.cancelBy).toBe("2026-10-08T05:59:00.000Z");
    expect(facts.refundability).toBe("refundable");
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
      cancellationTerms: "This rate is non-refundable",
    });
  });
});
