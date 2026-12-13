import { useEffect, useId, useRef, useState } from "react";
import type { RefObject } from "react";
import { AirplaneTakeoff, Bed, Car, Suitcase, Ticket } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import type {
  Booking,
  BookingStatus,
  CardWithPerks,
  PendingImportDraft,
  Person,
  Refundability,
  ReminderMode,
  Sharing,
  Trip,
  UpdateBookingInput,
} from "../api/types.js";
import { REFUNDABILITY_LABELS } from "../lib/cancellation.js";
import { recommendCard } from "../lib/card-picker.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";
import { utcToZonedLocal, zonedToUtc } from "../lib/dates.js";
import { errorMessage } from "../lib/errors.js";
import { Dialog } from "../components/Dialog.js";
import { FieldGroup, focusFirstInvalid, FormField } from "../components/FormField.js";
import { TravelerToggles } from "../components/TravelerToggles.js";
import { SharingSlider } from "../components/SharingSlider.js";

/**
 * Exploration 1g: one dialog, a kind segmented control that morphs the middle
 * fieldset, "who's on it" per booking (not per trip), cost, and a
 * Planned/Booked status control.
 *
 * It is also the EDIT form (pass `booking`), so there is exactly one place
 * that knows which field belongs to which kind. A second, read-only-shaped
 * "edit booking" dialog is how the add form and the edit form end up
 * disagreeing about what a car rental has.
 *
 * And it is the IMPORT-CORRECTION form (pass `draft`), for the same reason
 * again: a reviewer fixing an extracted flight number before accepting it is
 * filling in the same fields, validated by the same per-kind schemas, as
 * someone typing that flight in by hand. A separate draft form would be a
 * third opinion about what a flight has, and the one most likely to drift —
 * it is edited least often and every extractor change lands on it first.
 *
 * The three modes stay legible because they differ in exactly three places,
 * each marked below: what the form is SEEDED from (`seed`), which sections are
 * drawn (a draft has no travellers of its own and no status yet), and which
 * save runs. Everything between — the kind control, every per-kind fieldset,
 * the schedule, the cost — is shared verbatim, which is the entire point.
 *
 * The kind list matches BOOKING_KINDS on the server, "other" included: every
 * booking parsed out of a calendar attachment lands as `other`, and an edit
 * form that cannot show that kind would silently retype an imported excursion
 * as a flight the moment it was saved.
 */
const KINDS = [
  { id: "flight", label: "Flight", Icon: AirplaneTakeoff },
  { id: "lodging", label: "Stay", Icon: Bed },
  { id: "car", label: "Car", Icon: Car },
  { id: "activity", label: "Activity", Icon: Ticket },
  { id: "other", label: "Other", Icon: Suitcase },
] as const;

type Kind = (typeof KINDS)[number]["id"];

/**
 * The per-booking reminder override (#61), as three named states rather than a
 * number that sometimes means "none".
 *
 * The distinction the control exists to protect: `off` means no reminder at
 * all, and a lead of `0` means "tell me the moment it starts" — a real choice
 * for a dinner reservation you are already standing outside. A single nullable
 * minutes field would make those two indistinguishable to anyone filling the
 * form in, which is exactly how someone ends up hearing nothing about a flight
 * they meant to be reminded of at departure.
 */
const REMINDER_CHOICES = [
  { id: "inherit", label: "My default" },
  { id: "custom", label: "Custom" },
  { id: "off", label: "No reminder" },
] as const;

/** Kept in sync by hand with MAX_REMINDER_LEAD_MINUTES in repos/booking.ts. */
const MAX_REMINDER_LEAD = 7 * 24 * 60;

/** The kinds whose logistics are "be standing here at this time". */
const EXCURSION_KINDS = new Set<Kind>(["activity", "other"]);

/**
 * A short, curated zone list rather than `Intl.supportedValuesOf("timeZone")`
 * — that returns ~600 entries, which is an unusable <select>, and it is not
 * available on every runtime (the server code avoids it for the same reason).
 * The viewer's own zone is prepended so the common case is one click.
 */
const COMMON_ZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Boise",
  "America/Chicago",
  "America/New_York",
  "Europe/London",
  "Europe/Paris",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Honolulu",
  "UTC",
];

/**
 * Everything this form seeds itself from, whether that is a stored booking or
 * a pending import. Both shapes already carry these fields under these names —
 * `Booking` because it is the row, `PendingImportDraft` because the queue was
 * built to be pre-fillable — so the seeding code below reads ONE object and
 * never asks which mode it is in.
 */
type BookingSeed = {
  kind: string;
  title: string;
  location: string | null;
  startsAt: string | null;
  startsAtTz: string | null;
  endsAt: string | null;
  endsAtTz: string | null;
  costCents: number | null;
  details: unknown;
  cancelBy?: string | null;
  cancelByTz?: string | null;
  refundability?: Refundability | null;
  cancellationTerms?: string | null;
};

/** "Not recorded" first: unknown is a real answer, and it is not "non-refundable". */
const REFUNDABILITY_CHOICES: Array<{ id: Refundability | ""; label: string }> = [
  { id: "", label: "Not recorded" },
  { id: "refundable", label: REFUNDABILITY_LABELS.refundable },
  { id: "credit_only", label: REFUNDABILITY_LABELS.credit_only },
  { id: "non_refundable", label: REFUNDABILITY_LABELS.non_refundable },
];

/**
 * The viewer's zone, then the curated list, then whatever zones this booking
 * is actually stored in — an imported booking can carry a zone that is on
 * neither list, and a <select> without its own value silently reassigns it.
 */
