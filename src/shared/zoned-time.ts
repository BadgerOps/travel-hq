/**
 * Cross-environment zoned wall-clock conversion helpers shared by the server
 * Worker (`src/server/time.ts`) and the browser client (`src/client/lib/dates.ts`).
 *
 * PURE AND IMPORT-FREE by design — no server types, no repositories, no React.
 * Both client and server run the exact same `Intl.DateTimeFormat` offset
 * calculation and two-pass DST conversion while preserving each caller's
 * validation contract via `{ strict }`.
 */

const LOCAL_ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

export type ZonedLocalToUtcOptions = {
  /**
   * When `true` (default), enforces a local ISO-8601 date-time shape and
   * round-trips the converted instant back through `timeZone` so impossible
   * calendar dates (e.g. February 30) and nonexistent DST spring-forward wall
   * times are rejected instead of silently rolled forward.
   */
  strict?: boolean;
};

/**
 * Portable IANA timezone check. `Intl.supportedValuesOf("timeZone")` isn't
 * universally available across runtimes; constructing an
 * `Intl.DateTimeFormat` with the candidate zone and catching the throw is the
 * portable equivalent.
 */
export function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * The offset, in milliseconds, that `timeZone` was on at `instant`.
 * Computed by formatting the instant in that zone and reading the result back
 * as if it were UTC; the difference is the offset. This is the portable way —
 * there is no API that hands you a zone's offset for a date directly.
 */
export function offsetAt(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));

  const read = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");

  return (
    Date.UTC(
      read("year"),
      read("month") - 1,
      read("day"),
      // Some engines render midnight as hour 24 under hour12:false.
      read("hour") % 24,
      read("minute"),
      read("second"),
    ) - instant
  );
}

/**
 * Formats an instant as `YYYY-MM-DD-HH-MM-SS` in `timeZone` for round-trip
 * wall-clock verification.
 */
export function localDateTimeParts(instant: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return [
    value("year"),
    value("month"),
    value("day"),
    String(Number(value("hour")) % 24).padStart(2, "0"),
    value("minute"),
    value("second"),
  ].join("-");
}

/**
 * Converts a local wall-clock date-time string in a named IANA timezone to a
 * canonical UTC ISO instant using a two-pass `offsetAt` calculation.
 *
 * Throws `RangeError` for unrecognized timezones, unparseable inputs, and
 * (when `strict` is enabled) non-ISO shapes or nonexistent local wall times.
 */
export function zonedLocalToUtc(
  localDateTime: string,
  timeZone: string,
  options: ZonedLocalToUtcOptions = {},
): string {
  const { strict = true } = options;

  // Reject the zone first, so a bad zone is never blamed on the date.
  if (!isValidTimezone(timeZone)) {
    throw new RangeError(`${timeZone} is not a recognised IANA timezone`);
  }
  if (strict && !LOCAL_ISO_DATE_TIME.test(localDateTime)) {
    throw new RangeError(`${localDateTime} is not a local ISO date-time`);
  }

  // Read the wall clock as though it were UTC; the true instant differs from
  // this by exactly the zone's offset.
  const completed = localDateTime.length === 16 ? `${localDateTime}:00.000` : localDateTime;
  const naive = Date.parse(`${completed}Z`);
  if (Number.isNaN(naive)) {
    throw new RangeError(`${localDateTime} is not a parseable local date-time`);
  }

  // Two passes: the first guess can land on the wrong side of a DST
  // transition, and re-deriving the offset at the guessed instant settles it.
  let instant = naive - offsetAt(naive, timeZone);
  instant = naive - offsetAt(instant, timeZone);
  const normalized = new Date(instant).toISOString();

  if (strict) {
    const match = completed.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
    const expected = match ? match.slice(1).join("-") : "";

    // Date.parse normalizes impossible dates such as February 30. Round-trip
    // the result through the requested zone so impossible/nonexistent local
    // wall times are rejected instead of silently moved.
    if (localDateTimeParts(normalized, timeZone) !== expected) {
      throw new RangeError(`${localDateTime} does not exist in ${timeZone}`);
    }
  }

  return normalized;
}
