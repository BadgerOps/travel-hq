import { utcToZonedLocal } from "./dates.js";
import { passportStatus, passportWarningText } from "./passport.js";
import { formatMoney } from "./money.js";

/**
 * The Trip Linter (#86): a pure, deterministic pass over a trip's bookings,
 * travellers and the household's card perks that says what looks wrong
 * before it becomes a problem at an airport.
 *
 * PURE AND DETERMINISTIC on purpose. Everything the checks need — including
 * "today" — arrives as an argument; nothing here reads the clock, the
 * network, or storage. The same input always yields the same findings in the
 * same order with the same ids, which is what lets the UI persist a dismissal
 * by id and have it still mean the same finding after a reload.
 *
 * Instants are compared as instants (UTC milliseconds), never as wall-clock
 * strings: a 10:05 departure from Denver and a 10:40 arrival into Chicago
 * are not 35 minutes apart. Calendar questions ("which night is covered?")
 * are asked in the booking's own zone, because a hotel night is a local
 * concept.
 *
 * Severities:
 * - `error` — two things cannot both be true (double-booked traveller, car
 *   collected before the plane lands, a connection between two airports).
 * - `gap`   — something is missing or risky (an unslept night, a traveller
 *   on no booking, a short connection, a passport near expiry).
 * - `tip`   — money on the table (an unspent card perk that fits a planned
 *   booking).
 */

export type LintSeverity = "error" | "gap" | "tip";

export const LINT_SEVERITIES: readonly LintSeverity[] = ["error", "gap", "tip"];

export type LintCode =
  | "passport"
  | "lodging_gap"
  | "lodging_overlap"
  | "booking_overlap"
  | "tight_connection"
  | "airport_mismatch"
  | "car_before_arrival"
  | "car_after_departure"
  | "traveler_unbooked"
  | "traveler_missing_from_flight"
  | "booking_person_not_on_trip"
  | "unspent_perk";

/** The trip tabs a finding can send someone to. Mirrors TripDetail's TABS. */
export type LintTab = "overview" | "days" | "costs" | "travelers" | "checklist";

export type LintAction =
  | { type: "booking"; bookingId: string; label: string }
  | { type: "tab"; tab: LintTab; label: string }
  | { type: "route"; href: string; label: string };

export type LintFinding = {
  /** Stable across runs for the same underlying problem; used for dismissal. */
  id: string;
  code: LintCode;
  severity: LintSeverity;
  /** Short badge text, e.g. "Timing conflict". */
  label: string;
  /** The sentence a person can act on. */
  message: string;
  bookingIds: string[];
  personIds: string[];
  action: LintAction | null;
};

/* — input shapes: structural subsets of the API types, so tests and callers
     can hand over exactly what they have — */

export type LintBooking = {
  id: string;
  kind: string;
  title: string;
  location?: string | null;
  startsAt: string | null;
  startsAtTz: string | null;
  endsAt: string | null;
  endsAtTz: string | null;
  status: string;
  details: unknown;
  personIds: string[];
};

export type LintPerson = {
  id: string;
  displayName: string;
  passportExpiry?: string | null;
};

export type LintPerk = {
  id: string;
  name: string;
  kind: string;
  valueCents: number | null;
  category: string | null;
  usedThisPeriod: boolean;
};

export type LintCard = {
  id: string;
  name: string;
  perks: LintPerk[];
};

export type LintOptions = {
  /** A connection shorter than this is flagged as tight. Default 60. */
  minConnectionMinutes?: number;
  /** Consecutive flights further apart than this are separate journeys. Default 24h. */
  maxConnectionMinutes?: number;
  /** How far a car pickup/dropoff may sit from a flight and still be "for" it. Default 12h. */
  carFlightWindowMinutes?: number;
};

export type LintInput = {
  trip: { id: string; startsOn: string | null; endsOn: string | null };
  bookings: LintBooking[];
  /** trip_person: who is on the trip. */
  travelers: LintPerson[];
  /** The household's people, for naming someone on a booking but not on the trip. */
  people?: LintPerson[];
  /** The household's cards; perk nudges are skipped when absent. */
  cards?: LintCard[];
  /** YYYY-MM-DD. */
  today: string;
  options?: LintOptions;
};

