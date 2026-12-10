import { useEffect, useRef, useState } from "react";
import type { api as defaultApi } from "../api/client.js";
import type { Booking, Sharing } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { Lock, UsersThree } from "@phosphor-icons/react";
import { useAnnounce } from "./LiveAnnouncer.js";

/**
 * The Private <-> Shared slider (#96).
 *
 * One control for "who on this collaborative trip can see this item". Private
 * is the default and means exactly one household; Shared shows the item to
 * every household on the trip -- WITHOUT its cost or confirmation number
 * unless those boxes are ticked too. The two boxes only make sense while
 * Shared, so they are disabled (and reported false) while Private: the server
 * and the database refuse a private row that claims to share anything.
 */
export function SharingSlider({
  value,
  onChange,
  householdName,
  disabled = false,
  busy = false,
  showConfirmation = true,
  compact = false,
  layout = "inline",
}: {
  value: Sharing;
  onChange: (next: Sharing) => void;
  householdName: string;
  disabled?: boolean;
  /** Async save in flight: locks controls with aria-disabled without dropping focus. */
  busy?: boolean;
  /** Decision options have no confirmation number. */
  showConfirmation?: boolean;
  compact?: boolean;
  /**
   * "inline" (forms, decision options): the pill with its share boxes beside
   * it. "card": a booking card's footer bar -- the share boxes while Shared,
   * a one-line "Private to <household>" note while Private.
   */
  layout?: "inline" | "card";
}) {
  const shared = value.visibility === "shared";
  const locked = disabled || busy;
  const set = (next: Partial<Sharing>) => {
    if (locked) return;
    const merged = { ...value, ...next };
    onChange(
      merged.visibility === "private"
        ? { visibility: "private", shareCost: false, shareConfirmation: false }
        : merged,
    );
  };
  const label = shared ? "Shared · Everyone on trip" : `Private · Only ${householdName}`;
  // One real switch, drawn as two segments. The segments are decoration
  // (aria-hidden): the accessible name and aria-checked carry the state, and
  // Space/Enter toggle it like any button.
  const toggle = (
    <button
      type="button"
      role="switch"
      aria-checked={shared}
      aria-label={`Visibility: ${label}`}
      aria-disabled={locked || undefined}
      aria-busy={busy || undefined}
      title={
        shared ? "Shared with every household on this trip" : `Only ${householdName} can see this`
      }
      className={`sharing-switch vis-slider${shared ? " is-shared" : " is-private"}`}
      onClick={() => set({ visibility: shared ? "private" : "shared" })}
    >
      <span className={`vis-seg${shared ? "" : " is-private"}`} aria-hidden="true">
        <Lock size={12} weight="bold" /> Private
      </span>
      <span className={`vis-seg${shared ? " is-shared" : ""}`} aria-hidden="true">
        <UsersThree size={12} weight="bold" /> Shared
      </span>
      <span className={layout === "card" || compact ? "sr-only" : "sharing-label"}>{label}</span>
    </button>
  );
  const boxes = (
    <>
      <label className={!shared || locked ? "is-disabled" : undefined}>
        <input
          type="checkbox"
          checked={shared && value.shareCost}
          disabled={!shared || disabled}
          aria-disabled={shared && locked ? true : undefined}
          aria-busy={shared && busy ? true : undefined}
          onClick={(event) => {
            if (locked) event.preventDefault();
          }}
          onChange={(event) => set({ shareCost: event.target.checked })}
        />{" "}
        Share cost
      </label>
      {showConfirmation && (
        <label className={!shared || locked ? "is-disabled" : undefined}>
          <input
            type="checkbox"
            checked={shared && value.shareConfirmation}
            disabled={!shared || disabled}
            aria-disabled={shared && locked ? true : undefined}
            aria-busy={shared && busy ? true : undefined}
            onClick={(event) => {
              if (locked) event.preventDefault();
            }}
            onChange={(event) => set({ shareConfirmation: event.target.checked })}
          />{" "}
          Share confirmation #
        </label>
      )}
    </>
  );

  if (layout === "card") {
    return (
      <div className={`booking-subtoggles${shared ? " is-shared" : " is-private"}`}>
        {toggle}
        {shared ? (
          <span className="sharing-options">{boxes}</span>
        ) : (
          <span className="sharing-private-note">
            <Lock size={12} aria-hidden="true" /> Private to <strong>{householdName}</strong>
          </span>
        )}
      </div>
    );
  }

  return (
    <div className={`sharing-slider${compact ? " sharing-slider-compact" : ""}`}>
      {toggle}
      <span className="sharing-options">{boxes}</span>
    </div>
  );
}

