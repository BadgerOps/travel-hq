import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTimezoneOptions,
  COMMON_TIMEZONES,
  filterTimezoneOptions,
  formatTimezoneCity,
  formatUtcOffset,
  getAllTimezones,
  getBrowserTimezone,
} from "../../../src/client/lib/timezones.js";

describe("timezones helper", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads IANA zones from Intl.supportedValuesOf when available", () => {
    const zones = getAllTimezones();
    expect(zones.length).toBeGreaterThan(COMMON_TIMEZONES.length);
    expect(zones).toContain("Asia/Singapore");
    expect(zones).toContain("America/Mexico_City");
    expect(zones).toContain("UTC");
  });

  it("falls back to COMMON_TIMEZONES when Intl.supportedValuesOf is missing", () => {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    const original = intl.supportedValuesOf;
    Object.defineProperty(Intl, "supportedValuesOf", {
      configurable: true,
      value: undefined,
    });
    try {
      expect(getAllTimezones()).toEqual([...COMMON_TIMEZONES]);
    } finally {
      Object.defineProperty(Intl, "supportedValuesOf", {
        configurable: true,
        value: original,
      });
    }
  });

  it("falls back to COMMON_TIMEZONES when Intl.supportedValuesOf throws", () => {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    const original = intl.supportedValuesOf;
    Object.defineProperty(Intl, "supportedValuesOf", {
      configurable: true,
      value: () => {
        throw new RangeError("unsupported");
      },
    });
    try {
      expect(getAllTimezones()).toEqual([...COMMON_TIMEZONES]);
    } finally {
      Object.defineProperty(Intl, "supportedValuesOf", {
        configurable: true,
        value: original,
      });
    }
  });

  it("returns browser timezone or falls back to UTC when Intl fails", () => {
    const local = getBrowserTimezone();
    expect(typeof local).toBe("string");
    expect(local.length).toBeGreaterThan(0);

    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new Error("no intl");
    });
    expect(getBrowserTimezone()).toBe("UTC");
  });

  it("formats UTC offsets consistently including UTC, positive, and negative zones", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const summer = new Date("2026-07-15T12:00:00Z");

    expect(formatUtcOffset("UTC", winter)).toBe("UTC+00:00");
    expect(formatUtcOffset("Asia/Singapore", winter)).toBe("UTC+08:00");
    expect(formatUtcOffset("America/Mexico_City", winter)).toBe("UTC-06:00");
    expect(formatUtcOffset("America/Los_Angeles", winter)).toBe("UTC-08:00");
    expect(formatUtcOffset("America/Los_Angeles", summer)).toBe("UTC-07:00");
    expect(formatUtcOffset("Asia/Kolkata", winter)).toBe("UTC+05:30");
    expect(formatUtcOffset("Not/A_Real_Zone", winter)).toBe("");
  });

  it("formats readable city text with underscores replaced by spaces", () => {
    expect(formatTimezoneCity("Asia/Singapore")).toBe("Singapore");
    expect(formatTimezoneCity("America/Los_Angeles")).toBe("Los Angeles");
    expect(formatTimezoneCity("America/Mexico_City")).toBe("Mexico City");
    expect(formatTimezoneCity("America/Argentina/Buenos_Aires")).toBe("Buenos Aires, Argentina");
    expect(formatTimezoneCity("UTC")).toBe("");
  });

  it("pins browser, stored/legacy, and common zones at the top without duplicates", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const options = buildTimezoneOptions({
      localTimezone: "America/Los_Angeles",
      pinned: ["Asia/Calcutta", "America/Los_Angeles", "Europe/London", null, ""],
      date: winter,
      supportedValues: ["America/Los_Angeles", "Asia/Singapore", "Europe/London", "UTC"],
    });

    const ids = options.map((o) => o.id);
    // No duplicates
    expect(new Set(ids).size).toBe(ids.length);
    // Browser local first, then stored/legacy pinned, then common, then remaining
    expect(ids[0]).toBe("America/Los_Angeles");
    expect(ids[1]).toBe("Asia/Calcutta");
    expect(options[0]?.isLocal).toBe(true);
    expect(options[0]?.pinned).toBe(true);
    expect(options[1]?.pinned).toBe(true);

    // Non-pinned supported zone appears after pinned zones
    const singapore = options.find((o) => o.id === "Asia/Singapore");
    expect(singapore).toBeDefined();
    expect(singapore?.pinned).toBe(false);
    expect(singapore?.offset).toBe("UTC+08:00");
  });

  it("filters case-insensitively across region, city with spaces, and UTC offset", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const options = buildTimezoneOptions({
      localTimezone: "America/Los_Angeles",
      date: winter,
      supportedValues: [
        "America/Los_Angeles",
        "America/Mexico_City",
        "Asia/Singapore",
        "Asia/Tokyo",
        "Europe/London",
        "UTC",
      ],
    });

    // City with space instead of underscore
    const mexico = filterTimezoneOptions(options, "mexico city");
    expect(mexico.map((o) => o.id)).toContain("America/Mexico_City");

    // Partial city name
    const sing = filterTimezoneOptions(options, "Sing");
    expect(sing[0]?.id).toBe("Asia/Singapore");

    // UTC offset search
    const plus8 = filterTimezoneOptions(options, "UTC+08:00");
    expect(plus8.map((o) => o.id)).toContain("Asia/Singapore");

    // Region search
    const asia = filterTimezoneOptions(options, "asia");
    expect(asia.map((o) => o.id)).toEqual(expect.arrayContaining(["Asia/Singapore", "Asia/Tokyo"]));
    expect(asia.map((o) => o.id)).not.toContain("Europe/London");
  });

  it("matches modern IANA names against legacy runtime IDs and vice versa", () => {
    const winter = new Date("2026-01-15T12:00:00Z");
    const legacyOptions = buildTimezoneOptions({
      localTimezone: "Europe/Paris",
      date: winter,
      supportedValues: ["Europe/Paris", "Europe/Kiev", "Asia/Calcutta", "Asia/Saigon", "UTC"],
    });

    expect(filterTimezoneOptions(legacyOptions, "Kyiv")[0]?.id).toBe("Europe/Kiev");
    expect(filterTimezoneOptions(legacyOptions, "Europe/Kyiv")[0]?.id).toBe("Europe/Kiev");
    expect(filterTimezoneOptions(legacyOptions, "Kolkata")[0]?.id).toBe("Asia/Calcutta");
    expect(filterTimezoneOptions(legacyOptions, "Asia/Kolkata")[0]?.id).toBe("Asia/Calcutta");
    expect(filterTimezoneOptions(legacyOptions, "Ho Chi Minh")[0]?.id).toBe("Asia/Saigon");
    expect(filterTimezoneOptions(legacyOptions, "Asia/Ho_Chi_Minh")[0]?.id).toBe("Asia/Saigon");

    const modernOptions = buildTimezoneOptions({
      localTimezone: "Europe/Paris",
      date: winter,
      supportedValues: ["Europe/Paris", "Europe/Kyiv", "Asia/Kolkata", "Asia/Ho_Chi_Minh", "UTC"],
    });

    expect(filterTimezoneOptions(modernOptions, "Kiev")[0]?.id).toBe("Europe/Kyiv");
    expect(filterTimezoneOptions(modernOptions, "Calcutta")[0]?.id).toBe("Asia/Kolkata");
    expect(filterTimezoneOptions(modernOptions, "Saigon")[0]?.id).toBe("Asia/Ho_Chi_Minh");
  });
});
