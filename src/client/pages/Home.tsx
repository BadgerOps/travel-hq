import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "@phosphor-icons/react";
import { Link } from "wouter";
import { api as defaultApi } from "../api/client.js";
import { useCanWrite } from "../api/identity.js";
import type { BookingSummary, ItineraryDay, Person, Trip } from "../api/types.js";
import {
  compareTrips,
  daysUntil,
  formatLongDate,
  resolveTripState,
  tripStateBadge,
} from "../lib/dates.js";
import { errorMessage } from "../lib/errors.js";
import { ActiveTripHero } from "../home/ActiveTripHero.js";
import { IdleTripHero } from "../home/IdleTripHero.js";
import { TripCard } from "../home/TripCard.js";
import { PendingImportCard } from "../imports/PendingImportCard.js";
import { CancellationRadar } from "../home/CancellationRadar.js";
import { UpgradePrompt, isFeatureLocked, useBilling } from "../components/UpgradePrompt.js";
import { LoadingState, StatusMessage } from "../components/StatusMessage.js";
import { radarEntries } from "../lib/cancellation.js";
import "../home/home.css";

type Api = typeof defaultApi;

function todayHeading(): string {
  return "Today";
}

/**
 * `Identity` carries an email, not a display name — there is no name column on
 * `user`. The local part is the closest honest thing to hand, and matching the
 * email against `person.display_name` would be a guess (people rows are family
 * members, not accounts). Before /api/me resolves this is null and the
 * greeting simply omits the name rather than flashing a placeholder.
 */
/**
 * The greeting's name: the account's own display name (from Google, editable
 * -- #91) when there is one, its first word so "Ava Badger" reads "Ava";
 * otherwise a best guess from the email's local part.
 */
export function displayNameFor(
  email: string | undefined,
  displayName?: string | null,
): string | null {
  const given = displayName?.trim();
  if (given) return given.split(/\s+/)[0]!;
  if (!email) return null;
  const local = email.split("@")[0] ?? "";
  if (!local) return null;
  return local.charAt(0).toUpperCase() + local.slice(1);
}

function todayIso(): string {
  return new Intl.DateTimeFormat("en-CA").format(new Date());
}

/** "Wedding trip · today" / "Wedding trip · in 12 days" — the header tag. */
function countdownTagText(trip: Trip, today: string): string {
  const state = resolveTripState(trip, today);
  if (state === "active") return `${trip.title} · today`;
  if (trip.startsOn) {
    const days = daysUntil(trip.startsOn, today);
    if (days === 1) return `${trip.title} · tomorrow`;
    if (days > 1) return `${trip.title} · in ${days} days`;
  }
  return `${trip.title} · ${tripStateBadge(trip, today).toLowerCase()}`;
}

