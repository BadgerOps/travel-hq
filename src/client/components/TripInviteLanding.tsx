import { useEffect, useState } from "react";
import { ApiError, api as defaultApi } from "../api/client.js";
import type { TripInvitePreview } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { LoadingState } from "./StatusMessage.js";
import { usePageTitle } from "../lib/usePageTitle.js";

export const TRIP_INVITE_PATH = "/trip-invite";

/**
 * A trip invite waiting on sign-in (#96 review finding 9). Signing in leaves
 * the page -- Google's redirect, or Cloudflare Access's reload -- and the
 * #fragment has already been wiped from the address bar, so without this the
 * link would silently do nothing after sign-in.
 *
 * TAB-SCOPED sessionStorage only: never localStorage (it would outlive the
 * tab and leak to every other tab), never a URL (the sign-in `next=` carries
 * just "/trip-invite"), never a log. Short-lived, and cleared the moment the
 * invite is redeemed, found invalid, or abandoned.
 */
export const PENDING_TRIP_INVITE_KEY = "travelhq.pendingTripInvite";
export const PENDING_TRIP_INVITE_TTL_MS = 30 * 60 * 1000;

function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function rememberPendingTripInvite(token: string, storage: Storage | null, now: number): void {
  try {
    storage?.setItem(
      PENDING_TRIP_INVITE_KEY,
      JSON.stringify({ token, expiresAt: now + PENDING_TRIP_INVITE_TTL_MS }),
    );
  } catch {
    // Storage full or disabled: the invite still works in this page load.
  }
}

function pendingTripInvite(storage: Storage | null, now: number): string | null {
  try {
    const raw = storage?.getItem(PENDING_TRIP_INVITE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown };
    if (
      typeof parsed.token === "string" &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > now
    ) {
      return parsed.token;
    }
  } catch {
    // Unreadable: treat as absent, and drop it below.
  }
  clearPendingTripInvite(storage);
  return null;
}

export function clearPendingTripInvite(storage: Storage | null = sessionStore()): void {
  try {
    storage?.removeItem(PENDING_TRIP_INVITE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/**
 * Reads a household trip invite token from `/trip-invite#<token>` and wipes
 * it from the address bar and history at once (#96). Call ONCE, before React
 * renders. The fragment never travels in an HTTP request, so the token
 * reaches the server only in the JSON body this page posts.
 *
 * With no fragment (the return from sign-in), the tab's pending invite, if
 * one is still fresh, is used instead.
 */
export function takeTripInviteToken(
  loc: Location = window.location,
  hist: History = window.history,
  storage: Storage | null = sessionStore(),
  now: number = Date.now(),
): string | null {
  if (loc.pathname !== TRIP_INVITE_PATH) return null;
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  if (raw !== "") hist.replaceState(hist.state, "", TRIP_INVITE_PATH);
  if (raw === "") return pendingTripInvite(storage, now);
  let token: string;
  try {
    token = decodeURIComponent(raw);
  } catch {
    return null;
  }
  rememberPendingTripInvite(token, storage, now);
  return token;
}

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
    return (
      <section className="auth-gate">
        <h1 className="heading-banner">Trip invite link incomplete</h1>
        <p className="text-muted">
          This link is missing its code. Open it exactly as it was sent to you, or ask for a new
          one.
        </p>
      </section>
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
