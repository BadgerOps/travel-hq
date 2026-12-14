import { useEffect, useMemo, useState } from "react";
import type { RefObject } from "react";
import { BellRinging, BellSlash, Clock, MapPin, PencilSimple, Trash } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import type {
  Booking,
  BookingSourceArtifact,
  BookingSubscriptionState,
  CardWithPerks,
  Person,
} from "../api/types.js";
import { formatDeadline } from "../lib/cancellation.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";
import { RefundabilityBadge } from "./RefundabilityBadge.js";
import { DirectionsLink } from "./DirectionsLink.js";
import { bookingMapTarget } from "../lib/maps.js";
import { useCanWrite, useIdentity } from "../api/identity.js";
import { useIsOffline } from "../lib/connectivity.js";
import { formatBookingWhen } from "../lib/dates.js";
import { errorMessage } from "../lib/errors.js";
import { formatMoney } from "../lib/money.js";
import { BookingDialog } from "../trip/BookingDialog.js";
import { Dialog } from "./Dialog.js";
import { MaskedValue } from "./MaskedValue.js";
import { StructuredDetails } from "./StructuredDetails.js";
import { TravelerToggles } from "./TravelerToggles.js";

/**
 * The logistics keys this dialog renders itself, in the order it renders
 * them. They are lifted out of the generic label–value grid because for an
 * excursion they ARE the booking: "Pickup 1:30 PM · Quarter Circle/West Side
 * Parking Lot" is what someone opens this dialog on the morning of the tour
 * to read, and "Arrive minutes before: 15" buried between "Operator" and
 * "Party size" is not that.
 *
 * Kept in sync by hand with `activityDetails`/`carDetails` in
 * src/server/schemas/booking-kinds.ts — the client may import types from the
 * server but not values, so there is nothing to share.
 */
const LOGISTICS_KEYS = [
  "pickupTime",
  "pickupLocation",
  "arriveMinutesBefore",
  "returnTime",
  "dropoffTime",
  "dropoffLocation",
] as const;