export function Home({
  api = defaultApi,
  today = todayIso(),
  now = new Date(),
}: {
  api?: Api;
  today?: string;
  /** Separate from `today`: the hero compares instants, the grid compares dates. */
  now?: Date;
}) {
  const canWrite = useCanWrite();
  const billing = useBilling(api);
  const radarLocked = isFeatureLocked(billing, "cancellation_radar");
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [bookingsByTrip, setBookingsByTrip] = useState<Record<string, BookingSummary[]>>({});
  const [days, setDays] = useState<ItineraryDay[]>([]);
  const [itineraryError, setItineraryError] = useState<string | null>(null);
  const [retryingItinerary, setRetryingItinerary] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const itineraryRequestRef = useRef(0);
  const activeTripIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The one resolver decides everything on this screen: which trip is the
  // hero, what the grid shows, and in what order. A cancelled trip is not
  // part of the dashboard at all — it lives on the Trips page (last, with
  // its badge) until someone restores it.
  const visible = trips?.filter((t) => resolveTripState(t, today) !== "cancelled") ?? [];
  const active = visible.find((t) => resolveTripState(t, today) === "active") ?? null;
  const upcoming = visible
    .filter((t) => resolveTripState(t, today) === "upcoming")
    .sort((a, b) => compareTrips(a, b, today));

  useEffect(() => {
    activeTripIdRef.current = active?.id ?? null;
  }, [active?.id]);

  useEffect(() => {
    let cancelled = false;
    const reqId = ++itineraryRequestRef.current;
    setRetryingItinerary(false);
    (async () => {
      try {
        const [{ trips: t, bookingsByTrip: b }, p] = await Promise.all([
          api.trips.summaries(),
          api.people.list(),
        ]);
        if (cancelled) return;
        setTrips(t);
        setPeople(p);
        setBookingsByTrip(b);

        const dashboard = t.filter((trip) => resolveTripState(trip, today) !== "cancelled");
        const current = dashboard.find((trip) => resolveTripState(trip, today) === "active");

        // The itinerary is a separate call for a separate purpose: it is
        // day-grouped in each booking's own timezone and drives the active
        // hero's "next up" — fetched only when a trip is active today.
        if (current) {
          try {
            const d = await api.trips.itinerary(current.id);
            if (!cancelled && itineraryRequestRef.current === reqId) {
              setDays(d);
              setItineraryError(null);
            }
          } catch (err) {
            if (!cancelled && itineraryRequestRef.current === reqId) {
              setDays([]);
              setItineraryError(errorMessage(err));
            }
          }
        } else if (itineraryRequestRef.current === reqId) {
          setDays([]);
          setItineraryError(null);
        }
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
      itineraryRequestRef.current += 1;
    };
  }, [api, today]);

  const pendingImports = (
    <PendingImportCard
      api={api}
      existingTrips={trips}
      style={{ marginBottom: 24 }}
      onTripCreated={(trip) => setTrips((current) => [...(current ?? []), trip])}
    />
  );

  if (error) return <StatusMessage variant="alert">{error}</StatusMessage>;
  if (trips === null) return <LoadingState />;

  if (trips.length === 0) {
    return (
      <>
        <h1 className="heading-page">{todayHeading()}</h1>
        <div className="card" style={{ alignItems: "flex-start", gap: 12, marginBottom: 16 }}>
          <span className="card-title">No trips yet</span>
          <p className="card-body" style={{ margin: 0 }}>
            {canWrite
              ? people.length === 0
                ? "Add your household members first so trips have travellers, then create your first trip."
                : "Create your first trip to see upcoming travel and day-by-day plans here."
              : "No trips have been shared with you yet."}
          </p>
          {canWrite && (
            <>
              <div className="empty-state-actions">
                {people.length === 0 && (
                  <Link href="/settings#members" className="btn btn-primary">
                    Add family in Settings
                  </Link>
                )}
                <Link
                  href="/trips"
                  className={people.length === 0 ? "btn btn-secondary" : "btn btn-primary"}
                >
                  New trip
                </Link>
              </div>
              <Link href="/import" className="empty-state-link">
                Or import a booking confirmation
              </Link>
            </>
          )}
        </div>
        {pendingImports}
      </>
    );
  }

  if (visible.length === 0) {
    // Every trip is cancelled. Rendering a cancelled trip as the hero would
    // contradict its own state; say what is going on instead.
    return (
      <>
        <h1 className="heading-page">{todayHeading()}</h1>
        <div className="card" style={{ alignItems: "flex-start", gap: 12, marginBottom: 16 }}>
          <span className="card-title">All trips are cancelled</span>
          <p className="card-body" style={{ margin: 0 }}>
            {canWrite
              ? "Every trip is cancelled. Restore one from its trip page, or create a new one under Trips."
              : "Every trip is cancelled."}
          </p>
          <div className="empty-state-actions">
            <Link href="/trips" className="btn btn-primary">
              {canWrite ? "Go to Trips" : "View Trips"}
            </Link>
          </div>
        </div>
        {pendingImports}
      </>
    );
  }

  // Active first, then soonest upcoming, then past most-recent-first, then
  // complete — the shared comparator (lib/dates.ts) that the Trips page
  // sorts with too. Server order is starts_on ASC, which is exactly
  // backwards for this screen; sorting here rather than adding a query
  // parameter keeps the endpoint's contract (and plan 3's use of it) alone.
  const ordered = [...visible].sort((a, b) => compareTrips(a, b, today));

  const heroTrip = active ?? upcoming[0] ?? ordered[0]!;
  const todayDay = days.find((d) => d.date === today);

  async function retryItinerary() {
    if (!active || retryingItinerary) return;
    const tripId = active.id;
    const reqId = ++itineraryRequestRef.current;
    setRetryingItinerary(true);
    try {
      const d = await api.trips.itinerary(tripId);
      if (
        mountedRef.current &&
        itineraryRequestRef.current === reqId &&
        activeTripIdRef.current === tripId
      ) {
        setDays(d);
        setItineraryError(null);
      }
    } catch (err) {
      if (
        mountedRef.current &&
        itineraryRequestRef.current === reqId &&
        activeTripIdRef.current === tripId
      ) {
        setItineraryError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current && itineraryRequestRef.current === reqId) {
        setRetryingItinerary(false);
      }
    }
  }

  // Today stays focused on active and upcoming trips (capped at 4 cards below
  // the hero, never repeating `heroTrip`). Past and completed trips live on
  // /trips, linked from the section header or compact footer below.
  const otherUpcoming = ordered.filter((t) => {
    if (t.id === heroTrip.id) return false;
    const state = resolveTripState(t, today);
    return state === "active" || state === "upcoming";
  });
  const visibleUpcoming = otherUpcoming.slice(0, 4);
  const hiddenUpcomingCount = Math.max(0, otherUpcoming.length - visibleUpcoming.length);
  const otherPastCount = visible.filter((t) => {
    if (t.id === heroTrip.id) return false;
    const state = resolveTripState(t, today);
    return state === "past" || state === "complete";
  }).length;
  const extraParts: string[] = [];
  if (hiddenUpcomingCount > 0) extraParts.push(`${hiddenUpcomingCount} more upcoming`);
  if (otherPastCount > 0) extraParts.push(`${otherPastCount} past`);
  const extraSummary = extraParts.join(" · ");

  return (
    <>
      <header className="page-header">
        <div className="page-title-group">
          <h1 className="heading-page">{todayHeading()}</h1>
          <p className="page-subline">
            {formatLongDate(today)}
            {active ? ` · travel day — ${active.title}` : ` · no travel scheduled today`}
          </p>
        </div>
        <span className="tag tag-accent">{countdownTagText(heroTrip, today)}</span>
      </header>

      {pendingImports}

      {/* Free-cancellation radar (#87): built from the per-trip booking lists
          already loaded above, so it costs no extra request and sees exactly
          the trips (and the access) this dashboard does. */}
      {radarLocked ? (
        <div style={{ marginBottom: 18 }}>
          <UpgradePrompt
            compact
            feature="cancellation_radar"
            title="Free-Cancellation Radar"
            description="Track every refundable hotel and car deadline with 14-day countdowns and one-click 48h reminders in Family Pro."
          />
        </div>
      ) : (
        <CancellationRadar
          entries={radarEntries(visible, bookingsByTrip, now, today)}
          api={api}
          today={today}
          canWrite={canWrite}
        />
      )}

      <div className="hero-row">
        {active ? (
          <ActiveTripHero
            trip={active}
            day={todayDay}
            people={people}
            bookings={bookingsByTrip[active.id] ?? []}
            now={now}
            itineraryError={itineraryError}
            onRetry={retryItinerary}
            retrying={retryingItinerary}
            onReveal={async (bookingId) =>
              (await api.trips.revealConfirmation(active.id, bookingId)).value
            }
          />
        ) : (
          <IdleTripHero
            trip={heroTrip}
            today={today}
            people={people}
            bookings={bookingsByTrip[heroTrip.id] ?? []}
          />
        )}
      </div>

      {visibleUpcoming.length > 0 ? (
        <>
          <hr className="hr" />
          <section className="home-upcoming-section" aria-labelledby="home-upcoming-heading">
            <div className="home-section-head">
              <h2 id="home-upcoming-heading" className="heading-subsection home-section-title">
                Other trips
              </h2>
              <div className="home-section-actions">
                {extraSummary && <span className="home-section-meta">{extraSummary}</span>}
                <Link href="/trips" className="home-view-all-link">
                  View all trips <ArrowRight size={14} aria-hidden="true" />
                </Link>
              </div>
            </div>
            <div className="grid-cards">
              {visibleUpcoming.map((t) => (
                <TripCard
                  key={t.id}
                  trip={t}
                  bookings={bookingsByTrip[t.id] ?? []}
                  people={people}
                  today={today}
                />
              ))}
            </div>
          </section>
        </>
      ) : (
        <div className="home-trips-footer">
          {extraSummary && <span className="home-section-meta">{extraSummary}</span>}
          <Link href="/trips" className="home-view-all-link">
            View all trips <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      )}
    </>
  );
}
