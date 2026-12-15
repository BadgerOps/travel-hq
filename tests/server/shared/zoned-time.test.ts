import { describe, expect, it } from "vitest";
import {
  isValidTimezone,
  localDateTimeParts,
  offsetAt,
  zonedLocalToUtc,
} from "../../../src/shared/zoned-time.js";

describe("isValidTimezone", () => {
  it("accepts valid IANA timezones", () => {
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("America/Denver")).toBe(true);
    expect(isValidTimezone("America/Boise")).toBe(true);
    expect(isValidTimezone("Asia/Tokyo")).toBe(true);
  });

  it("rejects invalid timezone names", () => {
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
    expect(isValidTimezone("")).toBe(false);
    expect(isValidTimezone("Not/A_Zone")).toBe(false);
  });
});

describe("offsetAt", () => {
  it("returns the winter and summer offsets for DST-observing zones", () => {
    // January in America/Denver is MST (UTC-7 = -25_200_000 ms).
    expect(offsetAt(Date.UTC(2026, 0, 15, 12, 0, 0), "America/Denver")).toBe(-7 * 60 * 60 * 1000);
    // July in America/Denver is MDT (UTC-6 = -21_600_000 ms).
    expect(offsetAt(Date.UTC(2026, 6, 15, 12, 0, 0), "America/Denver")).toBe(-6 * 60 * 60 * 1000);
    // Asia/Tokyo is fixed JST (UTC+9 = +32_400_000 ms).
    expect(offsetAt(Date.UTC(2026, 6, 15, 12, 0, 0), "Asia/Tokyo")).toBe(9 * 60 * 60 * 1000);
  });

  it("normalizes midnight correctly when hour12:false formats midnight as 24", () => {
    // 2026-08-05T06:00:00Z is local midnight (00:00:00) in America/Denver (MDT, UTC-6).
    expect(offsetAt(Date.UTC(2026, 7, 5, 6, 0, 0), "America/Denver")).toBe(-6 * 60 * 60 * 1000);
  });
});

describe("localDateTimeParts", () => {
  it("formats a UTC instant as YYYY-MM-DD-HH-MM-SS in the target timezone", () => {
    expect(localDateTimeParts("2026-08-05T18:00:00.000Z", "America/Denver")).toBe(
      "2026-08-05-12-00-00",
    );
    // Local midnight in America/Denver (MDT) normalizes hour to 00.
    expect(localDateTimeParts("2026-08-05T06:00:00.000Z", "America/Denver")).toBe(
      "2026-08-05-00-00-00",
    );
  });
});

describe("zonedLocalToUtc", () => {
  it("converts standard local wall-clock times across timezones", () => {
    expect(zonedLocalToUtc("2026-08-05T12:00:00", "America/Denver")).toBe(
      "2026-08-05T18:00:00.000Z",
    );
    expect(zonedLocalToUtc("2026-10-09T09:40", "America/Boise")).toBe("2026-10-09T15:40:00.000Z");
    expect(zonedLocalToUtc("2026-10-09T09:40", "America/New_York")).toBe(
      "2026-10-09T13:40:00.000Z",
    );
    expect(zonedLocalToUtc("2026-08-05T09:00:00", "Asia/Tokyo")).toBe("2026-08-05T00:00:00.000Z");
    expect(zonedLocalToUtc("2026-08-05T00:00:00", "America/Denver")).toBe(
      "2026-08-05T06:00:00.000Z",
    );
  });

  it("handles DST transitions accurately on both sides of spring-forward and fall-back", () => {
    // 2026-03-08 is US spring-forward: 01:30 is MST (-07:00), 03:30 is MDT (-06:00).
    expect(zonedLocalToUtc("2026-03-08T01:30:00", "America/Denver")).toBe(
      "2026-03-08T08:30:00.000Z",
    );
    expect(zonedLocalToUtc("2026-03-08T03:30:00", "America/Denver")).toBe(
      "2026-03-08T09:30:00.000Z",
    );
    // 2026-11-01 is US fall-back: 00:30 is MDT (-06:00), 02:30 is MST (-07:00).
    expect(zonedLocalToUtc("2026-11-01T00:30:00", "America/Denver")).toBe(
      "2026-11-01T06:30:00.000Z",
    );
    expect(zonedLocalToUtc("2026-11-01T02:30:00", "America/Denver")).toBe(
      "2026-11-01T09:30:00.000Z",
    );
  });

  it("throws RangeError with exact message for unknown timezones in both modes", () => {
    expect(() => zonedLocalToUtc("2026-10-09T09:40", "Mars/Olympus", { strict: true })).toThrow(
      new RangeError("Mars/Olympus is not a recognised IANA timezone"),
    );
    expect(() => zonedLocalToUtc("2026-10-09T09:40", "Mars/Olympus", { strict: false })).toThrow(
      new RangeError("Mars/Olympus is not a recognised IANA timezone"),
    );
  });

  it("enforces ISO shape and round-trip calendar/DST validation in strict mode", () => {
    expect(() => zonedLocalToUtc("not a date", "America/Denver", { strict: true })).toThrow(
      new RangeError("not a date is not a local ISO date-time"),
    );
    expect(() =>
      zonedLocalToUtc("2026-02-30T12:00:00", "America/Denver", { strict: true }),
    ).toThrow(new RangeError("2026-02-30T12:00:00 does not exist in America/Denver"));
    expect(() =>
      zonedLocalToUtc("2026-03-08T02:30:00", "America/Denver", { strict: true }),
    ).toThrow(new RangeError("2026-03-08T02:30:00 does not exist in America/Denver"));
  });

  it("skips ISO shape and round-trip rejection in lenient mode while still rejecting unparseable strings", () => {
    expect(() => zonedLocalToUtc("not a date", "America/Boise", { strict: false })).toThrow(
      new RangeError("not a date is not a parseable local date-time"),
    );
    // Lenient mode allows Date.parse rollover and spring-forward gap resolution without throwing.
    expect(zonedLocalToUtc("2026-02-30T12:00:00", "America/Denver", { strict: false })).toBe(
      "2026-03-02T19:00:00.000Z",
    );
    expect(zonedLocalToUtc("2026-03-08T02:30:00", "America/Denver", { strict: false })).toBe(
      "2026-03-08T08:30:00.000Z",
    );
  });
});
