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
 * TOTAL ON PURPOSE, TOO. This runs during the trip page's render, over
 * booking details that are only loosely validated (`nights: 1e9` passes the
 * lodging schema). Nothing here may throw: date arithmetic returns null on
 * overflow, and every calendar walk is bounded by MAX_LINT_DAYS.
 *
 * Instants are compared as instants (UTC milliseconds), never as wall-clock
 * strings: a 10:05 departure from Denver and a 10:40 arrival into Chicago
 * are not 35 minutes apart. Calendar questions ("which night is covered?")
 * are asked in the booking's own zone, because a hotel night is a local
 * concept.
 *
 * Finding ids double as dismissal keys, which are persisted in the browser.
 * So an id (1) changes when the condition it describes changes — a dismissed
 * 55-minute connection rescheduled to 5 minutes must come back — and (2)
 * never carries sensitive data: passport findings are keyed by status, not
 * by expiry date.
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

/**
 * The longest calendar span any check will walk — a year, the same bound
 * CostAnalysisTab puts on its contiguous chart. A stay or trip longer than
 * this is clamped to it rather than iterated.
 */
export const MAX_LINT_DAYS = 366;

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
  /** Stable across runs for the same underlying condition; used for dismissal. */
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
const DAY = 86_400_000;

/** An overnight flight covers the nights it spans; no real flight spans more. */
const MAX_FLIGHT_NIGHTS = 2;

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

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string | null): value is string {
  if (value === null || !DATE_SHAPE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** Midnight UTC of a calendar date, in ms; null for anything else. */
function dayStart(date: string): number | null {
  if (!DATE_SHAPE.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * `date` moved by `days`, or null when either is unusable or the result
 * leaves the four-digit-year calendar. Never throws: `toISOString` on an
 * out-of-range Date is a RangeError, which during render is a blank page.
 */
function addDays(date: string, days: number): string | null {
  const start = dayStart(date);
  if (start === null || !Number.isFinite(days)) return null;
  const d = new Date(start + Math.trunc(days) * DAY);
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString();
  return DATE_SHAPE.test(iso.slice(0, 10)) ? iso.slice(0, 10) : null;
}

/** Whole days from `a` to `b`; null when either is not a date. */
function daysBetween(a: string, b: string): number | null {
  const x = dayStart(a);
  const y = dayStart(b);
  return x === null || y === null ? null : Math.round((y - x) / DAY);
}

/** The nights [from, to) as dates, never more than MAX_LINT_DAYS of them. */
function nightsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < MAX_LINT_DAYS; i++) {
    const night = addDays(from, i);
    if (night === null || night >= to) break;
    out.push(night);
  }
  return out;
}

/** The calendar date `utc` falls on in `tz`, or null if either is unusable. */
function localDate(utc: string | null, tz: string | null): string | null {
  if (!utc) return null;
  const local = utcToZonedLocal(utc, tz ?? "UTC").slice(0, 10);
  return isCalendarDate(local) ? local : null;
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
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tz ?? "UTC",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(utc));
  } catch {
    return new Date(utc).toISOString().slice(11, 16) + " UTC";
  }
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

/**
 * A short, opaque digest of the facts a finding depends on (FNV-1a, 32-bit,
 * base 36). Not a security boundary — it only has to change when the
 * condition changes, so a dismissal of the old condition stops matching.
 */
function fingerprint(...parts: Array<string | number | null>): string {
  let h = 0x811c9dc5;
  const text = parts.map((p) => (p === null ? "" : String(p))).join("|");
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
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

/**
 * A lodging booking as [checkIn, checkOut) local dates, clamped to
 * MAX_LINT_DAYS nights. A year-long "stay" is almost certainly a typo, but
 * clamping (rather than discarding) keeps the nights it plainly does cover.
 */
function stayOf(b: LintBooking): Stay | null {
  const d = record(b.details);
  const declaredIn = str(d.checkInDate);
  const checkIn =
    localDate(b.startsAt, b.startsAtTz) ?? (isCalendarDate(declaredIn) ? declaredIn : null);
  if (!checkIn) return null;
  const declaredOut = str(d.checkOutDate);
  let checkOut =
    localDate(b.endsAt, b.endsAtTz ?? b.startsAtTz) ??
    (isCalendarDate(declaredOut) ? declaredOut : null);
  if (!checkOut && typeof d.nights === "number" && Number.isInteger(d.nights) && d.nights > 0) {
    checkOut = addDays(checkIn, Math.min(d.nights, MAX_LINT_DAYS));
  }
  if (!checkOut || checkOut <= checkIn) return null;
  const span = daysBetween(checkIn, checkOut);
  if (span === null) return null;
  if (span > MAX_LINT_DAYS) {
    checkOut = addDays(checkIn, MAX_LINT_DAYS);
    if (!checkOut) return null;
  }
  return { booking: b, checkIn, checkOut };
}

/* — the linter — */

type Party = {
  /** Who a booking is for. No people attached means the whole party. */
  of: (b: LintBooking) => string[];
  /** Does booking `b` include person `p`? */
  includes: (b: LintBooking, p: string) => boolean;
  /** The people two bookings have in common. */
  shared: (a: LintBooking, b: LintBooking) => string[];
  text: (ids: string[]) => string;
  real: (ids: string[]) => string[];
  nameOf: (id: string) => string;
  /** The roster, or [EVERYONE] when nobody is on it. */
  universe: string[];
  travelerIds: string[];
};

export function lintTrip(input: LintInput): LintFinding[] {
  const opts = { ...DEFAULTS, ...input.options };
  const bookings = input.bookings.filter(isActive);
  const travelerIds = sortedUnique(input.travelers.map((t) => t.id));
  const names = new Map<string, string>();
  for (const p of input.people ?? []) names.set(p.id, p.displayName);
  for (const t of input.travelers) names.set(t.id, t.displayName);
  const nameOf = (id: string) => names.get(id) ?? "Someone";

  const of = (b: LintBooking): string[] => {
    if (b.personIds.length > 0) return sortedUnique(b.personIds);
    return travelerIds.length > 0 ? travelerIds : [EVERYONE];
  };
  const party: Party = {
    of,
    includes: (b, p) => {
      const ids = of(b);
      return p === EVERYONE || ids.includes(EVERYONE) || ids.includes(p);
    },
    shared: (a, b) => {
      const pa = of(a);
      const pb = of(b);
      // With no roster, an unassigned booking is "everyone", whoever that is.
      if (pa.includes(EVERYONE)) return pb;
      if (pb.includes(EVERYONE)) return pa;
      const inB = new Set(pb);
      return pa.filter((id) => inB.has(id));
    },
    text: (ids) => {
      const real = ids.filter((id) => id !== EVERYONE);
      return real.length > 0 ? listNames(real.map(nameOf)) : "The party";
    },
    real: (ids) => ids.filter((id) => id !== EVERYONE),
    nameOf,
    universe: travelerIds.length > 0 ? travelerIds : [EVERYONE],
    travelerIds,
  };

  const findings: LintFinding[] = [];
  const push = (f: LintFinding) => findings.push(f);

  const flights = bookings
    .filter((b) => b.kind === "flight")
    .map(flightOf)
    .filter((f): f is Flight => f !== null)
    .sort((a, b) => a.start - b.start || a.booking.id.localeCompare(b.booking.id));

  checkPassports(input, push);
  checkLodging(input, bookings, flights, party, push);
  checkBookingOverlaps(bookings, party, push);
  checkConnections(flights, party, opts, push);
  checkCarsAgainstFlights(bookings, flights, party, opts, push);
  checkCoverage(bookings, flights, party, opts, push);
  checkPerks(input, bookings, push);

  // Deduplicate by id (two checks may reach the same conclusion) and order
  // deterministically: severity, then the earliest instant involved, then id.
  const byId = new Map<string, LintFinding>();
  for (const f of findings) if (!byId.has(f.id)) byId.set(f.id, f);
  const startOf = new Map(input.bookings.map((b) => [b.id, instant(b.startsAt)]));
  const firstAt = (f: LintFinding): number => {
    let best = Number.POSITIVE_INFINITY;
    for (const id of f.bookingIds) {
      const t = startOf.get(id) ?? null;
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
      // Keyed by status, NEVER by expiry date: this id is persisted in
      // localStorage when dismissed, and outlives the session that wrote it.
      // "short" → "expired" still re-surfaces a dismissed warning.
      id: `passport:${person.id}:${status.kind}`,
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
  party: Party,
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
      if (party.shared(a.booking, b.booking).length === 0) continue;
      const first = b.checkIn;
      const lastNight = addDays(a.checkOut < b.checkOut ? a.checkOut : b.checkOut, -1);
      const span = lastNight === null ? null : daysBetween(first, lastNight);
      if (lastNight === null || span === null) continue;
      const [x, y] = [a, b].sort((p, q) => p.booking.id.localeCompare(q.booking.id)) as [
        Stay,
        Stay,
      ];
      push({
        id: `lodging_overlap:${x.booking.id}+${y.booking.id}:${fingerprint(x.checkIn, x.checkOut, y.checkIn, y.checkOut)}`,
        code: "lodging_overlap",
        severity: "error",
        label: "Double-booked lodging",
        message: `${a.booking.title} and ${b.booking.title} overlap for ${plural(span + 1, "night")} (${dateRangeText(first, lastNight)}).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: [],
        action: { type: "booking", bookingId: b.booking.id, label: `Inspect ${b.booking.title}` },
      });
    }
  }

  // Gaps: nights inside the trip that no stay — and no overnight flight —
  // covers, worked out PER TRAVELLER: one person's hotel does not give anyone
  // else a bed. Without both trip dates the range falls back to the span of
  // the stays themselves, which still catches a hole between two hotels.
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
  const nights = nightsBetween(from, to);

  const overnight = flights.flatMap((f) => {
    // A red-eye is a night spent somewhere: departing on one local date and
    // arriving on a later one covers every night in between.
    const dep = localDate(f.booking.startsAt, f.booking.startsAtTz);
    const arr = localDate(f.booking.endsAt, f.booking.endsAtTz ?? f.booking.startsAtTz);
    const span = dep && arr ? daysBetween(dep, arr) : null;
    if (!dep || !arr || span === null || span < 1 || span > MAX_FLIGHT_NIGHTS) return [];
    return [{ booking: f.booking, nights: nightsBetween(dep, arr) }];
  });
  const sleeps = [
    ...stays.map((s) => ({ booking: s.booking, nights: nightsBetween(s.checkIn, s.checkOut) })),
    ...overnight,
  ];

  // Each traveller's uncovered runs, then grouped: identical runs shared by
  // several people become one finding naming all of them.
  const runs = new Map<string, { first: string; last: string; who: string[] }>();
  for (const person of party.universe) {
    const covered = new Set<string>();
    for (const s of sleeps) {
      if (party.includes(s.booking, person)) for (const n of s.nights) covered.add(n);
    }
    let open: { first: string; last: string } | null = null;
    const close = () => {
      if (!open) return;
      const key = `${open.first}:${open.last}`;
      const run = runs.get(key) ?? { ...open, who: [] };
      run.who.push(person);
      runs.set(key, run);
      open = null;
    };
    for (const night of nights) {
      if (covered.has(night)) {
        close();
      } else if (open && addDays(open.last, 1) === night) {
        open.last = night;
      } else {
        close();
        open = { first: night, last: night };
      }
    }
    close();
  }

  const everyone = party.universe.length;
  for (const { first, last, who } of [...runs.values()].sort(
    (a, b) => a.first.localeCompare(b.first) || a.last.localeCompare(b.last),
  )) {
    const span = daysBetween(first, last);
    if (span === null) continue;
    const count = plural(span + 1, "night");
    const range = dateRangeText(first, last);
    const all = who.length === everyone;
    const unhoused = who.every((p) => !stays.some((s) => party.includes(s.booking, p)));
    const message = all
      ? unhoused
        ? `No lodging booked yet for ${count} (${range}).`
        : `No lodging covers ${count} (${range}).`
      : unhoused
        ? `No lodging booked yet for ${party.text(who)} for ${count} (${range}).`
        : `No lodging covers ${party.text(who)} for ${count} (${range}).`;
    push({
      id: `lodging_gap:${input.trip.id}:${first}:${last}${all ? "" : `:${who.join("+")}`}`,
      code: "lodging_gap",
      severity: "gap",
      label: "Lodging gap",
      message,
      bookingIds: [],
      personIds: party.real(who),
      action: { type: "tab", tab: "days", label: "Open day view" },
    });
  }
}

/** Kinds that occupy a traveller for their whole span. Lodging and cars do not:
 *  you sleep at the hotel and drive the rental while doing everything else. */
const EXCLUSIVE_KINDS = new Set(["flight", "activity", "other"]);

function checkBookingOverlaps(bookings: LintBooking[], party: Party, push: Push): void {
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
      const who = party.shared(a.booking, b.booking);
      if (who.length === 0) continue;
      const overlap = Math.min(a.end, b.end) - b.start;
      const [x, y] = [a, b].sort((p, q) => p.booking.id.localeCompare(q.booking.id)) as [
        Timed,
        Timed,
      ];
      push({
        id: `booking_overlap:${x.booking.id}+${y.booking.id}:${fingerprint(x.start, x.end, y.start, y.end)}`,
        code: "booking_overlap",
        severity: "error",
        label: "Double-booked",
        message: `${party.text(who)} ${who.length === 1 && who[0] !== EVERYONE ? "is" : "are"} booked on ${a.booking.title} and ${b.booking.title} at the same time (${durationText(overlap)} overlap).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: party.real(who),
        action: { type: "booking", bookingId: b.booking.id, label: `Inspect ${b.booking.title}` },
      });
    }
  }
}

function checkConnections(
  flights: Flight[],
  party: Party,
  opts: Required<LintOptions>,
  push: Push,
): void {
  // Per traveller: each person's own next flight is their connection. The
  // findings are keyed by flight pair, so a family on the same two flights
  // produces one row naming all of them rather than one row each.
  const byPair = new Map<string, { a: Flight; b: Flight; who: string[] }>();
  const everyone = sortedUnique(flights.flatMap((f) => party.of(f.booking)));
  for (const person of everyone) {
    const mine = flights.filter((f) => party.includes(f.booking, person));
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
    const pairId = `${a.booking.id}+${b.booking.id}:${fingerprint(a.end, b.start, a.destination, b.origin)}`;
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
        personIds: party.real(who),
        action,
      });
    } else if (layover < opts.minConnectionMinutes * MINUTE) {
      const at = a.destination ? ` at ${a.destination}` : "";
      push({
        id: `tight_connection:${pairId}`,
        code: "tight_connection",
        severity: "gap",
        label: "Tight connection",
        message: `${party.text(who)}: only ${durationText(layover)} between ${a.label} and ${b.label}${at} (under ${opts.minConnectionMinutes}m).`,
        bookingIds: [a.booking.id, b.booking.id],
        personIds: party.real(who),
        action,
      });
    }
  }
}