const DEFAULTS: Required<LintOptions> = {
  minConnectionMinutes: 60,
  maxConnectionMinutes: 24 * 60,
  carFlightWindowMinutes: 12 * 60,
};

const MINUTE = 60_000;

/** Stand-in for "the whole party" on a booking with no people attached. */
const EVERYONE = "*";

const SEVERITY_RANK: Record<LintSeverity, number> = { error: 0, gap: 1, tip: 2 };

/* — small pure helpers — */

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function instant(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isCalendarDate(value: string | null): value is string {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The calendar date `utc` falls on in `tz`, or null if either is unusable. */
function localDate(utc: string | null, tz: string | null): string | null {
  if (!utc) return null;
  const local = utcToZonedLocal(utc, tz ?? "UTC");
  return local ? local.slice(0, 10) : null;
}

function shortDate(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  }).format(new Date(`${date}T00:00:00Z`));
}

function dateRangeText(first: string, last: string): string {
  return first === last ? shortDate(first) : `${shortDate(first)}–${shortDate(last)}`;
}

function clockText(utc: string, tz: string | null): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz ?? "UTC",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(utc));
}

function durationText(ms: number): string {
  const total = Math.round(Math.abs(ms) / MINUTE);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function hasIata(text: string | null, iata: string | null): boolean {
  if (!text || !iata) return false;
  return new RegExp(`\\b${iata}\\b`).test(text.toUpperCase());
}

/* — normalized views of bookings — */

type Timed = { booking: LintBooking; start: number; end: number };

type Flight = Timed & { origin: string | null; destination: string | null; label: string };

type Stay = { booking: LintBooking; checkIn: string; checkOut: string };

function isActive(b: LintBooking): boolean {
  // Drafts are unconfirmed import candidates and cancelled bookings are
  // gone; neither should make a real itinerary look wrong.
  return b.status !== "cancelled" && b.status !== "draft";
}

function iataOf(value: unknown): string | null {
  const s = str(value);
  return s && /^[A-Za-z]{3}$/.test(s) ? s.toUpperCase() : null;
}

function flightOf(b: LintBooking): Flight | null {
  const start = instant(b.startsAt);
  const end = instant(b.endsAt);
  if (start === null || end === null || end < start) return null;
  const d = record(b.details);
  const carrier = str(d.carrier);
  const number = str(d.flightNumber);
  return {
    booking: b,
    start,
    end,
    origin: iataOf(d.originIata),
    destination: iataOf(d.destinationIata),
    label: carrier && number ? `${carrier} ${number}` : b.title,
  };
}

function timedOf(b: LintBooking): Timed | null {
  const start = instant(b.startsAt);
  const end = instant(b.endsAt);
  if (start === null || end === null || end <= start) return null;
  return { booking: b, start, end };
}

function stayOf(b: LintBooking): Stay | null {
  const d = record(b.details);
  const fromStart = localDate(b.startsAt, b.startsAtTz);
  const checkIn = fromStart ?? (isCalendarDate(str(d.checkInDate)) ? str(d.checkInDate) : null);
  if (!checkIn) return null;
  let checkOut =
    localDate(b.endsAt, b.endsAtTz ?? b.startsAtTz) ??
    (isCalendarDate(str(d.checkOutDate)) ? str(d.checkOutDate) : null);
  if (!checkOut && typeof d.nights === "number" && Number.isInteger(d.nights) && d.nights > 0) {
    checkOut = addDays(checkIn, d.nights);
  }
  if (!checkOut || checkOut <= checkIn) return null;
  return { booking: b, checkIn, checkOut };
}

/* — the linter — */

export function lintTrip(input: LintInput): LintFinding[] {
  const opts = { ...DEFAULTS, ...input.options };
  const bookings = input.bookings.filter(isActive);
  const travelerIds = sortedUnique(input.travelers.map((t) => t.id));
  const names = new Map<string, string>();
  for (const p of input.people ?? []) names.set(p.id, p.displayName);
  for (const t of input.travelers) names.set(t.id, t.displayName);
  const nameOf = (id: string) => names.get(id) ?? "Someone";

  /** Who a booking is for. No people attached means the whole party. */
  const partyOf = (b: LintBooking): string[] => {
    if (b.personIds.length > 0) return sortedUnique(b.personIds);
    return travelerIds.length > 0 ? travelerIds : [EVERYONE];
  };
  const shared = (a: LintBooking, b: LintBooking): string[] => {
    const pa = partyOf(a);
    const pb = partyOf(b);
    // With no roster, an unassigned booking is "everyone", whoever that is.
    if (pa.includes(EVERYONE)) return pb;
    if (pb.includes(EVERYONE)) return pa;
    const inB = new Set(pb);
    return pa.filter((id) => inB.has(id));
  };
  const peopleText = (ids: string[]) => {
    const real = ids.filter((id) => id !== EVERYONE);
    return real.length > 0 ? listNames(real.map(nameOf)) : "The party";
  };
  const realIds = (ids: string[]) => ids.filter((id) => id !== EVERYONE);

  const findings: LintFinding[] = [];
  const push = (f: LintFinding) => findings.push(f);

  const flights = bookings
    .filter((b) => b.kind === "flight")
    .map(flightOf)
    .filter((f): f is Flight => f !== null)
    .sort((a, b) => a.start - b.start || a.booking.id.localeCompare(b.booking.id));

  checkPassports(input, push);
  checkLodging(input, bookings, flights, shared, push);
  checkBookingOverlaps(bookings, shared, peopleText, realIds, push);
  checkConnections(flights, partyOf, peopleText, realIds, opts, push);
  checkCarsAgainstFlights(bookings, flights, shared, opts, push);
  checkCoverage(bookings, flights, travelerIds, nameOf, push);
  checkPerks(input, bookings, push);

  // Deduplicate by id (two checks may reach the same conclusion) and order
  // deterministically: severity, then the earliest instant involved, then id.
  const byId = new Map<string, LintFinding>();
  for (const f of findings) if (!byId.has(f.id)) byId.set(f.id, f);
  const firstAt = (f: LintFinding): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const id of f.bookingIds) {
      const b = input.bookings.find((x) => x.id === id);
      const t = b ? instant(b.startsAt) : null;
      if (t !== null && t < best) best = t;
    }
    return best;
  };
  return [...byId.values()].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      firstAt(a) - firstAt(b) ||
      a.id.localeCompare(b.id),
  );
}