function zoneOptions(seed?: BookingSeed): string[] {
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const stored = [seed?.startsAtTz, seed?.endsAtTz, seed?.cancelByTz].filter(
    (zone): zone is string => typeof zone === "string" && zone !== "",
  );
  return [...new Set([local, ...COMMON_ZONES, ...stored])];
}

/** "684.30" -> 68430. Returns undefined for blank, null for unparseable. */
function toCents(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed.replace(/[$,]/g, ""));
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 100);
}

/** "15" -> 15. Returns undefined for blank, null for unparseable/negative. */
function toMinutes(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 0 || value > 720) return null;
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A stored detail as form text. Numbers included — `arriveMinutesBefore`. */
function detailText(details: unknown, key: string): string {
  const value = asRecord(details)[key];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function seedKind(seed: BookingSeed | undefined): Kind {
  const match = KINDS.find((k) => k.id === seed?.kind);
  return match?.id ?? "flight";
}

/** A stored UTC instant as the wall clock its own zone shows. */
function seedLocal(at: string | null | undefined, tz: string | null | undefined): string {
  return at && tz ? utcToZonedLocal(at, tz) : "";
}

export function BookingDialog({
  trip,
  booking,
  draft,
  people,
  cards: cardsProp,
  api = defaultApi,
  onSaved,
  onClose,
  collaborative = false,
  householdName = "your household",
  cardsEnabled = CARDS_OPTIMIZER_ENABLED,
  restoreFocusTo,
  fallbackFocusTo,
}: {
  /** Required to CREATE — the trip the new booking is added to. */
  trip?: Trip;
  /** Present to EDIT. The booking's own tripId is used, so `trip` is optional
   *  here: the detail dialog that launches an edit has the booking, not the
   *  trip. */
  booking?: Booking;
  /**
   * Present to CORRECT A PENDING IMPORT, before it becomes a booking at all.
   * It has no trip yet — which trip it lands on is the accept's decision, made
   * separately in the review queue — so `trip` stays absent here too.
   */
  draft?: PendingImportDraft;
  /** The trip's travellers, so the toggles list who is actually on this trip. */
  people: Person[];
  /**
   * The household's cards, for the "Paid with" picker and its recommendation.
   * Optional: when absent the dialog loads them itself, and a failed load
   * (a trip guest has no access to the household's cards) simply hides the
   * picker rather than costing the form.
   */
  cards?: CardWithPerks[];
  api?: typeof defaultApi;
  onSaved: () => void;
  onClose: () => void;
  /**
   * More than one household on the trip (#96): the Private <-> Shared slider
   * appears, defaulting to Private. Ignored for pending imports.
   */
  collaborative?: boolean;
  householdName?: string;
  cardsEnabled?: boolean;
  restoreFocusTo?: RefObject<HTMLElement | null>;
  fallbackFocusTo?: RefObject<HTMLElement | null>;
}) {
  const editing = booking !== undefined;
  const [sharing, setSharing] = useState<Sharing>({
    visibility: booking?.visibility ?? "private",
    shareCost: booking?.shareCost ?? false,
    shareConfirmation: booking?.shareConfirmation ?? false,
  });
  const showSharing = collaborative && draft === undefined && booking?.ownedByViewer !== false;
  const editingDraft = draft !== undefined;
  /** MODE DIFFERENCE 1 of 3: what the fields below are pre-filled from. */
  const seed: BookingSeed | undefined = booking ?? draft;

  const [kind, setKind] = useState<Kind>(() => seedKind(seed));
  const [title, setTitle] = useState(seed?.title ?? "");
  // A stored booking's number is masked (see the hint under the field), so the
  // form starts blank and blank means "leave it". A draft's is held in the
  // clear — nothing has encrypted it yet — so it is seeded like any other
  // field, and clearing it means clearing it.
  const [confirmationNumber, setConfirmationNumber] = useState(draft?.confirmationNumber ?? "");
  const [location, setLocation] = useState(seed?.location ?? "");

  // Per-kind detail fields. Held flat and assembled per kind at submit time,
  // so switching kinds does not discard what was typed.
  const [carrier, setCarrier] = useState(() => detailText(seed?.details, "carrier"));
  const [flightNumber, setFlightNumber] = useState(() => detailText(seed?.details, "flightNumber"));
  const [originIata, setOriginIata] = useState(() => detailText(seed?.details, "originIata"));
  const [destinationIata, setDestinationIata] = useState(() =>
    detailText(seed?.details, "destinationIata"),
  );
  const [propertyName, setPropertyName] = useState(() => detailText(seed?.details, "propertyName"));
  const [vendor, setVendor] = useState(() => detailText(seed?.details, "vendor"));
  const [venue, setVenue] = useState(() => detailText(seed?.details, "venue"));

  // Excursion (and car) logistics: the pickup and the return. Wall-clock text,
  // not timestamps — see the note on `activityDetails` in the server's
  // booking-kinds schema for why an operator's "Approximate return time: 5:00"
  // must not be promoted to an instant.
  const [pickupTime, setPickupTime] = useState(() => detailText(seed?.details, "pickupTime"));
  const [pickupLocation, setPickupLocation] = useState(() =>
    detailText(seed?.details, "pickupLocation"),
  );
  const [arriveEarly, setArriveEarly] = useState(() =>
    detailText(seed?.details, "arriveMinutesBefore"),
  );
  const [returnTime, setReturnTime] = useState(
    () => detailText(seed?.details, "returnTime") || detailText(seed?.details, "dropoffTime"),
  );
  const [dropoffLocation, setDropoffLocation] = useState(() =>
    detailText(seed?.details, "dropoffLocation"),
  );
  const [description, setDescription] = useState(() => detailText(seed?.details, "description"));

  const seededStart = seedLocal(seed?.startsAt, seed?.startsAtTz);
  const seededEnd = seedLocal(seed?.endsAt, seed?.endsAtTz);
  const [startDate, setStartDate] = useState(
    () => detailText(seed?.details, "checkInDate") || seededStart.slice(0, 10),
  );
  const [startTime, setStartTime] = useState(() => seededStart.slice(11, 16));
  const [startsAtTz, setStartsAtTz] = useState(seed?.startsAtTz ?? "");
  const [endDate, setEndDate] = useState(
    () => detailText(seed?.details, "checkOutDate") || seededEnd.slice(0, 10),
  );
  const [endTime, setEndTime] = useState(() => seededEnd.slice(11, 16));
  const [endsAtTz, setEndsAtTz] = useState(seed?.endsAtTz ?? "");
  const startsAt = startDate && startTime ? `${startDate}T${startTime}` : "";
  const endsAt = endDate && endTime ? `${endDate}T${endTime}` : "";

  const [selected, setSelected] = useState<string[]>(booking?.personIds ?? []);
  const [cost, setCost] = useState(() =>
    seed?.costCents === null || seed?.costCents === undefined
      ? ""
      : (seed.costCents / 100).toFixed(2),
  );
  const [status, setStatus] = useState<BookingStatus>(booking?.status ?? "booked");
  // Real COLUMNS (reminder_mode / reminder_lead_minutes), not `details` keys,
  // so they have their own state and their own place in the patch rather than
  // riding along in details().
  const [reminderMode, setReminderMode] = useState<ReminderMode>(
    booking?.reminderMode ?? "inherit",
  );
  const [reminderLead, setReminderLead] = useState(
    booking?.reminderLeadMinutes === null || booking?.reminderLeadMinutes === undefined
      ? ""
      : String(booking.reminderLeadMinutes),
  );
  // Cancellation facts (#87) — real columns, so their own state, not details.
  const seededCancel = seedLocal(seed?.cancelBy, seed?.cancelByTz);
  const [cancelDate, setCancelDate] = useState(() => seededCancel.slice(0, 10));
  const [cancelTime, setCancelTime] = useState(() => seededCancel.slice(11, 16));
  const [cancelTz, setCancelTz] = useState(seed?.cancelByTz ?? "");
  const [refundability, setRefundability] = useState<Refundability | "">(seed?.refundability ?? "");
  const [cancellationTerms, setCancellationTerms] = useState(seed?.cancellationTerms ?? "");

  // The paying card (#89). Not for a draft: draft_booking has no such column,
  // and which card paid is the household's fact, not the email's.
  const [paidWithCardId, setPaidWithCardId] = useState(booking?.paidWithCardId ?? "");
  const [loadedCards, setLoadedCards] = useState<CardWithPerks[] | undefined>(cardsProp);
  useEffect(() => {
    if (!cardsEnabled || cardsProp !== undefined || editingDraft) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => api.cards.list())
      .then(
        (rows) => {
          if (!cancelled && Array.isArray(rows)) setLoadedCards(rows);
        },
        () => {},
      );
    return () => {
      cancelled = true;
    };
  }, [api, cardsEnabled, cardsProp, editingDraft]);
  const cards = cardsEnabled ? (cardsProp ?? loadedCards ?? []) : [];

  const formRef = useRef<HTMLFormElement>(null);
  const statusLabelId = useId();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  const zones = zoneOptions(seed);
  const recommendation = recommendCard(kind, cards);
  const showExcursion = EXCURSION_KINDS.has(kind);
  const showPickup = showExcursion || kind === "car";

  /**
   * Planned/Booked, plus whatever this booking already is. A draft import
   * edited here must not be silently promoted, and a cancelled booking must
   * not be silently revived, just because the control had nowhere to show it.
   */
  const statuses: BookingStatus[] = [
    ...new Set<BookingStatus>(["planned", "booked", ...(booking ? [booking.status] : [])]),
  ];

  function toggle(personId: string) {
    setSelected((prev) =>
      prev.includes(personId) ? prev.filter((id) => id !== personId) : [...prev, personId],
    );
  }

  /**
   * Per-kind `details`, validated server-side by the matching Zod schema in
   * `src/server/schemas/booking-kinds.ts`. Required fields there (carrier,
   * flightNumber, the two IATA codes, propertyName, vendor) are required
   * here too, because a ZodError from the server surfaces as a bare
   * "Invalid request" the operator cannot act on.
   *
   * When editing, the stored record is the starting point rather than an empty
   * object: `details` is replaced wholesale by the API, and rebuilding it from
   * this form alone would drop every key the form does not draw (a flight's
   * `seat`, an imported excursion's `duration`). Clearing a field the form DOES
   * draw still removes its key — that is the point of being able to edit.
   */
  function details(): Record<string, unknown> {
    const next: Record<string, unknown> = { ...asRecord(seed?.details) };
    const put = (key: string, value: string) => {
      const trimmed = value.trim();
      if (trimmed === "") delete next[key];
      else next[key] = trimmed;
    };

    switch (kind) {
      case "flight":
        put("carrier", carrier);
        put("flightNumber", flightNumber);
        put("originIata", originIata);
        put("destinationIata", destinationIata);
        break;
      case "lodging":
        put("propertyName", propertyName);
        put("checkInDate", startDate);
        put("checkOutDate", endDate);
        break;
      case "car":
        put("vendor", vendor);
        put("pickupLocation", pickupLocation);
        put("pickupTime", pickupTime);
        put("dropoffLocation", dropoffLocation);
        // A car's return field is spelled dropoffTime; an excursion's is
        // returnTime. One control, the key the kind's schema actually has.
        put("dropoffTime", returnTime);
        delete next.returnTime;
        break;
      case "activity":
      case "other":
        put("venue", venue);
        put("pickupTime", pickupTime);
        put("pickupLocation", pickupLocation);
        put("returnTime", returnTime);
        put("dropoffLocation", dropoffLocation);
        put("description", description);
        delete next.dropoffTime;
        if (arriveEarly.trim() === "") delete next.arriveMinutesBefore;
        else next.arriveMinutesBefore = Number(arriveEarly.trim());
        break;
    }
    return next;
  }

  /**
   * The minutes to store, or null to let `custom` fall back to the account
   * default. Only meaningful when the mode IS custom — the other two modes
   * store null, because a lead time attached to "off" is a number nothing
   * reads and everything is confused by.
   */
  function reminderLeadValue(): number | null {
    if (reminderMode !== "custom") return null;
    const trimmed = reminderLead.trim();
    if (trimmed === "") return null;
    return Number(trimmed);
  }

  function reminderProblem(): string | null {
    if (reminderMode !== "custom") return null;
    const trimmed = reminderLead.trim();
    if (trimmed === "") return null;
    const value = Number(trimmed);
    // `< 0`, not `<= 0`: zero minutes is "when it starts", which is the whole
    // reason this is a mode plus a number instead of one nullable number.
    if (!Number.isInteger(value) || value < 0 || value > MAX_REMINDER_LEAD) {
      return `Reminder lead time must be a whole number of minutes from 0 to ${MAX_REMINDER_LEAD}.`;
    }
    return null;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    let topMessage: string | null = null;
    const recordError = (field: string, message: string, bannerMessage = message) => {
      if (!(field in nextErrors)) nextErrors[field] = message;
      if (topMessage === null) topMessage = bannerMessage;
    };

    if (title.trim() === "") {
      recordError("title", "A title is required.");
    }
    if (kind === "flight") {
      if (carrier.trim() === "") {
        recordError(
          "carrier",
          "Airline is required.",
          "A flight needs an airline and a flight number.",
        );
      }
      if (flightNumber.trim() === "") {
        recordError(
          "flightNumber",
          "Flight number is required.",
          "A flight needs an airline and a flight number.",
        );
      }
      if (originIata.trim().length !== 3) {
        recordError(
          "originIata",
          "Must be a three-letter airport code.",
          "From and To must each be a three-letter airport code.",
        );
      }
      if (destinationIata.trim().length !== 3) {
        recordError(
          "destinationIata",
          "Must be a three-letter airport code.",
          "From and To must each be a three-letter airport code.",
        );
      }
    }
    if (kind === "lodging" && propertyName.trim() === "") {
      recordError("propertyName", "A stay needs a property name.");
    }
    if (kind === "car" && vendor.trim() === "") {
      recordError("vendor", "A car needs a rental company.");
    }
    if (showExcursion && toMinutes(arriveEarly) === null) {
      recordError("arriveEarly", "Arrive early must be a whole number of minutes.");
    }
    const reminderErr = reminderProblem();
    if (reminderErr !== null) {
      recordError("reminderLead", reminderErr);
    }
    // A timestamp without its zone renders every cross-timezone itinerary
    // wrong, so the server rejects the pair outright. Catch it here, where
    // the message can name the field.
    if (startTime !== "" && startDate === "") {
      recordError("startDate", "Pick a start date for the start time.");
    }
    if (endTime !== "" && endDate === "") {
      recordError("endDate", "Pick an end date for the end time.");
    }
    if (startsAt !== "" && startsAtTz === "") {
      recordError("startsAtTz", "Pick a timezone for the start time.");
    }
    if (endsAt !== "" && endsAtTz === "") {
      recordError("endsAtTz", "Pick a timezone for the end time.");
    }
    const cents = toCents(cost);
    if (cents === null) {
      recordError("cost", "Cost must be a number.");
    }
    if (cancelTime !== "" && cancelDate === "") {
      recordError("cancelDate", "Pick a date for the cancellation deadline.");
    }
    // The deadline is usually stated in the booking's own zone, so that is
    // the default when nobody picked another.
    const deadlineTz = cancelTz || startsAtTz;
    if (cancelDate !== "" && deadlineTz === "") {
      recordError("cancelTz", "Pick a timezone for the cancellation deadline.");
    }

    const invalidFields = Object.keys(nextErrors);
    if (invalidFields.length > 0 || cents === null) {
      setFieldErrors(nextErrors);
      setError(topMessage);
      focusFirstInvalid(formRef.current, invalidFields);
      return;
    }

    let startsUtc: string | undefined;
    let endsUtc: string | undefined;
    let cancelUtc: string | undefined;
    try {
      if (startsAt !== "") startsUtc = zonedToUtc(startsAt, startsAtTz);
      if (endsAt !== "") endsUtc = zonedToUtc(endsAt, endsAtTz);
      // No time means the end of that day: "free cancellation until Oct 7"
      // is still free in the evening of Oct 7.
      if (cancelDate !== "") {
        cancelUtc = zonedToUtc(`${cancelDate}T${cancelTime || "23:59"}`, deadlineTz);
      }
    } catch (err) {
      setError(err instanceof RangeError ? err.message : errorMessage(err));
      return;
    }

    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      // MODE DIFFERENCE 3 of 3: where the typed values go.
      const cancellation = {
        cancelBy: cancelUtc ?? null,
        cancelByTz: cancelUtc ? deadlineTz : null,
        refundability: refundability === "" ? null : refundability,
        cancellationTerms: cancellationTerms.trim() === "" ? null : cancellationTerms.trim(),
      };
      if (draft) {
        await saveDraft(draft, startsUtc, endsUtc, cents, cancellation);
      } else if (booking) {
        await saveEdit(booking, startsUtc, endsUtc, cents, cancellation);
      } else {
        await saveNew(startsUtc, endsUtc, cents, cancellation);
      }
      onSaved();
    } catch (err) {
      // Never close on failure. A 400 from a per-kind schema or a 403 for a
      // viewer must leave the typed booking on screen.
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveNew(
    startsUtc: string | undefined,
    endsUtc: string | undefined,
    cents: number | undefined,
    cancellation: CancellationValues,
  ) {
    if (!trip) throw new Error("No trip to add this booking to.");
    const created = await api.trips.createBooking(trip.id, {
      kind,
      title: title.trim(),
      status,
      details: details(),
      ...(location.trim() === "" ? {} : { location: location.trim() }),
      ...(confirmationNumber.trim() === ""
        ? {}
        : { confirmationNumber: confirmationNumber.trim() }),
      ...(startsUtc ? { startsAt: startsUtc, startsAtTz } : {}),
      ...(endsUtc ? { endsAt: endsUtc, endsAtTz } : {}),
      ...(cents === undefined ? {} : { costCents: cents }),
      // Only what was filled in: the create schema pairs cancelBy with its
      // zone, and an absent key is "not recorded" exactly as null would be.
      ...(cancellation.cancelBy
        ? { cancelBy: cancellation.cancelBy, cancelByTz: cancellation.cancelByTz! }
        : {}),
      ...(cancellation.refundability ? { refundability: cancellation.refundability } : {}),
      ...(cancellation.cancellationTerms
        ? { cancellationTerms: cancellation.cancellationTerms }
        : {}),
      ...(paidWithCardId === "" ? {} : { paidWithCardId }),
      ...(showSharing ? sharing : {}),
    });
    for (const personId of selected) {
      await api.bookings.assignPerson(created.id, personId);
    }
    // A follow-up patch rather than a key on the create body: the create route
    // is the one schema that does not accept the reminder columns, and a
    // non-strict Zod object would SILENTLY DROP them — an override the operator
    // watched themselves set and that never existed. A new booking defaults to
    // 'inherit' server-side, so nothing is sent unless something was chosen.
    if (reminderMode !== "inherit") {
      await api.bookings.update(created.id, {
        reminderMode,
        reminderLeadMinutes: reminderLeadValue(),
      });
    }
  }

  /**
   * The correction path: the draft row is patched in place and stays pending,
   * so the reviewer can fix a wrong time now and decide which trip it belongs
   * to later. Nothing here creates a booking — the accept still does that, and
   * it will read exactly these values.
   *
   * `null` where a field was emptied, including the confirmation number: a
   * draft's is shown in the clear, so blank is an instruction rather than the
   * "leave the masked value alone" it means for a stored booking.
   *
   * Travellers are absent on purpose. A draft has no `booking_person` rows to
   * move; the accept matches the extractor's traveller NAMES against the
   * household's people, and those names are not this form's to rewrite.
   */
  async function saveDraft(
    current: PendingImportDraft,
    startsUtc: string | undefined,
    endsUtc: string | undefined,
    cents: number | undefined,
    cancellation: CancellationValues,
  ) {
    await api.imports.updateDraft(current.id, {
      kind,
      title: title.trim(),
      details: details(),
      location: location.trim() === "" ? null : location.trim(),
      startsAt: startsUtc ?? null,
      startsAtTz: startsUtc ? startsAtTz : null,
      endsAt: endsUtc ?? null,
      endsAtTz: endsUtc ? endsAtTz : null,
      costCents: cents ?? null,
      confirmationNumber: confirmationNumber.trim() === "" ? null : confirmationNumber.trim(),
      ...cancellation,
    });
  }

  /**
   * `null` where the field was emptied, so clearing a date or a cost in the
   * form actually clears it. The confirmation number is the exception: the
   * form is never seeded with the stored one (it is masked, and echoing a
   * masked value back is a deliberate 400), so blank means "leave it alone"
   * and clearing it has its own control.
   */
  async function saveEdit(
    current: Booking,
    startsUtc: string | undefined,
    endsUtc: string | undefined,
    cents: number | undefined,
    cancellation: CancellationValues,
  ) {
    const patch: UpdateBookingInput = {
      kind,
      title: title.trim(),
      status,
      details: details(),
      location: location.trim() === "" ? null : location.trim(),
      startsAt: startsUtc ?? null,
      startsAtTz: startsUtc ? startsAtTz : null,
      endsAt: endsUtc ?? null,
      endsAtTz: endsUtc ? endsAtTz : null,
      costCents: cents ?? null,
      reminderMode,
      reminderLeadMinutes: reminderLeadValue(),
      ...cancellation,
      // Only when it changed: a trip guest cannot list the household's cards,
      // so their picker cannot show the stored one, and re-sending "" would
      // silently clear a card they never saw.
      ...((current.paidWithCardId ?? "") === paidWithCardId
        ? {}
        : { paidWithCardId: paidWithCardId === "" ? null : paidWithCardId }),
      ...(confirmationNumber.trim() === ""
        ? {}
        : { confirmationNumber: confirmationNumber.trim() }),
    };
    await api.bookings.update(current.id, patch);
    if (
      showSharing &&
      (sharing.visibility !== (current.visibility ?? "private") ||
        sharing.shareCost !== (current.shareCost ?? false) ||
        sharing.shareConfirmation !== (current.shareConfirmation ?? false))
    ) {
      await api.bookings.setSharing(current.id, sharing);
    }

    // Travellers are a join table, not a column, so they move separately —
    // one call per actual change, never a blanket re-assign.
    for (const personId of selected) {
      if (!current.personIds.includes(personId)) {
        await api.bookings.assignPerson(current.id, personId);
      }
    }
    for (const personId of current.personIds) {
      if (!selected.includes(personId)) {
        await api.bookings.unassignPerson(current.id, personId);
      }
    }
  }

  return (
    <Dialog
      title={editingDraft ? "Edit import" : editing ? "Edit booking" : "Add booking"}
      subtitle={seed?.title ?? trip?.title}
      onClose={onClose}
      restoreFocusTo={restoreFocusTo}
      fallbackFocusTo={fallbackFocusTo}
    >
      <form ref={formRef} noValidate onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div className="seg" role="radiogroup" aria-label="Booking kind" style={{ width: "100%" }}>
          {KINDS.map(({ id, label, Icon }) => (
            <label key={id} className="seg-opt" style={{ flex: 1, justifyContent: "center" }}>
              <input
                type="radio"
                name="booking-kind"
                value={id}
                checked={kind === id}
                onChange={() => {
                  setKind(id);
                  setFieldErrors({});
                }}
              />
              <Icon size={14} /> {label}
            </label>
          ))}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <FormField id="bd-title" label="Title" required error={fieldErrors.title}>
            {(props) => (
              <input
                {...props}
                name="title"
                className="input"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  clearFieldError("title");
                }}
              />
            )}
          </FormField>
          <FormField
            id="bd-conf"
            label="Confirmation #"
            hint={
              editing && booking.confirmationNumberMasked
                ? `Leave blank to keep ${booking.confirmationNumberMasked}.`
                : undefined
            }
          >
            {(props) => (
              <input
                {...props}
                name="confirmationNumber"
                className="input"
                autoComplete="off"
                placeholder="ABC123"
                value={confirmationNumber}
                onChange={(e) => setConfirmationNumber(e.target.value)}
              />
            )}
          </FormField>
        </div>

        {kind === "flight" && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <FormField id="bd-carrier" label="Airline" required error={fieldErrors.carrier}>
                {(props) => (
                  <input
                    {...props}
                    name="carrier"
                    className="input"
                    value={carrier}
                    onChange={(e) => {
                      setCarrier(e.target.value);
                      clearFieldError("carrier");
                    }}
                  />
                )}
              </FormField>
              <FormField
                id="bd-flightno"
                label="Flight number"
                required
                error={fieldErrors.flightNumber}
              >
                {(props) => (
                  <input
                    {...props}
                    name="flightNumber"
                    className="input"
                    value={flightNumber}
                    onChange={(e) => {
                      setFlightNumber(e.target.value);
                      clearFieldError("flightNumber");
                    }}
                  />
                )}
              </FormField>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <FormField id="bd-from" label="From" required error={fieldErrors.originIata}>
                {(props) => (
                  <input
                    {...props}
                    name="originIata"
                    className="input"
                    maxLength={3}
                    placeholder="BOI"
                    value={originIata}
                    onChange={(e) => {
                      setOriginIata(e.target.value);
                      clearFieldError("originIata");
                    }}
                  />
                )}
              </FormField>
              <FormField id="bd-to" label="To" required error={fieldErrors.destinationIata}>
                {(props) => (
                  <input
                    {...props}
                    name="destinationIata"
                    className="input"
                    maxLength={3}
                    placeholder="STS"
                    value={destinationIata}
                    onChange={(e) => {
                      setDestinationIata(e.target.value);
                      clearFieldError("destinationIata");
                    }}
                  />
                )}
              </FormField>
            </div>
          </>
        )}

        {kind === "lodging" && (
          <FormField
            id="bd-property"
            label="Property name"
            required
            error={fieldErrors.propertyName}
          >
            {(props) => (
              <input
                {...props}
                name="propertyName"
                className="input"
                value={propertyName}
                onChange={(e) => {
                  setPropertyName(e.target.value);
                  clearFieldError("propertyName");
                }}
              />
            )}
          </FormField>
        )}

        {kind === "car" && (
          <FormField id="bd-vendor" label="Rental company" required error={fieldErrors.vendor}>
            {(props) => (
              <input
                {...props}
                name="vendor"
                className="input"
                value={vendor}
                onChange={(e) => {
                  setVendor(e.target.value);
                  clearFieldError("vendor");
                }}
              />
            )}
          </FormField>
        )}

        {showExcursion && (
          <div className="field">
            <label htmlFor="bd-venue">Venue or operator</label>
            <input
              id="bd-venue"
              className="input"
              value={venue}
              onChange={(e) => setVenue(e.target.value)}
            />
          </div>
        )}

        {/*
          The excursion's whole point. A tour confirmation's useful content is
          "1:30pm at Quarter Circle/West Side Parking Lot, be there 15 minutes
          early, back around 5" — none of which is a start/end instant, and all
          of which used to be unrepresentable without hand-editing JSON.
        */}
        {showPickup && (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 12 }}>
              <div className="field">
                <label htmlFor="bd-pickup-time">Pickup time</label>
                <input
                  id="bd-pickup-time"
                  className="input"
                  placeholder="1:30 PM"
                  value={pickupTime}
                  onChange={(e) => setPickupTime(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="bd-pickup-place">Pickup location</label>
                <input
                  id="bd-pickup-place"
                  className="input"
                  placeholder="Quarter Circle/West Side Parking Lot"
                  value={pickupLocation}
                  onChange={(e) => setPickupLocation(e.target.value)}
                />
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 12 }}>
              <div className="field">
                <label htmlFor="bd-return-time">
                  {kind === "car" ? "Drop-off time" : "Return time"}
                </label>
                <input
                  id="bd-return-time"
                  className="input"
                  placeholder="5:00 PM"
                  value={returnTime}
                  onChange={(e) => setReturnTime(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="bd-return-place">
                  {kind === "car" ? "Drop-off location" : "Return location"}
                </label>
                <input
                  id="bd-return-place"
                  className="input"
                  value={dropoffLocation}
                  onChange={(e) => setDropoffLocation(e.target.value)}
                />
              </div>
            </div>
          </>
        )}

        {showExcursion && (
          <>
            <FormField
              id="bd-arrive-early"
              label="Arrive early (minutes)"
              error={fieldErrors.arriveEarly}
            >
              {(props) => (
                <input
                  {...props}
                  name="arriveEarly"
                  className="input"
                  inputMode="numeric"
                  placeholder="15"
                  value={arriveEarly}
                  onChange={(e) => {
                    setArriveEarly(e.target.value);
                    clearFieldError("arriveEarly");
                  }}
                />
              )}
            </FormField>
            <FormField id="bd-description" label="Description">
              {(props) => (
                <textarea
                  {...props}
                  name="description"
                  className="input"
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              )}
            </FormField>
          </>
        )}

        <div className="field">
          <label htmlFor="bd-location">Location</label>
          <input
            id="bd-location"
            className="input"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
          />
        </div>

        <fieldset className="card" style={{ display: "grid", gap: 12, padding: 12 }}>
          <legend style={{ padding: "0 6px", fontWeight: 650 }}>
            {kind === "lodging" ? "Stay dates" : "Schedule"}
          </legend>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(150px, 1fr) minmax(110px, .7fr)",
              gap: 12,
            }}
          >
            <FormField
              id="bd-start-date"
              label={kind === "lodging" ? "Check-in date" : "Start date"}
              error={fieldErrors.startDate}
            >
              {(props) => (
                <input
                  {...props}
                  name="startDate"
                  className="input"
                  type="date"
                  value={startDate}
                  onChange={(e) => {
                    setStartDate(e.target.value);
                    clearFieldError("startDate");
                    if (!e.target.value) setStartTime("");
                    if (!endDate) setEndDate(e.target.value);
                  }}
                />
              )}
            </FormField>
            <FormField
              id="bd-start-time"
              label={kind === "lodging" ? "Check-in time (optional)" : "Start time"}
            >
              {(props) => (
                <input
                  {...props}
                  name="startTime"
                  className="input"
                  type="time"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                />
              )}
            </FormField>
            <FormField
              id="bd-end-date"
              label={kind === "lodging" ? "Check-out date" : "End date"}
              error={fieldErrors.endDate}
            >
              {(props) => (
                <input
                  {...props}
                  name="endDate"
                  className="input"
                  type="date"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(e) => {
                    setEndDate(e.target.value);
                    clearFieldError("endDate");
                    if (!e.target.value) setEndTime("");
                  }}
                />
              )}
            </FormField>
            <FormField
              id="bd-end-time"
              label={kind === "lodging" ? "Check-out time (optional)" : "End time"}
            >
              {(props) => (
                <input
                  {...props}
                  name="endTime"
                  className="input"
                  type="time"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                />
              )}
            </FormField>
          </div>
          <FormField id="bd-starts-tz" label="Timezone" error={fieldErrors.startsAtTz}>
            {(props) => (
              <select
                {...props}
                name="startsAtTz"
                className="input"
                value={startsAtTz}
                onChange={(e) => {
                  setStartsAtTz(e.target.value);
                  clearFieldError("startsAtTz");
                  clearFieldError("cancelTz");
                  if (kind !== "flight") {
                    setEndsAtTz(e.target.value);
                    clearFieldError("endsAtTz");
                  }
                }}
              >
                <option value="">Pick a timezone…</option>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          {kind === "flight" && (
            <FormField id="bd-ends-tz" label="Arrives timezone" error={fieldErrors.endsAtTz}>
              {(props) => (
                <select
                  {...props}
                  name="endsAtTz"
                  className="input"
                  value={endsAtTz}
                  onChange={(e) => {
                    setEndsAtTz(e.target.value);
                    clearFieldError("endsAtTz");
                  }}
                >
                  <option value="">Pick a timezone…</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          )}
          {kind === "lodging" && (
            <p className="text-muted" style={{ margin: 0 }}>
              Times are optional. The stay will still appear on every day from check-in through
              check-out.
            </p>
          )}
        </fieldset>

        <fieldset className="card" style={{ display: "grid", gap: 12, padding: 12 }}>
          <legend style={{ padding: "0 6px", fontWeight: 650 }}>Cancellation</legend>
          <div
            className="seg seg-grid"
            role="radiogroup"
            aria-label="Refundability"
            style={{ width: "100%" }}
          >
            {REFUNDABILITY_CHOICES.map(({ id, label }) => (
              <label key={id || "unknown"} className="seg-opt">
                <input
                  type="radio"
                  name="booking-refundability"
                  value={id}
                  checked={refundability === id}
                  onChange={() => setRefundability(id)}
                />
                {label}
              </label>
            ))}
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(150px, 1fr) minmax(110px, .7fr)",
              gap: 12,
            }}
          >
            <FormField
              id="bd-cancel-date"
              label="Free cancellation until"
              error={fieldErrors.cancelDate}
            >
              {(props) => (
                <input
                  {...props}
                  name="cancelDate"
                  className="input"
                  type="date"
                  value={cancelDate}
                  onChange={(e) => {
                    setCancelDate(e.target.value);
                    clearFieldError("cancelDate");
                    if (!e.target.value) setCancelTime("");
                  }}
                />
              )}
            </FormField>
            <FormField id="bd-cancel-time" label="Deadline time (optional)">
              {(props) => (
                <input
                  {...props}
                  name="cancelTime"
                  className="input"
                  type="time"
                  value={cancelTime}
                  onChange={(e) => setCancelTime(e.target.value)}
                />
              )}
            </FormField>
          </div>
          {cancelDate !== "" && (
            <FormField id="bd-cancel-tz" label="Deadline timezone" error={fieldErrors.cancelTz}>
              {(props) => (
                <select
                  {...props}
                  name="cancelTz"
                  className="input"
                  value={cancelTz || startsAtTz}
                  onChange={(e) => {
                    setCancelTz(e.target.value);
                    clearFieldError("cancelTz");
                  }}
                >
                  <option value="">Pick a timezone…</option>
                  {zones.map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          )}
          <div className="field">
            <label htmlFor="bd-cancel-terms">Cancellation terms</label>
            <textarea
              id="bd-cancel-terms"
              className="input"
              rows={2}
              placeholder="Free cancellation until 48 hours before check-in"
              value={cancellationTerms}
              onChange={(e) => setCancellationTerms(e.target.value)}
            />
          </div>
        </fieldset>

        {cardsEnabled && !editingDraft && (cards.length > 0 || paidWithCardId !== "") && (
          <div className="field">
            <label htmlFor="bd-paid-with">Paid with</label>
            <select
              id="bd-paid-with"
              className="input"
              value={paidWithCardId}
              onChange={(e) => setPaidWithCardId(e.target.value)}
            >
              <option value="">No card recorded</option>
              {cards.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
              {paidWithCardId !== "" && !cards.some((c) => c.id === paidWithCardId) && (
                <option value={paidWithCardId}>A household card</option>
              )}
            </select>
            {recommendation && (
              <p
                className="card-hint"
                data-testid="card-hint"
                style={{ margin: "4px 0 0", fontSize: 12 }}
              >
                <span className="text-muted">Suggested: </span>
                <strong>{recommendation.card.name}</strong>
                <span className="text-muted"> — {recommendation.reasons.join(" · ")}</span>
                {paidWithCardId !== recommendation.card.id && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ padding: "0 6px", fontSize: 12 }}
                      onClick={() => setPaidWithCardId(recommendation.card.id)}
                    >
                      Use this card
                    </button>
                  </>
                )}
              </p>
            )}
          </div>
        )}

        {/*
          The reminder override. Absent for a pending import, which has no
          reminder columns at all — a draft is not schedulable until it becomes
          a booking, so a control here would edit nothing.
        */}
        {!editingDraft && (
          <fieldset className="card" style={{ display: "grid", gap: 12, padding: 12 }}>
            <legend style={{ padding: "0 6px", fontWeight: 650 }}>Reminder</legend>
            <div className="seg" role="radiogroup" aria-label="Reminder" style={{ width: "100%" }}>
              {REMINDER_CHOICES.map(({ id, label }) => (
                <label key={id} className="seg-opt" style={{ flex: 1, justifyContent: "center" }}>
                  <input
                    type="radio"
                    name="booking-reminder"
                    value={id}
                    checked={reminderMode === id}
                    onChange={() => setReminderMode(id)}
                  />
                  {label}
                </label>
              ))}
            </div>
            {reminderMode === "custom" && (
              <FormField
                id="bd-reminder-lead"
                label="Minutes before it starts"
                error={fieldErrors.reminderLead}
                hint="0 means right when it starts. Leave blank to use your default. To get no reminder at all, choose “No reminder” above."
              >
                {(props) => (
                  <input
                    {...props}
                    name="reminderLead"
                    className="input"
                    inputMode="numeric"
                    placeholder="60"
                    value={reminderLead}
                    onChange={(e) => {
                      setReminderLead(e.target.value);
                      clearFieldError("reminderLead");
                    }}
                  />
                )}
              </FormField>
            )}
            {reminderMode === "inherit" && (
              <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
                Uses the lead time from your notification settings.
              </p>
            )}
            {reminderMode === "off" && (
              <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
                Nobody is reminded about this booking, whatever their own settings say.
              </p>
            )}
          </fieldset>
        )}

        {/*
          MODE DIFFERENCE 2 of 3: a pending import has neither of these yet.
          Travellers are `booking_person` rows that do not exist until the
          accept creates them (it matches the extractor's names against the
          household's people), and a draft's status is pending/accepted/
          dismissed — a queue, not Planned/Booked — resolved by accepting or
          dismissing it rather than by a control in this form.
        */}
        {!editingDraft && (
          <FieldGroup legend="Who's on it">
            <TravelerToggles people={people} selected={selected} onToggle={toggle} />
          </FieldGroup>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <FormField id="bd-cost" label="Cost" error={fieldErrors.cost}>
            {(props) => (
              <input
                {...props}
                name="cost"
                className="input"
                inputMode="decimal"
                placeholder="684.30"
                value={cost}
                onChange={(e) => {
                  setCost(e.target.value);
                  clearFieldError("cost");
                }}
              />
            )}
          </FormField>
          {!editingDraft && (
            <div className="field">
              <span id={statusLabelId} className="field-label">
                Status
              </span>
              <div
                className="seg"
                role="radiogroup"
                aria-labelledby={statusLabelId}
                style={{ width: "100%" }}
              >
                {statuses.map((s) => (
                  <label key={s} className="seg-opt" style={{ flex: 1, justifyContent: "center" }}>
                    <input
                      type="radio"
                      name="booking-status"
                      value={s}
                      checked={status === s}
                      onChange={() => setStatus(s)}
                    />
                    {STATUS_LABELS[s]}
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        {showSharing && (
          <FieldGroup legend="Who can see this">
            <SharingSlider householdName={householdName} value={sharing} onChange={setSharing} />
          </FieldGroup>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {editingDraft ? "Save import" : editing ? "Save changes" : "Save booking"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const STATUS_LABELS: Record<BookingStatus, string> = {
  draft: "Draft",
  planned: "Planned",
  booked: "Booked",
  cancelled: "Cancelled",
};

type CancellationValues = {
  cancelBy: string | null;
  cancelByTz: string | null;
  refundability: Refundability | null;
  cancellationTerms: string | null;
};