export function BookingDetailDialog({
  booking,
  people = [],
  cards,
  api = defaultApi,
  onPeopleChanged,
  onSaved,
  onDeleted,
  onClose,
  cardsEnabled = CARDS_OPTIMIZER_ENABLED,
  restoreFocusTo,
  fallbackFocusTo,
}: {
  booking: Booking;
  people?: Person[];
  /** The household's cards, to name the paying card; absent for a trip guest. */
  cards?: CardWithPerks[];
  api?: typeof defaultApi;
  onPeopleChanged?: () => void;
  /**
   * Called after an edit is saved. The booking this dialog was handed is a
   * snapshot the parent owns, so the parent — not this component — decides
   * how to refresh it (TripDetail reloads the trip and closes the dialog).
   */
  onSaved?: () => void;
  /** Called after the booking is deleted; the parent closes and reloads. */
  onDeleted?: () => void;
  onClose: () => void;
  cardsEnabled?: boolean;
  restoreFocusTo?: RefObject<HTMLElement | null>;
  fallbackFocusTo?: RefObject<HTMLElement | null>;
}) {
  // Capture the trigger element during initial render (before Dialog's mount
  // effect calls showModal()) so swapping to BookingDialog preserves the
  // original connected trigger instead of capturing the unmounting Edit button.
  const [capturedTrigger] = useState<HTMLElement | null>(() => {
    if (typeof document === "undefined") return null;
    const active = document.activeElement;
    return active instanceof HTMLElement && active !== document.body ? active : null;
  });
  const capturedTriggerRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({ current: capturedTrigger }),
    [capturedTrigger],
  );
  const effectiveRestoreFocusTo = restoreFocusTo ?? capturedTriggerRef;
  const [artifact, setArtifact] = useState<BookingSourceArtifact | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [personIds, setPersonIds] = useState(booking.personIds);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [peopleBusy, setPeopleBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [subscription, setSubscription] = useState<BookingSubscriptionState | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [subscriptionBusy, setSubscriptionBusy] = useState(false);
  const canWrite = useCanWrite();
  const identity = useIdentity();
  const isHouseholdViewer = identity?.role === "viewer";
  const offline = useIsOffline();

  /**
   * Permanent server-side delete; the dialog's snapshot then describes a row
   * that no longer exists, so the parent closes and reloads (like onSaved).
   */
  async function deleteBooking() {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.bookings.remove(booking.id);
      onDeleted?.();
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeleteBusy(false);
    }
  }

  useEffect(() => {
    if (isHouseholdViewer) {
      setArtifact(undefined);
      setError(null);
      return;
    }
    if (!booking.sourceInboundEmailId) {
      setArtifact(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setArtifact(undefined);
    setError(null);
    api.bookings.artifact(booking.id).then(
      (result) => {
        if (!cancelled) setArtifact(result.artifact);
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, booking.id, booking.sourceInboundEmailId, isHouseholdViewer]);

  useEffect(() => {
    const forBooking = api.notifications?.forBooking;
    if (!forBooking) return;
    let cancelled = false;
    forBooking(booking.id).then(
      (state) => {
        if (!cancelled) setSubscription(state);
      },
      () => {
        // An unreadable subscription state hides the control rather than
        // showing an error: the dialog's job is the booking, and a failure
        // here must not sit on top of it.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, booking.id]);

  /**
   * Follow or stop following this one booking. `null` clears the explicit
   * choice and falls back to the implicit answer — travelling on it, or a
   * trip-wide decision — which is a third state a two-button control could
   * not otherwise return to.
   *
   * Deliberately NOT behind `useCanWrite()`. This writes a row keyed by the
   * signed-in user, not household data, and the person most likely to want it
   * is a shared-trip account: a household viewer following a flight they are
   * not on.
   */
  async function setSubscribed(next: boolean | null) {
    const setBooking = api.notifications?.setBooking;
    if (!setBooking || subscriptionBusy) return;
    setSubscriptionBusy(true);
    setSubscriptionError(null);
    try {
      setSubscription(await setBooking(booking.id, next));
    } catch (err) {
      setSubscriptionError(errorMessage(err));
    } finally {
      setSubscriptionBusy(false);
    }
  }

  async function togglePerson(personId: string) {
    if (peopleBusy) return;
    const assigned = personIds.includes(personId);
    setPeopleBusy(true);
    setPeopleError(null);
    try {
      if (assigned) {
        await api.bookings.unassignPerson(booking.id, personId);
        setPersonIds((current) => current.filter((id) => id !== personId));
      } else {
        await api.bookings.assignPerson(booking.id, personId);
        setPersonIds((current) => [...current, personId]);
      }
      onPeopleChanged?.();
    } catch (err) {
      setPeopleError(errorMessage(err));
    } finally {
      setPeopleBusy(false);
    }
  }

  async function addMyself() {
    if (peopleBusy) return;
    setPeopleBusy(true);
    setPeopleError(null);
    try {
      const me = await api.people.ensureMe();
      // Link-or-nothing since the profile work: a person row is what makes
      // somebody part of the household, and an account invited to one shared
      // trip has none. There is no safe fallback — assigning any other row
      // would put the WRONG traveller on this booking — so report it.
      if (!me) {
        setPeopleError(
          "You are not on this household's list of people, so there is nobody to add. " +
            "Ask a household owner to add you, then try again.",
        );
        return;
      }
      if (!personIds.includes(me.id)) {
        await api.bookings.assignPerson(booking.id, me.id);
        setPersonIds((current) => [...current, me.id]);
      }
      onPeopleChanged?.();
    } catch (err) {
      setPeopleError(errorMessage(err));
    } finally {
      setPeopleBusy(false);
    }
  }

  // The edit form replaces this dialog rather than stacking a second one on
  // top of it: two nested modals share one Escape key and one scroll lock.
  if (editing) {
    return (
      <BookingDialog
        // `personIds`, not `booking.personIds`: the toggles above write
        // through to the server immediately, so the prop is already stale if
        // anyone was linked or unlinked before Edit was pressed — and the edit
        // form diffs against what it was seeded with, which would undo them.
        booking={{ ...booking, personIds }}
        people={people}
        cards={cards}
        api={api}
        onSaved={() => {
          setEditing(false);
          // The snapshot this dialog holds is now stale; the parent refreshes.
          (onSaved ?? onPeopleChanged)?.();
        }}
        onClose={() => setEditing(false)}
        restoreFocusTo={effectiveRestoreFocusTo}
        fallbackFocusTo={fallbackFocusTo}
      />
    );
  }

  return (
    <Dialog
      title={booking.title}
      subtitle="Booking details"
      onClose={onClose}
      restoreFocusTo={effectiveRestoreFocusTo}
      fallbackFocusTo={fallbackFocusTo}
    >
      <div style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", gap: 7, flexWrap: "wrap", alignItems: "center" }}>
          <span className="tag tag-accent">{booking.kind}</span>
          <span className="tag tag-neutral">{booking.status}</span>
          <RefundabilityBadge value={booking.refundability} />
          {canWrite && (
            <button
              type="button"
              className="btn btn-secondary"
              style={{ marginLeft: "auto" }}
              aria-label={`Edit ${booking.title}`}
              disabled={offline}
              title={offline ? "Unavailable while offline" : undefined}
              onClick={() => setEditing(true)}
            >
              <PencilSimple size={14} /> Edit
            </button>
          )}
          {canWrite && !confirmingDelete && (
            <button
              type="button"
              className="btn btn-ghost"
              aria-label={`Delete ${booking.title}`}
              disabled={offline}
              title={offline ? "Unavailable while offline" : undefined}
              onClick={() => setConfirmingDelete(true)}
            >
              <Trash size={14} /> Delete
            </button>
          )}
          {canWrite && confirmingDelete && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                aria-label={`Confirm delete ${booking.title}`}
                disabled={deleteBusy}
                onClick={() => void deleteBooking()}
              >
                <Trash size={14} /> Confirm delete
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={deleteBusy}
                onClick={() => setConfirmingDelete(false)}
              >
                Keep
              </button>
            </>
          )}
        </div>
        {deleteError && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {deleteError}
          </p>
        )}
        <div className="card-meta">{formatBookingWhen(booking, "No date yet")}</div>
        {(() => {
          const mapTarget = bookingMapTarget(booking);
          const displayLocation = booking.location || mapTarget?.address;
          if (!displayLocation && !mapTarget) return null;
          return (
            <div className="card-body booking-location-row">
              {displayLocation && <span>{displayLocation}</span>}
              <DirectionsLink target={mapTarget} compact />
            </div>
          );
        })()}
        <ExcursionLogistics details={booking.details} />
        {booking.confirmationNumberMasked && (
          <div className="card-meta">
            Confirmation{" "}
            <MaskedValue
              masked={booking.confirmationNumberMasked}
              onReveal={async () =>
                (await api.trips.revealConfirmation(booking.tripId, booking.id)).value
              }
            />
          </div>
        )}
        {booking.costCents !== null && (
          <div className="card-meta">Cost {formatMoney(booking.costCents)}</div>
        )}
        {booking.cancelBy && booking.cancelByTz && (
          <div className="card-meta">
            Free cancellation until {formatDeadline(booking.cancelBy, booking.cancelByTz)}
          </div>
        )}
        {booking.cancellationTerms && (
          <div className="card-body" style={{ fontSize: 12.5 }}>
            {booking.cancellationTerms}
          </div>
        )}
        {cardsEnabled && booking.paidWithCardId && (
          <div className="card-meta">
            Paid with{" "}
            {cards?.find((c) => c.id === booking.paidWithCardId)?.name ?? "a household card"}
          </div>
        )}
        {hasDetails(booking.details, LOGISTICS_KEYS) && (
          <>
            <h3 className="heading-subsection" style={{ margin: "4px 0 0" }}>
              Booking details
            </h3>
            {/* The logistics are already rendered above, in their own block. */}
            <StructuredDetails value={booking.details} omit={[...LOGISTICS_KEYS]} />
          </>
        )}

        {(people.length > 0 || canWrite) && (
          <>
            <hr className="hr" style={{ margin: "4px 0" }} />
            <h3 className="heading-subsection" style={{ margin: 0 }}>
              Travelers
            </h3>
            <p className="text-muted" style={{ margin: 0 }}>
              Profile emails are linked automatically when the reservation identifies them. You can
              adjust this event manually.
            </p>
            {peopleError && (
              <p className="warning" role="alert" style={{ margin: 0 }}>
                {peopleError}
              </p>
            )}
            {canWrite ? (
              <div aria-busy={peopleBusy} style={{ display: "grid", gap: 8 }}>
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={peopleBusy}
                    onClick={() => void addMyself()}
                  >
                    Add myself
                  </button>
                </div>
                <TravelerToggles
                  people={people}
                  selected={personIds}
                  onToggle={(personId) => void togglePerson(personId)}
                />
              </div>
            ) : (
              <p className="card-meta" style={{ margin: 0 }}>
                {people
                  .filter((person) => personIds.includes(person.id))
                  .map((person) => person.displayName)
                  .join(", ") || "No travelers linked"}
              </p>
            )}
          </>
        )}

        {subscription && (
          <>
            <hr className="hr" style={{ margin: "4px 0" }} />
            <h3 className="heading-subsection" style={{ margin: 0 }}>
              Notifications
            </h3>
            <p className="text-muted" style={{ margin: 0 }}>
              {explainSubscription(subscription)}
            </p>
            {subscriptionError && (
              <p className="warning" role="alert" style={{ margin: 0 }}>
                {subscriptionError}
              </p>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {subscription.subscribed ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={subscriptionBusy}
                  onClick={() => void setSubscribed(false)}
                >
                  <BellSlash size={14} /> Stop notifying me
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={subscriptionBusy}
                  onClick={() => void setSubscribed(true)}
                >
                  <BellRinging size={14} /> Notify me about this
                </button>
              )}
              {subscription.bookingChoice !== null && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={subscriptionBusy}
                  onClick={() => void setSubscribed(null)}
                >
                  Use the default
                </button>
              )}
            </div>
          </>
        )}

        {!isHouseholdViewer && (
          <>
            <hr className="hr" style={{ margin: "4px 0" }} />
            <h3 className="heading-subsection" style={{ margin: 0 }}>
              Source artifact
            </h3>
            {error && (
              <p className="warning" role="alert" style={{ margin: 0 }}>
                {error}
              </p>
            )}
            {artifact === undefined && !error && (
              <p className="text-muted" role="status" style={{ margin: 0 }}>
                Loading parsed email…
              </p>
            )}
            {artifact === null && (
              <p className="text-muted" style={{ margin: 0 }}>
                This booking was entered manually and has no source email.
              </p>
            )}
            {artifact && (
              <div style={{ display: "grid", gap: 8 }}>
                <strong>{artifact.subject || "Untitled email"}</strong>
                <div className="card-meta">
                  From {artifact.from} · {formatReceivedAt(artifact.receivedAt)}
                </div>
                {artifact.textBody ? (
                  <pre style={artifactTextStyle}>{artifact.textBody}</pre>
                ) : (
                  <p className="text-muted" style={{ margin: 0 }}>
                    No readable message body was found.
                  </p>
                )}
                {artifact.calendars.map((calendar, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: calendar attachments are positional strings without IDs
                  <details key={index}>
                    <summary>
                      Calendar artifact {artifact.calendars.length > 1 ? index + 1 : ""}
                    </summary>
                    <pre style={artifactTextStyle}>{calendar}</pre>
                  </details>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

const artifactTextStyle = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  maxHeight: 320,
  overflow: "auto",
  margin: "6px 0 0",
  padding: 10,
  borderRadius: "var(--radius-md)",
  background: "var(--color-bg)",
  fontSize: 12,
} as const;

/**
 * The pickup/return block: where to stand, when, and how early. Rendered
 * above the fold for any booking that carries the keys, whatever its kind —
 * an excursion imported from a calendar attachment is stored as `other`, and
 * hiding its pickup behind a kind check would hide it for exactly the
 * bookings that need it most.
 */
function ExcursionLogistics({ details }: { details: unknown }) {
  const record = asRecord(details);
  const pickupTime = text(record.pickupTime);
  const pickupLocation = text(record.pickupLocation);
  const returnTime = text(record.returnTime) || text(record.dropoffTime);
  const returnLocation = text(record.dropoffLocation);
  const arriveEarly =
    typeof record.arriveMinutesBefore === "number" ? record.arriveMinutesBefore : null;

  if (!pickupTime && !pickupLocation && !returnTime && !returnLocation && arriveEarly === null) {
    return null;
  }

  return (
    <div className="booking-logistics">
      {(pickupTime || pickupLocation) && (
        <div className="booking-logistics-row">
          <Clock size={14} />
          <span>
            <strong>Pickup</strong>
            {pickupTime && ` ${pickupTime}`}
            {pickupLocation && (
              <>
                {" · "}
                <MapPin size={12} /> {pickupLocation}{" "}
                <DirectionsLink
                  target={{ address: pickupLocation }}
                  contextLabel="pickup location"
                  compact
                />
              </>
            )}
          </span>
        </div>
      )}
      {arriveEarly !== null && (
        <div className="booking-logistics-row booking-logistics-row--note">
          <span>
            Arrive {arriveEarly} {arriveEarly === 1 ? "minute" : "minutes"} early
          </span>
        </div>
      )}
      {(returnTime || returnLocation) && (
        <div className="booking-logistics-row">
          <Clock size={14} />
          <span>
            <strong>Return</strong>
            {returnTime && ` ${returnTime}`}
            {returnLocation && (
              <>
                {" · "}
                <MapPin size={12} /> {returnLocation}{" "}
                <DirectionsLink
                  target={{ address: returnLocation }}
                  contextLabel="return location"
                  compact
                />
              </>
            )}
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * Why this account does or does not hear about this booking, in the same
 * precedence the server applies: the booking's own decision, then the trip's,
 * then whether they are travelling on it.
 *
 * Stating the REASON, not just the state, is what makes the control
 * predictable: "you follow this trip" tells someone that turning this booking
 * off is a per-booking exception, and that the rest of the trip keeps coming.
 */
function explainSubscription(state: BookingSubscriptionState): string {
  if (state.bookingChoice !== null) {
    return state.bookingChoice
      ? "You asked to be notified about this booking."
      : "You asked not to be notified about this booking.";
  }
  if (state.tripChoice !== null) {
    return state.tripChoice
      ? "You follow this whole trip, so you are notified about this booking."
      : "You turned notifications off for this whole trip.";
  }
  return state.implicit
    ? "You are travelling on this, so you are notified about it."
    : "You are not travelling on this, so you are not notified about it.";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * True when there is anything left to show once `omit`ted keys are removed —
 * without the filter, a booking whose only details ARE its logistics renders
 * an empty "Booking details" heading under the block that already showed them.
 */
function hasDetails(value: unknown, omit: readonly string[]): boolean {
  return Object.entries(asRecord(value)).some(
    ([key, entry]) => !omit.includes(key) && entry !== null && entry !== undefined && entry !== "",
  );
}

function formatReceivedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString();
}