/** Whether a trip has more than one household on it, i.e. sliders matter. */
export function isCollaborativeTrip(trip: {
  isSharedTrip?: boolean;
  collaboratingHouseholdCount?: number;
}): boolean {
  return Boolean(trip.isSharedTrip) || (trip.collaboratingHouseholdCount ?? 0) > 0;
}

/**
 * A booking card's sharing row (#96): the owner's slider, or -- on another
 * household's shared booking -- just who it belongs to. Saves immediately;
 * the server re-seals the confirmation number as the slider moves.
 */
export function BookingSharingControl({
  booking,
  api,
  householdName,
  canWrite,
  onChanged,
  refreshVersion = 0,
}: {
  booking: Booking;
  api: Pick<typeof defaultApi, "bookings">;
  householdName: string;
  canWrite: boolean;
  onChanged?: () => void;
  /**
   * Bumped by the parent every time it receives fresh server data, even when
   * this booking's sharing values came back unchanged. That is what lets a
   * same-value refresh still invalidate a stale in-flight response.
   */
  refreshVersion?: number;
}) {
  // The switch shows the SERVER's sharing state, except while this control
  // has a change in flight (or has just applied one) against that same
  // server state (#96 review findings 10 and re-review 4):
  //
  //  - every refresh of the server data (`refreshVersion`, or changed
  //    sharing values) bumps `revision` and DISCARDS any optimistic value,
  //    so a later refresh can never resurrect it;
  //  - a setSharing() response that comes back after such a refresh belongs
  //    to an obsolete revision and is ignored -- the props are the truth.
  //
  // The base check also hides a stale value for the one render before the
  // effect below clears it.
  const server = sharingOf(booking);
  const serverKey = `${refreshVersion}|${server.visibility}|${server.shareCost}|${server.shareConfirmation}`;
  const [local, setLocal] = useState<{ base: string; value: Sharing } | null>(null);
  const revision = useRef(0);
  useEffect(() => {
    void booking.id;
    void serverKey;
    revision.current += 1;
    setLocal(null);
  }, [booking.id, serverKey]);
  const value = local && local.base === serverKey ? local.value : server;
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const announce = useAnnounce();

  if (booking.ownedByViewer === false) {
    return (
      <span className="booking-subtoggles is-shared">
        <span className="tag tag-shared shared-owner-tag">
          <UsersThree size={12} aria-hidden="true" /> Shared by{" "}
          {booking.ownerHouseholdName ?? "another household"}
        </span>
      </span>
    );
  }
  if (!canWrite) return null;

  async function save(next: Sharing) {
    if (busy || busyRef.current) return;
    busyRef.current = true;
    const startedAt = revision.current;
    const base = serverKey;
    setLocal({ base, value: next });
    setBusy(true);
    setError(null);
    try {
      const canonical = await api.bookings.setSharing(booking.id, next);
      // Whatever the server settled on is the truth (it normalizes flags) --
      // unless the props have been refreshed since, which supersede it.
      if (revision.current === startedAt) {
        const resolved = canonical ? sharingOf(canonical) : next;
        setLocal({ base, value: resolved });
        announce(
          resolved.visibility === "shared"
            ? "Booking sharing saved: shared."
            : "Booking sharing saved: private.",
        );
      }
      onChanged?.();
    } catch (err) {
      if (revision.current === startedAt) {
        setLocal(null);
        setError(errorMessage(err));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: stops click bubbling to parent booking card without adding a separate interaction
    // biome-ignore lint/a11y/useKeyWithClickEvents: inner controls handle keyboard interaction directly
    <span className="booking-sharing" onClick={(event) => event.stopPropagation()}>
      <SharingSlider
        layout="card"
        householdName={householdName}
        value={value}
        busy={busy}
        onChange={(next) => void save(next)}
      />
      {error && (
        <span className="warning" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

function sharingOf(
  booking: Pick<Booking, "visibility" | "shareCost" | "shareConfirmation">,
): Sharing {
  const visibility = booking.visibility ?? "private";
  return {
    visibility,
    shareCost: visibility === "shared" && (booking.shareCost ?? false),
    shareConfirmation: visibility === "shared" && (booking.shareConfirmation ?? false),
  };
}