function checkCarsAgainstFlights(
  bookings: LintBooking[],
  flights: Flight[],
  party: Party,
  opts: Required<LintOptions>,
  push: Push,
): void {
  const windowMs = opts.carFlightWindowMinutes * MINUTE;
  const cars = bookings.filter((b) => b.kind === "car").sort((a, b) => a.id.localeCompare(b.id));

  for (const car of cars) {
    const d = record(car.details);
    const vendor = str(d.vendor) ?? car.title;
    const pickupAt = instant(car.startsAt);
    const dropoffAt = instant(car.endsAt);
    const pickupPlace = str(d.pickupLocation) ?? str(car.location);
    const dropoffPlace = str(d.dropoffLocation) ?? pickupPlace;
    const mine = flights.filter((f) => party.shared(car, f.booking).length > 0);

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
          id: `car_before_arrival:${car.id}+${culprit.booking.id}:${fingerprint(pickupAt, culprit.end)}`,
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
          id: `car_after_departure:${car.id}+${culprit.booking.id}:${fingerprint(dropoffAt, culprit.start)}`,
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

/** One traveller's door-to-door trip: consecutive connecting legs. */
type Journey = {
  key: string;
  legs: Flight[];
  origin: string | null;
  destination: string | null;
};

/**
 * Split one person's flights (sorted) into journeys: a leg continues the
 * current journey when it leaves within the connection window and from the
 * airport the last leg reached (or either airport is unknown).
 */
function journeysOf(legs: Flight[], opts: Required<LintOptions>): Journey[] {
  const out: Flight[][] = [];
  for (const leg of legs) {
    const current = out[out.length - 1];
    const prev = current?.[current.length - 1];
    const connects =
      prev !== undefined &&
      leg.start >= prev.end &&
      leg.start - prev.end <= opts.maxConnectionMinutes * MINUTE &&
      (prev.destination === null || leg.origin === null || prev.destination === leg.origin);
    if (connects) current!.push(leg);
    else out.push([leg]);
  }
  return out.map((js) => ({
    key: js.map((l) => l.booking.id).join("+"),
    legs: js,
    origin: js[0]!.origin,
    destination: js[js.length - 1]!.destination,
  }));
}

function checkCoverage(
  bookings: LintBooking[],
  flights: Flight[],
  party: Party,
  opts: Required<LintOptions>,
  push: Push,
): void {
  const { travelerIds, nameOf } = party;
  const onTrip = new Set(travelerIds);
  const sorted = [...bookings].sort((a, b) => a.id.localeCompare(b.id));
  // An empty roster is a trip nobody has filled in yet, not a trip everyone
  // is missing from: every check below is about the roster.
  if (onTrip.size === 0) return;

  // booking_person ⊄ trip_person: someone booked who is not on the roster.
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

  // trip_person ⊄ booking_person: travellers no active booking includes —
  // including when there are no active bookings at all. One row for all of
  // them: "Sid, Alex and Pat are on no booking" reads better than three.
  const unbooked = travelerIds.filter((id) => !sorted.some((b) => party.includes(b, id)));
  if (unbooked.length > 0) {
    push({
      id: `traveler_unbooked:${unbooked.join("+")}`,
      code: "traveler_unbooked",
      severity: "gap",
      label: "Traveler coverage",
      message: `${listNames(unbooked.map(nameOf))} ${unbooked.length === 1 ? "is" : "are"} on the trip but not on any booking yet.`,
      bookingIds: [],
      personIds: unbooked,
      action: { type: "tab", tab: "travelers", label: "Open travelers" },
    });
  }

  // A traveller who flies on this trip but has nothing matching a journey
  // others take: the "Grandma is on the way out but not the way home" case.
  //
  // Compared as JOURNEYS, not legs, so split origins are fine: Alice
  // SEA→OGG and Bob BOS→OGG share a destination and neither is "missing"
  // from the other's flight. A journey corresponds when it shares an origin
  // or a destination — unless it is a strict prefix of the other (on the
  // first leg, then stranded at the connecting airport).
  const byPerson = new Map<string, Journey[]>();
  const unique = new Map<string, { journey: Journey; riders: Set<string> }>();
  for (const person of travelerIds) {
    const mine = flights.filter((f) => party.of(f.booking).includes(person));
    const journeys = journeysOf(mine, opts);
    byPerson.set(person, journeys);
    for (const j of journeys) {
      const entry = unique.get(j.key) ?? { journey: j, riders: new Set<string>() };
      entry.riders.add(person);
      unique.set(j.key, entry);
    }
  }
  const flown = travelerIds.filter((p) => (byPerson.get(p) ?? []).length > 0);

  const corresponds = (k: Journey, j: Journey): boolean => {
    const ids = new Set(j.legs.map((l) => l.booking.id));
    const prefix = k.legs.length < j.legs.length && k.legs.every((l) => ids.has(l.booking.id));
    if (prefix) return false;
    // Unknown airports: no basis to call anyone missing.
    if (!k.origin || !k.destination) return true;
    return k.origin === j.origin || k.destination === j.destination;
  };

  for (const { journey: j, riders } of [...unique.values()].sort(
    (a, b) =>
      a.journey.legs[0]!.start - b.journey.legs[0]!.start ||
      a.journey.key.localeCompare(b.journey.key),
  )) {
    if (!j.origin || !j.destination) continue;
    const missing = flown.filter(
      (p) => !riders.has(p) && !(byPerson.get(p) ?? []).some((k) => corresponds(k, j)),
    );
    if (missing.length === 0) continue;
    const label = j.legs.map((l) => l.label).join(" + ");
    push({
      id: `traveler_missing_from_flight:${j.key}:${missing.join("+")}`,
      code: "traveler_missing_from_flight",
      severity: "gap",
      label: "Traveler coverage",
      message: `${listNames(missing.map(nameOf))} ${missing.length === 1 ? "is" : "are"} on other flights this trip but not on ${label} (${j.origin}→${j.destination}).`,
      bookingIds: j.legs.map((l) => l.booking.id),
      personIds: missing,
      action: {
        type: "booking",
        bookingId: j.legs[0]!.booking.id,
        label: `Check ${j.legs[0]!.label}`,
      },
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
  if (/\b(dining|restaurants?|activit(y|ies)|tours?|experiences?)\b/.test(text))
    kinds.add("activity");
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

  const cards = [...input.cards].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  for (const card of cards) {
    const perks = [...card.perks].sort((a, b) => a.id.localeCompare(b.id));
    for (const perk of perks) {
      if (perk.usedThisPeriod) continue;
      const valued = perk.valueCents !== null && perk.valueCents > 0;
      // A free night is worth a night whether or not anyone typed a dollar
      // figure for it; a credit with no value is not worth a nudge.
      if (!valued && perk.kind !== "free_night") continue;
      const kinds = perkKinds(perk);
      const match = planned.find((b) => kinds.has(b.kind));
      if (!match) continue;
      push({
        id: `unspent_perk:${perk.id}`,
        code: "unspent_perk",
        severity: "tip",
        label: "Unspent card perk",
        message: valued
          ? `${formatMoney(perk.valueCents!)} ${perk.name} on ${card.name} is unspent — it could cover ${match.title} (planned).`
          : `Unspent free night on ${card.name} (${perk.name}) — it could cover ${match.title} (planned).`,
        bookingIds: [match.id],
        personIds: [],
        action: { type: "route", href: "/cards", label: "View cards" },
      });
    }
  }
}
