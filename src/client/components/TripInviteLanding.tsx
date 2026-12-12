import { useEffect, useState, type MouseEvent } from "react";
import { Check } from "@phosphor-icons/react";
import { ApiError, api as defaultApi } from "../api/client.js";
import type { TripInvitePreview } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { LoadingState } from "./StatusMessage.js";
import { usePageTitle } from "../lib/usePageTitle.js";
import {
  clearPendingTripInvite,
  PENDING_TRIP_INVITE_KEY,
  PENDING_TRIP_INVITE_TTL_MS,
  takeTripInviteToken,
  TRIP_INVITE_PATH,
} from "../lib/trip-invite-token.js";
import "./auth/auth.css";

export {
  clearPendingTripInvite,
  PENDING_TRIP_INVITE_KEY,
  PENDING_TRIP_INVITE_TTL_MS,
  takeTripInviteToken,
  TRIP_INVITE_PATH,
};

/**
 * The /trip-invite page (#96), rendered inside the signed-in app: accepting
 * acts for the ACTIVE household, and only one of its owners may accept. The
 * preview names the trip and the inviting household; nothing is joined until
 * the owner clicks Accept.
 */
export function TripInviteLanding({
  token,
  householdName,
  api = defaultApi,
  navigate = (url: string) => window.location.assign(url),
}: {
  token: string | null;
  /** The active household's name, so the owner knows WHICH household joins. */
  householdName?: string | null;
  api?: Pick<typeof defaultApi, "tripInvites">;
  navigate?: (url: string) => void;
}) {
  const [preview, setPreview] = useState<TripInvitePreview | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  usePageTitle(preview ? `Join ${preview.tripTitle}` : "Trip invite");

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api.tripInvites.preview(token).then(
      (result) => {
        if (!cancelled) setPreview(result);
      },
      () => {
        if (cancelled) return;
        clearPendingTripInvite();
        setInvalid(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, token]);

  if (!token) {
    function openTrips(e: MouseEvent<HTMLAnchorElement>) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      navigate("/trips");
    }
    return (
      <div className="trip-invite-recovery">
        <section className="card auth-card" aria-labelledby="signed-in-heading">
          <h1 id="signed-in-heading" className="auth-card-title">
            You're signed in
          </h1>
          <div className="trip-invite-recovery-info" role="status">
            Your original trip invite tab should update automatically. If you closed it or opened
            this link in another browser, reopen your trip invite link to join the trip.
          </div>
          <ul className="trip-invite-recovery-steps">
            <li>
              <Check size={16} weight="bold" aria-hidden="true" />
              <span>Return to the tab where you opened the trip invite link</span>
            </li>
            <li>
              <Check size={16} weight="bold" aria-hidden="true" />
              <span>Or reopen the trip invite link — you are already signed in</span>
            </li>
          </ul>
          <a className="btn btn-primary auth-wide" href="/trips" onClick={openTrips}>
            Go to Trips
          </a>
        </section>
      </div>
    );
  }

  if (invalid) {
    return (
      <section className="auth-gate">
        <h1 className="heading-banner">This trip invite is no longer valid</h1>
        <p className="text-muted">
          It may have been used, revoked or expired. Ask the trip's household for a new link.
        </p>
      </section>
    );
  }

  async function accept() {
    setBusy(true);
    setError(null);
    try {
      const { tripId } = await api.tripInvites.redeem(token!);
      clearPendingTripInvite();
      navigate(`/trips/${encodeURIComponent(tripId)}`);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 403
          ? "Only an owner of your household can accept a trip invite. Ask one of them to open this link."
          : err instanceof ApiError && err.status === 400
            ? "This trip already belongs to your household."
            : err instanceof ApiError && err.status === 409
              ? "Your household is already on this trip."
              : err instanceof ApiError && err.status === 404
                ? "This trip invite is no longer valid. Ask for a new link."
                : errorMessage(err),
      );
      setBusy(false);
    }
  }

  if (!preview) return <LoadingState label="Loading invite…" />;

  return (
    <section className="auth-gate">
      <h1 className="heading-banner">Join “{preview.tripTitle}”</h1>
      <p>
        {preview.ownerHouseholdName} invited{" "}
        {householdName ? <strong>{householdName}</strong> : "your household"} to plan this trip
        together{preview.destination ? ` in ${preview.destination}` : ""}.
      </p>
      <p className="text-muted">
        {preview.role === "contributor"
          ? "Your household can add its own bookings and options."
          : "Your household can view what is shared."}{" "}
        Everything your household adds stays private unless you slide it to Shared. Your cards,
        people and other trips are never shared.
      </p>
      <p style={{ display: "flex", gap: 10 }}>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => void accept()}
        >
          Accept for {householdName ?? "my household"}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          onClick={() => {
            clearPendingTripInvite();
            navigate("/");
          }}
        >
          Not now
        </button>
      </p>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
