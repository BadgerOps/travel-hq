import { useEffect, useRef, useState } from "react";
import { CaretRight, MagnifyingGlass, Plus, X } from "@phosphor-icons/react";
import { Link } from "wouter";
import { api as defaultApi } from "../api/client.js";
import type { BookingSummary, Person, Trip } from "../api/types.js";
import { compareTrips, resolveTripState } from "../lib/dates.js";
import { errorMessage } from "../lib/errors.js";
import { TripCard } from "../home/TripCard.js";
import { TripForm } from "../components/TripForm.js";
import { PendingImportCard } from "../imports/PendingImportCard.js";
import { UpgradePrompt, useBilling } from "../components/UpgradePrompt.js";
import { LoadingState } from "../components/StatusMessage.js";
import { useOpenUpgradeModal, useOptionalBillingContext } from "../api/billing.js";
import { useCanWrite } from "../api/identity.js";
import { useIsOffline } from "../lib/connectivity.js";
import "../home/home.css";

type StatusFilter = "all" | "upcoming" | "past" | "cancelled";

export function Trips({
  api = defaultApi,
  today = new Intl.DateTimeFormat("en-CA").format(new Date()),
}: {
  api?: typeof defaultApi;
  today?: string;
}) {
  const [trips, setTrips] = useState<Trip[] | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [bookingsByTrip, setBookingsByTrip] = useState<Record<string, BookingSummary[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [cancelledOpen, setCancelledOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const canWrite = useCanWrite();
  const offline = useIsOffline();
  const billing = useBilling(api);
  const billingCtx = useOptionalBillingContext();
  const openUpgradeModal = useOpenUpgradeModal();
  const atFreeTripCap = Boolean(
    billing?.billingEnforced &&
      billing.activeTripLimit !== null &&
      billing.activeTripCount >= billing.activeTripLimit,
  );

  function handleNewTrip() {
    if (atFreeTripCap) {
      openUpgradeModal("unlimited_trips");
      return;
    }
    setCreating(true);
  }

  function handleQueryChange(next: string) {
    setQuery(next);
    setCancelledOpen(next.trim().length > 0 || statusFilter === "cancelled");
  }

  function handleStatusFilterChange(next: StatusFilter) {
    setStatusFilter(next);
    setCancelledOpen(next === "cancelled" || query.trim().length > 0);
  }

  function clearFilters() {
    setQuery("");
    setStatusFilter("all");
    setCancelledOpen(false);
  }

  useEffect(() => {
    let cancelled = false;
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
      } catch (err) {
        // Same rule as every other fetching component in this app: no silent
        // "Loading…" forever, and no unhandled rejection.
        if (!cancelled) setError(errorMessage(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  // The shared state-aware comparator (lib/dates.ts), same as the Home grid:
  // active, then upcoming soonest-first, then past/complete most-recent-first,
  // cancelled last. Unlike Home this page shows cancelled trips — it is the
  // page you restore one from — with their "Cancelled" badge.
  const ordered = (trips ?? []).slice().sort((a, b) => compareTrips(a, b, today));

  const normalizedQuery = query.trim().toLowerCase();
  const counts = { all: ordered.length, upcoming: 0, past: 0, cancelled: 0 };
  const upcomingTrips: Trip[] = [];
  const pastTrips: Trip[] = [];
  const cancelledTrips: Trip[] = [];

  for (const trip of ordered) {
    const state = resolveTripState(trip, today);
    const bucket: Exclude<StatusFilter, "all"> =
      state === "active" || state === "upcoming"
        ? "upcoming"
        : state === "past" || state === "complete"
          ? "past"
          : "cancelled";
    counts[bucket] += 1;

    if (statusFilter !== "all" && statusFilter !== bucket) continue;
    if (
      normalizedQuery &&
      !trip.title.toLowerCase().includes(normalizedQuery) &&
      !(trip.destination ?? "").toLowerCase().includes(normalizedQuery)
    ) {
      continue;
    }

    if (bucket === "upcoming") upcomingTrips.push(trip);
    else if (bucket === "past") pastTrips.push(trip);
    else cancelledTrips.push(trip);
  }

  // "Past & completed" merges date-past and explicitly completed trips into one
  // chronological history, so sort by startsOn descending (undated last) rather
  // than keeping compareTrips's past-before-complete rank split.
  pastTrips.sort((a, b) => {
    if (a.startsOn === null || b.startsOn === null) {
      if (a.startsOn === b.startsOn) return compareTrips(a, b, today);
      return a.startsOn === null ? 1 : -1;
    }
    const byDate = b.startsOn.localeCompare(a.startsOn);
    return byDate !== 0 ? byDate : compareTrips(a, b, today);
  });

  const totalMatches = upcomingTrips.length + pastTrips.length + cancelledTrips.length;
  const filterOptions: { value: StatusFilter; label: string; count: number }[] = [
    { value: "all", label: "All", count: counts.all },
    { value: "upcoming", label: "Upcoming", count: counts.upcoming },
    { value: "past", label: "Past", count: counts.past },
    { value: "cancelled", label: "Cancelled", count: counts.cancelled },
  ];

  return (
    <>
      <header className="page-header">
        <div className="page-title-group">
          <h1 className="heading-page">Trips</h1>
          <p className="page-subline">Everything upcoming and past.</p>
        </div>
        <div className="page-actions">
          {canWrite && ordered.length > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={offline}
              aria-disabled={offline || undefined}
              title={offline ? "Unavailable while offline" : undefined}
              onClick={handleNewTrip}
            >
              <Plus size={14} /> New trip
            </button>
          )}
        </div>
      </header>

      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="warning" role="alert">
          {notice}
        </p>
      )}

      {atFreeTripCap && (
        <div style={{ marginBottom: 14 }}>
          <UpgradePrompt
            feature="unlimited_trips"
            title={`You've reached your ${billing!.activeTripLimit} active trip limit on Free Starter`}
            description="Complete or cancel your current trip to start another, or upgrade to Family Pro for unlimited household trips."
          />
        </div>
      )}

      <PendingImportCard
        api={api}
        existingTrips={trips}
        style={{ marginBottom: 14 }}
        onTripCreated={(trip) => {
          setTrips((current) => [...(current ?? []), trip]);
          clearFilters();
        }}
      />

      {!error && trips === null && <LoadingState />}

      {!error && trips !== null && ordered.length === 0 && (
        <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
          <span className="card-title">No trips yet</span>
          <p className="card-body" style={{ margin: 0 }}>
            {canWrite
              ? "Create one and add flights, lodging, and a car to it. Add the family in Settings first if you have not — a trip with no travellers has no day view."
              : "No trips have been shared with you yet."}
          </p>
          {canWrite && (
            <div className="empty-state-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={offline}
                aria-disabled={offline || undefined}
                title={offline ? "Unavailable while offline" : undefined}
                onClick={handleNewTrip}
              >
                <Plus size={14} /> New trip
              </button>
              {people.length === 0 && (
                <Link href="/settings#members" className="btn btn-secondary">
                  Add family in Settings
                </Link>
              )}
            </div>
          )}
        </div>
      )}

      {!error && ordered.length > 0 && (
        <>
          <div className="trips-toolbar">
            <div className="trips-search">
              <MagnifyingGlass size={15} className="trips-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                className="input trips-search-input"
                value={query}
                onChange={(e) => handleQueryChange(e.target.value)}
                placeholder="Search trips by title or destination…"
                aria-label="Search trips"
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="trips-search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    handleQueryChange("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <fieldset className="chip-row field-group" aria-label="Trip status filters">
              {filterOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="chip-toggle"
                  aria-pressed={statusFilter === opt.value}
                  onClick={() => handleStatusFilterChange(opt.value)}
                >
                  {opt.label} ({opt.count})
                </button>
              ))}
            </fieldset>
          </div>

          {totalMatches === 0 ? (
            <div className="card" style={{ alignItems: "flex-start", gap: 10 }}>
              <span className="card-title">No matching trips</span>
              <p className="card-body" style={{ margin: 0 }}>
                No trips match your current search or status filter.
              </p>
              <div className="empty-state-actions">
                <button type="button" className="btn btn-secondary" onClick={clearFilters}>
                  Clear filters
                </button>
              </div>
            </div>
          ) : (
            <>
              {upcomingTrips.length > 0 && (
                <section className="trips-section" aria-labelledby="trips-section-upcoming">
                  <h2 id="trips-section-upcoming" className="section-kicker">
                    Active &amp; upcoming
                  </h2>
                  <div className="grid-cards">
                    {upcomingTrips.map((t) => (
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
              )}

              {pastTrips.length > 0 && (
                <section className="trips-section" aria-labelledby="trips-section-past">
                  <h2 id="trips-section-past" className="section-kicker">
                    Past &amp; completed
                  </h2>
                  <div className="grid-cards">
                    {pastTrips.map((t) => (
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
              )}

              {cancelledTrips.length > 0 && (
                <details
                  className="trips-cancelled-section"
                  open={cancelledOpen}
                  onToggle={(e) => setCancelledOpen(e.currentTarget.open)}
                >
                  <summary className="trips-cancelled-summary">
                    <span className="trips-cancelled-summary-main">
                      <CaretRight
                        size={14}
                        className="trips-cancelled-chevron"
                        aria-hidden="true"
                      />
                      <span className="section-kicker trips-cancelled-title">Cancelled</span>
                      <span className="tag tag-danger tag-sm">{cancelledTrips.length}</span>
                    </span>
                    <span className="trips-cancelled-hint">{cancelledOpen ? "Hide" : "Show"}</span>
                  </summary>
                  <div className="grid-cards trips-cancelled-grid">
                    {cancelledTrips.map((t) => (
                      <TripCard
                        key={t.id}
                        trip={t}
                        bookings={bookingsByTrip[t.id] ?? []}
                        people={people}
                        today={today}
                      />
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </>
      )}

      {creating && (
        <TripForm
          people={people}
          api={api}
          onSaved={(trip) => {
            setTrips((prev) => [...(prev ?? []), trip]);
            clearFilters();
            setCreating(false);
            void billingCtx?.refresh();
          }}
          onRosterError={setNotice}
          onClose={() => setCreating(false)}
        />
      )}
    </>
  );
}