type Push = (f: LintFinding) => void;

function checkPassports(input: LintInput, push: Push): void {
  for (const person of [...input.travelers].sort((a, b) => a.id.localeCompare(b.id))) {
    const holder = {
      id: person.id,
      displayName: person.displayName,
      passportExpiry: person.passportExpiry ?? null,
    };
    const status = passportStatus(holder, input.trip.startsOn, input.today);
    const text = passportWarningText(holder, status);
    if (!text) continue;
    push({
      id: `passport:${person.id}:${status.expiry}`,
      code: "passport",
      severity: status.kind === "expired" ? "error" : "gap",
      label: status.kind === "expired" ? "Passport expired" : "Passport validity",
      message: text,
      bookingIds: [],
      personIds: [person.id],
      action: { type: "tab", tab: "travelers", label: "Open travelers" },
    });
  }
}

function checkLodging(
  input: LintInput,
  bookings: LintBooking[],
  flights: Flight[],
  shared: (a: LintBooking, b: LintBooking) => string[],
  push: Push,
): void {
  const stays = bookings
    .filter((b) => b.kind === "lodging")
    .map(stayOf)
    .filter((s): s is Stay => s !== null)
    .sort((a, b) => a.checkIn.localeCompare(b.checkIn) || a.booking.id.localeCompare(b.booking.id));

  // Overlaps: two stays for the same people on the same night. A split party
  // (parents at the hotel, kids at grandma's) is not an overlap.
  for (let i = 0; i < stays.length; i++) {
    for (let j = i + 1; j < stays.length; j++) {
      const a = stays[i]!;
      const b = stays[j]!;
      if (b.checkIn >= a.checkOut) continue;
      if (shared(a.booking, b.booking).length === 0) continue;
      const first = b.checkIn;
      const lastNight = addDays(a.checkOut < b.checkOut ? a.checkOut : b.checkOut, -1);
      const nights =
        (Date.parse(`${lastNight}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000 + 1;
      push({
        id: `lodging_overlap:${[a.booking.id, b.booking.id].sort().join("+")}`,
        code: "lodging_overlap",
        severity: "error",
        label: "Double-booked lodging",
        message: `${a.booking.title} and ${b.booking.title} overlap for ${plural(nights, "night")} (${dateRangeText(first, lastNight)}).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: [],
        action: { type: "booking", bookingId: b.booking.id, label: `Inspect ${b.booking.title}` },
      });
    }
  }

  // Gaps: nights inside the trip that no stay — and no overnight flight —
  // covers. Without both trip dates the range falls back to the span of the
  // stays themselves, which still catches a hole between two hotels.
  const { startsOn, endsOn } = input.trip;
  let from: string | null = null;
  let to: string | null = null;
  if (isCalendarDate(startsOn) && isCalendarDate(endsOn) && endsOn > startsOn) {
    from = startsOn;
    to = endsOn;
  } else if (stays.length > 0) {
    from = stays[0]!.checkIn;
    to = stays.reduce((max, s) => (s.checkOut > max ? s.checkOut : max), stays[0]!.checkOut);
  }
  if (!from || !to) return;

  const covered = new Set<string>();
  for (const s of stays) {
    for (let d = s.checkIn; d < s.checkOut; d = addDays(d, 1)) covered.add(d);
  }
  for (const f of flights) {
    // A red-eye is a night spent somewhere: departing on one local date and
    // arriving on a later one covers every night in between.
    const dep = localDate(f.booking.startsAt, f.booking.startsAtTz);
    const arr = localDate(f.booking.endsAt, f.booking.endsAtTz ?? f.booking.startsAtTz);
    if (dep && arr) for (let d = dep; d < arr; d = addDays(d, 1)) covered.add(d);
  }

  const runs: Array<[string, string]> = [];
  for (let night = from; night < to; night = addDays(night, 1)) {
    if (covered.has(night)) continue;
    const last = runs[runs.length - 1];
    if (last && addDays(last[1], 1) === night) last[1] = night;
    else runs.push([night, night]);
  }
  for (const [first, last] of runs) {
    const nights =
      (Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 86_400_000 + 1;
    push({
      id: `lodging_gap:${input.trip.id}:${first}:${last}`,
      code: "lodging_gap",
      severity: "gap",
      label: "Lodging gap",
      message:
        stays.length === 0
          ? `No lodging booked yet for ${plural(nights, "night")} (${dateRangeText(first, last)}).`
          : `No lodging covers ${plural(nights, "night")} (${dateRangeText(first, last)}).`,
      bookingIds: [],
      personIds: [],
      action: { type: "tab", tab: "days", label: "Open day view" },
    });
  }
}

/** Kinds that occupy a traveller for their whole span. Lodging and cars do not:
 *  you sleep at the hotel and drive the rental while doing everything else. */
const EXCLUSIVE_KINDS = new Set(["flight", "activity", "other"]);

function checkBookingOverlaps(
  bookings: LintBooking[],
  shared: (a: LintBooking, b: LintBooking) => string[],
  peopleText: (ids: string[]) => string,
  realIds: (ids: string[]) => string[],
  push: Push,
): void {
  const timed = bookings
    .filter((b) => EXCLUSIVE_KINDS.has(b.kind))
    .map(timedOf)
    .filter((t): t is Timed => t !== null)
    .sort((a, b) => a.start - b.start || a.booking.id.localeCompare(b.booking.id));

  for (let i = 0; i < timed.length; i++) {
    for (let j = i + 1; j < timed.length; j++) {
      const a = timed[i]!;
      const b = timed[j]!;
      if (b.start >= a.end) break; // sorted by start: nothing later can overlap a
      const who = shared(a.booking, b.booking);
      if (who.length === 0) continue;
      const overlap = Math.min(a.end, b.end) - b.start;
      push({
        id: `booking_overlap:${[a.booking.id, b.booking.id].sort().join("+")}`,
        code: "booking_overlap",
        severity: "error",
        label: "Double-booked",
        message: `${peopleText(who)} ${who.length === 1 && who[0] !== EVERYONE ? "is" : "are"} booked on ${a.booking.title} and ${b.booking.title} at the same time (${durationText(overlap)} overlap).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: realIds(who),
        action: { type: "booking", bookingId: b.booking.id, label: `Inspect ${b.booking.title}` },
      });
    }
  }
}

function checkConnections(
  flights: Flight[],
  partyOf: (b: LintBooking) => string[],
  peopleText: (ids: string[]) => string,
  realIds: (ids: string[]) => string[],
  opts: Required<LintOptions>,
  push: Push,
): void {
  // Per traveller: each person's own next flight is their connection. The
  // findings are keyed by flight pair, so a family on the same two flights
  // produces one row naming all of them rather than one row each.
  const byPair = new Map<string, { a: Flight; b: Flight; who: string[] }>();
  const everyone = sortedUnique(flights.flatMap((f) => partyOf(f.booking)));
  for (const person of everyone) {
    const mine = flights.filter((f) => {
      const party = partyOf(f.booking);
      return party.includes(person) || party.includes(EVERYONE);
    });
    for (let i = 0; i + 1 < mine.length; i++) {
      const a = mine[i]!;
      const b = mine[i + 1]!;
      const key = `${a.booking.id}+${b.booking.id}`;
      const entry = byPair.get(key) ?? { a, b, who: [] };
      entry.who.push(person);
      byPair.set(key, entry);
    }
  }

  for (const { a, b, who } of [...byPair.values()].sort((x, y) => x.a.start - y.a.start)) {
    const layover = b.start - a.end;
    // Overlapping flights are the overlap check's business; a gap beyond the
    // window is a separate journey, not a connection.
    if (layover < 0 || layover > opts.maxConnectionMinutes * MINUTE) continue;
    const pairId = `${a.booking.id}+${b.booking.id}`;
    const action: LintAction = {
      type: "booking",
      bookingId: b.booking.id,
      label: `Inspect ${b.label}`,
    };
    if (a.destination && b.origin && a.destination !== b.origin) {
      push({
        id: `airport_mismatch:${pairId}`,
        code: "airport_mismatch",
        severity: "error",
        label: "Airport mismatch",
        message: `${a.label} lands at ${a.destination}, but ${b.label} departs from ${b.origin} ${durationText(layover)} later.`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: realIds(who),
        action,
      });
    } else if (layover < opts.minConnectionMinutes * MINUTE) {
      const at = a.destination ? ` at ${a.destination}` : "";
      push({
        id: `tight_connection:${pairId}`,
        code: "tight_connection",
        severity: "gap",
        label: "Tight connection",
        message: `${peopleText(who)}: only ${durationText(layover)} between ${a.label} and ${b.label}${at} (under ${opts.minConnectionMinutes}m).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: realIds(who),
        action,
      });
    }
  }
}

function checkCarsAgainstFlights(
  bookings: LintBooking[],
  flights: Flight[],
  shared: (a: LintBooking, b: LintBooking) => string[],
  opts: Required<LintOptions>,
  push: Push,
): void {
  const windowMs = opts.carFlightWindowMinutes * MINUTE;
  const cars = bookings
    .filter((b) => b.kind === "car")
    .sort((a, b) => a.id.localeCompare(b.id));

  for (const car of cars) {
    const d = record(car.details);
    const vendor = str(d.vendor) ?? car.title;
    const pickupAt = instant(car.startsAt);
    const dropoffAt = instant(car.endsAt);
    const pickupPlace = str(d.pickupLocation) ?? str(car.location);
    const dropoffPlace = str(d.dropoffLocation) ?? pickupPlace;
    const mine = flights.filter((f) => shared(car, f.booking).length > 0);

    // Pickup before the flight that brings you to the counter has landed.
    // "For" that flight means: the pickup names its destination airport, or
    // the pickup happens while the plane is in the air. A pickup at the
    // ORIGIN airport (driving to the gate) is never a conflict.
    if (pickupAt !== null) {
      const culprit = mine
        .filter(
          (f) =>
            f.end > pickupAt &&
            f.end - pickupAt <= windowMs &&
            !hasIata(pickupPlace, f.origin) &&
            (hasIata(pickupPlace, f.destination) || pickupAt >= f.start),
        )
        .sort((x, y) => x.end - y.end)[0];
      if (culprit) {
        push({
          id: `car_before_arrival:${car.id}+${culprit.booking.id}`,
          code: "car_before_arrival",
          severity: "error",
          label: "Timing conflict",
          message: `${vendor} pickup (${clockText(car.startsAt!, car.startsAtTz)}) is ${durationText(culprit.end - pickupAt)} before ${culprit.label} lands${culprit.destination ? ` at ${culprit.destination}` : ""} (${clockText(culprit.booking.endsAt!, culprit.booking.endsAtTz ?? culprit.booking.startsAtTz)}).`,
          bookingIds: [car.id, culprit.booking.id],
          personIds: [],
          action: { type: "booking", bookingId: car.id, label: `Inspect ${car.title}` },
        });
      }
    }

    // Dropoff after the flight home has already left.
    if (dropoffAt !== null) {
      const culprit = mine
        .filter(
          (f) =>
            dropoffAt > f.start &&
            dropoffAt - f.start <= windowMs &&
            !hasIata(dropoffPlace, f.destination) &&
            (hasIata(dropoffPlace, f.origin) || dropoffAt <= f.end),
        )
        .sort((x, y) => x.start - y.start)[0];
      if (culprit) {
        push({
          id: `car_after_departure:${car.id}+${culprit.booking.id}`,
          code: "car_after_departure",
          severity: "error",
          label: "Timing conflict",
          message: `${vendor} dropoff (${clockText(car.endsAt!, car.endsAtTz ?? car.startsAtTz)}) is ${durationText(dropoffAt - culprit.start)} after ${culprit.label} departs${culprit.origin ? ` ${culprit.origin}` : ""} (${clockText(culprit.booking.startsAt!, culprit.booking.startsAtTz)}).`,
          bookingIds: [car.id, culprit.booking.id],
          personIds: [],
          action: { type: "booking", bookingId: car.id, label: `Inspect ${car.title}` },
        });
      }
    }
  }
}

function checkCoverage(
  bookings: LintBooking[],
  flights: Flight[],
  travelerIds: string[],
  nameOf: (id: string) => string,
  push: Push,
): void {
  const onTrip = new Set(travelerIds);
  const sorted = [...bookings].sort((a, b) => a.id.localeCompare(b.id));

  // booking_person ⊄ trip_person: someone booked who is not on the roster.
  // Only meaningful once the roster has anyone on it — an empty roster is a
  // trip nobody has filled in yet, not a trip everyone is missing from.
  if (onTrip.size > 0) {
    for (const b of sorted) {
      const strays = sortedUnique(b.personIds).filter((id) => !onTrip.has(id));
      if (strays.length === 0) continue;
      push({
        id: `booking_person_not_on_trip:${b.id}:${strays.join("+")}`,
        code: "booking_person_not_on_trip",
        severity: "gap",
        label: "Traveler coverage",
        message: `${listNames(strays.map(nameOf))} ${strays.length === 1 ? "is" : "are"} on ${b.title} but not on the trip's traveler list.`,
        bookingIds: [b.id],
        personIds: strays,
        action: { type: "tab", tab: "travelers", label: "Open travelers" },
      });
    }
  }

  // trip_person ⊄ booking_person: a traveller no booking includes. Bookings
  // with no people attached are for everyone, so their presence covers all.
  const assigned = sorted.filter((b) => b.personIds.length > 0);
  const coversEveryone = sorted.some((b) => b.personIds.length === 0);
  if (assigned.length > 0 && !coversEveryone) {
    const booked = new Set(assigned.flatMap((b) => b.personIds));
    for (const id of travelerIds) {
      if (booked.has(id)) continue;
      push({
        id: `traveler_unbooked:${id}`,
        code: "traveler_unbooked",
        severity: "gap",
        label: "Traveler coverage",
        message: `${nameOf(id)} is on the trip but not on any booking yet.`,
        bookingIds: [],
        personIds: [id],
        action: { type: "tab", tab: "travelers", label: "Open travelers" },
      });
    }
  }

  // A traveller on some of the trip's flights but missing from another:
  // the "Grandma is on the way out but not the way home" case.
  const flown = new Set(
    flights.flatMap((f) => f.booking.personIds).filter((id) => onTrip.has(id)),
  );
  for (const f of flights) {
    if (f.booking.personIds.length === 0) continue;
    const on = new Set(f.booking.personIds);
    const missing = [...flown].filter((id) => !on.has(id)).sort();
    if (missing.length === 0) continue;
    push({
      id: `traveler_missing_from_flight:${f.booking.id}:${missing.join("+")}`,
      code: "traveler_missing_from_flight",
      severity: "gap",
      label: "Traveler coverage",
      message: `${listNames(missing.map(nameOf))} ${missing.length === 1 ? "is" : "are"} on other flights this trip but not on ${f.label}.`,
      bookingIds: [f.booking.id],
      personIds: missing,
      action: { type: "booking", bookingId: f.booking.id, label: `Check ${f.label}` },
    });
  }
}

/**
 * Which booking kinds a perk could pay for. Deliberately conservative: a
 * credit whose category names nothing travel-shaped produces no nudge,
 * because a tip that fires on everything is a tip people learn to ignore.
 */
function perkKinds(perk: LintPerk): Set<string> {
  if (perk.kind === "free_night") return new Set(["lodging"]);
  if (perk.kind !== "statement_credit" && perk.kind !== "fee_offset") return new Set();
  const text = `${perk.category ?? ""} ${perk.name}`.toLowerCase();
  const kinds = new Set<string>();
  if (/\b(hotels?|lodging|stays?|resorts?|nights?)\b/.test(text)) kinds.add("lodging");
  if (/\b(air(line|fare)?s?|flights?|fly)\b/.test(text)) kinds.add("flight");
  if (/\b(cars?|rentals?|auto)\b/.test(text)) kinds.add("car");
  if (/\b(dining|restaurants?|activit(y|ies)|tours?|experiences?)\b/.test(text)) kinds.add("activity");
  if (/\btravel\b/.test(text)) {
    for (const k of ["flight", "lodging", "car", "activity"]) kinds.add(k);
  }
  return kinds;
}

function checkPerks(input: LintInput, bookings: LintBooking[], push: Push): void {
  if (!input.cards || input.cards.length === 0) return;
  // "Upcoming planned": not yet paid for, and not already in the past.
  // Undated planned bookings count — they are exactly the ones still open.
  const planned = bookings
    .filter((b) => b.status === "planned")
    .filter((b) => {
      const date = localDate(b.startsAt, b.startsAtTz) ?? str(record(b.details).checkInDate);
      return date === null || date >= input.today;
    })
    .sort(
      (a, b) =>
        (instant(a.startsAt) ?? Number.POSITIVE_INFINITY) -
          (instant(b.startsAt) ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id),
    );
  if (planned.length === 0) return;

  const cards = [...input.cards].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const card of cards) {
    const perks = [...card.perks].sort((a, b) => a.id.localeCompare(b.id));
    for (const perk of perks) {
      if (perk.usedThisPeriod || perk.valueCents === null || perk.valueCents <= 0) continue;
      const kinds = perkKinds(perk);
      const match = planned.find((b) => kinds.has(b.kind));
      if (!match) continue;
      push({
        id: `unspent_perk:${perk.id}`,
        code: "unspent_perk",
        severity: "tip",
        label: "Unspent card perk",
        message: `${formatMoney(perk.valueCents)} ${perk.name} on ${card.name} is unspent — it could cover ${match.title} (planned).`,
        bookingIds: [match.id],
        personIds: [],
        action: { type: "route", href: "/cards", label: "View cards" },
      });
    }
  }
}
