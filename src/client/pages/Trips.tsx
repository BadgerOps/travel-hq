import { useEffect, useState } from "react";
import { Plus } from "@phosphor-icons/react";
import { Link } from "wouter";
import { api as defaultApi } from "../api/client.js";
import type { BookingSummary, Person, Trip } from "../api/types.js";
import { compareTrips } from "../lib/dates.js";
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
        onTripCreated={(trip) => setTrips((current) => [...(current ?? []), trip])}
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
        <div className="grid-cards">
          {ordered.map((t) => (
            <TripCard
              key={t.id}
              trip={t}
              bookings={bookingsByTrip[t.id] ?? []}
              people={people}
              today={today}
            />
          ))}
        </div>
      )}

      {creating && (
        <TripForm
          people={people}
          api={api}
          onSaved={(trip) => {
            setTrips((prev) => [...(prev ?? []), trip]);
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
