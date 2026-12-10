import { useEffect, useState } from "react";
import { ApiError, api as defaultApi } from "../api/client.js";
import type { TripInvitePreview } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import {
  clearPendingTripInvite,
  PENDING_TRIP_INVITE_KEY,
  PENDING_TRIP_INVITE_TTL_MS,
  takeTripInviteToken,
  TRIP_INVITE_PATH,
} from "../lib/trip-invite-token.js";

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
    return (
      <main className="auth-gate">
        <h2>Trip invite link incomplete</h2>
        <p className="text-muted">
          This link is missing its code. Open it exactly as it was sent to you, or ask for a new
          one.
        </p>
      </main>
    );
  }

  if (invalid) {
    return (
      <main className="auth-gate">
        <h2>This trip invite is no longer valid</h2>
        <p className="text-muted">
          It may have been used, revoked or expired. Ask the trip's household for a new link.
        </p>
      </main>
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

  if (!preview) return <p className="text-muted">Loading invite…</p>;

  return (
    <main className="auth-gate">
      <h2>Join “{preview.tripTitle}”</h2>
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
    </main>
  );
}
